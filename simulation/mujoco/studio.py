"""Feed the official Studio WebViewer with poses from the actual 3090 run."""

import json
import math
import time
import socket
import struct
import tempfile
import os
from pathlib import Path

import mujoco as mj
from mujoco.studio import app, launch_web, viewer_protocol
from mujoco.studio.web import web_server
from site_config import read_site, site
from dozo.core.node_policy import read_policy

ROOT = Path(os.environ.get("DOZO_ROOT", "/opt/dozo/current")) / "var"
STATUS = ROOT / "visualization/live/mujoco-status.json"

# Studio 4.0.1 has a port option but hardcodes its listen address to "::".
# Keep the upstream viewer and wire protocol, restricting only the listening socket.
bind_socket = web_server.bind_public_socket
def loopback_socket(host, port):
    inherited = os.environ.get("DOZO_STUDIO_SOCKET_FD")
    if inherited:
        return socket.fromfd(int(inherited), socket.AF_INET, socket.SOCK_STREAM)
    return bind_socket("127.0.0.1", port)


web_server.bind_public_socket = loopback_socket


# websockets Headers appends on assignment. Studio 4.0.1 adds the same
# isolation headers in both its HTTP handler and its upgrade hook. Chrome
# rejects duplicates, disabling the WASM shared memory even on localhost.
serve = web_server.serve


audience = 0


def serve_once(handler, *args, process_response, **kwargs):
    async def track(connection):
        global audience
        watches = connection.request.path.partition("?")[0] == "/state"
        if watches:
            audience += 1
        try:
            return await handler(connection)
        finally:
            if watches:
                audience -= 1

    def headers(connection, request, response):
        result = process_response(connection, request, response)
        for field in (
            "Cross-Origin-Opener-Policy",
            "Cross-Origin-Embedder-Policy",
            "Access-Control-Allow-Origin",
        ):
            values = response.headers.get_all(field)
            if len(values) > 1:
                del response.headers[field]
                response.headers[field] = values[-1]
        return result

    return serve(track, *args, process_response=headers, **kwargs)


web_server.serve = serve_once


class Trajectory:
    """Index complete rows with one on-disk offset per block; read poses on demand."""

    def __init__(self, path):
        self.path = path
        self.stream = path.open("rb")
        self.offsets = tempfile.TemporaryFile()
        self.count = self.end = 0
        self.next_index = None
        self.stamp = None
        self.opened = os.fstat(self.stream.fileno())

    def refresh(self):
        current = self.path.stat()
        stamp = (current.st_dev, current.st_ino, current.st_size, current.st_mtime_ns)
        if stamp == self.stamp:
            return False
        reset = not os.path.samestat(self.opened, current) or (
            self.stamp is not None and current.st_size <= self.stamp[2])
        if reset:
            replacement = self.path.open("rb")
            self.stream.close()
            self.stream = replacement
            self.opened = os.fstat(self.stream.fileno())
            stamp = (self.opened.st_dev, self.opened.st_ino, self.opened.st_size, self.opened.st_mtime_ns)
            self.offsets.seek(0)
            self.offsets.truncate()
            self.count = self.end = 0
        self.stamp = stamp
        self.stream.seek(self.end)
        self.next_index = None
        while True:
            line = self.stream.readline()
            if not line.endswith(b"\n"):
                return reset
            if self.count % 128 == 0:
                self.offsets.seek(0, 2)
                self.offsets.write(struct.pack("<Q", self.end))
            self.count += 1
            self.end = self.stream.tell()

    def row(self, index):
        if self.next_index != index:
            self.offsets.seek(index // 128 * 8)
            self.stream.seek(struct.unpack("<Q", self.offsets.read(8))[0])
            for _ in range(index % 128):
                self.stream.readline()
        self.next_index = index + 1
        return json.loads(self.stream.readline())

    def close(self):
        self.offsets.close()
        self.stream.close()


def main():
    # systemd grants the dynamic service identity a read-only copy of the site profile.
    # The original stays owner-only, and standalone launches use the installation directly.
    credentials = os.environ.get("CREDENTIALS_DIRECTORY")
    profile = read_site(Path(credentials) / "site.json") if credentials else site()
    config = viewer_protocol.ViewerConfig(
        title="DOZO by CyPhAI Labs · RoArm-M3 replay", gfx="web", http_port=profile["network"]["studio_port"]
    )
    run_id = trajectory = model = data = last_index = None
    next_check = replay_start = 0.0
    state = {}
    idle_timeout = read_policy(ROOT.parent)["values"]["studio_idle_s"]
    idle_since = time.monotonic()
    connected = False
    with launch_web.launch(config, plugins=[app.App()]) as viewer:
        try:
            while viewer.is_running():
                now = time.monotonic()
                if not audience:
                    # The initial HTTP request must have time to load WASM and open its state socket.
                    timeout = idle_timeout if connected else max(60, idle_timeout)
                    if now - idle_since >= timeout and os.environ.get("DOZO_STUDIO_SOCKET_FD"):
                        break  # Release the renderer; the lightweight listener keeps its port.
                    next_check = 0.0  # The browser may briefly disconnect while loading a new model.
                    time.sleep(0.1)
                    continue
                connected = True
                idle_since = now
                if now >= next_check:
                    next_check = now + 0.25
                    try:
                        state = json.loads(STATUS.read_text())
                        requested = state.get("run")
                    except (FileNotFoundError, ValueError):
                        requested = None
                    if not isinstance(requested, str) or Path(requested).name != requested or requested in ("", ".", ".."):
                        requested = None
                    if requested != run_id:
                        replacing = trajectory is not None
                        if trajectory:
                            trajectory.close()
                        trajectory = run_id = model = data = last_index = None
                        replay_start = 0.0
                        folder = ROOT / "runs" / requested if requested else None
                        if folder and (folder / "trajectory.jsonl").is_file():
                            model = mj.MjModel.from_xml_path(str(folder / "scene.xml"))
                            data = mj.MjData(model)
                            viewer.set_model(model, data=data)
                            trajectory = Trajectory(folder / "trajectory.jsonl")
                            run_id = requested
                        elif replacing:
                            viewer.set_model(mj.MjModel.from_xml_string("<mujoco/>"))
                            viewer.sync()
                    if trajectory:
                        try:
                            if trajectory.refresh():
                                last_index = None
                                replay_start = 0.0
                        except FileNotFoundError:
                            trajectory.close()
                            trajectory = run_id = model = data = last_index = None
                            viewer.set_model(mj.MjModel.from_xml_string("<mujoco/>"))
                            viewer.sync()
                if trajectory and trajectory.count:
                    if state.get("state") == "complete":
                        if not replay_start:
                            replay_start = now
                        index = math.floor((now - replay_start) * 20) % trajectory.count
                    else:
                        index = trajectory.count - 1
                    if index != last_index:
                        row = trajectory.row(index)
                        if "integration" in row:
                            mj.mj_setState(model, data, row["integration"], mj.mjtState.mjSTATE_INTEGRATION)
                        else:
                            data.qpos[:] = row["qpos"]
                            data.time = row["t"]
                        mj.mj_forward(model, data)
                        viewer.sync()
                        last_index = index
                time.sleep(0.025)
        finally:
            if trajectory:
                trajectory.close()


if __name__ == "__main__":
    main()
