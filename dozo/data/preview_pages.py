"""Seek to verified transition ranges in immutable dataset objects."""
from contextlib import closing
import hashlib
import json
import os
import sqlite3

from .integrity import digest_json, IntegrityError
from .native import open_native


def _stamp(stream):
    st = os.fstat(stream.fileno())
    return [st.st_dev, st.st_ino, st.st_ctime_ns, st.st_size]


def _page_map(stream, expected, stride, wanted, stop):
    """Verify the entire shard once, recording byte spans and digests of independently readable blocks."""
    total = hashlib.sha256()
    blocks, requested = [], []
    chunk = hashlib.sha256()
    start = end = 0
    for index, line in enumerate(stream):
        total.update(line)
        chunk.update(line)
        end += len(line)
        if wanted <= index < stop:
            requested.append(line)
        if (index + 1) % stride == 0:
            blocks.append((start, end, chunk.hexdigest()))
            start, chunk = end, hashlib.sha256()
    if end > start:
        blocks.append((start, end, chunk.hexdigest()))
    if total.hexdigest() != expected:
        raise IntegrityError(f"Pinned object {expected} failed SHA-256 verification. Restore its verified contents.")
    return blocks, requested


def _seal(key, stamp, stride, index, begin, end, sha):
    return digest_json([key, stamp, stride, index, begin, end, sha])


def _cached(db, stream, key, stamp, stride, start, stop):
    first, last = start // stride, (stop - 1) // stride
    rows = db.execute("""SELECT block,begin,end,sha,seal FROM preview_blocks
        WHERE object=? AND block BETWEEN ? AND ? ORDER BY block""", (key, first, last)).fetchall()
    if len(rows) != last - first + 1:
        return None
    lines = []
    for index, begin, end, sha, seal in rows:
        if (type(begin) is not int or type(end) is not int or not 0 <= begin < end <= stamp[-1]
                or seal != _seal(key, stamp, stride, index, begin, end, sha)):
            return None
        stream.seek(begin)
        payload = stream.read(end - begin)
        if hashlib.sha256(payload).hexdigest() != sha:
            raise IntegrityError(f"Pinned object {key} failed page verification.")
        lines.extend(payload.splitlines(keepends=True))
    return lines[start - first * stride:stop - first * stride]


def read_page(path, key, database, stride, start, stop):
    if stop <= start:
        return []
    try:
        source = open_native(path)
    except (OSError, ValueError) as exc:
        raise IntegrityError(f"Pinned object {key} could not be opened as a regular file.") from exc
    with source as stream:
        stamp = _stamp(stream)
        try:
            with closing(sqlite3.connect(database, timeout=0.1)) as db:
                if not db.execute("SELECT 1 FROM sqlite_master WHERE name='preview_blocks'").fetchone():
                    db.execute("""CREATE TABLE IF NOT EXISTS preview_blocks (
                        object TEXT NOT NULL, block INTEGER NOT NULL, begin INTEGER NOT NULL, end INTEGER NOT NULL,
                        sha TEXT NOT NULL, seal TEXT NOT NULL, PRIMARY KEY(object,block)) WITHOUT ROWID""")
                result = _cached(db, stream, key, stamp, stride, start, stop)
                if result is None:
                    stream.seek(0)
                    blocks, result = _page_map(stream, key, stride, start, stop)
                    if stamp != _stamp(stream):
                        raise IntegrityError("The pinned channel changed while indexing its pages.")
                    try:
                        with db:
                            db.execute("DELETE FROM preview_blocks WHERE object=?", (key,))
                            db.executemany("INSERT INTO preview_blocks VALUES (?,?,?,?,?,?)",
                                           ((key, i, a, b, sha, _seal(key, stamp, stride, i, a, b, sha))
                                            for i, (a, b, sha) in enumerate(blocks)))
                    except sqlite3.Error:
                        pass  # The selected rows were already verified against the complete object digest.
        except sqlite3.Error:
            stream.seek(0)
            _, result = _page_map(stream, key, stride, start, stop)
    return [json.loads(line) for line in result]
