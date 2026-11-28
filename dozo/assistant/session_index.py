"""Rebuildable conversation summaries. The JSONL transcript stays authoritative.

One SQLite file, ``summaries.sqlite3``, sits beside the transcripts of one
account in one workspace. A row is valid only when its file stamp and body
digest still match. Any SQLite error drops the index for that call; the caller
rebuilds the summary from the JSONL.
"""
from contextlib import contextmanager
import hashlib
import json
import logging
import sqlite3


def stamp(path):
    """Identity of a transcript file for cache keys.

    Args:
        path (pathlib.Path): Existing JSONL file.

    Returns:
        str: ``"{st_dev}:{st_ino}:{st_size}:{st_ctime_ns}"``. Append, rename,
        and an external rewrite change this string. A same-size rewrite that
        preserves inode and ctime can still miss; the body digest in ``get``
        is the second check.

    Raises:
        FileNotFoundError: ``path`` does not exist.
    """
    stat = path.stat()
    return f"{stat.st_dev}:{stat.st_ino}:{stat.st_size}:{stat.st_ctime_ns}"


@contextmanager
def connect(folder):
    """Open the summary database for one account directory.

    The table ``summaries`` has columns ``id TEXT``, ``stamp TEXT``,
    ``body TEXT``, ``digest TEXT``, with ``id`` as the primary key. ``id`` is
    the session id, for example ``"ra-" + 24 hex digits``. ``body`` is a JSON
    object. ``digest`` is the SHA-256 hex of ``id``, ``stamp``, and ``body``.

    Args:
        folder (pathlib.Path): Directory that contains ``ra-*.jsonl`` files.

    Yields:
        sqlite3.Connection | None: ``None`` when the database cannot be opened
        or created. Callers treat ``None`` as a cache miss.

    A successful block commits if a transaction is open. A commit failure is
    logged and does not raise. The connection is always closed.
    """
    db = None
    try:
        try:
            db = sqlite3.connect(folder / "summaries.sqlite3", timeout=0.1)
            db.execute("""CREATE TABLE IF NOT EXISTS summaries(
                id TEXT PRIMARY KEY, stamp TEXT NOT NULL, body TEXT NOT NULL, digest TEXT NOT NULL)""")
        except sqlite3.Error:
            if db:
                db.close()
            db = None
        yield db
        if db and db.in_transaction:
            try:
                db.commit()
            except sqlite3.Error:
                logging.debug("Could not persist assistant summaries", exc_info=True)
    finally:
        if db:
            db.close()


def _digest(key, version, body):
    """SHA-256 hex digest that binds a summary row to one file stamp.

    Args:
        key (str): Session id.
        version (str): Value returned by ``stamp``.
        body (str): Exact JSON text stored in the row.

    Returns:
        str: 64-character lowercase hex digest of
        ``key + NUL + version + NUL + body``, encoded as UTF-8.
    """
    return hashlib.sha256((key + "\0" + version + "\0" + body).encode()).hexdigest()


def get(db, key, version):
    """Read one summary when the row still describes this file stamp.

    Args:
        db (sqlite3.Connection | None): Connection from ``connect``, or ``None``.
        key (str): Session id.
        version (str): Current ``stamp`` of the JSONL file.

    Returns:
        dict | None: The stored summary when ``stamp`` matches and the digest
        matches the body. The object must contain ``cursor`` as ``int``.
        ``None`` on a miss, a digest mismatch, unreadable JSON, or ``db is None``.

    A typical summary is::

        {"id": "ra-…", "title": str, "origin": "page"|"window",
         "created_at": float, "updated_at": float, "state": str,
         "model": str|None, "pinned": bool, "messages": int, "cursor": int}
    """
    if db is not None:
        try:
            row = db.execute("SELECT body,digest FROM summaries WHERE id=? AND stamp=?", (key, version)).fetchone()
            if row and row[1] == _digest(key, version, row[0]):
                item = json.loads(row[0])
                if isinstance(item, dict) and isinstance(item.get("cursor"), int):
                    return item
        except (sqlite3.Error, TypeError, ValueError):
            logging.debug("Rebuilding unreadable conversation summary", exc_info=True)
    return None


def put(db, key, version, item):
    """Insert or replace one summary. Failures are logged and ignored.

    Args:
        db (sqlite3.Connection | None): Connection from ``connect``, or ``None``.
        key (str): Session id, stored as ``id``.
        version (str): File stamp, stored as ``stamp``.
        item (dict): JSON-serializable summary. ``ensure_ascii`` is false and
            separators are compact, so the stored text is the digest input.

    Returns:
        None.
    """
    if db is not None:
        body = json.dumps(item, ensure_ascii=False, separators=(",", ":"))
        try:
            db.execute("INSERT OR REPLACE INTO summaries VALUES(?,?,?,?)", (key, version, body, _digest(key, version, body)))
        except sqlite3.Error:
            logging.debug("Conversation summary index is unavailable", exc_info=True)


def discard(db, key):
    """Delete one summary row. Failures are logged and ignored.

    Args:
        db (sqlite3.Connection | None): Connection from ``connect``, or ``None``.
        key (str): Session id.

    Returns:
        None. A missing row is not an error.
    """
    if db is not None:
        try:
            db.execute("DELETE FROM summaries WHERE id=?", (key,))
        except sqlite3.Error:
            logging.debug("Conversation summary index is unavailable", exc_info=True)
