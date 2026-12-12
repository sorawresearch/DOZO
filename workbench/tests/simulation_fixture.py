"""Run the browser history test on a loopback server backed by disposable records."""
import base64
import faulthandler
import fcntl
from functools import partial
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import uuid

PROJECT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(PROJECT / "web"), str(PROJECT / "tests"), str(PROJECT / "web/tests"), str(PROJECT)]
from numerical_gpu_fixture import browser_gpu_worker
from dozo.simulation.recording import seal
from dozo.training.queue import TrainingQueue
from preview_server import Handler
from simulation_profile import configured_catalog
from workbench_http import WorkbenchHTTPServer
from workbench.bundle import assets


class QuietHandler(Handler):
    def log_message(self, format, *args):
        pass


def report_training_failure(queue, worker):
    """Read the fixture database directly if the browser cannot reach its HTTP endpoint."""
    print(f"CPU supervisor exit code: {worker.poll()}; queue: {queue.path}", file=sys.stderr)
    try:
        db = sqlite3.connect(queue.path.as_uri() + "?mode=ro", uri=True, timeout=1)
        try:
            print("Jobs (id, state, epoch, attempts, error):",
                  db.execute("SELECT id,state,epoch,attempts,error FROM jobs").fetchall(), file=sys.stderr)
            print("Workers (pid, last heartbeat, job):",
                  db.execute("SELECT pid,seen_at,job_id FROM workers").fetchall(), file=sys.stderr)
        finally:
            db.close()
    except sqlite3.Error as exc:
        print(f"Queue read failed: {exc}", file=sys.stderr)
    faulthandler.dump_traceback()


# A decodable PNG makes the normal archive frame endpoint independently testable.
PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGN4dZAH"
    "AARQAbjjXsZAAAAAAElFTkSuQmCC"
)


