"""Keep a scene's GPU and owner leases until its native process group is gone.

The HTTP service transfers both locked FDs to this process. Its only child is
the supervisor, which starts a new session containing the VLA process, native
runtime and encoders. Keep the supervisor PID *unreaped* during cleanup so its
group ID cannot be reassigned to an unrelated process.
"""

import argparse
from pathlib import Path
import signal
import subprocess
import sys
import time

from dozo.core.child_process import child_exit_code, signal_child_group
from dozo.scenes import runtime
from dozo.training.vla_runs import read, write


def remove_container(identity, settings):
    # docker run executes via the daemon. Killing its client cannot prove that
    # the exact run's container stopped. Retain the GPU lease if the daemon is
    # temporarily unavailable instead of treating a failed removal as success.
    if not runtime.RUN_ID.fullmatch(identity):
        raise ValueError("Invalid native container identity")
    name = "dozo-" + identity
    while True:
        try:
            result = subprocess.run(
                ["docker", "rm", "-f", name],
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                timeout=settings["command_timeout_s"],
            )
            if not result.returncode or "no such container" in result.stderr.lower():
                return
            print("Waiting for container cleanup:", result.stderr.strip(), flush=True)
        except (OSError, subprocess.TimeoutExpired) as error:
            print("Waiting for container cleanup:", error, flush=True)
        time.sleep(settings["retry_delay_s"])


def supervise(root, identity, leases):
    folder = runtime.run_folder(root, identity)
    plan = read(folder / "plan.json")
    worker = subprocess.Popen(
        [
            sys.executable,
            "-m",
            "dozo.scenes.runtime",
            str(root),
            identity,
            "--leases",
            *map(str, leases),
        ],
        start_new_session=True,
        stdin=subprocess.DEVNULL,
        pass_fds=leases,
    )

    def shutdown(_signal, _frame):
        # waitid resumes after the handler. The PID is still our unreaped child.
        signal_child_group(worker.pid, signal.SIGKILL)

    previous = {
        sig: signal.signal(sig, shutdown) for sig in (signal.SIGTERM, signal.SIGINT)
    }
    try:
        return_code = child_exit_code(worker.pid, block=True)
        # An encoder or inference descendant may outlive even an orderly error.
        # This session belongs exclusively to the unreaped supervisor.
        shutdown(None, None)
        try:
            job = read(folder / "job.json")
        finally:
            if plan["engine"] == "isaac" and (
                return_code != 0
                or (folder / "container-cleanup-required").exists()
            ):
                remove_container(identity, plan["settings"]["container_cleanup"])
        if job["state"] in runtime.ACTIVE:
            job.update(
                state="interrupted",
                stage="Interrupted",
                updated_at=time.time(),
                error="The scene supervisor exited before finalization. Its native processes were stopped.",
            )
            write(folder / "job.json", job)
    finally:
        worker.wait()
        for sig, handler in previous.items():
            signal.signal(sig, handler)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("id")
    parser.add_argument("leases", nargs="+", type=int)
    args = parser.parse_args()
    supervise(args.root, args.id, tuple(args.leases))
