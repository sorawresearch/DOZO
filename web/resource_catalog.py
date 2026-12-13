"""Ownership and reversible access management for native records and workspace files."""

from contextlib import closing, contextmanager
from functools import lru_cache
import fcntl
import json
from pathlib import Path
import re
import sqlite3
import threading
import time
import unicodedata
from urllib.parse import quote
import uuid

from dozo.core.paths import CONFIG_DIR


@lru_cache(maxsize=1)
def limits():
    data = json.loads((CONFIG_DIR / "project/resource-access.json").read_text())
    if (
        set(data)
        != {
            "inventory_page_size",
            "max_upload_bytes",
            "workspace_storage_bytes",
            "max_parallel_uploads",
            "workspace_file_limit",
        }
        or not all(type(value) is int and value > 0 for value in data.values())
        or data["max_upload_bytes"] > data["workspace_storage_bytes"]
    ):
        raise ValueError("Invalid workspace resource limits")
    return data


class ScopeDenied(PermissionError):
    """A requested object is unavailable to the current principal."""


class Conflict(ValueError):
    """The proposed action conflicts with the current resource state."""


def display_name(value):
    if not isinstance(value, str):
        raise ValueError("Enter a file name.")
    name = unicodedata.normalize("NFC", value).strip()
    if (
        not name
        or len(name.encode()) > 180
        or name in {".", ".."}
        or "/" in name
        or "\\" in name
        or any(unicodedata.category(c).startswith("C") for c in name)
    ):
        raise ValueError(
            "Choose a file name of at most 180 bytes without path separators or control characters."
        )
    return name


def native_published(root, category, key):
    try:
        if category in ("dataset", "training"):
            relative, table = (("datasets/catalog.sqlite3", "versions") if category == "dataset"
                               else ("training/queue.sqlite3", "jobs"))
            path = Path(root) / "var/dozo" / relative
            if path.is_file():
                with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)) as native:
                    return native.execute(f"SELECT 1 FROM {table} WHERE id=?", (key,)).fetchone() is not None
            return False
        if category == "scene" and re.fullmatch(r"scene-[0-9a-f]{64}", key):
            # SceneLibrary publishes the file head last. Reading the atomic index
            # directly avoids both the scene writer lock and legacy index creation.
            path = Path(root) / "var/dozo/scenes/files.json"
        elif category == "run" and re.fullmatch(r"web-[a-z-]+-[0-9a-f]{12}", key):
            # The launch pin and empty log can both precede the per-run report.
            path = Path(root) / "logs" / (key + ".json")
        elif category in ("vla", "scene-run") and re.fullmatch(r"(?:vla|scene-run)-[0-9a-f]{32}", key):
            base = "vla" if category == "vla" else "scenes"
            path = Path(root) / "var/dozo" / base / "runs" / key / "job.json"
        else:
            return False
        if path.is_file() and not path.is_symlink():
            item = json.loads(path.read_bytes())
            if category == "scene" and isinstance(item, dict):
                item = item.get(key)
            return isinstance(item, dict) and item.get("id") == key
    except (ValueError, FileNotFoundError):
        return False
    return False


def _workspace_records(root, workspace):
    """Check the stores whose records carry their own workspace instead of a catalog grant."""
    from dozo.robot_learning.evaluation import study_registry, study_runs
    from dozo.robot_learning.rsi import store as rsi

    if any((root / "var/dozo/foundation/bindings" / workspace).glob("*/*/*.json")):
        return True
    if study_registry.workspace_studies(root, workspace) or rsi.has_lines(root, workspace):
        return True
    for relative, tables in (
        ("arena/leaderboards.sqlite3", ("boards", "papers", "agent_submissions", "agent_artifacts", "import_jobs")),
        ("scenes/worlds/families.sqlite3", ("families", "physics_fits")),
        ("world-studies/registry.sqlite3", ("studies",)),
        ("settings/versions.sqlite3", ("versions",)),
    ):
        path = root / "var/dozo" / relative
        if not path.is_file():
            continue
        with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)) as db:
            existing = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            for table in tables:
                if table not in existing:
                    continue
                # Ignore finished preview history and training preferences.
                condition = {"import_jobs": " AND state IN ('queued','reading')",
                             "versions": " AND kind='simulation'"}.get(table, "")
                if db.execute(f"SELECT 1 FROM {table} WHERE workspace=?{condition} LIMIT 1", (workspace,)).fetchone():
                    return True
    return study_runs.has_records(root, workspace)


