"""Persist workspace-owned Hub requests, immutable snapshots and verification manifests."""

from collections import OrderedDict
from contextlib import contextmanager
from dataclasses import dataclass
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


@dataclass(frozen=True)
class Submission:
    workspace: str
    kind: str
    repository: str
    revision: str
    selection: str
    cached: sqlite3.Row | None = None
    observed: tuple[int, int] | None = None
    verified: bool = False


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

    def _verify_snapshot(self, workspace, key, count):
        with self.db() as db:
            entries = list(db.execute("SELECT path,size,sha256 FROM snapshot_files WHERE workspace=? AND cache=?",
                                      (workspace, key)))
        folder = self.base / "snapshots" / workspace / key
        try:
            if not entries or len(entries) != count:
                raise ValueError(CORRUPT)
            for entry in entries:
                verified_file(folder, entry).close()
        except (ValueError, FileNotFoundError, NotADirectoryError):
            return False
        return True

    def intact(self, workspace, key, count):
        folder = self.base / "snapshots" / workspace / key
        observed = snapshot_identity(folder)
        if not self._verify_snapshot(workspace, key, count):
            self.mark_damaged(workspace, key, observed)
            return False
        return observed is not None and snapshot_identity(folder) == observed

    def prepare_submission(self, workspace, body):
        """Check potentially large immutable snapshots without holding any authority or storage lock."""
        kind, repo, revision, files = provider.selection(body, self.limits)
        selected = json.dumps(files)
        if provider.COMMIT.fullmatch(revision):
            with self.db() as db:
                cached = db.execute("SELECT id,cache,file_count,updated FROM imports WHERE workspace=? AND kind=? "
                                    "AND repository=? AND selection=? AND commit_sha=? AND state='ready' LIMIT 1",
                                    (workspace, kind, repo, selected, revision)).fetchone()
            if cached:
                observed = snapshot_identity(self.base / "snapshots" / workspace / cached["cache"])
                verified = self._verify_snapshot(workspace, cached["cache"], cached["file_count"])
                return Submission(workspace, kind, repo, revision, selected, cached, observed, verified)
        return Submission(workspace, kind, repo, revision, selected)

    def submit(self, workspace, owner, body):
        return self.commit_submission(owner, self.prepare_submission(workspace, body))

    def commit_submission(self, owner, request):
        workspace, kind, repo = request.workspace, request.kind, request.repository
        revision, selected, cached = request.revision, request.selection, request.cached
        verified_id = None
        if cached and not request.verified:
            self.mark_damaged(workspace, cached["cache"], request.observed)
        with self.db(True) as db:
            if cached and request.verified:
                current = db.execute(
                    "SELECT id,cache,file_count,updated FROM imports WHERE workspace=? AND id=? AND kind=? "
                    "AND repository=? AND selection=? AND commit_sha=? AND state='ready'",
                    (workspace, cached["id"], kind, repo, selected, revision),
                ).fetchone()
                folder = self.base / "snapshots" / workspace / cached["cache"]
                if current != cached or request.observed is None or snapshot_identity(folder) != request.observed:
                    raise ImportConflict("The cached import changed during verification. Retry the request.")
                verified_id = cached["id"]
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

    def dataset_folder(self, workspace, identity, inside=""):
        """Select a dataset folder and check the exact inventory used to seal its training binding."""
        detail = self.detail(workspace, identity)
        row = detail["import"]
        if row["kind"] != "dataset" or row["state"] != "ready" or not row["local_path"]:
            raise ValueError("Choose a completed Hugging Face dataset import.")
        if not isinstance(inside, str) or len(inside) > 512 or inside.startswith("/") or "\\" in inside:
            raise ValueError("Give the dataset folder as a path inside the import, such as lerobot/libero.")
        base = Path(row["local_path"])
        folder = base / inside
        if folder.resolve() != folder or not folder.is_dir():
            raise ValueError("That folder is not in the imported snapshot.")
        prefix = "" if folder == base else folder.relative_to(base).as_posix() + "/"
        expected = {item["path"].removeprefix(prefix): (item["size"], item["sha256"])
                    for item in detail["files"] if item["path"].startswith(prefix)}
        observed = snapshot_identity(base)

        def verify_files(files):
            if (len(detail["files"]) != row["file_count"] or
                    {name: (size, sha) for name, size, sha in files} != expected):
                self.mark_damaged(workspace, base.name, observed)
                raise ValueError(CORRUPT)

        @contextmanager
        def publication():
            # Serialize the final binding link with deletion and snapshot replacement.
            with self.db(True) as db:
                ready = db.execute(
                    "SELECT 1 FROM imports WHERE workspace=? AND id=? AND kind='dataset' AND state='ready' AND cache=?",
                    (workspace, identity, base.name),
                ).fetchone()
                if not ready or observed is None or snapshot_identity(base) != observed:
                    raise ImportConflict("The dataset import changed during registration. Select a ready import and retry.")
                yield

        return folder, verify_files, publication()

    def registration(self, workspace, key):
        """A foundation dataset registered from this snapshot, if any. Deleting the snapshot would break it."""
        snapshot = str(self.base / "snapshots" / workspace / key)
        for path in sorted((self.root / "var/dozo/foundation/bindings" / workspace).glob("*/*/*.json")):
            try:
                target = json.loads(path.read_bytes())["path"]
            except (OSError, ValueError, KeyError, TypeError):
                continue
            if isinstance(target, str) and (target == snapshot or target.startswith(snapshot + os.sep)):
                return path.stem
        return None

    def delete(self, workspace, identity):
        with self.db(True) as db:
            row = self.row(db, workspace, identity)
            if row["state"] in ("queued", "downloading"):
                raise ImportConflict("Cancel this transfer before deleting it.")
            shared = row["cache"] and db.execute("SELECT 1 FROM imports WHERE workspace=? AND cache=? AND id<>? LIMIT 1",
                                                 (workspace, row["cache"], identity)).fetchone()
            binding = row["cache"] and not shared and self.registration(workspace, row["cache"])
            if binding:
                raise ImportConflict(f"Dataset {binding} is registered for training from this import. Keep the import while it is registered.")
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

    def require_current_file(self, workspace, row, entry, stream):
        """Reject a deleted or replaced snapshot before starting an authenticated download."""
        with self.db() as db:
            current = self.view(self.row(db, workspace, row["id"]))
        opened = os.fstat(stream.fileno())
        path = Path(row["local_path"]) / entry["path"]
        if current != row or snapshot_identity(path) != (opened.st_dev, opened.st_ino):
            raise ImportConflict("The import changed during verification. Retry the download.")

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
