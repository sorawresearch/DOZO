"""The local TCP collection workflow uses frozen frames and independent fit/holdout slots."""

from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
import json
import shlex
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from threading import Thread
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parents[1] / "scripts/roarm_observation"
with patch.object(sys, "path", [str(HERE), *sys.path]):
    import collect_tcp


class CollectionTest(unittest.TestCase):
    def setUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.run = collect_tcp.Collection(Path(temporary.name) / "run")
        self.generation = 0
        self.enterContext(patch.dict(collect_tcp.SITE, {
            "network": {"workcell": {"host": "192.0.2.21", "enabled": True}},
            "camera": {"serial": "100000009003"}, "arms": {"ports": {"arm_A": "/dev/serial/by-id/test"}}
        }))

    def test_snapshot_uses_explicit_station_identity_and_remote_root(self):
        with patch.dict(collect_tcp.os.environ, {"DOZO_SSH_USER": "station-user", "DOZO_WORKCELL_ROOT": "/srv/robot cell"}), \
                patch.object(collect_tcp.subprocess, "run") as run:
            run.return_value = collect_tcp.subprocess.CompletedProcess([], 1, stderr=b"test stop")
            with self.assertRaisesRegex(ValueError, "test stop"):
                collect_tcp.capture_snapshot(self.run.folder / "capture")
        command = run.call_args.args[0]
        self.assertEqual(command[-5:-1], ["-l", "station-user", "--", "192.0.2.21"])
        self.assertEqual(shlex.split(command[-1])[:2], ["env", "DOZO_ROOT=/srv/robot cell"])

    def test_unconfigured_station_does_not_start_ssh(self):
        with patch.dict(collect_tcp.SITE["network"]["workcell"], enabled=False), patch.object(collect_tcp.subprocess, "run") as run:
            with self.assertRaisesRegex(ValueError, "Configure the workcell"):
                collect_tcp.capture_snapshot(self.run.folder / "capture")
        run.assert_not_called()

    def mark(self, slot, xyz, yaw=0, tilt=0, delta_mm=0):
        self.generation += 1
        name = str(self.generation)
        (self.run.folder / name).mkdir()
        self.run.pending = {"id": name, "slot": slot}
        def measured(a, b, uv, **kwargs):
            return {"base_mm": [x * 1000 + (delta_mm if i == 2 else 0) for i, x in enumerate(xyz)], "camera_m": xyz,
                    "pixel": list(uv), "orientation_rad": [yaw, tilt, 0, 0],
                    "reference_yaw_rad": kwargs.get("reference_yaw_rad", yaw)}
        with patch.object(collect_tcp, "measure_pair", side_effect=measured):
            self.run.save(name, 3, 4)
        return name

    def test_signed_reference_yaw_fixed_and_tool_tilt_locked(self):
        self.run.setup_marker("measured_offset", [3, -2, 5])
        self.assertEqual(self.run.pairs([])["tool_point"], "gripper_marker")
        self.mark(0, [.1, 0, .4], yaw=.2)
        self.assertEqual(self.run.marker["reference_yaw_rad"], .2)
        with self.assertRaisesRegex(ValueError, "reference pose"):
            self.mark(0, [.1, 0, .4], yaw=.5)
        with self.assertRaisesRegex(ValueError, "tool tilt"):
            self.mark(0, [.1, 0, .4], yaw=.2, tilt=.2)
        self.mark(1, [.1, .1, .4], yaw=.8)
        self.assertEqual(len(self.run.rows), 2)

    def test_validation_and_new_holdouts_after_changing_fit(self):
        self.run.setup_marker("reported_tcp")
        self.assertEqual(self.run.pairs([])["tool_point"], "reported_tcp")
        xyz = [[0, 0, .4], [.1, 0, .4], [0, .1, .4], [0, 0, .5], [.1, 0, .5], [0, .1, .5],
               [.05, .05, .48], [.08, -.02, .52]]
        names = [self.mark(i, point, delta_mm=30 if i == 6 else 0) for i, point in enumerate(xyz)]
        self.assertIsNotNone(self.run.fit_error)
        self.assertFalse((self.run.folder / "calibration.json").exists())
        self.mark(0, [.01, 0, .4])
        self.assertEqual(len(self.run.rows), 6)
        self.assertEqual(json.loads((self.run.folder / "pairs.json").read_text())["holdout"], [])
        self.assertTrue((self.run.folder / names[6] / "annotation.json").is_file())
        self.mark(6, [.07, .04, .48])
        self.mark(7, [.08, -.05, .51])
        self.assertLess(max(self.run.validation["holdout_errors_m"]), 1e-10)
        self.assertEqual(json.loads((self.run.folder / "calibration.json").read_text()), self.run.validation)
        with self.assertRaisesRegex(ValueError, "unfinished"):
            self.run.capture(0)

    def test_independent_exposures_and_stale_browser_selection(self):
        self.run.setup_marker("reported_tcp")
        with patch.object(collect_tcp, "capture_snapshot") as snapshot, patch.object(collect_tcp.time, "sleep"), \
             patch.object(collect_tcp, "validate_capture_pair", side_effect=[ValueError("Timing"), None]):
            self.run.capture(0)
        self.assertEqual(snapshot.call_count, 4)
        with self.assertRaisesRegex(ValueError, "no longer active"):
            self.run.save("old-image", 1, 2)
        with self.assertRaisesRegex(ValueError, "Choose the next"):
            self.run.capture(3)

    def test_private_loopback_api(self):
        with ThreadingHTTPServer(("127.0.0.1", 0), collect_tcp.Handler) as server:
            server.collection = self.run
            server.token = "local-test"
            thread = Thread(target=server.serve_forever, daemon=True)
            thread.start()
            def request(method, path, headers=None, payload=None):
                conn = HTTPConnection("127.0.0.1", server.server_port, timeout=3)
                try:
                    conn.request(method, path, body=json.dumps(payload) if payload else None, headers=headers or {})
                    response = conn.getresponse()
                    return response.status, response.read()
                finally:
                    conn.close()
            try:
                self.assertEqual(request("GET", "/")[0], 200)
                self.assertEqual(request("GET", "/state")[0], 403)
                common = {"X-Collection-Key": "local-test", "Content-Type": "application/json"}
                self.assertEqual(request("GET", "/state", {**common, "Host": "unrelated.example"})[0], 403)
                self.assertEqual(request("POST", "/marker", common, {"mode": "reported_tcp"})[0], 403)
                headers = {**common, "Origin": f"http://127.0.0.1:{server.server_port}"}
                status, body = request("POST", "/marker", headers, {"mode": "reported_tcp"})
                self.assertEqual((status, json.loads(body)["marker"]), (200, {"marker_at_tcp": True}))
            finally:
                server.shutdown()
                thread.join(timeout=3)