def main():
    build = Path(os.environ.get("DOZO_FIXTURE_BUNDLE", PROJECT / "workbench/dist"))
    if not (build / "index.html").is_file():
        sys.exit("Build the workbench with npm run build before testing simulation history.")
    with tempfile.TemporaryDirectory(prefix="dozo-sim-history-") as temp, configured_catalog():
        root = Path(temp)
        # A second build can replace dist while Chrome reloads. Serve one sealed
        # generation throughout the fixture, including all lazy page chunks.
        snapshot = root / "workbench"
        shutil.copytree(build, snapshot)
        manifest = json.loads((snapshot / "bundle.json").read_bytes())
        if manifest.get("schema_version") != 1 or assets(snapshot) != manifest.get("files"):
            raise RuntimeError("The fixture bundle changed during capture. Finish the build and retry.")
        archive = root / "var/runs"
        archive.mkdir(parents=True)
        logs = root / "logs"
        logs.mkdir()
        ids = {}
        for preset, result in [
            ("isaac-grasp", {
                "status": "grasp_passed", "minimum_hold_lift_mm": 62,
                "bilateral_hold_fraction": 1, "hold_steps": 240,
                "table_contact_steps": 0, "hold_seconds": 1,
                "implementation": "agentic_policy_base", "decisions": 3,
            }),
            ("mujoco", {"status": "grasp_failed"}),
            ("preview", None),
        ]:
            run_id = f"web-{preset}-{uuid.uuid4().hex[:12]}"
            ids[preset] = run_id
            run = archive / run_id
            run.mkdir()
            if result:
                (run / "result.json").write_text(json.dumps(result))
                (run / "observation.png").write_bytes(PNG)
                t, h = ("sim_time", "lift_mm") if preset == "isaac-grasp" else ("t", "height_mm")
                with (run / "trajectory.jsonl").open("w") as trace:
                    for step in range(17):
                        trace.write(json.dumps({t: step / 15, h: step if preset == "isaac-grasp" else step / 2, "pads": 2, "table": False}) + "\n")
                if preset == "isaac-grasp":
                    report = dict(id=run_id, preset=preset, task="yellow_cube_grasp", state="finished",
                                  outcome=result["status"], started_at=time.time(), finished_at=time.time())
                    seal(report, run)
                    (logs / (run_id + ".json")).write_text(json.dumps(report))
        # Older CLI campaigns group native task folders under one dated summary.
        # A smoke run uses the native camera layout but is a different method from Camera preview.
        campaign = archive / "deployment-task-smokes-20261117"
        cli = campaign / "build_tower"
        cli_frame = cli / "sim/observations/000000/cam_high.png"
        cli_frame.parent.mkdir(parents=True)
        cli_frame.write_bytes(PNG)
        (campaign / "summary.json").write_text("{}")
        (cli / "manifest.json").write_text(json.dumps({"case": {"task": "build_tower"}}))
        (cli / "result.json").write_text(json.dumps({
            "task": "build_tower", "native_success": False,
            "status": "incomplete", "reason": "engineering_smoke",
        }))
        ids["cli"] = f"cli~{campaign.name}~{cli.name}"

        (logs / "web-simulation.json").write_text(json.dumps({
            "id": ids["preview"], "preset": "preview", "state": "running",
        }))

        server = WorkbenchHTTPServer(("127.0.0.1", 0), partial(QuietHandler, directory=temp))
        server.allow_unauthenticated_fixture = True
        from telemetry_archive import TelemetryArchive
        server.telemetry = TelemetryArchive(root, "research")
        server.launch_root = root
        server.operators = {"127.0.0.1"}
        server.gpu_mutex = threading.Lock()
        server.gpu_expires = 0
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with (logs / "web-simulation.lock").open("w") as lock:
                fcntl.flock(lock, fcntl.LOCK_EX)
                # Scope the browser to this loopback server and its newly created test records.
                fixture = {"origin": f"http://127.0.0.1:{server.server_port}", "ids": ids}
                if "--history-only" in sys.argv:
                    subprocess.run(["node", str(Path(__file__).with_name("simulation-history.mjs")),
                                    json.dumps(fixture)], check=True)
                    return
                if "--vla-only" in sys.argv:
                    subprocess.run(["node", str(Path(__file__).with_name("vla-monitor.mjs")),
                                    json.dumps(fixture)], check=True)
                    return
                worker = subprocess.Popen([sys.executable, "-m", "dozo.training.worker",
                                           "--root", str(root), "--workers", "1"], cwd=PROJECT)
                try:
                    # Popen returns before the spawned consumer imports its scientific
                    # dependencies and registers. Verify the same queue the HTTP API reads.
                    queue = TrainingQueue(root)
                    deadline = time.monotonic() + queue.config.training.lease_seconds
                    while not queue.health()["online_workers"]:
                        if worker.poll() is not None:
                            raise RuntimeError(f"CPU supervisor exited during startup ({worker.returncode})")
                        if time.monotonic() >= deadline:
                            raise RuntimeError(f"No CPU worker registered at {queue.path}: {queue.health()}")
                        time.sleep(0.05)
                    with browser_gpu_worker(queue):
                        # Only the dataset workflow owns this disposable, decodable replay.
                        replay = archive / ids["mujoco"] / "replay.mp4"
                        shutil.copyfile(Path(__file__).with_name("fixtures") / "rollout-replay.mp4", replay)
                        try:
                            subprocess.run(["node", str(Path(__file__).with_name("research-workflow.mjs")),
                                           json.dumps(fixture)], check=True)
                        except subprocess.CalledProcessError:
                            report_training_failure(queue, worker)
                            raise
                        finally:
                            replay.unlink()
                finally:
                    worker.terminate()
                    worker.wait(timeout=10)
                # The dataset pages are held on the versions the workflow has just saved.
                subprocess.run(["node", str(Path(__file__).with_name("panel-loading.mjs")),
                                fixture["origin"], "sim"], check=True)
                if "--research-only" in sys.argv:
                    return
                subprocess.run(["node", str(Path(__file__).with_name("scene-editor.mjs")),
                                json.dumps(fixture)], check=True)
                subprocess.run(["node", str(Path(__file__).with_name("online-library.mjs")),
                                json.dumps(fixture)], check=True, timeout=120)
                subprocess.run(["node", str(Path(__file__).with_name("simulation-history.mjs")),
                                json.dumps(fixture)], check=True)
                subprocess.run(["node", str(Path(__file__).with_name("vla-monitor.mjs")),
                                json.dumps(fixture)], check=True)
            assert (archive / ids["isaac-grasp"] / "observation.png").read_bytes() == PNG
            assert cli_frame.read_bytes() == PNG
        finally:
            server.shutdown()
            server.server_close()
            thread.join()


if __name__ == "__main__":
    main()
