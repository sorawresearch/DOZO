"""Exercise the research gateway and its internal workcell against an isolated profile."""
from contextlib import ExitStack
from functools import partial
import hashlib
import io
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
import threading
import time
from unittest.mock import patch
import zipfile

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "web"), str(ROOT / "jetson/src"), str(ROOT)]
from PIL import Image
from accounts import Accounts
from listener_settings import ListenerControl
from preview_server import Handler
from dozo.core.research_config import CONFIG_PATH
import task_feed
from telemetry_archive import TelemetryArchive
from workbench_http import WorkbenchHTTPServer


class ResearchHandler(Handler):
    def log_message(self, *args):
        pass


def start_capture(workcell, stack, replay_sources):
    folder = workcell / "captures/monitor"
    folder.mkdir(parents=True)
    frames = [folder / name for name in ("rgb.jpg", "depth.jpg", "depth_raw.png")]
    for frame in frames[:2]:
        Image.new("RGB", (3, 2), (77, 127, 163)).save(frame)
    Image.new("I;16", (3, 2), 1250).save(frames[2])
    intrinsics = dict(width=3, height=2, fx=2, fy=2, ppx=1, ppy=1)
    calibration = {
        "firmware": "fixture", "usb": "fixture", "depth_scale_m": 0.001,
        "color_intrinsics": intrinsics, "depth_intrinsics": intrinsics,
    }
    (folder / "calibration.json").write_text(json.dumps(calibration))
    sample = {
        "camera": {"online": True, "frames": 1, "published_frames": 1},
        "arms": {name: {"online": False, "age_s": None, "sample": None} for name in ("arm_A", "arm_B")},
        "metrics": None,
        "scene": {"cloud_status": "Unavailable", "points": 0, "registered_arms": [],
                  "T_world_color_optical": None, "robot_extrinsics": {"arms": {}}},
    }
    stop = threading.Event()

    def collect():
        while not stop.is_set():
            for path in frames:
                path.touch()
            now = time.time()
            if replay_sources:
                replay = replay_sources["archive"]
                feedback = {"b": 0.1, "s": 0.2, "e": 1.1, "t": 0, "r": 0, "g": 2.4}
                sample["arms"] = {name: {"online": True, "received_at": now, "age_s": 0, "sample": feedback}
                                  for name in ("arm_A", "arm_B")}
                replay.record({"time": now, "arms": {}, "rates": {}, "system": {}},
                              {name: ("online", now) for name in ("workcell", "camera", "arm_A", "arm_B")})
            sample["updated_unix_s"] = now
            temp = folder / "monitor.tmp"
            temp.write_text(json.dumps(sample))
            temp.replace(folder / "monitor-status.json")
            stop.wait(1)

    collector = threading.Thread(target=collect, daemon=True)
    collector.start()
    stack.callback(collector.join)
    stack.callback(stop.set)


def seed_history(servers):
    """Anchor both chart windows to the time their browser scenario starts."""
    now = int(time.time())
    for role, server in servers.items():
        archive = server.telemetry
        for at in (now-150, now-145, now-25, now-20, now-15, now):
            if role == "research":
                archive.record({"time": at, "cpu_percent": 60, "gpu_percent": None, "ram_percent": 40, "vram_percent": 20},
                               {"research": ("online", at)})
            else:
                arms = {name: {"age_s": None, "feedback_hz": None, "voltage_v": None, "joints_deg": {}} for name in ("arm_A","arm_B")}
                archive.record({"time": at, "system": {"cpu_percent": 25}, "arms": arms, "rates": {}},
                               {"workcell": ("online", at), "camera": ("online", at), "arm_B": ("online", at) if at == now-145 else ("offline", now-400)})


def seed_usage(server):
    """Two weeks of finished GPU runs, accounted by the same pass the gateway runs every minute."""
    import compute_api
    now = time.time()
    rows = [{"id": f"vla-{workspace or 'queue'}-{day}", "source": "vla", "kind": "Training", "state": "succeeded", "workspace": workspace,
             "machine": "simulation", "gpu_index": 0, "requests": {"gpus": 1, "note": None},
             "started_at": now - day * 86400 - hours * 3600 - 600, "finished_at": now - day * 86400 - 600}
            for day in range(14) for workspace, hours in (("workcell", 3), ("vision", 5), (None, 1))]
    compute_api.registry(server).account(rows, now)


