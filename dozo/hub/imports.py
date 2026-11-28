"""Persist workspace-owned Hub requests, immutable snapshots and verification manifests."""

from collections import OrderedDict
from contextlib import contextmanager
import hashlib
import json
import math
import os
from pathlib import Path
import secrets
import shutil
import sqlite3
import stat
import threading
import time

from dozo.core.paths import CONFIG_DIR
from dozo.scenes.assets import relative
from . import provider


SCHEMA_LOCK = threading.Lock()
SCHEMA = """
CREATE TABLE IF NOT EXISTS imports(
 id TEXT PRIMARY KEY, workspace TEXT NOT NULL, owner TEXT NOT NULL, kind TEXT NOT NULL,
 repository TEXT NOT NULL, revision TEXT NOT NULL, selection TEXT NOT NULL,
 state TEXT NOT NULL, created REAL NOT NULL, updated REAL NOT NULL,
 commit_sha TEXT, total_bytes INTEGER NOT NULL DEFAULT 0, downloaded_bytes INTEGER NOT NULL DEFAULT 0,
 file_count INTEGER NOT NULL DEFAULT 0, error TEXT, cache TEXT, manifest TEXT);
CREATE INDEX IF NOT EXISTS workspace_imports ON imports(workspace,created);
CREATE INDEX IF NOT EXISTS snapshot_refs ON imports(workspace,cache);
CREATE TABLE IF NOT EXISTS snapshot_files(
 workspace TEXT NOT NULL, cache TEXT NOT NULL, path TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL,
 PRIMARY KEY(workspace,cache,path)) WITHOUT ROWID;
"""
PUBLIC = (
    "id",
    "owner",
    "kind",
    "repository",
    "revision",
    "state",
    "created",
    "updated",
    "total_bytes",
    "downloaded_bytes",
    "file_count",
    "error",
)

VIEW_COLUMNS = ", ".join((*PUBLIC, "workspace", "commit_sha", "cache"))


def validator(workspace, representation):
    data = json.dumps([workspace, representation], separators=(",", ":")).encode()
    return 'W/"' + hashlib.sha256(data).hexdigest() + '"'


CORRUPT = "Snapshot bytes differ from the verified import. Re-import its pinned revision to repair it."
_checked_files = OrderedDict()
_checked_lock = threading.Lock()


def _stamp(info):
    # ctime changes even when a restore preserves the old modification time.
    return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def snapshot_identity(folder):
    try:
        info = folder.lstat()
        return info.st_dev, info.st_ino
    except FileNotFoundError:
        return None


def verified_file(folder, item):
    """Verify the same descriptor that range reads will use. Keep only stat fingerprints in memory."""
    path = folder / relative(item["path"])
    if path.resolve() != path:
        raise ValueError(CORRUPT)
    stream = path.open("rb")
    try:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size != item["size"]:
            raise ValueError(CORRUPT)
        stamp = _stamp(info)
        key = (stamp, item["sha256"])
        with _checked_lock:
            if key in _checked_files:
                _checked_files.move_to_end(key)
                return stream
        digest = hashlib.sha256()
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
        if digest.hexdigest() != item["sha256"] or _stamp(os.fstat(stream.fileno())) != stamp:
            raise ValueError(CORRUPT)
        stream.seek(0)
        with _checked_lock:
            _checked_files[key] = True
            if len(_checked_files) > 2048:
                _checked_files.popitem(last=False)
        return stream
    except BaseException:
        stream.close()
        raise


class ImportConflict(ValueError):
    pass


def has_imports(root, workspace):
    db_path = Path(root) / "var/dozo/hub/imports.sqlite3"
    if not db_path.exists():
        return False
    db = sqlite3.connect(db_path.resolve().as_uri() + "?mode=ro", uri=True, timeout=10)
    try:
        if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='imports'").fetchone():
            return False
        return bool(db.execute("SELECT 1 FROM imports WHERE workspace=? LIMIT 1", (workspace,)).fetchone())
    finally:
        db.close()


