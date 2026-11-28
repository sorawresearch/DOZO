"""Durable atomic publication of research records on the local filesystem."""
import json
import os
from pathlib import Path
from tempfile import NamedTemporaryFile


def write_json(path, value):
    """Publish the whole JSON object, then sync its directory entry before returning."""
    data = json.dumps(value, allow_nan=False, indent=2).encode() + b"\n"
    with NamedTemporaryFile(dir=path.parent, delete=False) as output:
        staged = Path(output.name)
        try:
            output.write(data)
            output.flush()
            os.fsync(output.fileno())
            os.replace(staged, path)
        finally:
            staged.unlink(missing_ok=True)
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)
