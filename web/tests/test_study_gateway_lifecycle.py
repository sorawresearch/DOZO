"""Exercise the production gateway entry point without a browser or external collectors."""
from contextlib import ExitStack
import fcntl
import json
import os
from pathlib import Path
import runpy
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

WEB = Path(__file__).resolve().parents[1]
TESTS = WEB.parent / "tests"
sys.path[:0] = [str(WEB), str(TESTS)]
import fixture_study_coin_flip as coin
from dozo.robot_learning.evaluation import study_registry, study_runs
from workbench_http import WorkbenchHTTPServer


class GatewayStudyLifecycle(unittest.TestCase):
    def test_real_gateway_recovers_without_requests_and_stops_while_launch_lock_is_held(self):
        with tempfile.TemporaryDirectory() as tmp, ExitStack() as scope:
            root = Path(tmp)
            source = root / "registry.json"
            source.write_text(json.dumps(coin.registry()))
            scope.enter_context(patch.object(study_registry, "SOURCE", source))
            scope.enter_context(patch.dict(os.environ, {"PYTHONPATH": str(TESTS), study_runs.INTERPRETER_ENV: sys.executable}))
            body = {"study_id": "coin-flip", "phase": "pilot", "queue": True}
            with patch.object(study_runs, "_start", side_effect=study_runs.ConfigChanged("fixture holds slot")):
                jobs = [study_runs.launch(root, "lab", "operator", body) for _ in range(2)]
            self.assertEqual([job["state"] for job in jobs], ["waiting", "waiting"])
            stopped = []
            test = self

            class Listener(WorkbenchHTTPServer):
                def __init__(self, address, handler):
                    super().__init__((address[0], 0), handler)

                def serve_forever(self):
                    # No HTTP requests. Two actual subprocess recipes must finish in order.
                    limit = time.monotonic() + 15
                    while time.monotonic() < limit:
                        rows = [study_runs.status(study_runs.run_folder(root, job["id"])) for job in jobs]
                        if all(row["state"] == "completed" for row in rows):
                            break
                        time.sleep(.02)
                    test.assertEqual([r["state"] for r in rows], ["completed", "completed"])
                    test.assertGreaterEqual(rows[1]["started_at"], rows[0]["finished_at"])
                    # Simulate a different publisher still holding launch.lock at shutdown.
                    guard = scope.enter_context((study_runs.directory(root) / "launch.lock").open("a"))
                    fcntl.flock(guard, fcntl.LOCK_EX)
                    self.study_dispatch_wake.set()
                    time.sleep(.1)

                def server_close(self):
                    stopped.append(not self.study_dispatcher.is_alive())
                    super().server_close()

            for target in ("hardware_library.start_package_maintenance", "dozo.model_arena.snapshot.ArenaSnapshot",
                           "dozo.training.checkpoints.warm_registry", "dozo.assistant.store.start_catalog_maintenance",
                           "simulation_telemetry.research_sampler", "telemetry_archive.TelemetryArchive",
                           "hardware_instances.InstanceCollector", "notification_api.ensure_watcher"):
                scope.enter_context(patch(target))
            scope.enter_context(patch("lab_tls.setup_listener", return_value="http"))
            scope.enter_context(patch("workbench_http.WorkbenchHTTPServer", Listener))
            scope.enter_context(patch.object(sys, "argv", ["preview_server.py", "--root", tmp, "--launch-root", tmp,
                                                          "--bind", "127.0.0.1", "--port", "1"]))
            runpy.run_path(str(WEB / "preview_server.py"), run_name="__main__")
            self.assertEqual(stopped, [True])
