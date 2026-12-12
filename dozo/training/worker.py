"""Run concurrent CPU training workers against one DOZO deployment."""
from __future__ import annotations

import argparse
import logging
from contextlib import ExitStack, contextmanager
import subprocess
import os
from pathlib import Path
import select
import signal
import sys
import time
import uuid

from .recipes import REGISTERED
from . import numerical_cuda
from dozo.core.paths import PACKAGE_ROOT
from dozo.core.service_logging import configure
from dozo.core.research_config import ArchivedConfigError, ConfigChanged, ConfigError, research_config
from .queue import LeaseLost, TrainingQueue


def train_claim(queue, owner, job, should_stop=None):
    from dozo.data import DatasetStore
    store = DatasetStore(queue.root, queue.config)
    manifest = store.get(job["version_id"])
    if manifest["digest"] != job["dataset_digest"]:
        raise ValueError("Dataset version does not match the pinned manifest digest")
    recipe = REGISTERED[job["recipe"]]
    if manifest["channel"] != recipe.channel:
        raise ValueError("Dataset channel is incompatible with this training recipe")
    if not manifest["splits"]["train"]:
        raise ValueError("Selected version has no training transitions")

    renewed = time.monotonic()
    queue.heartbeat(owner, job["id"])

    def heartbeat():
        nonlocal renewed
        if should_stop and should_stop():
            raise WorkerStopping()
        now = time.monotonic()
        if now - renewed >= queue.config.training.heartbeat_seconds:
            queue.heartbeat(owner, job["id"])
            renewed = now

    def samples(split=None):
        # A recipe may request a fresh pass for every epoch. Verify each fully
        # consumed split independently and heartbeat between records.
        counts = {key: 0 for key in manifest["splits"] if split is None or key == split}
        for example in store.samples(job["version_id"], split):
            heartbeat()
            counts[example["split"]] += 1
            yield example
        if any(n != manifest["splits"][key] for key, n in counts.items()):
            raise ValueError("Sample counts differ from immutable dataset manifest")

    # On recovery prefer this job's last committed epoch over its parent.
    source = job["id"] if job["has_checkpoint"] else job["parent_job_id"]
    checkpoint = queue.checkpoint(source, for_admitted_job=True, child_version=manifest) if source else {}
    if checkpoint and (checkpoint.get("schema"), checkpoint.get("channel")) != (recipe.schema, recipe.channel):
        raise ValueError("Checkpoint schema or data channel is incompatible with this recipe")
    shards = sorted(set(checkpoint.get("training_shards", [])) | {
        s["channel_sha256"] for s in manifest["sources"] if s["split"] == "train"
    })
    try:
        store.require_verified(job["version_id"], heartbeat=heartbeat)
        prepare = recipe.prepare_cuda if job["compute_device"] == "CUDA" else recipe.prepare
        if prepare is None:
            raise ValueError("This recipe has no CUDA optimizer")
        update = prepare(samples, checkpoint, heartbeat)
        for epoch in range(job["epoch"] + 1, job["epochs"] + 1):
            heartbeat()
            scores, model_state = update(epoch, job["learning_rate"])
            heartbeat()
            metrics = {**scores, "epoch": epoch, "train_samples": manifest["splits"]["train"],
                       "validation_samples": manifest["splits"]["validation"]}
            queue.save_epoch(owner, job, metrics, model_state, shards)
    except WorkerStopping:
        return False  # Last complete epoch is durable; the service releases the claim.
    return True


class WorkerStopping(Exception):
    """Interrupt a recipe inside its streaming pass when the service stops."""


def cuda_reservation(queue, stack):
    # An idle queue must not create a CUDA context. A busy GPU leaves these jobs
    # queued while CPU-only jobs can progress independently.
    pending = queue.pending_cuda()
    if not pending:
        return None
    from dozo.training import gpu_devices
    for candidate in pending:
        uid = candidate["gpu_uuid"]
        with ExitStack() as attempt:
            try:
                fds = attempt.enter_context(gpu_devices.reservation(queue.root, [uid] if uid else None))
            except ConfigChanged:
                continue
            probe = (lambda: numerical_cuda.device_status(uid)) if uid else None
            if numerical_cuda.readiness(probe)["ready"]:
                stack.enter_context(attempt.pop_all())
                return fds, candidate["id"]
    return None


