"""Durable projections of native run receipts. Authoritative actions still open their sources."""
from contextlib import contextmanager
import fcntl
import hashlib
import json
import logging
import sqlite3


def stamp(path):
    try:
        st = path.lstat()
    except FileNotFoundError:
        return None
    return (st.st_dev, st.st_ino, st.st_ctime_ns, st.st_size)


@contextmanager
def open_index(root):
    path = root / "var/dozo/training/registry-v1.sqlite3"
    db, pending = None, []
    try:
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            db = sqlite3.connect(path, timeout=0.05)
            if not db.execute("SELECT 1 FROM sqlite_master WHERE name='projections'").fetchone():
                with path.with_suffix(".lock").open("a") as lock:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    db.execute("PRAGMA journal_mode=WAL")
                    db.execute("""CREATE TABLE IF NOT EXISTS projections(
                        kind TEXT, identity TEXT, revision TEXT NOT NULL, data TEXT NOT NULL,
                        PRIMARY KEY(kind,identity)) WITHOUT ROWID""")
        except (OSError, sqlite3.Error):
            if db is not None:
                db.close()
            db = None
            logging.debug("Registry cache unavailable, reading native records", exc_info=True)

        def project(kind, identity, revision, build, cacheable=None):
            nonlocal db
            revision = json.dumps(revision, separators=(",", ":"))
            # Bind each payload to its requested source and revision. A damaged or misplaced
            # cache row must not replace a run's identity or measurements.
            def checksum(payload):
                return hashlib.sha256((kind + "\0" + identity + "\0" + revision + "\0" + payload).encode()).hexdigest()

            if db is not None:
                try:
                    hit = db.execute("SELECT data FROM projections WHERE kind=? AND identity=? AND revision=?",
                                     (kind, identity, revision)).fetchone()
                    if hit:
                        seal, _, payload = hit[0].partition("\n")
                        if seal == checksum(payload):
                            return json.loads(payload)
                except (ValueError, TypeError, AttributeError):
                    pass  # Replace a damaged projection from the verified source.
                except sqlite3.Error:
                    db.close()
                    db = None
                    logging.debug("Registry cache read failed, reading native records", exc_info=True)
            value = build()
            if db is not None and (cacheable is None or cacheable(value)):
                payload = json.dumps(value, allow_nan=False, separators=(",", ":"))
                pending.append((kind, identity, revision, checksum(payload) + "\n" + payload))
            return value

        yield project
    finally:
        if db is not None:
            try:
                # Validate outside the write lock. Even an interrupted cold pass can publish
                # already-verified summaries. Losing a cache write cannot change a source result.
                if pending:
                    with db:
                        db.executemany("INSERT OR REPLACE INTO projections VALUES(?,?,?,?)", pending)
            except sqlite3.Error:
                logging.debug("Registry cache write unavailable", exc_info=True)
            finally:
                db.close()
