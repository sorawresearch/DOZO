"""Feed the official Studio WebViewer with poses from the actual 3090 run."""

import json
import math
import time
import os
from pathlib import Path

import mujoco as mj
from mujoco.studio import app, launch_web, viewer_protocol
from mujoco.studio.web import web_server
from site_config import read_site, site

ROOT = Path(os.environ.get("DOZO_ROOT", "/opt/dozo/current")) / "var"
STATUS = ROOT / "visualization/live/mujoco-status.json"

# Studio 4.0.1 has a port option but hardcodes its listen address to "::".
# Keep the upstream viewer and wire protocol, restricting only the listening socket.
bind_socket = web_server.bind_public_socket
web_server.bind_public_socket = lambda host, port: bind_socket("127.0.0.1", port)


# websockets Headers appends on assignment. Studio 4.0.1 adds the same
# isolation headers in both its HTTP handler and its upgrade hook. Chrome
# rejects duplicates, disabling the WASM shared memory even on localhost.
serve = web_server.serve


def serve_once(*args, process_response, **kwargs):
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

    return serve(*args, process_response=headers, **kwargs)


web_server.serve = serve_once


def main():
    # systemd grants the dynamic service identity a read-only copy of the site profile.
    # The original stays owner-only, and standalone launches use the installation directly.
    credentials = os.environ.get("CREDENTIALS_DIRECTORY")
    profile = read_site(Path(credentials) / "site.json") if credentials else site()
    config = viewer_protocol.ViewerConfig(
        title="DOZO by CyPhAI Labs · RoArm-M3 replay", gfx="web", http_port=profile["network"]["studio_port"]
    )
    run_id, samples, stream, state, next_check = None, [], None, {}, 0.0
    model = data = None
    replay_start = 0.0
    with launch_web.launch(config, plugins=[app.App()]) as viewer:
        while viewer.is_running():
            now = time.monotonic()
            if now >= next_check:
                next_check = now + 0.25
                try:
                    state = json.loads(STATUS.read_text())
                except FileNotFoundError:
                    state = {}
                requested = state.get("run")
                if (
                    requested
                    and requested != run_id
                    and Path(requested).name == requested
                ):
                    folder = ROOT / "runs" / requested
                    if (folder / "trajectory.jsonl").exists():
                        if stream:
                            stream.close()
                        model = mj.MjModel.from_xml_path(str(folder / "scene.xml"))
                        data = mj.MjData(model)
                        viewer.set_model(model, data=data)
                        stream = (folder / "trajectory.jsonl").open()
                        run_id, samples, replay_start = requested, [], 0.0
                if stream:
                    while True:
                        offset = stream.tell()
                        line = stream.readline()
                        if not line.endswith("\n"):
                            stream.seek(offset)
                            break
                        samples.append(json.loads(line))
            if samples:
                if state.get("state") == "complete":
                    if not replay_start:
                        replay_start = now
                    index = math.floor((now - replay_start) * 20) % len(samples)
                else:
                    index = -1
                row = samples[index]
                if "integration" in row:
                    mj.mj_setState(
                        model, data, row["integration"], mj.mjtState.mjSTATE_INTEGRATION
                    )
                else:
                    data.qpos[:] = row["qpos"]
                    data.time = row["t"]
                mj.mj_forward(model, data)
            viewer.sync()
            time.sleep(0.025)
    if stream:
        stream.close()


if __name__ == "__main__":
    main()
