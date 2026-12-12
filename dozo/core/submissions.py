"""Reserve a native run identity before starting a retriable browser submission."""
import fcntl
import hashlib
import json
from pathlib import Path
import re
import uuid

from dozo.core.records import write_json
from dozo.core.research_config import ConfigChanged


def submit(root, prefix, workspace, actor, key, request, folder_for, read, start, *, record_name="job.json"):
    if key is None:
        return start(None)
    if not isinstance(key, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{16,96}", key):
        raise ValueError("Use a request ID of 16 to 96 letters, digits, underscores or hyphens.")
    def digest(value):
        return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False,
                                         separators=(",", ":"), allow_nan=False).encode()).hexdigest()
    directory = Path(root) / "var/dozo/submissions"
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    slot = digest([workspace, actor, prefix, key])
    path = directory / (slot + ".json")
    fingerprint = digest(request)
    with (directory / (slot + ".lock")).open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if path.exists():
            reservation = json.loads(path.read_bytes())
            if reservation["fingerprint"] != fingerprint:
                raise ConfigChanged("This request ID already belongs to a different submission.")
            identity = reservation["id"]
            folder = folder_for(identity)
            if (folder / record_name).is_file():
                return read(folder)
            if reservation.get("published") or folder.exists():
                raise ConfigChanged("The reserved run is incomplete or unavailable. Inspect it before submitting a new run.")
        else:
            identity = prefix + uuid.uuid4().hex
            reservation = {"id": identity, "fingerprint": fingerprint}
            write_json(path, reservation)
        job = start(identity)
        write_json(path, {**reservation, "published": True})
        return job
