"""Duplicate clean-up: exact copies (verified byte for byte, moved to the Trash) and similar photos (review only).

Safety rules:
- Nothing is deleted permanently: files go to the system Trash / Recycle Bin (send2trash).
- An exact copy is removed only after a full-file hash proves it identical to the copy being kept.
- By default only copies in the same place as the kept one are selected (same drive / internal disk): a copy on
  another drive is usually a deliberate backup.
- Names, tags and a manually set picture type move over to the kept copy first.
"""

import hashlib
import os
import re
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field

import numpy as np
from PIL import Image
from send2trash import send2trash

from .db import Database, is_within, like_prefix

SIMILAR_MIN_SIM = 0.95   # CLIP similarity for "similar photo" candidates...
SIMILAR_MAX_DHASH = 14   # ...confirmed by a perceptual hash of the thumbnails (bits of 64 that differ)

_BACKUP_DIR = re.compile(r"(?i)(^|[\\/ _-])(backups?|cop(y|ies)|duplicates?|old|archive|exports?|downloads?)([\\/ _-]|$)")
_COPY_NAME = re.compile(r"(?i)( copy( \d+)?| \(\d+\)|[-_ ]copy)\.[a-z0-9]+$")

_MEMBER_SQL = (
    "SELECT i.id, i.path, i.folder, i.filename, i.size, i.mtime, i.taken_at, i.thumb, i.quick_hash, i.volume_id, "
    "i.width, i.height, "
    "v.label AS drive, COALESCE(v.mounted, 1) AS online FROM images i LEFT JOIN volumes v ON v.id=i.volume_id "
)


def trash(path: str) -> None:
    """Move a file to the Trash / Recycle Bin (patched out in tests)."""
    send2trash(path)


# ---- exact duplicates -------------------------------------------------------------------------------

def _keeper_rank(m: dict, keep_folder: str | None) -> tuple:
    """Lower is better: the copy that most looks like the original, in the place the user prefers."""
    return (
        0 if keep_folder and is_within(m["path"], keep_folder) else 1,
        0 if m["online"] else 1,                       # a copy we can read can be verified against
        1 if _BACKUP_DIR.search(m["folder"]) else 0,
        1 if _COPY_NAME.search(m["filename"]) else 0,
        m["path"].count(os.sep),                       # shallower folders first
        m["mtime"],                                    # older file first: copies are made later
        m["id"],
    )


@dataclass
class SetFilter:
    """Which duplicate sets to work on. A set matches when any of its copies matches."""
    folder: str | None = None    # copies inside this folder (or a subfolder)
    drive: int | None = None     # copies on this drive
    person: int | None = None    # pictures with this person
    category: str | None = None  # photo | document | screenshot | graphic | people
    min_size: int = 0            # bytes per copy
    sort: str = "space"          # space | copies | size | newest | oldest


@dataclass
class Choices:
    """The user's decisions on top of PixSift's suggestions."""
    keep_folder: str | None = None
    keepers: dict[str, int] = field(default_factory=dict)  # set -> copy to keep
    skip_sets: set[str] = field(default_factory=set)       # leave these sets alone
    keep_ids: set[int] = field(default_factory=set)        # also keep these copies
    include_ids: set[int] = field(default_factory=set)     # remove these copies even though on another drive
    only_sets: set[str] | None = None                      # just these sets (None: every set matching the filter)
    remove_all_sets: set[str] = field(default_factory=set)  # keep no copy of these sets
    remove_all: bool = False                               # keep no copy of any selected set


_SORTS = {
    "space": "size * (n - 1) DESC", "copies": "n DESC, size DESC", "size": "size DESC",
    "newest": "taken DESC", "oldest": "taken ASC",
}