def seed_notifications(gateway, password):
    """Two workspaces, a viewer of one of them, and events of both and of a machine. Only the review list still exists."""
    from dozo.core.notifications import Notifications
    accounts = gateway.accounts
    for workspace, name in (("lab", "Manipulation lab"), ("other", "Policy evaluation")):
        accounts.manage("admin", {"action": "create_workspace", "id": workspace, "name": name})
    accounts.manage("admin", {"action": "create_account", "user": "reader", "password": password})
    accounts.manage("admin", {"action": "grant_workspace", "id": "lab", "subject_type": "user", "subject": "reader", "role": "viewer"})
    store, now = Notifications(gateway.launch_root), time.time()
    run, sweep = "study-run-" + "a" * 32, "study-sweep-" + "b" * 32
    for key, kind, tone, title, detail, workspace, href, resource, at in (
        ("fixture:failed", "failed", "danger", "Run failed · Qualify", "Scene asset missing: pad_left.obj · Grasp robustness", "lab",
         f"?run={run}#studies", {"type": "study-run", "id": run}, now - 4 * 86400),
        ("fixture:training", "finished", "success", "Training finished · OpenVLA 7B LoRA", "Checkpoint saved", "lab",
         "?view=runs&job=vla-" + "c" * 32 + "#training", {"type": "vla", "id": "vla-" + "c" * 32}, now - 86400),
        ("fixture:run", "finished", "success", "Run completed · Confirmation", "Grasp robustness · 4 files pinned · the Simulation Computer", "lab",
         f"?run={run}#studies", {"type": "study-run", "id": run}, now - 120),
        ("fixture:other", "failed", "danger", "Run failed · Pilot", "Another team's run", "other",
         f"?run={run}#studies", {"type": "study-run", "id": run}, now - 90),
        ("fixture:machine", "machine", "danger", "Bench workstation stopped answering", "No report for 60 s. No run was placed on it.", None,
         "?machine=bench#compute", {"type": "machine", "id": "bench"}, now - 60),
        ("fixture:sweep", "finished", "success", "Sweep finished · Pilot × 12", "12 completed, 0 failed · Grasp robustness", "lab",
         "?study=coin-flip#studies", {"type": "study-sweep", "id": sweep}, now - 30),
        # The only event whose destination exists: the review list of another workspace.
        ("fixture:review", "review", "accent", "Review requested · OpenVLA 7B", "evaluator submitted OpenVLA 7B for review.", "other",
         "?view=imports#arena", {"type": "arena-submission", "id": "e" * 32}, now - 45)):
        store.add(key, kind, tone, title, detail, workspace, href, resource, at)


def seed_home(gateway, password):
    """Account `member`, an editor of `lab`. The default run already made `lab` for the notification centre."""
    accounts = gateway.accounts
    if not any(w["id"] == "lab" for w in accounts.directory("admin")["workspaces"]):
        accounts.manage("admin", {"action": "create_workspace", "id": "lab", "name": "Manipulation lab"})
    accounts.manage("admin", {"action": "create_account", "user": "member", "password": password})
    accounts.manage("admin", {"action": "grant_workspace", "id": "lab", "subject_type": "user", "subject": "member", "role": "editor"})


