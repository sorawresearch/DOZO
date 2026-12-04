"""Own the recipe process group and its leases until even an interrupted supervisor is gone."""
import importlib.metadata
import json
import os
from pathlib import Path
import platform
import signal
import subprocess
import sys
import time

from dozo.core.execution_revision import execution_revision
from dozo.core.paths import PACKAGE_ROOT
from dozo.core.records import write_json


def run(parent, folder, command):
    stopping = False
    def stop(_signum, _frame):
        nonlocal stopping
        stopping = True
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    versions = {}
    for name in ("numpy", "scipy", "torch", "mujoco", "isaacsim"):
        try:
            versions[name] = importlib.metadata.version(name)
        except importlib.metadata.PackageNotFoundError:
            pass
    expected = json.loads((folder / "job.json").read_bytes()).get("code_revision") or {}
    observed = execution_revision(PACKAGE_ROOT, command[1]) or {}
    changed = expected.get("source") in ("checkout-runtime", "installed-runtime") and expected["revision"] != observed.get("revision")
    write_json(folder / ".runtime-environment", {"python": sys.version, "executable": sys.executable,
               "system": platform.system(), "machine": platform.machine(), "packages": versions,
               "code_revision": observed, "code_changed": changed})
    if changed:
        return 1
    if stopping or os.getppid() != parent:
        return 1
    child = subprocess.Popen([sys.executable, *command], stdin=subprocess.DEVNULL)
    try:
        while not stopping and os.getppid() == parent:
            result = child.poll()
            if result is not None:
                return result if result >= 0 else 128 - result
            time.sleep(0.05)
        return 1
    finally:
        if child.poll() is None or os.getppid() != parent:
            # The guard leads this session. Its supervisor can also clean up if the guard dies first.
            os.killpg(os.getpgrp(), signal.SIGKILL)


if __name__ == "__main__":
    raise SystemExit(run(int(sys.argv[1]), Path(sys.argv[2]), sys.argv[3:]))