def plan_set(members: list[dict], keep_folder: str | None = None, keeper_id: int | None = None,
             keep_ids: frozenset[int] = frozenset(), remove_all: bool = False) -> dict:
    """Decide one duplicate set: which copy is kept (none when remove_all) and what happens to the others."""
    if remove_all:
        out = [{**m, "action": "trash" if m["online"] else "offline"} for m in members]
        return {"hash": members[0]["quick_hash"], "keeper_id": None, "remove_all": True,
                "size": members[0]["size"], "members": out}
    keeper = next((m for m in members if m["id"] == keeper_id), None) or min(
        members, key=lambda m: _keeper_rank(m, keep_folder))
    out = []
    for m in members:
        if m["id"] == keeper["id"]:
            action = "keep"
        elif m["id"] in keep_ids:
            action = "keep_also"
        elif m["volume_id"] != keeper["volume_id"]:
            action = "other_drive"   # likely a backup: kept unless the user selects it
        elif not m["online"]:
            action = "offline"
        else:
            action = "trash"
        out.append({**m, "action": action})
    return {"hash": keeper["quick_hash"], "keeper_id": keeper["id"], "remove_all": False,
            "size": keeper["size"], "members": out}


def _sets_query(db: Database, f: SetFilter | None = None, limit: int | None = None, offset: int = 0) -> list[dict]:
    f = f or SetFilter()
    cond, params = ["missing=0", "quick_hash IS NOT NULL"], []
    if f.folder:
        cond.append("(folder = ? OR folder LIKE ? ESCAPE '\\')")
        params += [f.folder.rstrip("/\\"), like_prefix(f.folder)]
    if f.drive:
        cond.append("volume_id = ?")
        params.append(f.drive)
    if f.person:
        cond.append("id IN (SELECT image_id FROM faces WHERE person_id = ?)")
        params.append(f.person)
    if f.category == "people":
        cond.append("face_count > 0")
    elif f.category:
        cond.append("category = ?")
        params.append(f.category)
    if f.min_size:
        cond.append("size >= ?")
        params.append(f.min_size)
    where = " AND ".join(cond)
    page = f" LIMIT {int(limit)} OFFSET {int(offset)}" if limit is not None else ""
    return db.query(
        "SELECT quick_hash, COUNT(*) AS n, MAX(size) AS size, MAX(taken_at) AS taken FROM images "
        f"WHERE missing=0 AND quick_hash IN (SELECT quick_hash FROM images WHERE {where}) "
        f"GROUP BY quick_hash HAVING n > 1 ORDER BY {_SORTS.get(f.sort, _SORTS['space'])}, quick_hash{page}", params)


def _members(db: Database, hashes: list[str]) -> dict[str, list[dict]]:
    out: dict[str, list[dict]] = {}
    for s in range(0, len(hashes), 500):
        part = hashes[s:s + 500]
        for r in db.query(_MEMBER_SQL + f"WHERE i.missing=0 AND i.quick_hash IN ({','.join('?' * len(part))}) "
                          "ORDER BY i.id", part):
            out.setdefault(r["quick_hash"], []).append(r)
    return out


def list_sets(db: Database, offset: int, limit: int, keep_folder: str | None, f: SetFilter | None = None) -> list[dict]:
    groups = _sets_query(db, f, limit, offset)
    members = _members(db, [g["quick_hash"] for g in groups])
    return [plan_set(members[g["quick_hash"]], keep_folder)
            for g in groups if len(members.get(g["quick_hash"], [])) > 1]


def build_plan(db: Database, c: Choices, f: SetFilter | None = None) -> list[dict]:
    """The clean-up with the user's choices applied to every set matching the filter (or only_sets)."""
    hashes = list(c.only_sets) if c.only_sets is not None else [g["quick_hash"] for g in _sets_query(db, f)]
    hashes = [h for h in hashes if h not in c.skip_sets]
    members = _members(db, hashes)
    plan = []
    for h in hashes:
        if len(members.get(h, [])) < 2:
            continue
        p = plan_set(members[h], c.keep_folder, c.keepers.get(h), frozenset(c.keep_ids),
                     remove_all=c.remove_all or h in c.remove_all_sets)
        for m in p["members"]:
            if m["id"] in c.include_ids and m["action"] == "other_drive" and m["online"]:
                m["action"] = "trash"
        plan.append(p)
    return plan


