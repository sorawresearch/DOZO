"""Reuse a verified numeric projection without sharing run metadata or dataset splits."""
import hashlib
import json
import os
from contextlib import closing
from threading import Lock

from . import trajectory
from .integrity import digest_json
from .native import native_directory, open_native, regular, snapshot_result

# Change the revision if the projection, row encoding or capture facts change.
_REVISION = "grasp-telemetry-jsonl.1"
_FIELDS = ("channel_sha256", "channel_bytes", "sample_count")

# Capture threads look up receipts one at a time. SQLite 3.51.0 deadlocks inside the
# library when several threads open and close the same WAL catalog at once.
# The lock covers these lookups only. Hold it around every catalog connection if
# other threads in the process ever open the catalog concurrently on such a build.
_catalog = Lock()


def schema(db):
    db.execute("""CREATE TABLE IF NOT EXISTS trajectory_projections(
        key TEXT PRIMARY KEY, body TEXT NOT NULL, seal TEXT NOT NULL) WITHOUT ROWID""")


def _key(workspace, simulator, native_sha):
    return digest_json([_REVISION, workspace, simulator, native_sha])


def capture(store, workspace, row, folder, temporary):
    with native_directory(folder) as directory_fd:
        pin = _lookup(store, workspace, row, folder, temporary, directory_fd)
        if pin is not None:
            return pin, True
    # Reopened native bytes may have changed. The new receipt is keyed to the
    # adapter's actual snapshot in save(), never to the speculative lookup key.
    return trajectory.capture(row, folder, temporary), False


def _lookup(store, workspace, row, folder, temporary, directory_fd):
    # Historical sources can lack a trusted native digest. Hash the same regular
    # file even on a hit; current, authorized input remains a prerequisite for reuse.
    with open_native(folder / "trajectory.jsonl", directory_fd=directory_fd) as stream:
        start = os.fstat(stream.fileno())
        checksum = hashlib.sha256()
        for block in iter(lambda: stream.read(store.config.api.stream_chunk_bytes), b""):
            checksum.update(block)
        native_sha = checksum.hexdigest()
        end = os.fstat(stream.fileno())
    if (start.st_size, start.st_mtime_ns, start.st_ctime_ns) != (end.st_size, end.st_mtime_ns, end.st_ctime_ns):
        raise ValueError(f"Run {row['id']} changed during capture")
    if row.get("recording_sha256") and row.get("trajectory_sha256") != native_sha:
        raise ValueError(f"Run {row['id']}, trajectory differs from the recording manifest")
    key = _key(workspace, row["simulator"], native_sha)
    with _catalog, closing(store._connect()) as db:
        receipt = db.execute("SELECT body,seal FROM trajectory_projections WHERE key=?", (key,)).fetchone()
    if receipt:
        try:
            body = json.loads(receipt[0])
        except ValueError:
            body = None
        if (isinstance(body, dict) and digest_json([key, body]) == receipt[1]
                and regular(store.objects / native_sha) and regular(store.objects / body["channel_sha256"])):
            temporary.mkdir()
            current = snapshot_result(row, folder, temporary, directory_fd=directory_fd)
            return dict(**current, **body, native_format="trajectory-jsonl", source_bytes=end.st_size, sha256=native_sha)
    return None


def save(db, workspace, pin, facts):
    key = _key(workspace, pin["simulator"], pin["sha256"])
    body = {field: pin[field] for field in _FIELDS}
    body["capture_facts"] = facts
    db.execute("INSERT OR REPLACE INTO trajectory_projections VALUES (?,?,?)",
               (key, json.dumps(body), digest_json([key, body])))
