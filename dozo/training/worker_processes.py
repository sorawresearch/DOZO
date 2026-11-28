"""Keep native trainers' detached accelerator workers owned by the dedicated Linux supervisor."""
from contextlib import contextmanager
import ctypes
import os
from pathlib import Path
import signal
import sys


@contextmanager
def own_native_workers():
    """Adopt descendants even when a publisher's multiprocess launcher creates another session."""
    if sys.platform != "linux":
        yield
        return
    # Run only inside the single-job CLI supervisor, never in the shared gateway.
    libc = ctypes.CDLL(None, use_errno=True)
    pr_set_child_subreaper = 36
    if libc.prctl(pr_set_child_subreaper, 1, 0, 0, 0) != 0:
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error))
    pid = os.getpid()
    children = Path(f"/proc/{pid}/task/{pid}/children")
    try:
        yield
    finally:
        # Killing one adopted worker can reparent its own children here. A direct
        # child's PID cannot be reused until this supervisor reaps that child.
        while group := children.read_text().split():
            for child in map(int, group):
                os.kill(child, signal.SIGKILL)
                os.waitpid(child, 0)
