"""Persistent workspace source reads. One worker per installation drains jobs in submission order."""

import fcntl
import json
import threading
import time
from pathlib import Path
from uuid import uuid4

from . import imports

_guard = threading.Lock()
_workers = {}


def _schema(db):
    db.execute("""CREATE TABLE IF NOT EXISTS import_jobs(
        id TEXT PRIMARY KEY, workspace TEXT NOT NULL, actor TEXT NOT NULL, source TEXT NOT NULL,
        kind TEXT NOT NULL, state TEXT NOT NULL, created REAL NOT NULL, updated REAL NOT NULL,
        table_idx INTEGER NOT NULL, upload BLOB, result TEXT, error TEXT)""")


def _public(row):
    return {
        "id": row["id"],
        "source_url": row["source"],
        "kind": row["kind"],
        "state": row["state"],
        "updated_at": row["updated"],
        "created_by": row["actor"],
        "error": row["error"],
    }


def create(root, workspace, actor, body, pdf=None):
    source = imports._url(body.get("source_url"))
    raw, kind = None, "url"
    if pdf is not None:
        if (
            not pdf.startswith(b"%PDF-")
            or len(pdf) > imports.settings()["upload_pdf_bytes"]
        ):
            raise ValueError("Choose a PDF within the upload limit.")
        raw, kind = pdf, "file"
    elif "text" in body:
        if not isinstance(body["text"], str):
            raise ValueError("Upload UTF-8 text.")
        raw, kind = body["text"].encode(), "file"
        if len(raw) > imports.settings()["upload_bytes"]:
            raise ValueError("The uploaded table exceeds the configured limit.")
    if set(body) - {"source_url", "text"}:
        raise ValueError("Unknown import fields.")
    key, now = uuid4().hex, time.time()
    with imports._db(root) as db:
        _schema(db)
        db.execute("BEGIN IMMEDIATE")
        limit = imports.settings()["job_history_per_workspace"]
        if (
            db.execute(
                "SELECT count(*) FROM import_jobs WHERE workspace=? AND state IN ('queued','reading')",
                (workspace,),
            ).fetchone()[0]
            >= limit
        ):
            raise ValueError("The workspace import queue is full.")
        old = db.execute(
            "SELECT id FROM import_jobs WHERE workspace=? AND state IN ('ready','failed','reference_only') ORDER BY created DESC",
            (workspace,),
        ).fetchall()
        count = db.execute(
            "SELECT count(*) FROM import_jobs WHERE workspace=?", (workspace,)
        ).fetchone()[0]
        for row in reversed(old):
            if count < limit:
                break
            db.execute(
                "DELETE FROM previews WHERE workspace=? AND id=?", (workspace, row[0])
            )
            db.execute(
                "DELETE FROM import_jobs WHERE workspace=? AND id=?",
                (workspace, row[0]),
            )
            count -= 1
        db.execute(
            "INSERT INTO import_jobs VALUES(?,?,?,?,?,'queued',?,?,0,?,NULL,NULL)",
            (key, workspace, actor, source, kind, now, now, raw),
        )
    result = get(root, workspace, key)
    kick(root)
    return result


def history(root, workspace):
    if not (Path(root) / "var/dozo/arena/leaderboards.sqlite3").is_file():
        return []
    with imports._db(root) as db:
        _schema(db)
        return [
            _public(r)
            for r in db.execute(
                "SELECT id,source,kind,state,updated,actor,error FROM import_jobs WHERE workspace=? ORDER BY created DESC",
                (workspace,),
            )
        ]


def get(root, workspace, key):
    with imports._db(root) as db:
        _schema(db)
        row = db.execute(
            "SELECT id,source,kind,state,updated,actor,error,result FROM import_jobs WHERE workspace=? AND id=?",
            (workspace, key),
        ).fetchone()
        if not row:
            raise KeyError(key)
        return {
            **_public(row),
            "preview": json.loads(row["result"]) if row["result"] else None,
        }


def select_table(root, workspace, key, table):
    if type(table) is not int or table < 0:
        raise ValueError("Invalid table index.")
    with imports._db(root) as db:
        _schema(db)
        db.execute("BEGIN IMMEDIATE")
        row = db.execute(
            "SELECT * FROM import_jobs WHERE id=? AND workspace=?", (key, workspace)
        ).fetchone()
        if not row:
            raise KeyError(key)
        if row["state"] != "ready":
            raise RuntimeError("The source is already being read.")
        tables = json.loads(row["result"]).get("document") or {}
        if table >= len(tables.get("tables", [])):
            raise ValueError("Unknown table.")
        db.execute(
            "UPDATE import_jobs SET table_idx=?, state='queued',result=NULL,updated=? WHERE id=?",
            (table, time.time(), key),
        )
    result = get(root, workspace, key)
    kick(root)
    return result


def kick(root):
    root = Path(root).resolve()
    with _guard:
        if root in _workers:
            _workers[root].set()
            return
        event = _workers[root] = threading.Event()
        threading.Thread(
            target=_worker, args=(root, event), daemon=True, name="dozo-arena-import"
        ).start()


def _worker(root, event):
    # The OS releases this lock on process exit; only its owner can recover interrupted rows.
    try:
        lock = root / "var/dozo/arena/import-worker.lock"
        lock.parent.mkdir(parents=True, exist_ok=True)
        with lock.open("a") as file:
            fcntl.flock(file, fcntl.LOCK_EX)
            with imports._db(root) as db:
                _schema(db)
                db.execute(
                    "UPDATE import_jobs SET state='queued' WHERE state='reading'"
                )
            while True:
                with imports._db(root) as db:
                    db.execute("BEGIN IMMEDIATE")
                    row = db.execute(
                        "SELECT * FROM import_jobs WHERE state='queued' ORDER BY created,id LIMIT 1"
                    ).fetchone()
                    if row:
                        db.execute(
                            "UPDATE import_jobs SET state='reading',updated=? WHERE id=?",
                            (time.time(), row["id"]),
                        )
                if not row:
                    with _guard:
                        if event.is_set():
                            event.clear()
                            continue
                        _workers.pop(root, None)
                        return
                try:
                    with imports._db(root) as db:
                        saved = db.execute(
                            "SELECT raw FROM previews WHERE workspace=? AND id=?",
                            (row["workspace"], row["id"]),
                        ).fetchone()
                    raw = saved[0] if saved else row["upload"]
                    if raw is None:
                        raw = imports.fetch_source(row["source"])
                    preview = imports.preview(
                        root,
                        row["workspace"],
                        {"source_url": row["source"], "table": row["table_idx"]},
                        original=(raw, row["kind"]),
                        preview_key=row["id"],
                    )
                    state, result, error = "ready", json.dumps(preview), None
                except imports.NoTables as exc:
                    with imports._db(root) as db:
                        db.execute(
                            "INSERT OR IGNORE INTO previews VALUES(?,?,?,?,?,?)",
                            (
                                row["workspace"],
                                row["id"],
                                time.time(),
                                row["source"],
                                row["kind"],
                                raw,
                            ),
                        )
                    state, result, error = "reference_only", None, str(exc)
                except Exception as exc:
                    state, result, error = (
                        "failed",
                        None,
                        (str(exc) or "The source could not be read.")[:600],
                    )
                with imports._db(root) as db:
                    db.execute(
                        "UPDATE import_jobs SET state=?,updated=?,upload=NULL,result=?,error=? WHERE id=?",
                        (state, time.time(), result, error, row["id"]),
                    )
    finally:
        with _guard:
            if _workers.get(root) is event:
                _workers.pop(root, None)
