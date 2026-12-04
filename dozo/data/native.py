"""Read regular native artifacts and retain their exact finalized result bytes."""

from contextlib import contextmanager
import hashlib
import json
import os
import stat


def regular(path):
    try:
        return stat.S_ISREG(path.lstat().st_mode)
    except (FileNotFoundError, NotADirectoryError):
        return False


def plain_directory(path):
    try:
        return stat.S_ISDIR(path.lstat().st_mode)
    except (FileNotFoundError, NotADirectoryError):
        return False


@contextmanager
def native_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        yield fd
    finally:
        os.close(fd)


def open_native(path, *, directory_fd=None):
    # lstat in the library is advisory. Never follow a swapped-in symlink or block on a FIFO.
    fd = os.open(path if directory_fd is None else path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
                 dir_fd=directory_fd)
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        os.close(fd)
        raise ValueError(f"{path.name} must be a regular file")
    return os.fdopen(fd, "rb")


def snapshot_result(row, folder, temporary, *, directory_fd=None):
    with open_native(folder / "result.json", directory_fd=directory_fd) as stream:
        raw = stream.read()
    try:
        result = json.loads(raw)
        if not isinstance(result, dict):
            raise ValueError("expected a JSON object")
    except ValueError as error:
        raise ValueError(f"Run {row['id']}, invalid result.json: {error}") from None
    result_sha = hashlib.sha256(raw).hexdigest()
    if row.get("result_sha256") and row["result_sha256"] != result_sha:
        raise ValueError(f"Run {row['id']}, result differs from the recording manifest")
    with (temporary / "result").open("wb") as stream:
        stream.write(raw)
        stream.flush()
        os.fsync(stream.fileno())
    return dict(run_id=row["id"], simulator=row["simulator"], task=row["task"], method=row.get("method"),
                model=result.get("model"), outcome=result.get("status"), result_sha256=result_sha)
