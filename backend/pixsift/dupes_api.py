"""Duplicates: review exact copies and similar photos, and move the unwanted ones to the Trash."""

from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field

from . import duplicates as dup
from .config import Settings
from .db import Database
from .deps import MUTATING, get_db, get_pipeline, get_settings

router = APIRouter()


class FilterParams(BaseModel):
    folder: str | None = None
    drive: int | None = None
    person: int | None = None
    category: Literal["photo", "document", "screenshot", "graphic", "people"] | None = None
    min_size: int = Field(0, ge=0)
    sort: Literal["space", "copies", "size", "newest", "oldest"] = "space"

    def to_filter(self) -> dup.SetFilter:
        return dup.SetFilter(**self.model_dump(include=set(FilterParams.model_fields)))


class CleanRequest(FilterParams):
    keep_folder: str | None = None                                   # prefer keeping copies inside this folder
    keepers: dict[str, int] = Field(default_factory=dict)            # set hash -> picture to keep
    skip_sets: list[str] = Field(default_factory=list, max_length=200_000)   # leave these sets alone
    keep_ids: list[int] = Field(default_factory=list, max_length=200_000)    # also keep these copies
    include_ids: list[int] = Field(default_factory=list, max_length=200_000)  # copies on other drives to remove too
    only_sets: list[str] | None = Field(None, max_length=200_000)    # just these sets (None = all matching the filter)
    remove_all_sets: list[str] = Field(default_factory=list, max_length=200_000)  # keep no copy of these
    remove_all: bool = False                                         # keep no copy of any selected set

    def choices(self) -> dup.Choices:
        return dup.Choices(self.keep_folder, self.keepers, set(self.skip_sets), set(self.keep_ids),
                           set(self.include_ids), set(self.only_sets) if self.only_sets is not None else None,
                           set(self.remove_all_sets), self.remove_all)


class TrashRequest(BaseModel):
    ids: list[int] = Field(min_length=1, max_length=100_000)
    allow_whole_group: bool = False  # the user explicitly chose to keep none of a group


def _filter(folder: str | None = None, drive: int | None = None, person: int | None = None,
            category: Literal["photo", "document", "screenshot", "graphic", "people"] | None = None,
            min_size: int = Query(0, ge=0), sort: Literal["space", "copies", "size", "newest", "oldest"] = "space"):
    return dup.SetFilter(folder, drive, person, category, min_size, sort)


@router.get("/duplicates/summary")
def duplicates_summary(keep_folder: str | None = None, f: dup.SetFilter = Depends(_filter),
                       db: Database = Depends(get_db)):
    return dup.summary(db, keep_folder, f)


@router.get("/duplicates")
def duplicates(offset: int = Query(0, ge=0), limit: int = Query(50, ge=1, le=200), keep_folder: str | None = None,
               f: dup.SetFilter = Depends(_filter), db: Database = Depends(get_db)):
    return dup.list_sets(db, offset, limit, keep_folder, f)


@router.post("/duplicates/preview")
def preview(req: CleanRequest, db: Database = Depends(get_db)):
    """Exact totals for the current choices (read-only)."""
    return dup.totals(dup.build_plan(db, req.choices(), req.to_filter()))


@router.post("/duplicates/clean", dependencies=MUTATING)
def clean(req: CleanRequest, db: Database = Depends(get_db), settings: Settings = Depends(get_settings),
          pipeline=Depends(get_pipeline)):
    plan = dup.build_plan(db, req.choices(), req.to_filter())
    if not any(m["action"] == "trash" for p in plan for m in p["members"]):
        raise HTTPException(400, "nothing selected")
    if not pipeline.start_task("cleaning", lambda job: dup.clean_up(job, db, settings.thumbs_dir, plan)):
        raise HTTPException(409, "a job is already running")
    return pipeline.snapshot()


@router.post("/similar/find", dependencies=MUTATING)
def find_similar(db: Database = Depends(get_db), settings: Settings = Depends(get_settings),
                 pipeline=Depends(get_pipeline)):
    if not pipeline.start_task("similar", lambda job: dup.find_similar(job, db, settings.thumbs_dir)):
        raise HTTPException(409, "a job is already running")
    return pipeline.snapshot()


@router.get("/similar")
def similar(offset: int = Query(0, ge=0), limit: int = Query(50, ge=1, le=200), db: Database = Depends(get_db)):
    return dup.list_similar(db, offset, limit)


@router.post("/similar/trash", dependencies=MUTATING)
def trash_similar(req: TrashRequest, db: Database = Depends(get_db), settings: Settings = Depends(get_settings),
                  pipeline=Depends(get_pipeline)):
    ids = set(req.ids)
    # Never empty a whole group by accident: at least one picture must stay unless the user chose otherwise.
    for g in [] if req.allow_whole_group else db.query("SELECT g.grp, GROUP_CONCAT(g.image_id) AS members FROM similar_groups g "
                      "JOIN images i ON i.id=g.image_id AND i.missing=0 GROUP BY g.grp"):
        members = {int(x) for x in g["members"].split(",")}
        if members and members <= ids:
            raise HTTPException(400, "keep at least one picture from each group")
    if not pipeline.start_task("cleaning", lambda job: dup.trash_selected(job, db, settings.thumbs_dir, sorted(ids))):
        raise HTTPException(409, "a job is already running")
    return pipeline.snapshot()
