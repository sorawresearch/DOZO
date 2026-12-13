"""Browser launches are single-run, same-origin and optional on camera-only hosts."""
import fcntl
from functools import partial
import http.client
import json
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from http.server import ThreadingHTTPServer
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from preview_server import Handler
from simulation_profile import configured_catalog


class LaunchTest(unittest.TestCase):
    def setUp(self):
        self.enterContext(configured_catalog())
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        (self.root / "logs").mkdir()
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), partial(Handler, directory=str(self.root)))
        self.server.allow_unauthenticated_fixture = True
        self.server.launch_root = self.root
        self.server.operators = {"127.0.0.1"}
        self.server.gpu_mutex = threading.Lock()
        self.server.gpu_expires = 0
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def submit(self, preset="mujoco", origin=None, revision="current", *, body=None):
        port = self.server.server_port
        client = http.client.HTTPConnection("127.0.0.1", port)
        try:
            from simulation_catalog import get_catalog
            if revision == "current":
                revision = get_catalog()["revision"]
            client.request("POST", "/api/launch", json.dumps({"preset": preset} if body is None else body), {
                **({"X-Dozo-Sim-Config": revision} if revision else {}),
                "Origin": origin or f"http://127.0.0.1:{port}", "X-Workcell-Action": "launch",
            })
            response = client.getresponse()
            return response.status, response.read()
        finally:
            client.close()

    def test_status_names_the_scene_renderer(self):
        # The scene editor holds Run without a GPU unless MuJoCo renders on the CPU.
        client = http.client.HTTPConnection("127.0.0.1", self.server.server_port)
        self.addCleanup(client.close)
        for renderer, cpu in (("osmesa", True), ("egl", False)):
            with patch.dict("os.environ", {"MUJOCO_GL": renderer}), \
                    patch.object(Handler, "gpu_status", return_value={"ready": False, "message": "CUDA GPU unavailable"}):
                client.request("GET", "/api/launch")
                response = client.getresponse()
                status = json.loads(response.read())
            self.assertEqual(response.status, 200)
            self.assertEqual((status["mujoco_cpu_render"], status["gpu"]["ready"]), (cpu, False))

    def test_saved_example_uses_its_original_method_and_seed(self):
        from dozo.core.workspace_settings import WorkspaceSettings
        from simulation_catalog import compose_example
        versions = WorkspaceSettings(self.root, "legacy")
        choice = dict(preset="mujoco", task="yellow_cube_grasp", method="open-jaw", model=None, seed=27)
        first = versions.save("simulation", "Control", compose_example(choice), None)
        versions.save("simulation", "Control", compose_example(dict(choice,seed=88)), first)
        with patch.object(Handler, "gpu_status", return_value={"ready": True}), patch("preview_server.subprocess.Popen"):
            status, response = self.submit(body={"template_revision":first})
        self.assertEqual(status,202,response)
        job = json.loads(response)
        plan = json.loads((self.root/"logs"/(job["id"]+".launch.json")).read_bytes())
        self.assertEqual((plan["method"]["id"], plan["execution"]["seed"], job["template_revision"]), ("open-jaw",27,first))
        self.assertEqual(self.submit(body={"template_revision":"a"*64})[0],404)

    def test_stale_or_missing_simulation_config_cannot_launch(self):
        self.assertEqual(self.submit(revision="stale")[0], 409)
        self.assertEqual(self.submit(revision=None)[0], 428)
        self.assertFalse(list((self.root / "logs").glob("*.launch.json")))

    def test_stream_switches_from_legacy_result_to_new_live_frame(self):
        old = {"run": "older", "state": "complete"}
        (self.root / "mujoco-status.json").write_text(json.dumps(old, indent=2))
        client = http.client.HTTPConnection(*self.server.server_address, timeout=4)
        self.addCleanup(client.close)
        client.request("GET", "/api/mujoco/events")
        response = client.getresponse()
        self.addCleanup(response.close)
        self.assertEqual(response.getheader("Content-Type"), "text/event-stream")

        def event():
            while True:
                line = response.readline()
                self.assertTrue(line)
                if line.startswith(b"data: "):
                    return json.loads(line[6:])

        self.assertEqual(event(), old)
        live = {"run": "new", "stage": "Approach", "sim_time": 1.25, "jpeg": "jpegbytes"}
        temp = self.root / "mujoco-event.tmp"
        temp.write_text(json.dumps(live))
        temp.replace(self.root / "mujoco-event.json")
        self.assertEqual(event(), live)

    def test_isaac_stream_uses_its_own_run(self):
        (self.root / "mujoco-event.json").write_text(json.dumps({"run": "other"}))
        (self.root / "isaac-grasp-event.json").write_text(json.dumps({"run": "isaac"}))
        client = http.client.HTTPConnection(*self.server.server_address, timeout=4)
        self.addCleanup(client.close)
        client.request("GET", "/api/isaac-grasp/events")
        with client.getresponse() as response:
            self.assertEqual(json.loads(response.readline()[6:]), {"run": "isaac"})

    def test_rejected_requests_leave_previous_recording_and_state(self):
        with patch.object(Handler, "gpu_status", return_value={"ready": False, "message": "GPU busy"}):
            self.assertEqual(self.submit()[0], 409)
            self.assertEqual(self.submit(origin="http://unrelated.example")[0], 403)
            self.assertEqual(self.submit("custom-command")[0], 400)
            self.server.operators.clear()
            self.assertEqual(self.submit()[0], 403)
            self.server.launch_root = None
            self.assertEqual(self.submit()[0], 404)
        self.assertFalse((self.root / "logs/web-simulation.json").exists())

    def test_unconfigured_model_is_rejected_before_gpu_or_registration(self):
        with configured_catalog(default=None, models=()), patch.object(Handler, "gpu_status") as gpu, \
                patch("preview_server.subprocess.Popen") as child:
            status, body = self.submit("isaac-grasp")
        self.assertEqual(status, 400)
        self.assertIn("Configure a vision model", json.loads(body)["error"])
        self.assertEqual(list((self.root / "logs").iterdir()), [])
        gpu.assert_not_called()
        child.assert_not_called()

    def test_cli_publisher_claim_and_successful_launch(self):
        with patch.object(Handler, "gpu_status", return_value={"ready": True}), patch("preview_server.subprocess.Popen") as start:
            with (self.root / "logs/simulation-preview.lock").open("a") as lock:
                fcntl.flock(lock, fcntl.LOCK_EX)
                self.assertEqual(self.submit()[0], 409)
                start.assert_not_called()
            status, response = self.submit("mujoco")
            self.assertEqual(status, 202)
            data = json.loads(response)
            args, kwargs = start.call_args
            self.assertEqual(args[0][-2:], ["mujoco", data["id"]])
            self.assertEqual(len(kwargs["pass_fds"]), 3)
            self.assertEqual(json.loads((self.root / "logs/web-simulation.json").read_text()), data)
