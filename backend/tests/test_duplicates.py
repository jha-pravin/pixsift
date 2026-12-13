"""Duplicate clean-up: keeper choice, byte-for-byte verification, other-drive safety, names/tags carried over,
similar photos (review only)."""

import os
import shutil
from pathlib import Path

import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image, ImageEnhance

from pixsift import duplicates as dup
from pixsift import faces as F
from pixsift.api import create_app
from pixsift.config import Settings
from pixsift.models import ModelStore

UI = {"X-PixSift": "1"}
MODELS = Path(os.environ.get("PIXSIFT_MODELS_DIR") or Path(__file__).parents[2] / ".demo-data" / "models")


def photo(path: Path, seed: int, size=(600, 400)) -> Path:
    rng = np.random.default_rng(seed)
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(rng.integers(0, 255, (size[1], size[0], 3), dtype=np.uint8)).save(path, quality=90)
    return path


@pytest.fixture
def env(tmp_path, monkeypatch):
    lib, trash_dir = tmp_path / "lib", tmp_path / "Trash"
    trash_dir.mkdir()
    monkeypatch.setattr(dup, "trash", lambda p: shutil.move(p, trash_dir / f"{len(os.listdir(trash_dir))}_{Path(p).name}"))
    a = photo(lib / "Pictures" / "a.jpg", 1)
    (lib / "Old Backup").mkdir()
    shutil.copy(a, lib / "Old Backup" / "a.jpg")
    b = photo(lib / "Pictures" / "b.jpg", 2)
    shutil.copy(b, lib / "Pictures" / "b copy.jpg")
    # Same size and same first/last MiB as x1.jpg, different in the middle: the quick hash can't tell them apart.
    data = bytearray(os.urandom(3 * 1024 * 1024))
    (lib / "Pictures" / "x1.jpg").write_bytes(bytes(data))
    data[len(data) // 2] ^= 0xFF
    (lib / "Pictures" / "x2.jpg").write_bytes(bytes(data))
    drive = tmp_path / "Volumes" / "Backup"
    drive.mkdir(parents=True)
    shutil.copy(a, drive / "a.jpg")
    app = create_app(Settings(data_dir=tmp_path / "data", min_file_bytes=100, token="t"))
    app.state.pipeline.models.ensure = lambda cancel=None: None
    app.state.pipeline._analyze_pending = lambda *a: None
    with TestClient(app, cookies={"pixsift_token": "t"}) as c:
        c.post("/api/scan", json={"roots": [str(lib)], "analyze": False}, headers=UI).raise_for_status()
        app.state.pipeline.join(30)
        db = app.state.db
        vid = db.execute("INSERT INTO volumes(uid, label, mount, mounted, status) VALUES ('mac:B', 'Backup', ?, 1, 'tracked')",
                         (str(drive),)).lastrowid
        c.post("/api/scan", json={"roots": [str(drive)], "analyze": False}, headers=UI).raise_for_status()
        app.state.pipeline.join(30)
        db.execute("UPDATE images SET volume_id=? WHERE path LIKE ?", (vid, f"{drive}%"))
        c.lib, c.drive, c.trash = lib, drive, trash_dir
        yield c, app


def ids(app) -> dict[str, int]:
    return {Path(r["path"]).relative_to(Path(r["path"]).parents[1]).as_posix(): r["id"]
            for r in app.state.db.query("SELECT id, path FROM images WHERE missing=0")}


def test_plan_keeps_the_original_and_spares_other_drives(env):
    c, app = env
    sets = {s["keeper_id"]: s for s in c.get("/api/duplicates").json()}
    by = ids(app)
    a = sets[by["Pictures/a.jpg"]]
    actions = {Path(m["path"]).parent.name + "/" + m["filename"]: m["action"] for m in a["members"]}
    assert actions == {"Pictures/a.jpg": "keep", "Old Backup/a.jpg": "trash", "Backup/a.jpg": "other_drive"}
    b = {m["filename"]: m["action"] for m in sets[by["Pictures/b.jpg"]]["members"]}
    assert b == {"b.jpg": "keep", "b copy.jpg": "trash"}
    s = c.get("/api/duplicates/summary").json()
    assert (s["sets"], s["other_drive"]) == (3, 1)


def test_keep_folder_rule_changes_the_keeper(env):
    c, app = env
    sets = c.get("/api/duplicates", params={"keep_folder": str(c.lib / "Old Backup")}).json()
    kept = {m["path"] for s in sets for m in s["members"] if m["action"] == "keep"}
    assert str(c.lib / "Old Backup" / "a.jpg") in kept


def test_clean_up_verifies_bytes_moves_to_trash_and_keeps_names_and_tags(env):
    c, app = env
    db, by = app.state.db, ids(app)
    keeper, copy = by["Pictures/a.jpg"], by["Old Backup/a.jpg"]
    # The user named a face and tagged the copy, not the original.
    pid = F.get_or_create_person(db, "Asha")
    emb = F.to_blob(np.ones(128, np.float32) / np.sqrt(128))
    for img, person in ((keeper, None), (copy, pid)):
        db.execute("INSERT INTO faces(image_id, x, y, w, h, score, embedding, person_id, assigned_by) "
                   "VALUES (?, .3, .3, .2, .2, .9, ?, ?, ?)", (img, emb, person, "user" if person else None))
    db.execute("INSERT INTO tags(image_id, tag) VALUES (?, 'holiday')", (copy,))

    c.post("/api/duplicates/clean", json={}, headers=UI).raise_for_status()
    app.state.pipeline.join(30)
    job = c.get("/api/job").json()
    assert job["state"] == "done"
    trashed = sorted(p.name.split("_", 1)[1] for p in c.trash.iterdir())
    assert trashed == ["a.jpg", "b copy.jpg"]
    # x1/x2 share a quick hash but differ: the byte-for-byte check refuses to remove either.
    assert job["task_skipped"] == 1
    assert "not identical" in job["notes"][0]
    assert (c.lib / "Pictures" / "x1.jpg").exists() and (c.lib / "Pictures" / "x2.jpg").exists()
    assert (c.drive / "a.jpg").exists()  # other drive untouched
    kept = c.get(f"/api/images/{keeper}").json()
    assert [f["person_name"] for f in kept["faces"]] == ["Asha"] and kept["tags"] == ["holiday"]
    assert c.get(f"/api/persons/{pid}").json()["count"] == 1
    assert job["freed_bytes"] == os.path.getsize(c.lib / "Pictures" / "a.jpg") + os.path.getsize(c.lib / "Pictures" / "b.jpg")


def test_other_drive_copies_only_when_chosen(env):
    c, app = env
    drive_copy = ids(app)["Backup/a.jpg"]
    c.post("/api/duplicates/clean", json={"include_ids": [drive_copy], "skip_sets": []}, headers=UI).raise_for_status()
    app.state.pipeline.join(30)
    assert not (c.drive / "a.jpg").exists()


def test_skipping_a_set_and_keeping_a_copy(env):
    c, app = env
    by = ids(app)
    a_hash = c.get(f"/api/images/{by['Pictures/a.jpg']}").json()["quick_hash"]
    c.post("/api/duplicates/clean", json={"skip_sets": [a_hash], "keep_ids": [by["Pictures/b copy.jpg"]]},
           headers=UI)
    app.state.pipeline.join(30)
    assert (c.lib / "Old Backup" / "a.jpg").exists() and (c.lib / "Pictures" / "b copy.jpg").exists()


def test_cleaning_only_chosen_sets(env):
    c, app = env
    by = ids(app)
    b_hash = c.get(f"/api/images/{by['Pictures/b.jpg']}").json()["quick_hash"]
    assert c.post("/api/duplicates/preview", json={"only_sets": [b_hash]}).json()["selected"] == 1
    assert c.post("/api/duplicates/preview", json={"only_sets": []}).json()["selected"] == 0
    c.post("/api/duplicates/clean", json={"only_sets": [b_hash]}, headers=UI).raise_for_status()
    app.state.pipeline.join(30)
    assert not (c.lib / "Pictures" / "b copy.jpg").exists()
    assert (c.lib / "Old Backup" / "a.jpg").exists()  # other sets untouched


def test_filters_and_savings(env):
    c, app = env
    size = lambda p: os.path.getsize(c.lib / p)  # noqa: E731
    s = c.get("/api/duplicates/summary").json()
    # Keeping one of each: a.jpg twice extra (backup folder + other drive), b once, x once.
    assert s["total_extra_bytes"] == 2 * size("Pictures/a.jpg") + size("Pictures/b.jpg") + size("Pictures/x1.jpg")
    assert s["other_drive_bytes"] == size("Pictures/a.jpg")
    # Only sets with a copy in "Old Backup"
    s = c.get("/api/duplicates/summary", params={"folder": str(c.lib / "Old Backup")}).json()
    assert s["sets"] == 1
    # Only big files (the 3 MB x1/x2 pair)
    sets = c.get("/api/duplicates", params={"min_size": 2_000_000}).json()
    assert {m["filename"] for m in sets[0]["members"]} == {"x1.jpg", "x2.jpg"} and len(sets) == 1
    # Select all within a filter cleans only what matches.
    c.post("/api/duplicates/clean", json={"folder": str(c.lib / "Old Backup")}, headers=UI).raise_for_status()
    app.state.pipeline.join(30)
    assert not (c.lib / "Old Backup" / "a.jpg").exists() and (c.lib / "Pictures" / "b copy.jpg").exists()


def test_keep_none(env):
    c, app = env
    by = ids(app)
    b_hash = c.get(f"/api/images/{by['Pictures/b.jpg']}").json()["quick_hash"]
    p = c.post("/api/duplicates/preview", json={"only_sets": [b_hash], "remove_all_sets": [b_hash]}).json()
    assert (p["selected"], p["remove_all_sets"]) == (2, 1)
    c.post("/api/duplicates/clean", json={"only_sets": [b_hash], "remove_all_sets": [b_hash]}, headers=UI).raise_for_status()
    app.state.pipeline.join(30)
    assert not (c.lib / "Pictures" / "b.jpg").exists() and not (c.lib / "Pictures" / "b copy.jpg").exists()
    assert sorted(p.name.split("_", 1)[1] for p in c.trash.iterdir()) == ["b copy.jpg", "b.jpg"]
    # Bulk "keep none" over a filter, but other-drive and unreadable copies are still only removed when online.
    a_hash = c.get(f"/api/images/{by['Pictures/a.jpg']}").json()["quick_hash"]
    p = c.post("/api/duplicates/preview", json={"only_sets": [a_hash], "remove_all": True}).json()
    assert p["selected"] == 3  # Pictures, Old Backup and the (connected) drive copy


# ---- similar photos -------------------------------------------------------------------------------

@pytest.mark.skipif(not ModelStore(MODELS).status()["ready"], reason="ML models not downloaded")
def test_similar_photos_found_and_never_emptied(tmp_path, monkeypatch):
    monkeypatch.setenv("PIXSIFT_MODELS_DIR", str(MODELS))
    trash_dir = tmp_path / "Trash"
    trash_dir.mkdir()
    monkeypatch.setattr(dup, "trash", lambda p: shutil.move(p, trash_dir / Path(p).name))
    lib = tmp_path / "lib"
    lib.mkdir()
    fx = Path(__file__).parent / "fixtures"
    base = Image.open(fx / "astronaut.jpg").convert("RGB")
    base.save(lib / "astro.jpg", quality=92)
    base.resize((400, 400)).save(lib / "astro_small.jpg", quality=80)               # resized copy
    ImageEnhance.Brightness(base).enhance(1.08).save(lib / "astro_bright.jpg")      # lightly edited
    Image.open(fx / "cameraman.jpg").convert("RGB").save(lib / "cameraman.jpg")     # different picture
    app = create_app(Settings(data_dir=tmp_path / "data", min_file_bytes=100, token="t"))
    with TestClient(app, cookies={"pixsift_token": "t"}) as c:
        c.post("/api/scan", json={"roots": [str(lib)]}, headers=UI).raise_for_status()
        app.state.pipeline.join(120)
        c.post("/api/similar/find", headers=UI).raise_for_status()
        app.state.pipeline.join(60)
        groups = c.get("/api/similar").json()
        assert len(groups) == 1
        names = {m["filename"]: m["id"] for m in groups[0]["members"]}
        assert set(names) == {"astro.jpg", "astro_small.jpg", "astro_bright.jpg"}
        assert c.post("/api/similar/trash", json={"ids": list(names.values())}, headers=UI).status_code == 400
        # ...unless the user explicitly chose to keep none of the group (checked without moving files here).
        assert c.post("/api/similar/trash", json={"ids": [], "allow_whole_group": True}, headers=UI).status_code == 422
        c.post("/api/similar/trash", json={"ids": [names["astro_small.jpg"]]}, headers=UI).raise_for_status()
        app.state.pipeline.join(30)
        assert not (lib / "astro_small.jpg").exists() and (trash_dir / "astro_small.jpg").exists()
        assert {m["filename"] for m in c.get("/api/similar").json()[0]["members"]} == {"astro.jpg", "astro_bright.jpg"}