class ResourceCatalog:
    _schema_lock = threading.Lock()

    def __init__(self, root, authority=None):
        self.authority = authority
        self.root = Path(root)
        self.directory = self.root / "var/dozo/access"
        self.directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.file = self.directory / "resources.sqlite3"
        # Concurrent first requests can both miss the initialization cache. Serialize WAL setup.
        with self._schema_lock:
            self._initialize(self.file)

    @staticmethod
    @lru_cache(maxsize=32)
    def _initialize(path):
        with closing(sqlite3.connect(path, timeout=10)) as db, db:
            db.execute("PRAGMA journal_mode=WAL")
            db.execute("""CREATE TABLE IF NOT EXISTS resources(
                kind TEXT NOT NULL, id TEXT NOT NULL, workspace TEXT NOT NULL, owner TEXT NOT NULL,
                archived INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(kind,id))""")
            db.execute("""CREATE TABLE IF NOT EXISTS pending_resources(
                kind TEXT NOT NULL, id TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'preparing', PRIMARY KEY(kind,id))""")
            db.execute("CREATE INDEX IF NOT EXISTS resource_workspace ON resources(workspace,kind)")
            db.execute("CREATE INDEX IF NOT EXISTS pending_state ON pending_resources(state,kind,id)")
            db.execute("""CREATE TABLE IF NOT EXISTS files(
                id TEXT PRIMARY KEY, name TEXT NOT NULL, size INTEGER NOT NULL, content BLOB NOT NULL)""")
            db.execute("""CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY, at REAL NOT NULL, actor TEXT NOT NULL,
                        action TEXT NOT NULL, kind TEXT NOT NULL, object_id TEXT NOT NULL, workspace TEXT NOT NULL)""")
            db.execute("CREATE INDEX IF NOT EXISTS events_time ON events(at)")

    @contextmanager
    def db(self, write=False):
        with closing(sqlite3.connect(self.file, timeout=10)) as db:
            db.row_factory = sqlite3.Row
            with db:
                if write:
                    db.execute("BEGIN IMMEDIATE")
                yield db

    def has_resources(self, workspace):
        try:
            # Retirement holds the authority writer lock. Never wait on a publisher
            # that may need it. An in-flight reservation still protects its workspace.
            self.reconcile_publications(workspace=workspace)
            with self.db() as db:
                if db.execute("SELECT 1 FROM resources r WHERE workspace=? AND NOT EXISTS(SELECT 1 FROM pending_resources p "
                              "WHERE p.kind=r.kind AND p.id=r.id AND p.state='failed') LIMIT 1", (workspace,)).fetchone():
                    return True
            return _workspace_records(self.root, workspace)
        except (OSError, ValueError, sqlite3.Error) as exc:
            raise ValueError("Could not verify ownership of saved research records. Check the stores before retirement.") from exc

    @contextmanager
    def ownership_write(self, workspace, owner, actor, *, assignment=False):
        if self.authority is None:
            yield
            return
        try:
            with self.authority.ownership_write(workspace, owner, actor, assignment=assignment):
                yield
        except PermissionError as exc:
            raise ScopeDenied(str(exc)) from exc

    def _publication_lock(self, kind, identity):
        directory = self.directory / "publication-locks"
        directory.mkdir(exist_ok=True, mode=0o700)
        return (directory / (kind + "-" + identity + ".lock")).open("a")

    @contextmanager
    def publishing(self, kind, identity, workspace, user):
        with self._publication_lock(kind, identity) as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            self.record(kind, identity, workspace, user, preparing=True)
            try:
                yield
            finally:
                # Publish the grant before releasing the lock to a concurrent list reader.
                self._finish_publication(kind, identity)

    def reconcile_publications(self, kind=None, identity=None, workspace=None, *, wait=False):
        """A reservation denies reads until its native transaction or run record is visible."""
        with self.db() as db:
            pending = db.execute("SELECT p.kind,p.id FROM pending_resources p JOIN resources r USING(kind,id) "
                                 "WHERE p.state='preparing' AND (? IS NULL OR p.kind=?) AND (? IS NULL OR p.id=?) "
                                 "AND (? IS NULL OR r.workspace=?)", (kind, kind, identity, identity, workspace, workspace)).fetchall()
        for category, key in pending:
            with self._publication_lock(category, key) as lock:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX if wait else fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    continue
                self._finish_publication(category, key)

    def _finish_publication(self, category, key):
        exists = native_published(self.root, category, key)
        with self.db(True) as db:
            if exists:
                db.execute("DELETE FROM pending_resources WHERE kind=? AND id=?", (category, key))
            else:
                changed = db.execute("UPDATE pending_resources SET state='failed' WHERE kind=? AND id=? "
                                     "AND state='preparing'", (category, key)).rowcount
                if changed:
                    grant = db.execute("SELECT workspace FROM resources WHERE kind=? AND id=?", (category, key)).fetchone()
                    self.event(db, "system", "publication_failed", category, key, grant["workspace"])

    @staticmethod
    def _grant(row):
        result = dict(row)
        state = result.pop("publication_state")
        if state:
            result.update(archived=1, publication=state)
        return result

    def entries(self, workspace=None, kind=None):
        self.reconcile_publications(kind, workspace=workspace)
        clauses, bindings = [], []
        for key, value in (("workspace", workspace), ("kind", kind)):
            if value is not None:
                clauses.append(key + "=?")
                bindings.append(value)
        suffix = (" WHERE " + " AND ".join(clauses)) if clauses else ""
        with self.db() as db:
            return {
                (r["kind"], r["id"]): self._grant(r)
                for r in db.execute("SELECT *, (SELECT state FROM pending_resources p WHERE p.kind=resources.kind "
                                    "AND p.id=resources.id) AS publication_state FROM resources" + suffix, bindings)
            }

    def job_grants(self, keys):
        """Resolve just the native jobs in this snapshot, including archive/publication state."""
        if not keys:
            return {}
        self.reconcile_publications()
        with self.db() as db:
            rows = db.execute("SELECT r.*,p.state AS publication_state FROM json_each(?) k "
                              "JOIN resources r ON r.kind=json_extract(k.value,'$[0]') "
                              "AND r.id=json_extract(k.value,'$[1]') LEFT JOIN pending_resources p USING(kind,id)",
                              (json.dumps(sorted(keys)),))
            return {(r["kind"], r["id"]): self._grant(r) for r in rows}

    def entry(self, kind, identity):
        self.reconcile_publications(kind, identity)
        with self.db() as db:
            row = db.execute("SELECT *, (SELECT state FROM pending_resources p WHERE p.kind=resources.kind "
                             "AND p.id=resources.id) AS publication_state FROM resources WHERE kind=? AND id=?",
                             (kind, identity)).fetchone()
            return self._grant(row) if row else None

    def record(self, kind, identity, workspace, user, *, preparing=False):
        with self.ownership_write(workspace, user, user), self.db(True) as db:
            db.execute(
                "INSERT OR IGNORE INTO resources(kind,id,workspace,owner) VALUES(?,?,?,?)",
                (kind, identity, workspace, user),
            )
            row = db.execute(
                "SELECT workspace,archived FROM resources WHERE kind=? AND id=?", (kind, identity)
            ).fetchone()
            if preparing:
                db.execute("INSERT OR REPLACE INTO pending_resources(kind,id) VALUES(?,?)", (kind, identity))
            if row["workspace"] != workspace or row["archived"]:
                raise ScopeDenied("Resource unavailable in the selected workspace.")

    @staticmethod
    def check_capacity(db, workspace, size):
        count, used = db.execute(
            """SELECT count(*),COALESCE(sum(f.size),0) FROM files f JOIN resources r
                                ON r.kind='file' AND r.id=f.id WHERE r.workspace=?""",
            (workspace,),
        ).fetchone()
        if count >= limits()["workspace_file_limit"] or used + size > limits()["workspace_storage_bytes"]:
            raise Conflict("Workspace file quota reached.")

    def upload(self, name, content, workspace, user, *, actor=None):
        name = display_name(name)
        size = len(content)
        if size > limits()["max_upload_bytes"]:
            raise ValueError("File exceeds the upload size limit.")
        identity = "file-" + uuid.uuid4().hex
        with self.ownership_write(workspace, user, actor or user), self.db(True) as db:
            self.check_capacity(db, workspace, size)
            db.execute("INSERT INTO files VALUES(?,?,?,?)", (identity, name, size, content))
            db.execute(
                "INSERT INTO resources(kind,id,workspace,owner) VALUES('file',?,?,?)",
                (identity, workspace, user),
            )
            self.event(db, actor or user, "upload", "file", identity, workspace)
        return item("file", identity, name, bytes_=size, workspace=workspace, owner=user)

    def download(self, identity, workspace, *, include_content):
        # Read the content and its grant from one SQLite snapshot, also when an admin moves a file.
        fields = "f.name,f.size" + (",f.content" if include_content else "")
        sql = f"SELECT {fields} FROM files f JOIN resources r ON r.kind='file' AND r.id=f.id WHERE f.id=? AND r.archived=0"
        with self.db() as db:
            row = db.execute(
                sql if workspace is None else sql + " AND r.workspace=?",
                (identity,) if workspace is None else (identity, workspace),
            ).fetchone()
            if row is None:
                raise ScopeDenied("File unavailable.")
            return row["name"], row["size"], row["content"] if include_content else None

    @staticmethod
    def event(db, actor, action, kind, identity, workspace):
        db.execute(
            "INSERT INTO events(at,actor,action,kind,object_id,workspace) VALUES(?,?,?,?,?,?)",
            (time.time(), actor, action, kind, identity, workspace),
        )

    def audit(self):
        with self.db() as db:
            return [
                dict(r)
                for r in db.execute(
                    "SELECT * FROM events ORDER BY id DESC LIMIT ?", (limits()["inventory_page_size"],)
                )
            ]

    def change(
        self, kind, identity, action, *, user, workspace, admin=False, name=None, target=None, actor=None
    ):
        # A role can change while the HTTP request is being read. Recheck under the
        # authority writer lock for every catalog mutation, including archive and purge.
        gate = self.ownership_write(target if action == "assign" else workspace, user, actor or user,
                                    assignment=admin or action == "assign")
        with gate, self.db(True) as db:
            row = db.execute("SELECT * FROM resources WHERE kind=? AND id=?", (kind, identity)).fetchone()
            if kind == "file" and not row:
                raise ScopeDenied("File unavailable.")
            previous = row["workspace"] if row else "legacy"
            if not admin and previous != workspace:
                raise ScopeDenied("Resource unavailable.")
            if action == "assign":
                if not admin:
                    raise ScopeDenied("Platform administrator access required.")
                if kind == "file" and target != previous:
                    size = db.execute("SELECT size FROM files WHERE id=?", (identity,)).fetchone()[0]
                    self.check_capacity(db, target, size)
                if kind != "file" and previous not in ("legacy", target):
                    raise Conflict(
                        "Experiments stay in their assigned workspace to preserve their input lineage."
                    )
                db.execute(
                    """INSERT INTO resources(kind,id,workspace,owner) VALUES(?,?,?,?)
                              ON CONFLICT(kind,id) DO UPDATE SET workspace=excluded.workspace, owner=excluded.owner""",
                    (kind, identity, target, user),
                )
            elif action in ("archive", "restore"):
                db.execute(
                    """INSERT INTO resources(kind,id,workspace,owner,archived) VALUES(?,?,?,?,?)
                              ON CONFLICT(kind,id) DO UPDATE SET archived=excluded.archived""",
                    (kind, identity, previous, row["owner"] if row else user, int(action == "archive")),
                )
            elif action == "purge" and kind == "file" and admin:
                if not row or not row["archived"]:
                    raise Conflict("Archive the file before permanently deleting it.")
                db.execute("DELETE FROM files WHERE id=?", (identity,))
                db.execute("DELETE FROM resources WHERE kind='file' AND id=?", (identity,))
            elif action == "rename" and kind == "file":
                if row["archived"]:
                    raise Conflict("Restore the file before renaming it.")
                db.execute("UPDATE files SET name=? WHERE id=?", (display_name(name), identity))
            else:
                raise ValueError("Unknown resource operation.")
            self.event(db, actor or user, action, kind, identity, target or previous)


