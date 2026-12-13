"""Duplicates: review exact copies and similar photos, and move the unwanted ones to the Trash."""

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field

from . import duplicates as dup
from .config import Settings
from .db import Database
from .deps import MUTATING, get_db, get_pipeline, get_settings

router = APIRouter()


class CleanRequest(BaseModel):
    keep_folder: str | None = None                                   # prefer keeping copies inside this folder
    keepers: dict[str, int] = Field(default_factory=dict)            # set hash -> picture to keep
    skip_sets: list[str] = Field(default_factory=list, max_length=200_000)   # leave these sets alone
    keep_ids: list[int] = Field(default_factory=list, max_length=200_000)    # also keep these copies
    include_ids: list[int] = Field(default_factory=list, max_length=200_000)  # copies on other drives to remove too
    only_sets: list[str] | None = Field(None, max_length=200_000)    # just these sets (None = every set)


class TrashRequest(BaseModel):
    ids: list[int] = Field(min_length=1, max_length=100_000)


@router.get("/duplicates/summary")
def duplicates_summary(keep_folder: str | None = None, db: Database = Depends(get_db)):
    return dup.summary(db, keep_folder)


@router.get("/duplicates")
def duplicates(offset: int = Query(0, ge=0), limit: int = Query(50, ge=1, le=200), keep_folder: str | None = None,
               db: Database = Depends(get_db)):
    return dup.list_sets(db, offset, limit, keep_folder)


def _plan(db: Database, req: CleanRequest) -> list[dict]:
    return dup.build_plan(db, req.keep_folder, req.keepers, set(req.skip_sets), set(req.keep_ids), set(req.include_ids),
                          set(req.only_sets) if req.only_sets is not None else None)


@router.post("/duplicates/preview")
def preview(req: CleanRequest, db: Database = Depends(get_db)):
    """Exact totals for the current choices (read-only)."""
    return dup.totals(_plan(db, req))


@router.post("/duplicates/clean", dependencies=MUTATING)
def clean(req: CleanRequest, db: Database = Depends(get_db), settings: Settings = Depends(get_settings),
          pipeline=Depends(get_pipeline)):
    plan = _plan(db, req)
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
    # Never empty a whole group: at least one picture of every group must stay.
    for g in db.query("SELECT g.grp, GROUP_CONCAT(g.image_id) AS members FROM similar_groups g "
                      "JOIN images i ON i.id=g.image_id AND i.missing=0 GROUP BY g.grp"):
        members = {int(x) for x in g["members"].split(",")}
        if members and members <= ids:
            raise HTTPException(400, "keep at least one picture from each group")
    if not pipeline.start_task("cleaning", lambda job: dup.trash_selected(job, db, settings.thumbs_dir, sorted(ids))):
        raise HTTPException(409, "a job is already running")
    return pipeline.snapshot()
