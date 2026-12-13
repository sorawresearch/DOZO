"""Supervise a simulation-only policy improvement campaign from a pinned native recording.

web/world_study_api.py lists, starts and cancels campaigns under /api/scenes/worlds/studies/jobs.
Each campaign keeps its job.json, frozen inputs and supervisor.log in
var/dozo/world-study-jobs/campaign-<id>/. Run as a module, this file is the detached worker that
launch() starts with the campaign's worker lock and the simulation GPU lease.
"""
import argparse
import fcntl
import hashlib
import json
import os
from contextlib import ExitStack
from pathlib import Path
import re
import signal
import subprocess
import threading
import time
import uuid

from dozo.core.records import write_json
from dozo.data.native import open_native
from dozo.core.paths import CONFIG_DIR, PACKAGE_ROOT
from dozo.core.research_config import ConfigChanged
from dozo.scenes import runtime
from dozo.scenes.astra import PROFILE
from dozo.scenes.tasks import GraspYellowCube
from dozo.scenes.world_studies import publish, studies
from dozo.simulation.protocols import digest
from dozo.training import gpu_devices

ACTIVE = {"starting", "running"}
JOB = re.compile(r"campaign-[a-f0-9]{32}")


def directory(root):
    """Return the folder that holds every campaign under ``root``."""
    return Path(root) / "var/dozo/world-study-jobs"


def status(folder):
    """Return a campaign's job record, marking it interrupted when its worker has exited.

    A live worker holds ``worker.lock``. When an active job's lock can be taken, the worker is
    gone, so the record is rewritten as interrupted and its trial evidence is kept.
    """
    with open_native(folder / "job.json") as stream:
        job = json.load(stream)
    if job["state"] in ACTIVE:
        with (folder / "worker.lock").open("rb") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return job
            # Reread under the lock: the worker may have finished between the two reads.
            job = json.loads((folder / "job.json").read_bytes())
            if job["state"] in ACTIVE:
                job.update(state="interrupted", message="The campaign worker stopped. The original trial evidence is retained.")
                write_json(folder / "job.json", job)
    return job


def jobs(root, workspace):
    """Return the campaigns of ``workspace``, newest first, with exited workers detected.

    The caller still hides campaigns whose recording or scenes are not visible.
    """
    folder = directory(root)
    if not folder.exists():
        return []
    records = [status(p.parent) for p in folder.glob("campaign-*/job.json")]
    return sorted((r for r in records if r["workspace"] == workspace), key=lambda r: r["created"], reverse=True)


