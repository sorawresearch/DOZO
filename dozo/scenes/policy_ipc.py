"""One request in flight per scene: publish lossless RGB, then the matching sequence number."""

from contextlib import contextmanager
import json
import os
import subprocess
import time


def await_file(path, timeout, error_file=None):
    deadline = time.monotonic() + timeout
    while not path.is_file():
        if error_file and error_file.is_file():
            raise RuntimeError(json.loads(error_file.read_text())["error"])
        if time.monotonic() >= deadline:
            raise TimeoutError("Timed out waiting for " + path.name)
        time.sleep(0.04)


def predict(folder, rgb, step, timeout):
    from PIL import Image

    mailbox = folder / "policy-exchange"
    path = mailbox / f"{step}.png"
    partial = path.with_suffix(".part")
    Image.fromarray(rgb).save(partial, format="PNG")
    partial.replace(path)
    reply = mailbox / f"{step}.json"
    await_file(reply, timeout, mailbox / "error.json")
    result = json.loads(reply.read_bytes())
    if result["step"] != step:
        raise ValueError("Policy response belongs to a different camera exposure.")
    return result


@contextmanager
def inference_process(root, folder, plan, package, leases):
    from dozo.training import vla_runs

    profile = plan["policy_runtime"]
    model = plan["checkpoint"]
    limits = plan["settings"]["policy"]
    mailbox = folder / "policy-exchange"
    mailbox.mkdir(mode=0o700)
    # The VLA host and Isaac runtime use separate installed interpreters. Only
    # camera pixels and response vectors cross the scene container boundary.
    command = [
        profile["python"],
        "-m",
        "dozo.scenes.policy_inference",
        str(folder),
        str(vla_runs.run_path(root, model["id"])),
        model["digest"],
        model["instruction"],
        str(limits["steps"]),
        str(limits["timeout_s"]),
        *map(str, plan["settings"]["image_size_px"]),
    ]
    env = {
        **os.environ,
        "PYTHONPATH": str(package),
        "CUDA_VISIBLE_DEVICES": str(profile.get("gpu_uuid", profile["gpu_index"])),
        "HF_HUB_OFFLINE": "1",
        "TRANSFORMERS_OFFLINE": "1",
    }
    with (folder / "policy.log").open("wb") as log:
        proc = subprocess.Popen(
            command,
            cwd=package,
            env=env,
            stdin=subprocess.DEVNULL,
            pass_fds=leases,
            stdout=log,
            stderr=subprocess.STDOUT,
        )
        try:
            yield
            if proc.wait(timeout=10):
                raise RuntimeError("Policy inference failed. See the policy log.")
        finally:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()