class Imports:
    def __init__(self, root, limits=None):
        self.root = Path(root).resolve()
        self.base = self.root / "var/dozo/hub"
        self.base.mkdir(parents=True, exist_ok=True, mode=0o700)
        site_profile = self.root / "configs/project/hub.json"
        self.limits = limits or json.loads(
            (site_profile if site_profile.is_file() else CONFIG_DIR / "project/hub.json").read_text()
        )
        with self.db() as db:
            if db.execute("PRAGMA user_version").fetchone()[0] < 1:
                with SCHEMA_LOCK:
                    db.execute("PRAGMA journal_mode=WAL")
                    db.executescript("BEGIN IMMEDIATE;" + SCHEMA)
                    # Older catalogs stored a complete manifest on every reference to the same snapshot.
                    for (
                        row
                    ) in db.execute("""SELECT workspace,cache,manifest FROM imports WHERE manifest IS NOT NULL
                                             GROUP BY workspace,cache"""):
                        self.index_files(db, row["workspace"], row["cache"], json.loads(row["manifest"]))
                    db.execute("UPDATE imports SET manifest=NULL WHERE manifest IS NOT NULL")
                    db.execute("PRAGMA user_version=1")

    @contextmanager
    def db(self, write=False):
        db = sqlite3.connect(self.base / "imports.sqlite3", timeout=10)
        db.row_factory = sqlite3.Row
        try:
            if write:
                db.execute("BEGIN IMMEDIATE")
            yield db
            db.commit()
        finally:
            db.close()

    def view(self, row):
        result = {key: row[key] for key in PUBLIC}
        result["commit"] = row["commit_sha"]
        result["local_path"] = (
            str(self.base / "snapshots" / row["workspace"] / row["cache"]) if row["cache"] else None
        )
        return result

    @staticmethod
    def row(db, workspace, identity):
        item = db.execute(
            f"SELECT {VIEW_COLUMNS} FROM imports WHERE workspace=? AND id=?", (workspace, identity)
        ).fetchone()
        if item is None:
            raise KeyError("Import unavailable in this workspace.")
        return item

    def list(self, workspace):
        with self.db() as db:
            return [
                self.view(row)
                for row in db.execute(
                    f"SELECT {VIEW_COLUMNS} FROM imports WHERE workspace=? ORDER BY created DESC",
                    (workspace,),
                )
            ]

    @staticmethod
    def index_files(db, workspace, cache, entries):
        db.executemany(
            "INSERT INTO snapshot_files VALUES(?,?,?,?,?)",
            ((workspace, cache, item["path"], item["size"], item["sha256"]) for item in entries),
        )

    def detail_page(self, workspace, identity, *, limit=None, offset=0, search="", previous=None):
        with self.db() as db:
            db.execute("BEGIN")
            row = self.row(db, workspace, identity)
            item = self.view(row)
            tag = validator(workspace, [item, limit, offset, search])
            if tag == previous:
                return tag, None
            params = (workspace, row["cache"])
            where = "workspace=? AND cache=?"
            count = item["file_count"] if item["state"] == "ready" else 0
            if search:
                where += " AND instr(lower(path), lower(?))>0"
                params += (search,)
                count = db.execute(f"SELECT count(*) FROM snapshot_files WHERE {where}", params).fetchone()[0]
            files = db.execute(
                f"SELECT path,size,sha256 FROM snapshot_files WHERE {where} ORDER BY path LIMIT ? OFFSET ?",
                (*params, -1 if limit is None else limit, offset),
            )
            return tag, {"import": item, "files": [dict(file) for file in files], "matched_files": count}

    def detail(self, workspace, identity):
        return self.detail_page(workspace, identity)[1]

    def mark_damaged(self, workspace, key, observed):
        with self.db(True) as db:
            # Publication swaps the snapshot directory under this same write lock. A late
            # read failure from an old inode must not invalidate an already verified repair.
            if snapshot_identity(self.base / "snapshots" / workspace / key) != observed:
                return
            db.execute("UPDATE imports SET state='failed', error=?, updated=? "
                       "WHERE workspace=? AND cache=? AND state='ready'", (CORRUPT, time.time(), workspace, key))

    def intact(self, workspace, key, count):
        with self.db() as db:
            entries = list(db.execute("SELECT path,size,sha256 FROM snapshot_files WHERE workspace=? AND cache=?",
                                      (workspace, key)))
        folder = self.base / "snapshots" / workspace / key
        observed = snapshot_identity(folder)
        try:
            if not entries or len(entries) != count:
                raise ValueError(CORRUPT)
            for entry in entries:
                verified_file(folder, entry).close()
        except (ValueError, FileNotFoundError, NotADirectoryError):
            self.mark_damaged(workspace, key, observed)
            return False
        return True

    def submit(self, workspace, owner, body):
        kind, repo, revision, files = provider.selection(body, self.limits)
        selected = json.dumps(files)
        verified_id = None
        if provider.COMMIT.fullmatch(revision):
            with self.db() as db:
                cached = db.execute("SELECT id,cache,file_count FROM imports WHERE workspace=? AND kind=? "
                                    "AND repository=? AND selection=? AND commit_sha=? AND state='ready' LIMIT 1",
                                    (workspace, kind, repo, selected, revision)).fetchone()
            if cached and self.intact(workspace, cached["cache"], cached["file_count"]):
                verified_id = cached["id"]
        with self.db(True) as db:
            # Mutable branches are resolved anew after each completed import.
            match = db.execute(
                f"""SELECT {VIEW_COLUMNS} FROM imports WHERE workspace=? AND kind=? AND repository=?
                AND selection=? AND ((revision=? AND state IN ('queued','downloading'))
                OR (id=? AND state='ready')) ORDER BY created DESC LIMIT 1""",
                (workspace, kind, repo, selected, revision, verified_id),
            ).fetchone()
            if match:
                return self.view(match)
            count = db.execute("SELECT count(*) FROM imports WHERE workspace=?", (workspace,)).fetchone()[0]
            if count >= self.limits["max_workspace_records"]:
                raise ImportConflict("Remove old imports before submitting another.")
            pending = db.execute(
                "SELECT count(*) FROM imports WHERE state IN ('queued','downloading')"
            ).fetchone()[0]
            if pending >= self.limits["max_total_queued"]:
                raise ImportConflict("The Hub import queue is full. Try again after a download completes.")
            identity = "hub-" + secrets.token_hex(16)
            now = time.time()
            db.execute(
                """INSERT INTO imports (id,workspace,owner,kind,repository,revision,selection,state,created,updated)
                VALUES(?,?,?,?,?,?,?,'queued',?,?)""",
                (identity, workspace, owner, kind, repo, revision, selected, now, now),
            )
            return self.view(self.row(db, workspace, identity))

    def cancel(self, workspace, identity):
        with self.db(True) as db:
            item = self.row(db, workspace, identity)
            if item["state"] not in ("queued", "downloading", "cancelled"):
                raise ImportConflict("Only an active Hub transfer can be cancelled.")
            db.execute("UPDATE imports SET state='cancelled',updated=? WHERE id=?", (time.time(), identity))
            return self.view(self.row(db, workspace, identity))

    def delete(self, workspace, identity):
        with self.db(True) as db:
            row = self.row(db, workspace, identity)
            if row["state"] in ("queued", "downloading"):
                raise ImportConflict("Cancel this transfer before deleting it.")
            db.execute("DELETE FROM imports WHERE id=?", (identity,))
        if row["cache"]:
            self.drop_unused(workspace, row["cache"])

    def drop_unused(self, workspace, key):
        # Serialize the namespace change with final publication. Readers already hold open descriptors.
        trash = self.base / ("removed-" + secrets.token_hex(12))
        with self.db(True) as db:
            if db.execute("SELECT 1 FROM imports WHERE workspace=? AND cache=?", (workspace, key)).fetchone():
                return
            db.execute("DELETE FROM snapshot_files WHERE workspace=? AND cache=?", (workspace, key))
            path = self.base / "snapshots" / workspace / key
            if path.is_dir():
                os.rename(path, trash)
        if trash.exists():
            # A service restart can collect the same detached directory; retry leftovers on startup.
            shutil.rmtree(trash, ignore_errors=True)

    def open_file(self, workspace, identity, name):
        name = relative(name)
        with self.db() as db:
            row = self.row(db, workspace, identity)
            if row["state"] != "ready":
                raise ImportConflict("The import is not ready.")
            entry = db.execute(
                "SELECT path,size,sha256 FROM snapshot_files WHERE workspace=? AND cache=? AND path=?",
                (workspace, row["cache"], name),
            ).fetchone()
            if entry is None:
                raise KeyError("File unavailable in this import.")
            folder = self.base / "snapshots" / workspace / row["cache"]
        observed = snapshot_identity(folder)
        try:
            stream = verified_file(folder, entry)
        except (ValueError, FileNotFoundError, NotADirectoryError):
            self.mark_damaged(workspace, row["cache"], observed)
            raise ValueError(CORRUPT) from None
        return stream, dict(entry), self.view(row)


