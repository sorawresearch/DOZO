"""Keep native trainers' detached accelerator workers owned by the dedicated Linux supervisor."""
from contextlib import contextmanager
import ctypes
import os
from pathlib import Path
import signal
import subprocess
import sys
import time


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

def guard_command(supervisor_pid, status_fd, leases, command):
    """Lead the native process group until its owner acknowledges completion or disappears."""
    # SIGTERM from the supervisor gives ranks their normal shutdown interval.
    # Use a handler, not SIG_IGN: exec restores the native command's default disposition.
    signal.signal(signal.SIGTERM, lambda *_: None)
    try:
        if os.getppid() != supervisor_pid:
            return
        with own_native_workers():
            # Preserve legacy ownership while native code is still exiting the device.
            # The status pipe belongs solely to the guard.
            child = subprocess.Popen(command, pass_fds=leases)
            while os.getppid() == supervisor_pid:
                code = child.poll()
                if code is not None:
                    break
                time.sleep(.05)
        if os.getppid() == supervisor_pid:
            # A receipt lets the owner reap the entire session even after a successful
            # trainer exit. Keep the leader alive across that handoff to cover owner death.
            os.write(status_fd, str(code).encode("ascii"))
            os.close(status_fd)
            while os.getppid() == supervisor_pid:
                time.sleep(.05)
    finally:
        if os.getppid() != supervisor_pid:
            os.killpg(os.getpgrp(), signal.SIGKILL)


if __name__ == "__main__":
    boundary = sys.argv.index("--", 3)
    guard_command(int(sys.argv[1]), int(sys.argv[2]), tuple(map(int, sys.argv[3:boundary])), sys.argv[boundary + 1:])
