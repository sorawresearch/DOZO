"""Durable atomic publication of research records on the local filesystem."""
import hashlib
import json
import os
from pathlib import Path
from tempfile import NamedTemporaryFile


def file_hash(path, algorithm="sha256", prefix=b""):
    digest = hashlib.new(algorithm, prefix)
    with Path(path).open("rb") as stream:
        for block in iter(lambda: stream.read(8 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


class IntegrityError(RuntimeError):
    """A persisted record disagrees with its independently stored identity or digest."""


def digest_json(value):
    raw = json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()
    return hashlib.sha256(raw).hexdigest()


def write_json(path, value, *, staging_dir=None, mode=0o600, sort_keys=False):
    """Publish the whole JSON object, then sync its directory entry before returning."""
    data = json.dumps(value, allow_nan=False, indent=2, sort_keys=sort_keys).encode() + b"\n"
    with NamedTemporaryFile(dir=staging_dir or path.parent, delete=False) as output:
        staged = Path(output.name)
        try:
            output.write(data)
            output.flush()
            os.fchmod(output.fileno(), mode)
            os.fsync(output.fileno())
            os.replace(staged, path)
        finally:
            staged.unlink(missing_ok=True)
    sync_directory(path.parent)


def sync_directory(path):
    """Persist a newly published name before acknowledging the write."""
    directory = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)