def run_cuda_claim(queue, owner, job, leases, should_stop):
    python, index = numerical_cuda.runtime()
    command = [python, "-m", "dozo.training.worker", "--root", str(queue.root),
               "--cuda-job", job["id"], "--owner", owner]
    # The child releases its CUDA context when it exits; it inherits the GPU
    # lock even if its supervisor dies. The queue still fences stale owners.
    env = {**os.environ, "PYTHONPATH": str(PACKAGE_ROOT), "CUDA_VISIBLE_DEVICES": job.get("gpu_uuid") or str(index)}
    with subprocess.Popen(command, cwd=PACKAGE_ROOT, env=env, pass_fds=leases) as child:
        while child.poll() is None:
            if should_stop and should_stop():
                child.terminate()
                try:
                    child.wait(timeout=queue.config.training.heartbeat_seconds)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait()
                return
            try:
                child.wait(timeout=queue.config.training.idle_seconds)
            except subprocess.TimeoutExpired:
                pass
        if child.returncode == os.EX_TEMPFAIL:
            raise ConfigChanged("Research settings changed during CUDA training")
        if child.returncode:
            raise RuntimeError("CUDA training worker failed. See the training service log.")


def pending_devices(queue, limit):
    """Read only eligible rows; the transaction in claim still decides ownership."""
    with queue._db() as db:
        return [row[0] for row in db.execute(
            """SELECT compute_device FROM jobs WHERE state='queued'
               OR (state='running' AND lease_until<?) LIMIT ?""", (time.time(), limit))]


def _run_one(queue, owner, should_stop=None):
    if not pending_devices(queue, 1):
        return "empty"
    with ExitStack() as stack:
        reservation = cuda_reservation(queue, stack)
        try:
            job = queue.claim(owner, device="CUDA", identity=reservation[1]) if reservation else None
            if not job:
                stack.close()
                job = queue.claim(owner)
        except ArchivedConfigError:
            return "handled"  # The claim transaction already recorded the failed attempt.
        if not job:
            return "busy"
        try:
            if job["compute_device"] == "CUDA":
                run_cuda_claim(queue, owner, job, reservation[0], should_stop)
            elif train_claim(queue, owner, job, should_stop):
                return "completed_cpu"
        except ArchivedConfigError as exc:
            # A pinned dataset or parent can depend on a different settings revision.
            queue.fail(owner, job["id"], exc)
        except (ConfigChanged, ConfigError):
            raise
        except LeaseLost:
            pass
        except Exception as exc:
            logging.getLogger(__name__).exception("Training failed", extra={"job_id": job["id"]})
            queue.fail(owner, job["id"], exc)
        return "handled"


def run_once(queue, owner, should_stop=None):
    """Report whether a job was claimed, including failed or cancelled attempts."""
    return _run_one(queue, owner, should_stop) in ("completed_cpu", "handled")


def shutdown_requested():
    stopping = False

    def request_stop(*_):
        nonlocal stopping
        stopping = True

    signal.signal(signal.SIGTERM, request_stop)
    signal.signal(signal.SIGINT, request_stop)
    return lambda: stopping


def consume(root, expected_revision, owner):
    stopping = shutdown_requested()
    queue = TrainingQueue(root)
    if queue.config.revision != expected_revision:
        raise ConfigChanged("Research settings changed during worker startup")
    progressed = False
    from dozo.core.node_policy import read_policy
    warm_until = next_idle_heartbeat = 0
    try:
        with demand_wait(queue.lock_path) as wait:
            queue.heartbeat(owner)
            while not stopping():
                outcome = _run_one(queue, owner, stopping)
                if outcome == "busy":
                    raise SystemExit(os.EX_TEMPFAIL)  # A competing slot or GPU holder won.
                if outcome == "empty":
                    now = time.monotonic()
                    remaining = warm_until - now
                    if remaining <= 0:
                        break
                    if now >= next_idle_heartbeat:
                        queue.heartbeat(owner)
                        next_idle_heartbeat = now + queue.config.training.heartbeat_seconds
                    wait(min(remaining, queue.config.training.idle_seconds))
                    continue
                progressed = True
                now = time.monotonic()
                warm_until = now + read_policy(root)["values"]["cpu_keep_warm_s"] if outcome == "completed_cpu" else 0
                next_idle_heartbeat = now + queue.config.training.heartbeat_seconds
        if not progressed and not stopping():
            raise SystemExit(os.EX_TEMPFAIL)
    finally:
        queue.disconnect(owner)


def _file_event_wait(path, handles):
    if hasattr(select, "kqueue"):
        marker = handles.enter_context(path.open("rb"))
        events = select.kqueue()
        handles.callback(events.close)
        change = select.kevent(marker.fileno(), filter=select.KQ_FILTER_VNODE,
                               flags=select.KQ_EV_ADD | select.KQ_EV_CLEAR, fflags=select.KQ_NOTE_ATTRIB)
        events.control([change], 0, 0)
        return lambda timeout: events.control(None, 1, timeout)
    if sys.platform.startswith("linux"):
        import ctypes
        libc = ctypes.CDLL(None, use_errno=True)
        fd = libc.inotify_init1(os.O_CLOEXEC | os.O_NONBLOCK)
        if fd < 0:
            raise OSError(ctypes.get_errno(), "inotify_init1")
        handles.callback(os.close, fd)
        if libc.inotify_add_watch(fd, os.fsencode(path), 0x00000004) < 0:  # IN_ATTRIB from utime
            raise OSError(ctypes.get_errno(), "inotify_add_watch")
        events = select.poll()
        events.register(fd, select.POLLIN)
        def wait(timeout):
            if events.poll(max(1, int(timeout * 1000 + 0.999))):
                os.read(fd, 4096)
        return wait
    return time.sleep