def item(kind, identity, name, *, bytes_=None, workspace=None, owner=None, state="active"):
    encoded = quote(identity, safe="")
    locations = {
        "scene": "?studio=scene&scene=" + encoded + "#simulation",
        "run": "?run=" + encoded + "#simulation",
        "scene-run": "?studio=scene&sceneRun=" + encoded + "#simulation",
        "training": "?view=runs&job=" + encoded + "#training",
        "vla": "?view=runs&job=" + encoded + "#training",
        "dataset": "?version=" + encoded + "#data",
    }
    url = "/api/access/files/" + encoded if kind == "file" else "/workbench/" + locations[kind]
    return dict(
        kind=kind,
        id=identity,
        name=name,
        workspace=workspace,
        owner=owner,
        bytes=bytes_,
        state=state,
        url=url,
    )


def sql_inventory_page(catalog, kind, workspace, owner, search, offset, limit):
    """Count authorized native records, sort by display name and fetch only this kind's page."""
    table, name, size = {
        "file": ("files", "n.name", "n.size"),
        "training": ("jobs", "n.recipe", "NULL"),
        # Scoped dataset version keys encode [workspace, display name]; legacy keys are plain names.
        "dataset": ("versions", "CASE WHEN substr(n.name,1,1)=char(10) THEN json_extract(n.name,'$[1]') ELSE n.name END", "NULL"),
    }[kind]
    path = {"file": catalog.file, "training": catalog.root / "var/dozo/training/queue.sqlite3",
            "dataset": catalog.root / "var/dozo/datasets/catalog.sqlite3"}[kind]
    if not path.is_file():
        return 0, []
    with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        acl = "main"
        if path != catalog.file:
            db.execute("ATTACH DATABASE ? AS acl", (catalog.file.resolve().as_uri() + "?mode=ro",))
            acl = "acl"
        db.execute("BEGIN")
        if not db.execute("SELECT 1 FROM main.sqlite_master WHERE type='table' AND name=?", (table,)).fetchone():
            return 0, []
        db.create_function("casefold", 1, str.casefold)
        sql = (f" FROM main.{table} n LEFT JOIN {acl}.resources r ON r.id=n.id AND r.kind=? "
               f"WHERE NOT EXISTS(SELECT 1 FROM {acl}.pending_resources p WHERE p.kind=? AND p.id=n.id)")
        args = [kind, kind]
        if workspace:
            sql += " AND " + ("COALESCE(r.workspace,'legacy')=?" if workspace == "legacy" else "r.workspace=?")
            args.append(workspace)
        if owner:
            sql += " AND r.owner=?"
            args.append(owner)
        if search:
            sql += f" AND instr(casefold(n.id || ' ' || ({name})),?)>0"
            args.append(search)
        total, = db.execute("SELECT count(*)" + sql, args).fetchone()
        rows = []
        if limit and total > offset:
            query = f"SELECT n.id,{name}, {size},r.workspace,r.owner,coalesce(r.archived,0)" + sql
            for key, title, bytes_, ws, who, archived in db.execute(
                    query + f" ORDER BY casefold({name}),n.id LIMIT ? OFFSET ?", (*args, limit, offset)):
                rows.append((item(kind, key, title, bytes_=bytes_), ws or "legacy", who, bool(archived)))
    if kind == "dataset" and rows:
        from dozo.data import DatasetStore
        summaries = {r["id"]: r for r in DatasetStore(catalog.root).list(ids=[r["id"] for r, *_ in rows])}
        if any(summaries.get(r["id"], {}).get("name") != r["name"] for r, *_ in rows):
            raise ValueError("Dataset directory changed or its sealed name does not match. Reload the inventory.")
    return total, rows