def totals(plan: list[dict]) -> dict:
    """What a plan would do: copies selected and space freed."""
    chosen = [m for p in plan for m in p["members"] if m["action"] == "trash"]
    return {"selected": len(chosen), "reclaimable_bytes": sum(m["size"] for m in chosen),
            "sets": len(plan), "remove_all_sets": sum(1 for p in plan if p.get("remove_all"))}


def summary(db: Database, keep_folder: str | None, f: SetFilter | None = None) -> dict:
    """The size of the opportunity for the sets matching the filter, and what's possible right now."""
    plan = build_plan(db, Choices(keep_folder=keep_folder), f)

    def count(action: str) -> tuple[int, int]:
        ms = [m for p in plan for m in p["members"] if m["action"] == action]
        return len(ms), sum(m["size"] for m in ms)

    folders: dict[str, int] = {}
    for p in plan:
        for m in p["members"]:
            folders[m["folder"]] = folders.get(m["folder"], 0) + 1
    trash_n, trash_b = count("trash")
    other_n, other_b = count("other_drive")
    off_n, off_b = count("offline")
    return {
        "sets": len(plan),
        "copies": sum(len(p["members"]) - 1 for p in plan),
        "total_extra_bytes": sum(p["size"] * (len(p["members"]) - 1) for p in plan),  # keeping one of each
        "selected": trash_n, "reclaimable_bytes": trash_b,                           # available right now
        "other_drive": other_n, "other_drive_bytes": other_b,
        "offline": off_n, "offline_bytes": off_b,
        "offline_drives": sorted({m["drive"] for p in plan for m in p["members"] if m["action"] == "offline" and m["drive"]}),
        "folders": sorted(({"folder": k, "count": n} for k, n in folders.items()), key=lambda x: -x["count"])[:40],
    }


def full_hash(path: str) -> str:
    h = hashlib.blake2b(digest_size=20)
    with open(path, "rb") as f:
        while chunk := f.read(1 << 20):
            h.update(chunk)
    return h.hexdigest()


@dataclass
class _Outcome:
    candidate: dict
    keeper: dict | None
    ok: bool
    reason: str = ""


def _verify_and_trash(p: dict) -> list[_Outcome]:
    """Runs in a worker thread: hash the kept copy once, then each selected copy; trash only identical ones."""
    todo = [m for m in p["members"] if m["action"] == "trash"]
    if not todo:
        return []
    if p["keeper_id"] is None:  # "keep none": the user chose to remove every copy; nothing to compare against
        out = []
        for m in todo:
            try:
                trash(m["path"])
                out.append(_Outcome(m, None, True))
            except OSError as exc:
                out.append(_Outcome(m, None, False, f"{type(exc).__name__}: {exc}"))
        return out
    keeper = next(m for m in p["members"] if m["id"] == p["keeper_id"])
    try:
        kh = full_hash(keeper["path"])
    except OSError:
        return [_Outcome(m, keeper, False, "kept copy can't be read") for m in todo]
    out = []
    for m in todo:
        try:
            if os.path.getsize(m["path"]) != os.path.getsize(keeper["path"]) or full_hash(m["path"]) != kh:
                out.append(_Outcome(m, keeper, False, "not identical to the kept copy"))
                continue
            trash(m["path"])
            out.append(_Outcome(m, keeper, True))
        except OSError as exc:
            out.append(_Outcome(m, keeper, False, f"{type(exc).__name__}: {exc}"))
    return out