def launch(root, scope, recording, prior=None, transfer=None):
    """Start a campaign from a completed MuJoCo yellow-cube demonstration and return its job record.

    ``scope`` is the request's ``workspace_scope.Scope``: the recording, its scene, a transfer
    scene and the prior study's runs and scenes must be visible in the active workspace
    (``scope.require`` raises ``ScopeDenied``). ``prior`` is the ID of a verified skill study in
    the same workspace. ``transfer`` is ``{"scene_id", "calibration_id"}`` naming a reconstructed
    scene and contact calibration to freeze for the integrated stage.

    Only one campaign runs at a time, and it needs the simulation GPU lease; either conflict
    raises ``ConfigChanged``. Raises ValueError for invalid inputs, missing native environments or
    a vision agent that is not signed in. The wall-time deadline is ``campaign_timeout_s`` from the
    World transfer profile, and the learning seed derives from the campaign ID.
    """
    if not isinstance(recording, str) or not runtime.RUN_ID.fullmatch(recording):
        raise ValueError("Choose a native demonstration recording.")
    scope.require("scene-run", recording)
    source = runtime.run_folder(root, recording)
    job = runtime.status(source)
    scope.require("scene", job["scene_id"])
    with open_native(source / "plan.json") as stream:
        plan = json.load(stream)
    if (job.get("id") != recording or plan.get("engine") != "mujoco" or plan.get("mode") != "demonstrate"
            or plan.get("settings", {}).get("task_id") != GraspYellowCube.id or job["state"] != "completed" or job["mode"] != "demonstrate" or job["task_id"] != GraspYellowCube.id
            or job["engine"] != "mujoco" or digest(plan) != job["plan_digest"]
            or plan["scene"]["id"] != job["scene_id"]):
        raise ValueError("Select a completed MuJoCo yellow-cube demonstration with its original scene plan.")
    frozen_transfer = None
    if transfer is not None:
        if not isinstance(transfer, dict) or set(transfer) != {"scene_id", "calibration_id"} or not all(
                isinstance(value, str) for value in transfer.values()):
            raise ValueError("Choose both a reconstructed scene and contact calibration.")
        from dozo.scenes.world_study_transfer import prepare
        frozen_transfer = prepare(root, scope, transfer["scene_id"], transfer["calibration_id"])
    card = None
    if prior is not None:
        if not isinstance(prior, str) or not re.fullmatch(r"study-[a-f0-9]{64}", prior):
            raise ValueError("Choose a published skill from this workspace.")
        study = studies(root, scope.workspace, prior)
        for field, kind in (("source_run","scene-run"),("scene_id","scene"),("transfer_scene_id","scene")):
            if study.get(field):
                scope.require(kind, study[field])
        card = study.get("card")
        if not card or card.get("status") != "verified":
            raise ValueError("Select a development-validated skill from this workspace.")
    cfg = json.loads((CONFIG_DIR / PROFILE).read_bytes())
    folder = directory(root)
    folder.mkdir(parents=True, exist_ok=True)
    with ExitStack() as stack:
        guard = stack.enter_context((folder / "launch.lock").open("a"))
        fcntl.flock(guard, fcntl.LOCK_EX)
        if any(status(p.parent)["state"] in ACTIVE for p in folder.glob("campaign-*/job.json")):
            raise ConfigChanged("A world learning campaign is already running.")
        logs = root / "logs"
        logs.mkdir(exist_ok=True)
        lease = stack.enter_context((logs / "simulation-gpu.lock").open("a"))
        try:
            fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ConfigChanged("The research GPU is reserved by another run.") from None
        index = gpu_devices.simulation_index()
        gpu, = gpu_devices.allocation(gpu_devices.inventory(refresh=True), [index], index, distributed=False)
        python = root / ".mujoco-venv/bin/python"
        if not all(p.is_file() for p in (python, root / ".openvla-venv/bin/python", root / "bin/codex")):
            raise ValueError("Install the native simulator, CUDA learner and vision agent on the Simulation Computer.")
        env = dict(os.environ, PYTHONPATH=str(PACKAGE_ROOT), CUDA_VISIBLE_DEVICES=gpu["uuid"])
        try:
            authenticated = subprocess.run([str(root / "bin/codex"), "login", "status"], env=env,
                                           stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                           stderr=subprocess.DEVNULL, timeout=10).returncode == 0
        except (OSError, subprocess.TimeoutExpired):
            authenticated = False
        if not authenticated:
            raise ValueError("Sign in to the vision agent as the research gateway service user, then retry.")
        identity = "campaign-" + uuid.uuid4().hex
        target = folder / identity
        target.mkdir(mode=0o700)
        now = time.time()
        item = {"id": identity, "state":"starting", "stage":"commit", "workspace":scope.workspace,
                "recording":recording, "scene_id":job["scene_id"], "created":now, "deadline":now+cfg["campaign_timeout_s"]}
        write_json(target / "reference-plan.json", plan)
        if frozen_transfer:
            item["transfer_scene_id"] = transfer["scene_id"]
            write_json(target / "transfer-input.json", frozen_transfer)
        if card:
            write_json(target / "prior-skill.json", card)
        profile = json.loads((CONFIG_DIR / "robot_learning/policies/agentic_robotics/world_learning/world-learning.json").read_bytes())
        profile["seed"] = int(hashlib.sha256(identity.encode()).hexdigest()[:8], 16)
        write_json(target / "world-learning.json", profile)
        # The worker inherits both locked file descriptions, so the worker lock and the GPU lease
        # stay held after this request closes its own copies.
        with (target / "worker.lock").open("a") as lock, (target / "supervisor.log").open("wb") as log:
            fcntl.flock(lock, fcntl.LOCK_EX)
            write_json(target / "job.json", item)
            try:
                child = subprocess.Popen([str(python), "-m", "dozo.scenes.world_study_jobs", str(root), identity,
                                  str(lock.fileno()), str(lease.fileno())], pass_fds=(lock.fileno(), lease.fileno()), cwd=PACKAGE_ROOT,
                                 start_new_session=True, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
                                 env=env)
                # Reap the detached worker when it exits.
                threading.Thread(target=child.wait, daemon=True).start()
            except OSError:
                write_json(target / "job.json", dict(item, state="failed", message="Could not start the native worker."))
                raise
        return item