MENAGERIE_PNG = __import__("base64").b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8//8/AwMDEwMDAwMDAwAkBgMB/DXemwAAAABJRU5ErkJggg==")
MENAGERIE = {
    "README.md": b"""# MuJoCo Menagerie
## Menagerie Models
**Arms.**

| Preview | Name | DoFs | License |
|:---:|---|---|---|
| <a href='https://live.mujoco.org/?model=github:google-deepmind/mujoco_menagerie/main/universal_robots_ur5e/scene.xml'><img src='assets/universal_robots_ur5e-ur5e.png' width=120></a> | UR5e | 6 | [BSD-3-Clause](universal_robots_ur5e/LICENSE) |

**Quadrupeds.**

| Preview | Name | DoFs | License |
|:---:|---|---|---|
| <a href='https://live.mujoco.org/?model=github:google-deepmind/mujoco_menagerie/main/unitree_go2/scene.xml'><img src='assets/unitree_go2-go2.png' width=120></a> | Unitree Go2 | 12 | [BSD-3-Clause](unitree_go2/LICENSE) |
""",
    "assets/universal_robots_ur5e-ur5e.png": MENAGERIE_PNG,
    "assets/unitree_go2-go2.png": MENAGERIE_PNG,
    "universal_robots_ur5e/ur5e.xml": b'<mujoco model="ur5e"><worldbody><body name="base"><joint name="shoulder" range="-3 3"/>'
                                      b'<geom type="box" size=".05 .05 .05"/></body></worldbody></mujoco>',
    "universal_robots_ur5e/ur5e.png": MENAGERIE_PNG,
    "universal_robots_ur5e/LICENSE": b"BSD-3-Clause fixture license\n",
}


def menagerie_fixture(kind, url):
    """A pinned, offline MuJoCo Menagerie with one importable arm and a two-row gallery."""
    commit = "d" * 40
    blob = lambda data: hashlib.sha1(f"blob {len(data)}\0".encode() + data).hexdigest()
    repository = "https://api.github.com/repos/google-deepmind/mujoco_menagerie/"
    if url.startswith(repository + "commits/"):
        return io.BytesIO(json.dumps({"sha": commit}).encode())
    if url.startswith(repository + "git/trees/"):
        return io.BytesIO(json.dumps({"truncated": False, "tree": [
            {"path": k, "type": "blob", "size": len(v), "sha": blob(v)} for k, v in MENAGERIE.items()]}).encode())
    raw = f"https://raw.githubusercontent.com/google-deepmind/mujoco_menagerie/{commit}/"
    if url.startswith(raw) and url[len(raw):] in MENAGERIE:
        return io.BytesIO(MENAGERIE[url[len(raw):]])
    raise ValueError("Repository unavailable in browser fixture.")


def hub_fixture(url, timeout):
    """Keep browser tests offline while exercising the real queue, verifier and registry."""
    manifest = json.loads((ROOT / "configs/integrations/cartesian-gain.json").read_bytes())
    manifest.update(id="hub-gain", name="Imported gain", kind="model")
    raw = json.dumps(manifest).encode()
    commit = "e" * 40
    if url == "https://huggingface.co/api/models/example/gain/revision/main?blobs=true":
        return io.BytesIO(json.dumps({"sha": commit, "siblings": [{
            "rfilename": "adapter.json", "size": len(raw),
            "blobId": hashlib.sha1(f"blob {len(raw)}\0".encode() + raw).hexdigest(),
        }]}).encode())
    if url == f"https://huggingface.co/example/gain/resolve/{commit}/adapter.json":
        return io.BytesIO(raw)
    raise ValueError("Repository unavailable in browser fixture.")