def clean_up(job, db: Database, thumbs_dir, plan: list[dict]) -> None:
    """Background task: verify and move the selected copies to the Trash, keeping their names and tags."""
    from .pipeline import _drop_crops  # local: pipeline imports this module's callers

    total = sum(1 for p in plan for m in p["members"] if m["action"] == "trash")
    job._set(task_total=total)
    with ThreadPoolExecutor(max_workers=4, thread_name_prefix="pixsift-clean") as pool:
        for outcomes in pool.map(_verify_and_trash, plan):
            if job.cancelled:
                break
            for o in outcomes:
                if not o.ok:
                    job._bump(task_skipped=1)
                    job.note(f"{o.candidate['path']}: {o.reason}")
                    continue
                if o.keeper is not None:
                    move_metadata(db, o.candidate["id"], o.keeper["id"])
                _drop_crops(db, thumbs_dir, o.candidate["id"])
                db.execute("DELETE FROM faces WHERE image_id=?", (o.candidate["id"],))
                db.execute("UPDATE images SET missing=1, trashed_at=datetime('now') WHERE id=?", (o.candidate["id"],))
                job._bump(task_done=1, freed_bytes=o.candidate["size"])
            if outcomes:
                job._set(current_file=outcomes[-1].candidate["path"])


def move_metadata(db: Database, src: int, dst: int) -> None:
    """Before a copy goes to the Trash, keep what the user attached to it on the copy that stays."""
    with db.conn() as c:
        c.execute("INSERT OR IGNORE INTO tags(image_id, tag) SELECT ?, tag FROM tags WHERE image_id=?", (dst, src))
        c.execute(
            "UPDATE images SET category=(SELECT category FROM images WHERE id=?), category_locked=1 "
            "WHERE id=? AND category_locked=0 AND (SELECT category_locked FROM images WHERE id=?)=1", (src, dst, src))
        c.execute("UPDATE images SET edited_from=? WHERE edited_from=?", (dst, src))
        # Names: same picture, so faces line up box for box.
        for f in c.execute("SELECT id, x, y, person_id, assigned_by FROM faces WHERE image_id=? AND person_id IS NOT NULL",
                           (src,)).fetchall():
            match = c.execute(
                "SELECT id FROM faces WHERE image_id=? AND person_id IS NULL AND ABS(x-?)<0.02 AND ABS(y-?)<0.02",
                (dst, f["x"], f["y"])).fetchone()
            if match:
                c.execute("UPDATE faces SET person_id=?, assigned_by=? WHERE id=?",
                          (f["person_id"], f["assigned_by"], match["id"]))
                c.execute("UPDATE persons SET cover_face_id=? WHERE cover_face_id=?", (match["id"], f["id"]))
        c.execute("UPDATE persons SET cover_face_id=NULL WHERE cover_face_id IN (SELECT id FROM faces WHERE image_id=?)",
                  (src,))


# ---- similar photos -----------------------------------------------------------------------------------

def dhash(thumb_path) -> int:
    """64-bit difference hash of a thumbnail: survives resizing, re-compression and small edits."""
    with Image.open(thumb_path) as im:
        px = np.asarray(im.convert("L").resize((9, 8), Image.BILINEAR), dtype=np.int16)
    bits = (px[:, 1:] > px[:, :-1]).ravel()
    v = int("".join("1" if b else "0" for b in bits), 2)
    return v - (1 << 64) if v >= 1 << 63 else v  # stored as SQLite's signed 64-bit integer


def _hamming(a: int, b: int) -> int:
    return ((a ^ b) & ((1 << 64) - 1)).bit_count()