def read_import_json(root, workspace, import_id, relative_path, max_bytes):
    """Read an inert JSON artifact and verify its bytes before handing data to an adapter."""
    if not isinstance(relative_path, str) or not relative_path.lower().endswith(".json"):
        raise ValueError("Choose a JSON file in the verified Hub snapshot.")
    stream, entry, row = Imports(root).open_file(workspace, import_id, relative_path)
    with stream:
        if entry["size"] > max_bytes:
            raise ValueError("Selected JSON exceeds the adapter's size limit.")
        raw = stream.read(max_bytes + 1)
    if len(raw) != entry["size"] or hashlib.sha256(raw).hexdigest() != entry["sha256"]:
        raise ValueError("Selected JSON does not match its verified import.")
    provenance = {k: row[k] for k in ("kind", "repository", "commit")}

    def unique(pairs):
        values = {}
        for key, value in pairs:
            if key in values:
                raise ValueError("Duplicate JSON field in the imported artifact.")
            values[key] = value
        return values

    def finite(value):
        number = float(value)
        if not math.isfinite(number):
            raise ValueError("Imported JSON numbers must be finite.")
        return number

    document = json.loads(raw, object_pairs_hook=unique, parse_constant=finite, parse_float=finite)
    return document, {**provenance, "import_id": import_id, "path": relative_path, "sha256": entry["sha256"]}
