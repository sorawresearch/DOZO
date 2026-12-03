"""Bounded Docker transport for workspace wheels. Only JSON and verified wheel bytes cross it."""

from contextlib import contextmanager
import fcntl
import json
import os
from pathlib import Path
import re
import selectors
import subprocess
import threading
import time
import uuid

from . import adapters, wheels


def image_id(root):
    cfg = wheels.settings()
    lockdir = root / "var/dozo/integrations"
    lockdir.mkdir(parents=True, exist_ok=True)
    inspect = ["docker", "image", "inspect", "--format", "{{.Id}}", cfg["image"]]
    try:
        with (lockdir / "wheel-image.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            found = subprocess.run(inspect, capture_output=True, text=True, timeout=10)
            if found.returncode:
                recipe = (
                    Path(__file__).with_name("WheelRuntime.Dockerfile").read_bytes()
                )
                subprocess.run(
                    ["docker", "build", "-t", cfg["image"], "-"],
                    input=recipe,
                    check=True,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=300,
                )
                found = subprocess.run(
                    inspect, check=True, capture_output=True, text=True, timeout=10
                )
        identity = found.stdout.strip()
        if not re.fullmatch(r"sha256:[0-9a-f]{64}", identity):
            raise ValueError("Unexpected plugin image identity.")
        # A later site image upgrade must leave the previous content ID reachable by a local tag.
        subprocess.run(
            [
                "docker",
                "image",
                "tag",
                identity,
                "dozo-workspace-wheel-base:" + identity[7:],
            ],
            timeout=10,
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        return identity
    except (OSError, subprocess.SubprocessError) as exc:
        raise adapters.RuntimeUnavailable(
            "The workspace wheel sandbox image is unavailable."
        ) from exc


def exchange(proc, value, timeout, limit):
    deadline = time.monotonic() + timeout
    remaining = memoryview(
        json.dumps(value, allow_nan=False, separators=(",", ":")).encode() + b"\n"
    )
    data = bytearray()
    with selectors.DefaultSelector() as poll:
        poll.register(proc.stdin, selectors.EVENT_WRITE)
        poll.register(proc.stdout, selectors.EVENT_READ)
        while True:
            events = poll.select(max(0, deadline - time.monotonic()))
            if not events or time.monotonic() >= deadline:
                raise adapters.RuntimeUnavailable(
                    "The workspace plugin exceeded its response deadline."
                )
            for key, _ in events:
                if key.fileobj is proc.stdin:
                    remaining = remaining[os.write(key.fd, remaining[:65536]) :]
                    if not remaining:
                        poll.unregister(proc.stdin)
                else:
                    chunk = os.read(key.fd, min(65536, limit + 1 - len(data)))
                    if not chunk:
                        raise adapters.RuntimeUnavailable(
                            "The isolated wheel worker stopped."
                        )
                    data.extend(chunk)
                    if len(data) > limit:
                        raise ValueError(
                            "The plugin response exceeds the permitted size."
                        )
                    if b"\n" in chunk:
                        if remaining or data[-1] != 10 or data.count(b"\n") != 1:
                            raise ValueError("Unexpected plugin response.")
                        response = json.loads(data)
                        if isinstance(response, dict) and "error" in response:
                            raise ValueError(
                                "Workspace wheel: " + str(response["error"])[:1400]
                            )
                        return response


@contextmanager
def worker(root, image, files):
    cfg = wheels.settings()
    directory = root / "var/dozo/integrations/wheel-slots"
    directory.mkdir(parents=True, exist_ok=True)
    lease = None
    for index in range(cfg["workers"]):
        token = (directory / str(index)).open("a")
        try:
            fcntl.flock(token, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            token.close()
        else:
            lease = token
            break
    if lease is None:
        raise adapters.RuntimeUnavailable("All workspace plugin workers are busy.")
    name = "dozo-wheel-" + uuid.uuid4().hex
    memory = str(cfg["memory_mb"]) + "m"
    # GNU timeout also bounds an abandoned worker if its controlling DOZO process dies.
    cmd = [
        "docker",
        "run",
        "--rm",
        "-i",
        "--pull=never",
        "--name",
        name,
        "--label",
        "dozo.workspace-wheel=1",
        "--network=none",
        "--read-only",
        "--user=65534:65534",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--pids-limit=32",
        "--cpus=1",
        "--memory=" + memory,
        "--memory-swap=" + memory,
        "--log-driver=none",
        "--ulimit",
        "nofile=128:128",
        "--ulimit",
        "core=0:0",
        "--tmpfs",
        "/tmp:rw,nosuid,nodev,exec,size=" + memory,
        "-e",
        "HOME=/tmp",
        "-e",
        "OPENBLAS_NUM_THREADS=1",
        "-e",
        "OMP_NUM_THREADS=1",
        "--entrypoint",
        "timeout",
        image,
        "-s",
        "KILL",
        str(cfg["startup_s"] + 600),
        "python",
        "-I",
        "-Bu",
        "-c",
        Path(__file__).with_name("wheel_guest.py").read_text(),
    ]
    proc = None
    try:
        proc = subprocess.Popen(
            cmd,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            bufsize=0,
        )
        os.set_blocking(proc.stdin.fileno(), False)
        limits = {k: v for k, v in adapters.profile()[0].items() if type(v) is int}
        info = exchange(
            proc,
            dict(files=files, limits=limits),
            cfg["startup_s"],
            # The guest admits 16 compact manifests within the limit, plus wheel names and entry points.
            16 * limits["max_manifest_bytes"] + 65536,
        )
        del files
        yield proc, info
    except (
        BrokenPipeError,
        FileNotFoundError,
        OSError,
        subprocess.SubprocessError,
    ) as exc:
        raise adapters.RuntimeUnavailable(
            "The isolated workspace wheel worker is unavailable."
        ) from exc
    finally:
        try:
            if proc:
                proc.stdin.close()
                # Do not rely on an uploaded plugin's shutdown hooks.
                try:
                    proc.wait(timeout=0.5)
                except subprocess.TimeoutExpired:
                    subprocess.run(
                        ["docker", "rm", "-f", name],
                        timeout=8,
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                    )
                    proc.kill()
                    proc.wait(timeout=3)
                proc.stdout.close()
        finally:
            lease.close()


def select(proc, manifest):
    adapters.manifest_contract(manifest)
    if (
        exchange(proc, {"manifest": manifest}, wheels.settings()["call_s"], 8192)
        is not True
    ):
        raise ValueError("The plugin did not accept the manifest.")


class Prediction:
    """Keep one bound implementation warm during a rollout and release it on inactivity or close."""

    def __init__(self, root, workspace, release, manifest):
        self.root, self.workspace, self.digest, self.manifest = (
            root,
            workspace,
            release.removeprefix(wheels.PREFIX),
            manifest,
        )
        self.lock = threading.RLock()
        self.context = self.timer = None
        self.touched = 0.0

    def _expire(self):
        with self.lock:
            if self.context is None:
                return
            remaining = self.touched + wheels.settings()["idle_s"] - time.monotonic()
            if remaining <= 0:
                self.close()
            else:
                self._schedule(remaining)

    def _schedule(self, seconds):
        self.timer = threading.Timer(seconds, self._expire)
        self.timer.daemon = True
        self.timer.start()

    def close(self):
        with self.lock:
            if self.timer:
                self.timer.cancel()
                self.timer = None
            if self.context:
                context, self.context = self.context, None
                context.__exit__(None, None, None)

    def __call__(self, inputs):
        from . import catalog

        name, spec = next(iter(self.manifest["inputs"].items()))
        adapters.keys(inputs, (name,), "Inference inputs")
        values = adapters.vector(inputs[name], spec["shape"][0], name).tolist()
        with self.lock:
            try:
                if self.context is None:
                    with catalog.store(self.root) as db:
                        info, files = wheels.get(
                            db, self.workspace, self.digest, files=True
                        )
                    context = worker(self.root, info["image"], files)
                    self.proc, _ = context.__enter__()
                    self.context = context
                    select(self.proc, self.manifest)
                    self._schedule(wheels.settings()["idle_s"])
                output, spec = next(iter(self.manifest["outputs"].items()))
                data = exchange(
                    self.proc, dict(values=values), wheels.settings()["call_s"], 65536
                )
                return {
                    output: adapters.vector(data, spec["shape"][0], output).tolist()
                }
            except BaseException:
                self.close()
                raise
            finally:
                self.touched = time.monotonic()