@contextmanager
def demand_wait(path):
    with ExitStack() as handles:
        try:
            wait = _file_event_wait(path, handles)
        except (OSError, AttributeError, ValueError):
            handles.close()
            wait = time.sleep
        def until_change(timeout):
            nonlocal wait
            try:
                wait(timeout)
            except (OSError, ValueError):
                handles.close()
                wait = time.sleep
                wait(timeout)
        yield until_change


def supervise(queue, slots):
    config = queue.config
    interval = config.training.heartbeat_seconds
    stopping = shutdown_requested()
    prefix = f"cpu-{os.getpid()}-{uuid.uuid4().hex[:8]}"
    owners = [f"{prefix}-{i}" for i in range(slots)]
    children = {}
    retry_after = {}

    try:
        # A persistent reader observes committed changes even when the writer is a
        # different gateway. A timed recheck also finds expired leases after a crash.
        with demand_wait(queue.lock_path) as wait, queue._db() as monitor:
            generation, next_heartbeat = None, 0
            while not stopping():
                now = time.monotonic()
                ended = [owner for owner, proc in children.items() if proc.poll() is not None]
                for owner in ended:
                    proc = children.pop(owner)
                    code = proc.returncode
                    if code not in (0, os.EX_TEMPFAIL):
                        raise RuntimeError("Training worker exited unexpectedly")
                    retry_after[owner] = now + interval if code else now
                idle = [owner for owner in owners if owner not in children]
                due = now >= next_heartbeat
                if due or ended:
                    for owner in (idle if due else ended):
                        # Idle slots are serviced by the supervisor; active slots
                        # heartbeat from the real executor and renew their own leases.
                        queue.heartbeat(owner)
                    if due:
                        next_heartbeat = now + interval
                current = monitor.execute("PRAGMA data_version").fetchone()[0]
                if idle and (due or ended or generation != current):
                    pending = pending_devices(queue, len(idle))
                    for owner in idle:
                        if not pending:
                            break
                        if retry_after.get(owner, 0) > now and "CPU" not in pending:
                            continue
                        children[owner] = subprocess.Popen(
                            [sys.executable, "-m", "dozo.training.worker", "--root", queue.root,
                             "--execute-slot", owner, config.revision], cwd=PACKAGE_ROOT)
                        pending.pop()
                generation = current
                wait(config.training.idle_seconds)
    finally:
        deadline = time.monotonic() + config.training.shutdown_grace_seconds
        for proc in children.values():
            proc.terminate()
        for proc in children.values():
            try:
                proc.wait(timeout=max(0, deadline - time.monotonic()))
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
        for owner in owners:
            queue.disconnect(owner)


def main():
    config = research_config()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--workers", type=int, default=config.training.workers, choices=range(1, config.training.workers + 1))
    parser.add_argument("--cuda-job", help="Run this claimed numerical fine-tune in the CUDA interpreter")
    parser.add_argument("--owner", help="Queue lease owner of the CUDA job")
    parser.add_argument("--execute-slot", nargs=2, metavar=("OWNER", "REVISION"), help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.execute_slot:
        owner, revision = args.execute_slot
        return consume(args.root, revision, owner)
    if args.cuda_job or args.owner:
        if not (args.cuda_job and args.owner):
            parser.error("--cuda-job and --owner must be provided together")
        queue = TrainingQueue(args.root)
        try:
            job = queue.get(args.cuda_job)
        except ArchivedConfigError as exc:
            queue.fail(args.owner, args.cuda_job, exc)
            return
        if job["compute_device"] != "CUDA" or job["worker_id"] != args.owner or job["state"] != "running":
            raise ValueError("Expected a running CUDA job held by the specified owner")
        try:
            train_claim(queue, args.owner, job)
        except ArchivedConfigError as exc:
            queue.fail(args.owner, args.cuda_job, exc)
        except (ConfigChanged, ConfigError):
            # The supervisor releases the lease; the next claim resumes a committed epoch.
            raise SystemExit(os.EX_TEMPFAIL)
        except LeaseLost:
            return
        except Exception as exc:
            logging.getLogger(__name__).exception("CUDA training failed", extra={"job_id": args.cuda_job})
            queue.fail(args.owner, args.cuda_job, exc)
            raise SystemExit(1) from None
        return
    supervise(TrainingQueue(args.root), args.workers)


if __name__ == "__main__":
    configure("training")
    main()