def stop(root, identity, scope):
    """Request cancellation of a campaign in the caller's workspace and return its record.

    Unknown IDs and campaigns of another workspace raise FileNotFoundError; the recording and
    scenes must still be visible (``ScopeDenied``). Cancellation writes a ``cancel`` marker that
    the worker checks every second.
    """
    if not JOB.fullmatch(identity):
        raise FileNotFoundError("Unknown campaign.")
    folder = directory(root) / identity
    item = status(folder)
    if item["workspace"] != scope.workspace:
        raise FileNotFoundError("Unknown campaign.")
    scope.require("scene-run", item["recording"])
    scope.require("scene", item["scene_id"])
    if item.get("transfer_scene_id"):
        scope.require("scene", item["transfer_scene_id"])
    if item["state"] in ACTIVE:
        (folder / "cancel").touch()
    return item


def supervise(root, identity, lockfd, leasefd):
    """Run the campaign stages in the detached worker and record the outcome in job.json.

    Stages are commit, develop and heldout, plus integrated when a transfer scene was frozen.
    Each runs ``world_learning_campaign`` in its own process group. The worker polls once per
    second for the cancel marker and the deadline. On cancellation, timeout or failure it sends
    SIGTERM to the stage's group, waits up to 5 s, then SIGKILLs the group. On success it publishes
    the study. ``lockfd`` and ``leasefd`` are the inherited worker lock and GPU lease; both are
    closed when the worker finishes.
    """
    folder = directory(root) / identity
    item = json.loads((folder / "job.json").read_bytes())
    child = None
    try:
        stages = ["commit", "develop", "heldout"]
        if item.get("transfer_scene_id"):
            stages.append("integrated")
        for stage in stages:
            if (folder / "cancel").exists():
                item["state"] = "cancelled"
                raise RuntimeError("Campaign cancelled before the next stage.")
            item.update(state="running", stage=stage)
            write_json(folder / "job.json", item)
            cmd = [str(root/".mujoco-venv/bin/python"), "-m", "dozo.robot_learning.policies.agentic_robotics.world_learning.world_learning_campaign",
                   stage, str(folder), "--root", str(root), "--lease-fd", str(leasefd)]
            if stage == "integrated":
                cmd.extend(["--external-plans", str(folder / "sealed-cousins.json")])
            child = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, start_new_session=True, pass_fds=(lockfd, leasefd))
            while child.poll() is None:
                if (folder / "cancel").exists() or time.time() >= item["deadline"]:
                    item["state"] = "cancelled" if (folder / "cancel").exists() else "failed"
                    raise RuntimeError("Campaign cancelled or the configured wall-time limit was reached.")
                time.sleep(1)
            if child.returncode:
                raise RuntimeError(f"The {stage} stage exited with status {child.returncode}.")
            if stage == "commit" and item.get("transfer_scene_id"):
                from dozo.scenes.world_study_transfer import write_plans
                write_plans(folder)
        study = publish(root, item["workspace"], folder, "Policy improvement · " + identity[-8:],
                        source_run=item["recording"], scene_id=item["scene_id"], transfer_scene_id=item.get("transfer_scene_id"))
        item.update(state="completed", stage="published", study=study)
    except Exception as exc:
        if child and child.poll() is None:
            try:
                os.killpg(child.pid, signal.SIGTERM)
                try:
                    child.wait(5)
                finally:
                    # A learner or vision-agent grandchild can outlive the stage leader.
                    os.killpg(child.pid, signal.SIGKILL)
            except (ProcessLookupError, subprocess.TimeoutExpired):
                pass
            child.wait()
        item.update(state="cancelled" if item["state"] == "cancelled" else "failed", message=str(exc))
    finally:
        write_json(folder / "job.json", item)
        os.close(leasefd)
        os.close(lockfd)


# Worker entry point used by launch(): the launch root, campaign ID and two inherited descriptors.
if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("identity")
    parser.add_argument("lockfd", type=int)
    parser.add_argument("leasefd", type=int)
    args = parser.parse_args()
    if not JOB.fullmatch(args.identity):
        raise SystemExit("Invalid campaign ID.")
    supervise(args.root, args.identity, args.lockfd, args.leasefd)