def find_similar(job, db: Database, thumbs_dir) -> None:
    """Background task: group pictures that look nearly the same but aren't identical files (resized or
    edited versions, burst shots). Results go to similar_groups for review; nothing is selected or removed."""
    rows = db.query(
        "SELECT MIN(id) AS id, quick_hash FROM images WHERE missing=0 AND clip_embedding IS NOT NULL "
        "AND thumb IS NOT NULL GROUP BY quick_hash")  # one representative per exact-duplicate set
    ids = [r["id"] for r in rows]
    db.execute("DELETE FROM similar_groups")
    job._set(task_total=len(ids))
    if len(ids) < 2:
        return
    emb = np.empty((len(ids), 512), np.float32)
    for s in range(0, len(ids), 2000):
        part = ids[s:s + 2000]
        got = {r["id"]: r["clip_embedding"] for r in db.query(
            f"SELECT id, clip_embedding FROM images WHERE id IN ({','.join('?' * len(part))})", part)}
        for j, i in enumerate(part):
            emb[s + j] = np.frombuffer(got[i], np.float16)
    emb /= np.maximum(np.linalg.norm(emb, axis=1, keepdims=True), 1e-12)
    pairs = []
    for s in range(0, len(ids), 1024):
        if job.cancelled:
            return
        block = emb[s:s + 1024] @ emb.T
        r, c = np.nonzero(block >= SIMILAR_MIN_SIM)
        keep = c > r + s
        pairs += list(zip((r[keep] + s).tolist(), c[keep].tolist()))
        job._set(task_done=min(len(ids), s + 1024))
    # Confirm candidates with the thumbnails' perceptual hash.
    involved = sorted({i for p in pairs for i in p})
    hashes = _dhashes(db, thumbs_dir, [ids[i] for i in involved])
    confirmed = [(a, b) for a, b in pairs
                 if ids[a] in hashes and ids[b] in hashes and _hamming(hashes[ids[a]], hashes[ids[b]]) <= SIMILAR_MAX_DHASH]
    if not confirmed:
        return
    from .faces import _components
    a, b = np.array(confirmed).T
    labels = _components(len(ids), a, b)
    sizes = np.bincount(labels)
    with db.conn() as c:
        c.executemany("INSERT INTO similar_groups(image_id, grp) VALUES (?, ?)",
                      ((ids[i], int(labels[i])) for i in range(len(ids)) if sizes[labels[i]] > 1))


def _dhashes(db: Database, thumbs_dir, image_ids: list[int]) -> dict[int, int]:
    out = {}
    for s in range(0, len(image_ids), 500):
        part = image_ids[s:s + 500]
        for r in db.query(f"SELECT id, thumb, dhash FROM images WHERE id IN ({','.join('?' * len(part))})", part):
            if r["dhash"] is None:
                try:
                    r["dhash"] = dhash(thumbs_dir / r["thumb"])
                except OSError:
                    continue
                db.execute("UPDATE images SET dhash=? WHERE id=?", (r["dhash"], r["id"]))
            out[r["id"]] = r["dhash"]
    return out


def list_similar(db: Database, offset: int, limit: int) -> list[dict]:
    groups = db.query(
        "SELECT g.grp, COUNT(*) AS n FROM similar_groups g JOIN images i ON i.id=g.image_id AND i.missing=0 "
        "GROUP BY g.grp HAVING n > 1 ORDER BY n DESC, g.grp LIMIT ? OFFSET ?", (limit, offset))
    out = []
    for g in groups:
        members = db.query(_MEMBER_SQL + "JOIN similar_groups g ON g.image_id=i.id WHERE g.grp=? AND i.missing=0 "
                           "ORDER BY i.taken_at, i.id", (g["grp"],))
        out.append({"group": g["grp"], "members": members})
    return out


def trash_selected(job, db: Database, thumbs_dir, ids: list[int]) -> None:
    """Background task: move user-picked similar photos to the Trash (never a whole group)."""
    from .pipeline import _drop_crops

    job._set(task_total=len(ids))
    for row in db.query(f"SELECT id, path, size FROM images WHERE missing=0 AND id IN ({','.join('?' * len(ids))})", ids):
        if job.cancelled:
            return
        try:
            trash(row["path"])
        except OSError as exc:
            job._bump(task_skipped=1)
            job.note(f"{row['path']}: {type(exc).__name__}: {exc}")
            continue
        _drop_crops(db, thumbs_dir, row["id"])
        db.execute("DELETE FROM faces WHERE image_id=?", (row["id"],))
        db.execute("UPDATE images SET missing=1, trashed_at=datetime('now') WHERE id=?", (row["id"],))
        job._bump(task_done=1, freed_bytes=row["size"])
