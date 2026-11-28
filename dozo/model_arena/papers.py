"""User-curated reference documents persist independently of import queue history."""

import hashlib
from uuid import uuid4

from . import imports


def _schema(db):
    db.execute("""CREATE TABLE IF NOT EXISTS papers (
        workspace TEXT NOT NULL, id TEXT PRIMARY KEY, title TEXT NOT NULL, source TEXT NOT NULL,
        captured REAL NOT NULL, curator TEXT NOT NULL, sha TEXT NOT NULL, mime TEXT NOT NULL, raw BLOB NOT NULL,
        UNIQUE(workspace,source,sha))""")


def list_papers(root, workspace):
    with imports._db(root) as db:
        _schema(db)
        return [
            dict(r)
            for r in db.execute(
                "SELECT id,title,source,captured,curator,sha,mime,length(raw) AS bytes FROM papers WHERE workspace=? ORDER BY captured DESC",
                (workspace,),
            )
        ]


def save(root, workspace, actor, body):
    if set(body) != {"job_id", "title"}:
        raise ValueError("Provide a source read ID and paper title.")
    title = imports._text(body["title"], "paper title", 250)
    with imports._db(root) as db:
        _schema(db)
        db.execute("BEGIN IMMEDIATE")
        row = db.execute(
            "SELECT source,created,raw FROM previews WHERE workspace=? AND id=?",
            (workspace, body["job_id"]),
        ).fetchone()
        if not row:
            raise KeyError("Read the source before archiving it.")
        raw, source = row["raw"], row["source"]
        mime = (
            "application/pdf"
            if raw.startswith(b"%PDF-")
            else "text/html"
            if raw.lstrip(b"\xef\xbb\xbf \t\n\r").startswith(b"<")
            else None
        )
        if mime is None:
            raise ValueError("Choose a PDF paper or HTML source document.")
        sha = hashlib.sha256(raw).hexdigest()
        old = db.execute(
            "SELECT id FROM papers WHERE workspace=? AND source=? AND sha=?",
            (workspace, source, sha),
        ).fetchone()
        if old:
            return {"id": old[0], "sha256": sha}
        n, total = db.execute(
            "SELECT count(*),coalesce(sum(length(raw)),0) FROM papers WHERE workspace=?",
            (workspace,),
        ).fetchone()
        if (
            n >= imports.settings()["papers_per_workspace"]
            or total + len(raw) > imports.settings()["snapshot_bytes_per_workspace"]
        ):
            raise ValueError("The workspace paper archive is full.")
        key = uuid4().hex
        db.execute(
            "INSERT INTO papers VALUES(?,?,?,?,?,?,?,?,?)",
            (workspace, key, title, source, row["created"], actor, sha, mime, raw),
        )
        return {"id": key, "sha256": sha}


def evidence(root, workspace, key):
    with imports._db(root) as db:
        _schema(db)
        row = db.execute(
            "SELECT sha,raw,mime FROM papers WHERE workspace=? AND id=?",
            (workspace, key),
        ).fetchone()
        if not row:
            raise KeyError(key)
        if hashlib.sha256(row["raw"]).hexdigest() != row["sha"]:
            raise OSError("Paper archive verification failed.")
        return row["raw"], "pdf" if row["mime"] == "application/pdf" else "html"
