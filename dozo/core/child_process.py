"""Observe a direct POSIX child's exit while reserving its process-group identity."""

import os
import subprocess
import sys


if sys.platform == "darwin" and not hasattr(os, "waitid"):
    import ctypes
    import errno

    class _DarwinSigInfo(ctypes.Structure):
        """Darwin siginfo_t from <sys/signal.h>, including its pointer-sized union."""

        _fields_ = [
            ("signo", ctypes.c_int), ("error", ctypes.c_int), ("code", ctypes.c_int),
            ("pid", ctypes.c_int), ("uid", ctypes.c_uint), ("status", ctypes.c_int),
            ("address", ctypes.c_void_p), ("value", ctypes.c_void_p), ("band", ctypes.c_long),
            ("reserved", ctypes.c_ulong * 7),
        ]

    _waitid = ctypes.CDLL(None, use_errno=True).waitid
    _waitid.argtypes = [ctypes.c_int, ctypes.c_uint, ctypes.POINTER(_DarwinSigInfo), ctypes.c_int]
    _waitid.restype = ctypes.c_int


def child_exit_code(pid, *, block):
    """Return a subprocess-style exit code, or None if still running in nonblocking mode.

    WNOWAIT keeps even a child that has already exited unreaped. Its owner can
    safely signal its remaining group and must then call wait() to reap it.
    """
    flags = os.WEXITED | os.WNOWAIT
    if not block:
        flags |= os.WNOHANG
    if hasattr(os, "waitid"):
        info = os.waitid(os.P_PID, pid, flags)
        if info is None or not info.si_pid:
            return None
        return info.si_status if info.si_code == os.CLD_EXITED else -info.si_status
    if sys.platform != "darwin":
        raise NotImplementedError("This supervisor requires POSIX waitid with WNOWAIT.")

    # Some Darwin Python distributions omit os.waitid while libSystem supplies
    # the same POSIX call. Retrying EINTR preserves blocking wait semantics.
    while True:
        record = _DarwinSigInfo()
        if _waitid(os.P_PID, pid, ctypes.byref(record), flags) == 0:
            if not record.pid:
                return None
            return record.status if record.code == os.CLD_EXITED else -record.status
        error = ctypes.get_errno()
        if error != errno.EINTR:
            raise OSError(error, os.strerror(error))


def signal_child_group(pid, sig):
    """Signal a group that the caller still owns through its unreaped leader."""
    try:
        os.killpg(pid, sig)
    except ProcessLookupError:
        pass
    except PermissionError:
        # Darwin returns EPERM even to the parent when every member is a zombie.
        # A remaining live member means this was a real permissions error.
        if sys.platform != "darwin":
            raise
        members = subprocess.check_output(["ps", "-axo", "pgid=,stat="], text=True, timeout=5)
        for line in members.splitlines():
            if line.strip():
                group, state = line.split()
                if group == str(pid) and not state.startswith("Z"):
                    raise
