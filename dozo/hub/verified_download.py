"""Resume and verify a shared publisher artifact before publishing it under its final name."""
import fcntl
import subprocess


def fetch(url, path, check):
    path.parent.mkdir(parents=True, exist_ok=True)
    # Two operators preparing the same checkpoint can share verified files;
    # only one process is allowed to append to a particular partial download.
    with path.with_suffix(path.suffix + ".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if path.exists():
            if check(path):
                return
            raise ValueError("An existing file failed verification: " + str(path))
        part = path.with_suffix(path.suffix + ".partial")
        if not (part.exists() and check(part)):
            subprocess.run(["curl", "--fail", "--location", "--silent", "--show-error", "--retry", "4",
                            "--continue-at", "-", "--output", str(part), url], check=True)
        if not check(part):
            raise ValueError("Downloaded bytes failed verification: " + str(part))
        part.replace(path)
