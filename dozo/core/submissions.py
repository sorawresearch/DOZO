"""Reserve a native run identity before starting a retriable browser submission."""
import fcntl
import hashlib
import json
from pathlib import Path
import re
import uuid

from dozo.core.records import write_json
from dozo.core.research_config import ConfigChanged


def _digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False,
                                     separators=(",", ":"), allow_nan=False).encode()).hexdigest()


def _reservation_path(root, prefix, workspace, actor, key):
    return Path(root) / "var/dozo/submissions" / (_digest([workspace, actor, prefix, key]) + ".json")


def published(root, prefix, workspace, actor, key, folder_for, request_for):
    """Recover a committed job without creating a reservation or invoking an admission callback."""
    path = _reservation_path(root, prefix, workspace, actor, key)
    if not path.is_file():
        return None
    with path.with_suffix(".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        reservation = json.loads(path.read_bytes())
        folder = folder_for(reservation["id"])
        if not (folder / "job.json").is_file() and not reservation.get("published"):
            return None
        job, request = request_for(folder)
        if (job["id"] != reservation["id"] or job["workspace"] != workspace or job["actor"] != actor
                or _digest(request) != reservation["fingerprint"]):
            raise ConfigChanged("The published job does not match its reservation.")
        if not reservation.get("published"):
            write_json(path, {**reservation, "published": True})
        return job


def submit(root, prefix, workspace, actor, key, request, folder_for, read, start, *, record_name="job.json"):
    if key is None:
        return start(None)
    if not isinstance(key, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{16,96}", key):
        raise ValueError("Use a request ID of 16 to 96 letters, digits, underscores or hyphens.")
    path = _reservation_path(root, prefix, workspace, actor, key)
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    fingerprint = _digest(request)
    with path.with_suffix(".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if path.exists():
            reservation = json.loads(path.read_bytes())
            if reservation["fingerprint"] != fingerprint:
                raise ConfigChanged("This request ID already belongs to a different submission.")
            identity = reservation["id"]
            folder = folder_for(identity)
            if (folder / record_name).is_file():
                job = read(folder)
                if not reservation.get("published"):
                    write_json(path, {**reservation, "published": True})
                return job
            if reservation.get("published") or folder.exists():
                raise ConfigChanged("The reserved run is incomplete or unavailable. Inspect it before submitting a new run.")
        else:
            identity = prefix + uuid.uuid4().hex
            reservation = {"id": identity, "fingerprint": fingerprint}
            write_json(path, reservation)
        job = start(identity)
        write_json(path, {**reservation, "published": True})
        return job
