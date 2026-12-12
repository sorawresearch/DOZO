"""Run a vision-language target selector on a world-bound scene. The model call stays on the host."""

from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import subprocess
import threading

from dozo.data.integrity import digest_json

METHODS = ("visual-target",)
SELECTOR = "dozo.robot_learning.policies.agentic_robotics.grasp_target"


def identity(method):
    """Pin the selector source and the provider settings. A changed model or prompt is a new method."""
    from dozo.robot_learning.policies.agentic_robotics.profile import load_policy
    from dozo.robot_learning.policies.agentic_robotics import grasp_target
    from dozo.robot_learning.policies.agentic_robotics.agentic_policy_base import (
        agentic_policy_providers, agentic_policy_transport,
    )

    policy = load_policy()
    modules = (grasp_target, agentic_policy_transport, agentic_policy_providers)
    sources = [hashlib.sha256(Path(name).read_bytes()).hexdigest()
               for name in (__file__, *(module.__file__ for module in modules))]
    return {"id": method, "policy": policy, "digest": digest_json({"id": method, "policy": policy, "sources": sources})}


def target_center(plan, selection):
    """Intersect the ray of pixel (u, v) with the top face of the cube. Returns the cube centre in metres.

    The selector receives the calibrated camera and the authored height of the support. The
    horizontal position comes from its pixel alone.
    """
    import numpy as np
    from .world_camera import resized_intrinsics

    spec = plan["capture_camera"]
    k = np.asarray(resized_intrinsics(spec, plan["settings"]["image_size_px"]))
    pose = np.asarray(spec["world_from_color"], dtype=float)
    ray = pose[:3, :3] @ np.linalg.solve(k, [selection["u"], selection["v"], 1.0])
    cube = next(obj for obj in plan["scene"]["objects"] if obj["id"] == plan["target_id"])
    edge = plan["grasp"]["scene"]["cube_edge_m"] * cube["scale"][2]
    top = cube["position_m"][2] + edge
    if ray[2] >= 0:
        raise ValueError("The selected pixel does not view the support.")
    point = pose[:3, 3] + ray * (top - pose[2, 3]) / ray[2]
    return np.array([point[0], point[1], top - edge / 2])


def select(folder, plan, rgb):
    """Called in the simulator process. Returns the host reply and the grounded centre, or None."""
    from .policy_ipc import predict

    reply = predict(folder, rgb, 0, plan["method"]["policy"]["episode_wall_time_s"])
    selection = reply["decision"]["arguments"]
    try:
        center = target_center(plan, selection).tolist() if selection["found"] else None
    except ValueError:
        center = None
    return reply, center


def answer(root, folder, plan, package):
    from .policy_ipc import await_file, notify

    mailbox = folder / "policy-exchange"
    wall = plan["method"]["policy"]["episode_wall_time_s"]
    try:
        await_file(mailbox / "0.png", plan["settings"]["preview_safety_timeout_s"], hint=mailbox / "frames.ready")
        config = folder / "method-policy.json"
        config.write_text(json.dumps(plan["method"]["policy"]))
        raw = subprocess.check_output(
            [root / "runtime/.venv/bin/python", "-m", SELECTOR, mailbox / "0.png", "--config", config],
            cwd=package, env={**os.environ, "PYTHONPATH": str(package)}, text=True, stdin=subprocess.DEVNULL, timeout=wall)
        name, reply = "0.json", {"step": 0, **json.loads(raw)}
    except TimeoutError:
        return  # The simulator stopped before its first exposure.
    except Exception as exc:
        name, reply = "error.json", {"error": "Target selection failed: " + str(exc)[-800:]}
    partial = mailbox / (name + ".part")
    partial.write_text(json.dumps(reply))
    partial.replace(mailbox / name)
    notify(mailbox / "replies.ready")


@contextmanager
def inference_process(root, folder, plan, package):
    from .policy_ipc import notifications

    mailbox = folder / "policy-exchange"
    mailbox.mkdir(mode=0o700)
    with notifications(mailbox):
        # ponytail: one request per run, so a thread on the worker replaces a sidecar process.
        threading.Thread(target=answer, args=(root, folder, plan, package), daemon=True).start()
        yield