def native_inventory(catalog, kinds, selected=None, *, visible_vla_parent=None):
    """Use the exact native indices the experiment pages and workers write; include archived CLI runs."""
    root = catalog.root
    if selected is not None:
        kinds = kinds.intersection(selected)

    def sql_filter(kind):
        if selected is None:
            return "", ()
        return " WHERE id IN (SELECT value FROM json_each(?))", (json.dumps(selected[kind]),)

    if "file" in kinds:
        with catalog.db() as db:
            clause, bindings = sql_filter("file")
            for row in db.execute("SELECT id,name,size FROM files" + clause, bindings):
                yield item("file", row["id"], row["name"], bytes_=row["size"])
    if "scene" in kinds:
        from dozo.scenes import SceneStore

        library = SceneStore(root).library
        if selected is None:
            rows = library.list()
        else:
            files = library.read()
            rows = (files[k] for k in selected["scene"] if k in files)
        for row in rows:
            yield item("scene", row["id"], row["name"], state="trashed" if row.get("trashed") else "active")
    if "scene-run" in kinds:
        from dozo.scenes.runtime import RUN_ID, read

        directory = root / "var/dozo/scenes/runs"
        folders = (
            (directory / k for k in selected["scene-run"])
            if selected is not None
            else directory.glob("scene-run-*")
        )
        for folder in folders:
            if (
                not RUN_ID.fullmatch(folder.name)
                or folder.is_symlink()
                or not (folder / "job.json").is_file()
            ):
                continue
            row = read(folder / "job.json")
            if row.get("id") != folder.name:
                raise ValueError("Invalid scene run record.")
            result = item("scene-run", row["id"], row.get("scene_name") or row["id"])
            result["url"] = (
                "/workbench/?studio=scene&scene="
                + quote(row["scene_id"], safe="")
                + "&sceneRun="
                + quote(row["id"], safe="")
                + "#simulation"
            )
            yield result
    if "run" in kinds:
        from workbench_runs import library, current_job, record, RECORD_ID

        current = current_job(root)
        rows = (
            (record(root, key, current) for key in selected["run"] if re.fullmatch(RECORD_ID, key))
            if selected is not None
            else library(root, current, False)
        )
        for row in rows:
            if not row:
                continue
            yield item("run", row["id"], row.get("name") or row["id"])
    if "dataset" in kinds:
        from dozo.data import DatasetStore

        store = DatasetStore(root)
        rows = store.list(ids=None if selected is None else selected["dataset"])
        for row in rows:
            yield item("dataset", row["id"], row["name"])
    if "training" in kinds:
        path = root / "var/dozo/training/queue.sqlite3"
        if path.is_file():
            with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)) as db:
                if db.execute(
                    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='jobs'"
                ).fetchone():
                    clause, bindings = sql_filter("training")
                    for key, recipe in db.execute(
                        "SELECT id,recipe FROM jobs" + clause + " ORDER BY created_at DESC", bindings
                    ):
                        yield item("training", key, recipe)
    if "vla" in kinds:
        from dozo.training.vla_runs import RUN_ID, record

        directory = root / "var/dozo/vla/runs"
        folders = (
            (directory / k for k in selected["vla"]) if selected is not None else directory.glob("vla-*")
        )
        for folder in folders:
            if (
                RUN_ID.fullmatch(folder.name)
                and not folder.is_symlink()
                and (folder / "job.json").is_file()
            ):
                row = record(folder)
                if row.get("kind") == "benchmark" and visible_vla_parent and not visible_vla_parent(row.get("parent_id")):
                    continue
                yield item("vla", row["id"], row.get("label") or row["id"])