if __name__ == "__main__":
    with ExitStack() as stack:
        # Browser fixtures supply an enrolled station with synthetic camera and arm feedback.
        stack.enter_context(patch('hardware_registry.initial_admission', return_value=dict(
            workcell=True, camera=True, arm_A=True, arm_B=True)))
        # The browser profile publishes the same station so navigation and device lists include it.
        stack.enter_context(patch('site_config.configured_devices', return_value=dict(
            workcell=True, camera=True, arm_A=True, arm_B=True)))
        root = Path(stack.enter_context(TemporaryDirectory()))
        research, workcell = root / "research", root / "workcell"
        (research / "logs").mkdir(parents=True)
        # Model ETags and handbook links must belong to the same build throughout a browser run.
        shutil.copytree(Path(os.environ.get("DOZO_FIXTURE_BUNDLE", ROOT / "workbench/dist")), research / "workbench")
        policy = research / "configs/project/resource-access.json"
        policy.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(ROOT / "configs/project/resource-access.json", policy)
        site_profile = json.loads((ROOT / "configs/project/site.json").read_bytes())
        site_profile["network"]["research"]["listen_host"] = "*"
        (policy.parent / "site.json").write_text(json.dumps(site_profile))
        key = secrets.token_hex(32)
        for node in (research, workcell):
            private = node / "var/dozo/private"
            private.mkdir(parents=True)
            (private / "snapshot.key").write_text(key)
        config = research / "workbench.json"
        shutil.copyfile(CONFIG_PATH, config)
        stack.enter_context(patch("dozo.core.research_config.CONFIG_PATH", config))
        stack.enter_context(patch.object(task_feed, "ROOT", workcell))
        stack.enter_context(patch.object(task_feed, "RUNS", workcell / "captures/tasks"))
        replay_sources = {}
        start_capture(workcell, stack, replay_sources)
        servers = {
            "research": WorkbenchHTTPServer(("127.0.0.1", 0), partial(ResearchHandler, directory=research)),
            "workcell": WorkbenchHTTPServer(("127.0.0.1", 0), task_feed.Handler),
        }
        gateway = servers["research"]
        gateway.listener_control = ListenerControl(gateway, "127.0.0.1")
        gateway.accounts = Accounts(research)
        password = secrets.token_urlsafe(24)
        gateway.accounts.bootstrap("admin", password)
        gateway.accounts.provision_deployment_admin()
        gateway.launch_root = research
        gateway.gpu_mutex = threading.Lock()
        gateway.gpu_expires = float("inf")
        gateway.gpu_state = {"ready": False, "message": "Local fixture"}
        gateway.operators = {"127.0.0.1"}
        servers["workcell"].workcell_root = workcell
        hosts = {role: f"http://127.0.0.1:{srv.server_port}" for role, srv in servers.items()}
        nodes = {role: {"host": "127.0.0.1", "port": srv.server_port} for role, srv in servers.items()}
        for role, srv in servers.items():
            srv.gateway_role = role
            srv.gateway_nodes = nodes
            srv.telemetry = TelemetryArchive(root / role, role)
            serve = gateway.listener_control.serve_forever if role == "research" else srv.serve_forever
            threading.Thread(target=serve, daemon=True).start()
            stack.callback(srv.server_close)
            stack.callback(srv.shutdown)
        from hardware_instances import InstanceCollector
        gateway.instance_collector = InstanceCollector(gateway)
        gateway.instance_collector.thread.start()
        stack.callback(gateway.instance_collector.stop)
        account_suites = ("incremental-navigation.mjs", "login.mjs")
        stack.enter_context(patch("dozo.hub.provider.open_url", hub_fixture))
        stack.enter_context(patch("dozo.hardware.sources.open_url", menagerie_fixture))
        if "--worlds-only" in sys.argv:
            suites = ("world-transfer.mjs",)
        elif "--entry-only" in sys.argv:
            suites = ("direct-entry.mjs",)
        elif "--retained-only" in sys.argv:
            suites = ("retained-operations.mjs",)
        elif "--handbook-only" in sys.argv:
            suites = ("handbook.mjs",)
        elif "--integrations-only" in sys.argv:
            suites = ("integrations.mjs",)
        elif "--spatial-only" in sys.argv:
            suites = ("arm-layers.mjs",)
        elif "--chart-stream-only" in sys.argv:
            suites = ("chart-stream.mjs",)
        elif "--workcell-updates-only" in sys.argv:
            suites = ("workcell-updates.mjs",)
        elif "--presence-only" in sys.argv:
            suites = ("host-history.mjs", "notifications.mjs", "arm-layers.mjs")
        elif "--calibration-controls-only" in sys.argv:
            suites = ("calibration-controls.mjs",)
        elif "--admission-only" in sys.argv:
            suites = ("device-admission.mjs",)
        elif "--hardware-only" in sys.argv:
            suites = ("hardware-inventory.mjs",)
        elif "--hardware-resilience-only" in sys.argv:
            suites = ("hardware-library-resilience.mjs",)
        elif "--hardware-instances-only" in sys.argv:
            suites = ("hardware-instances.mjs",)
        elif "--device-monitoring-only" in sys.argv:
            suites = ("spatial-device-monitoring.mjs",)
        elif "--hardware-library-only" in sys.argv:
            suites = ("hardware-library.mjs",)
        elif "--errors-only" in sys.argv:
            suites = ("error-pages.mjs",)
        elif "--compute-only" in sys.argv:
            suites = ("compute.mjs",)
        elif "--notifications-only" in sys.argv:
            suites = ("notifications-centre.mjs",)
        elif "--home-only" in sys.argv:
            suites = ("home.mjs",)
        elif "--settings-only" in sys.argv:
            suites = ("settings.mjs",)
        elif "--panels-only" in sys.argv:
            suites = ("panel-loading.mjs",)
        elif "--listener-only" in sys.argv:
            suites = ("listener.mjs",)
        elif "--accounts-only" in sys.argv:
            suites = account_suites
        else:
            # The listener workflow rebinds the fixture endpoint and must run last.
            suites = ("world-transfer.mjs", "handbook.mjs", "direct-entry.mjs", "host-history.mjs", "chart-stream.mjs", "workcell-updates.mjs", "settings.mjs", "notifications.mjs", "arm-layers.mjs", "calibration-controls.mjs",
                      *account_suites, "retained-operations.mjs", "hardware-inventory.mjs", "hardware-library.mjs", "error-pages.mjs", "integrations.mjs", "device-admission.mjs", "hardware-instances.mjs", "hardware-library-resilience.mjs", "spatial-device-monitoring.mjs", "compute.mjs", "notifications-centre.mjs", "home.mjs", "panel-loading.mjs", "listener.mjs")
        # The hardware library suite uploads the shipped RoArm-M3 description as a model archive.
        archive = root / "roarm-m3.zip"
        with zipfile.ZipFile(archive, "w") as bundle:
            for path in sorted((ROOT / "workbench/public/model").iterdir()):
                bundle.write(path, "roarm_m3/" + path.name)
        sensor_archive = root / "sensor.zip"
        with zipfile.ZipFile(sensor_archive, "w") as bundle:
            bundle.writestr("sensor.urdf", '<robot name="Bench sensor"><link name="housing"><visual><geometry>'
                            '<box size="0.04 0.05 0.02"/></geometry></visual></link></robot>')
        if "host-history.mjs" not in suites:
            seed_history(servers)
        for suite in suites:
            if suite == "host-history.mjs":
                seed_history(servers)
            if suite == "spatial-device-monitoring.mjs":
                now = time.time()
                for at in (now - 3, now):
                    servers["research"].telemetry.record(
                        {"time": at, "cpu_percent": 61, "vram_percent": 41}, {"research": ("online", at)})
                    servers["workcell"].telemetry.record(
                        {"time": at, "system": {"cpu_percent": 27}, "rates": {"capture": 29},
                         "arms": {"arm_A": {"voltage_v": 12.13}, "arm_B": {"voltage_v": 10.31}}},
                        {name: ("online", at) for name in ("workcell", "camera", "arm_A", "arm_B")})
            if suite == "compute.mjs":
                seed_usage(servers["research"])
            if suite == "hardware-instances.mjs":
                replay_sources["archive"] = servers["workcell"].telemetry
            if suite == "notifications-centre.mjs":
                seed_notifications(gateway, password)
            if suite == "home.mjs":
                seed_home(gateway, password)
            with ExitStack() as scenario:
                if suite == "settings.mjs":
                    from dozo.core.research_components import RECEIPT
                    receipt = research / RECEIPT
                    receipt.parent.mkdir(parents=True, exist_ok=True)
                    receipt.write_text(json.dumps({"schema_version": 1, "enabled": ["usd"]}))
                    scenario.callback(receipt.unlink)
                subprocess.run(["node", str(Path(__file__).with_name(suite)), json.dumps(hosts), "settings"], check=True,
                               env={**os.environ, "DOZO_TEST_ACCOUNT_PASSWORD":password, "DOZO_HARDWARE_ARCHIVE":str(archive), "DOZO_SENSOR_ARCHIVE":str(sensor_archive)})
