"""Workspace-owned immutable adapter versions and their import provenance."""

from contextlib import closing, contextmanager
import hashlib
import json
import sqlite3
import time

from .adapters import profile


class Conflict(ValueError):
    pass


def catalog_path(root):
    return root / "var/dozo/integrations/adapters.sqlite3"


def has_entries(root, workspace):
    path = catalog_path(root)
    if not path.is_file():
        return False
    with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)) as conn:
        for name in ("adapters", "wheel_sets"):
            if conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)).fetchone():
                if conn.execute("SELECT 1 FROM " + name + " WHERE workspace=? LIMIT 1", (workspace,)).fetchone():
                    return True
        return False


@contextmanager
def store(root, write=False):
    path = catalog_path(root)
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with closing(sqlite3.connect(path, timeout=5)) as conn:
        conn.row_factory = sqlite3.Row
        conn.execute("""CREATE TABLE IF NOT EXISTS adapters (
          workspace TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL,
          metadata TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0,
          manifest BLOB NOT NULL, PRIMARY KEY (workspace,id,version))""")
        conn.execute("""CREATE TABLE IF NOT EXISTS wheel_sets (
          workspace TEXT NOT NULL, digest TEXT NOT NULL, bytes INTEGER NOT NULL,
          metadata TEXT NOT NULL, files BLOB NOT NULL, PRIMARY KEY(workspace,digest))""")
        conn.execute("BEGIN IMMEDIATE" if write else "BEGIN")
        yield conn
        conn.commit()


def public(row):
    return {**json.loads(row["metadata"]), "archived": bool(row["archived"])}


def entries(db, workspace):
    return [
        public(row)
        for row in db.execute(
            "SELECT metadata,archived FROM adapters WHERE workspace=? ORDER BY id,version", (workspace,)
        )
    ]


def get(db, workspace, key, version):
    row = db.execute(
        "SELECT * FROM adapters WHERE workspace=? AND id=? AND version=?", (workspace, key, version)
    ).fetchone()
    if row is None:
        raise KeyError
    entry = public(row)
    if hashlib.sha256(row["manifest"]).hexdigest() != entry["digest"]:
        raise RuntimeError("Stored adapter manifest failed its integrity check.")
    return entry, json.loads(row["manifest"])


def register(db, actor, manifest, release, provenance):
    cfg, _ = profile()
    workspace = actor["workspace"]
    raw = json.dumps(manifest, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()
    if len(raw) > cfg["max_manifest_bytes"]:
        raise ValueError("The serialized manifest exceeds the configured size limit.")
    digest = hashlib.sha256(raw).hexdigest()
    key, version = manifest["id"], manifest["version"]
    row = db.execute(
        "SELECT metadata,archived FROM adapters WHERE workspace=? AND id=? AND version=?",
        (workspace, key, version),
    ).fetchone()
    if row:
        previous = public(row)
        if (
            previous["digest"] == digest
            and previous["source_import"] == provenance
            and previous["runtime_release"] == release
        ):
            return previous, False
        raise Conflict(
            "This version already exists. Register a new version for changed content or provenance."
        )
    count, size = db.execute(
        "SELECT count(*),coalesce(sum(length(manifest)),0) FROM adapters WHERE workspace=?", (workspace,)
    ).fetchone()
    if count >= cfg["max_versions_per_workspace"] or size + len(raw) > cfg["max_workspace_bytes"]:
        raise Conflict("This workspace has reached its adapter inventory limit.")
    entry = {k: manifest[k] for k in ("id", "version", "name", "kind", "adapter", "inputs", "outputs")}
    entry.update(
        runtime_release=release,
        source_import=provenance,
        digest=digest,
        created_at=time.time(),
        created_by=actor["user"],
    )
    db.execute(
        "INSERT INTO adapters(workspace,id,version,metadata,manifest) VALUES(?,?,?,?,?)",
        (workspace, key, version, json.dumps(entry, allow_nan=False), raw),
    )
    return {**entry, "archived": False}, True
