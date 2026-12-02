"""Run concurrent CPU training workers against one DOZO deployment."""
from __future__ import annotations

import argparse
from contextlib import ExitStack
import subprocess
import multiprocessing
import os
from pathlib import Path
import signal
import time
import uuid

from .recipes import REGISTERED
from . import numerical_cuda
from dozo.core.paths import PACKAGE_ROOT
from dozo.core.research_config import ConfigChanged, ConfigError, research_config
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
    checkpoint = queue.checkpoint(source, for_admitted_job=True) if source else {}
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
        return  # Last complete epoch is already durable; the service can release its claim.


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


def run_once(queue, owner, should_stop=None):
    """Claim an eligible job; CPU workers never run a CUDA optimizer locally."""
    with ExitStack() as stack:
        reservation = cuda_reservation(queue, stack)
        job = queue.claim(owner, device="CUDA", identity=reservation[1]) if reservation else None
        if not job:
            stack.close()
            job = queue.claim(owner)
        if not job:
            return False
        try:
            if job["compute_device"] == "CUDA":
                run_cuda_claim(queue, owner, job, reservation[0], should_stop)
            else:
                train_claim(queue, owner, job, should_stop)
        except (ConfigChanged, ConfigError):
            raise
        except LeaseLost:
            pass
        except Exception as exc:
            queue.fail(owner, job["id"], exc)
        return True


def consume(root, stop, expected_revision):
    # systemd can signal just the parent or the entire process group. A signal
    # handler must never acquire a lock held by an interrupted/killed process.
    def request_stop(*_):
        stop.value = 1

    signal.signal(signal.SIGTERM, request_stop)
    signal.signal(signal.SIGINT, request_stop)
    def should_stop():
        return bool(stop.value)

    queue = TrainingQueue(root)
    if queue.config.revision != expected_revision:
        raise ConfigChanged("Research settings changed during worker startup")
    owner = f"cpu-{os.getpid()}-{uuid.uuid4().hex[:8]}"
    seen = 0.0
    try:
        while not should_stop():
            if time.monotonic() - seen >= queue.config.training.heartbeat_seconds:
                queue.heartbeat(owner)
                seen = time.monotonic()
            if run_once(queue, owner, should_stop):
                queue.heartbeat(owner)
                seen = time.monotonic()
            else:
                time.sleep(queue.config.training.idle_seconds)
    finally:
        queue.disconnect(owner)


def main():
    config = research_config()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--workers", type=int, default=config.training.workers, choices=range(1, config.training.workers + 1))
    parser.add_argument("--cuda-job", help="Run this claimed numerical fine-tune in the CUDA interpreter")
    parser.add_argument("--owner", help="Queue lease owner of the CUDA job")
    args = parser.parse_args()
    if args.cuda_job or args.owner:
        if not (args.cuda_job and args.owner):
            parser.error("--cuda-job and --owner must be provided together")
        queue = TrainingQueue(args.root)
        job = queue.get(args.cuda_job)
        if job["compute_device"] != "CUDA" or job["worker_id"] != args.owner or job["state"] != "running":
            raise ValueError("Expected a running CUDA job held by the specified owner")
        try:
            train_claim(queue, args.owner, job)
        except (ConfigChanged, ConfigError):
            # The supervisor releases the lease; the next claim resumes a committed epoch.
            raise SystemExit(os.EX_TEMPFAIL)
        except LeaseLost:
            return
        except Exception as exc:
            queue.fail(args.owner, args.cuda_job, exc)
            raise
        return
    # Initialize WAL before spawning; workers each open their own connection.
    TrainingQueue(args.root)
    ctx = multiprocessing.get_context("spawn")
    # All writers only ever flip this one-byte flag from zero to one.
    stop = ctx.Value("b", 0, lock=False)

    def request_stop(*_):
        stop.value = 1

    signal.signal(signal.SIGTERM, request_stop)
    signal.signal(signal.SIGINT, request_stop)
    children = [ctx.Process(target=consume, args=(args.root, stop, config.revision)) for _ in range(args.workers)]
    for child in children:
        child.start()
    try:
        while not stop.value:
            time.sleep(0.2)
            if not stop.value and not all(child.is_alive() for child in children):
                raise RuntimeError("Training worker exited; restarting the service will recover its lease")
    finally:
        stop.value = 1
        deadline = time.monotonic() + config.training.shutdown_grace_seconds
        for child in children:
            child.join(timeout=max(0, deadline - time.monotonic()))
        for child in children:
            if child.is_alive():
                child.kill()
        for child in children:
            child.join(timeout=1)


if __name__ == "__main__":
    main()
