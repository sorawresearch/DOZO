"""Exercise the research entry point, the internal device service, and legacy bookmarks."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from functools import partial
from http.client import HTTPConnection, IncompleteRead
from urllib.parse import parse_qs, urlsplit
import json
from pathlib import Path
import secrets
import struct
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "web"), str(ROOT / "jetson/src")]
from access_gateway import _workcell_signature
from accounts import Accounts
from preview_server import Handler as Research
from task_feed import Handler as Workcell
from workbench_http import WorkbenchHTTPServer


class WorkcellEntryTest(unittest.TestCase):
    def setUp(self):
        # This fixture represents an explicitly commissioned station with three sensors.
        self.enterContext(patch("hardware_registry.initial_admission", return_value=dict(
            workcell=True, camera=True, arm_A=True, arm_B=True)))
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.research = WorkbenchHTTPServer(("127.0.0.1", 0), partial(Research, directory=self.root))
        self.workcell = WorkbenchHTTPServer(("127.0.0.1", 0), Workcell)
        self.key = self.root / "var/dozo/private/snapshot.key"
        self.key.parent.mkdir(parents=True)
        self.key.write_text(secrets.token_hex(32))
        nodes = {
            role: {"host": "127.0.0.1", "port": server.server_port}
            for role, server in (("research", self.research), ("workcell", self.workcell))
        }
        self.research.launch_root = self.root
        self.research.accounts = Accounts(self.root)
        self.research.operators = {"127.0.0.1"}
        self.workcell.workcell_root = self.root
        self.research.accounts.bootstrap("admin", "temporary test password")
        self.admin = self.research.accounts.sign_in("admin", "temporary test password")["token"]
        for role, server in (("research", self.research), ("workcell", self.workcell)):
            server.gateway_role = role
            server.gateway_nodes = nodes
            threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True).start()
            self.addCleanup(server.server_close)
            self.addCleanup(server.shutdown)

    def call(self, server, path, method="GET", *, token=None, headers=None, data=None):
        conn = HTTPConnection(*server.server_address, timeout=4)
        try:
            request_headers = {"Origin": f"http://127.0.0.1:{server.server_port}", **(headers or {})}
            if token:
                request_headers["Cookie"] = "dozo_session=" + token
            if data is not None:
                request_headers["Content-Type"] = "application/json"
            conn.request(
                method, path, body=None if data is None else json.dumps(data), headers=request_headers
            )
            res = conn.getresponse()
            return res.status, res.headers, res.read()
        finally:
            conn.close()

    def save_monitoring(self, **changes):
        url = "/api/workcell/admission"
        status, _, body = self.call(self.research, url, token=self.admin)
        self.assertEqual(status, 200)
        current = json.loads(body)
        devices = {**current["devices"], **changes}
        status, _, body = self.call(
            self.research,
            url,
            "POST",
            token=self.admin,
            headers={"X-Workcell-Action": "device-admission"},
            data={"revision": current["revision"], "devices": devices},
        )
        self.assertEqual(status, 200, body)
        return json.loads(body)

    def test_admitted_monitor_reads_share_capture_and_preserve_calibration(self):
        import access_gateway

        directory = self.root / "captures/monitor"
        directory.mkdir(parents=True)
        packet = {
            "updated_unix_s": time.time(),
            "camera": {"online": True, "frames": 17},
            "arms": {name: {"online": True, "sample": {"r": 2}} for name in ("arm_A", "arm_B")},
            "metrics": {"rates": {"capture": 29.0, "arm_A": 2}, "arms": {"arm_A": {"voltage_v": 12}}},
            "scene": {
                "points": 45,
                "registered_arms": ["arm_A"],
                "robot_extrinsics": {"arms": {"arm_A": {"status": "calibrated"}}},
            },
        }
        (directory / "monitor-status.json").write_text(json.dumps(packet))
        policy = self.save_monitoring(arm_A=False, arm_B=False)
        with (
            patch("task_feed.ROOT", self.root),
            patch("access_gateway._workcell_json", wraps=access_gateway._workcell_json) as reads,
        ):
            start = threading.Barrier(5)

            def monitor(_):
                start.wait(4)
                return self.call(self.research, "/api/monitor", token=self.admin)

            with ThreadPoolExecutor(max_workers=5) as pool:
                replies = list(pool.map(monitor, range(5)))
            self.assertEqual(reads.call_count, 1)
            status, headers, body = replies[0]
            self.assertTrue(all(r[0] == status and r[2] == body for r in replies))
            self.assertEqual(status, 200)
            data = json.loads(body)
            self.assertEqual(data["admission_revision"], policy["revision"])
            self.assertEqual((data["camera"], data["scene"]), (packet["camera"], packet["scene"]))
            self.assertEqual(data["metrics"]["rates"]["capture"], 29.0)
            self.assertTrue(
                all(not item["monitoring_enabled"] and item["sample"] is None for item in data["arms"].values())
            )
            self.assertIsNone(data["metrics"]["arms"]["arm_A"]["voltage_v"])
            self.assertIsNotNone(headers["X-Dozo-Workcell-Date"])
            status, _, body = self.call(
                self.research, "/api/monitor", token=self.admin, headers={"If-None-Match": headers["ETag"]}
            )
            self.assertEqual((status, body), (304, b""))
            self.save_monitoring(camera=False)
            for route in (
                "/api/monitor",
                "/api/remote/rgb.jpg",
                "/api/depth-sample",
                "/api/cloud.ply",
                "/api/workcell-controls",
            ):
                status, _, body = self.call(self.research, route, token=self.admin)
                self.assertEqual((status, json.loads(body)["code"]), (409, "monitoring_disabled"), route)
            self.assertEqual(reads.call_count, 1)
            self.save_monitoring(arm_A=True)
            status, _, body = self.call(
                self.research, "/api/monitor", token=self.admin, headers={"If-None-Match": headers["ETag"]}
            )
            self.assertEqual(status, 200)
            masked = json.loads(body)
            self.assertEqual(masked["scene"]["robot_extrinsics"], packet["scene"]["robot_extrinsics"])
            self.assertNotIn("points", masked["scene"])
            self.assertEqual(masked["arms"]["arm_A"], packet["arms"]["arm_A"])
            self.assertNotIn("frames", masked["camera"])

    def test_device_service_errors_reach_api_clients_as_json(self):
        path = "/api/calibration"
        with patch("task_feed.ROOT", self.root):
            status, headers, body = self.call(self.research, path, token=self.admin)
            self.assertEqual((status, headers.get_content_type(), json.loads(body)), (404, "application/json", {"error": "Not Found"}))
            status, headers, head = self.call(self.research, path, "HEAD", token=self.admin)
            self.assertEqual((status, headers["Content-Length"], head), (404, str(len(body)), b""))

        def upstream(handler):
            handler.send_response(503)
            handler.send_header("Content-Type", media)
            handler.send_header("Retry-After", "10")
            handler.send_header("ETag", '"device-body"')
            handler.send_header("Content-Length", str(len(content)))
            handler.end_headers()
            handler.wfile.write(content)

        with patch.object(Workcell, "do_GET", upstream):
            path = "/api/hardware/discovery"
            media, content = "text/html", b"<h1>private device diagnostic</h1>"
            status, headers, body = self.call(self.research, path, token=self.admin)
            self.assertEqual((status, headers["Retry-After"], headers["ETag"]), (503, "10", None))
            self.assertEqual(json.loads(body), {"error": "Service Unavailable"})
            media, content = "application/problem+json", b'{"error":"not ready","code":"busy"}'
            status, headers, body = self.call(self.research, path, token=self.admin)
            self.assertEqual((status, headers["Retry-After"], headers["ETag"], body), (503, "10", '"device-body"', content))

    def test_no_onboard_computer_answers_every_relay_read_without_the_key(self):
        self.key.unlink()
        off = dict(workcell=False, camera=False, arm_A=False, arm_B=False)
        with patch("hardware_registry.initial_admission", return_value=off):
            for path in ("/api/monitor", "/api/telemetry?seconds=4", "/api/telemetry?device=arm_A",
                         "/api/workcell-controls?history=1", "/api/calibration"):
                status, _, body = self.call(self.research, path, token=self.admin)
                body = json.loads(body)
                self.assertEqual((status, body.get("code")), (409, "workcell_not_configured"), path)
                self.assertEqual(body["error"], "No Onboard Computer is configured for this installation.")

    def test_disabled_devices_keep_explicit_historical_reads_and_host_metrics(self):
        from telemetry_archive import TelemetryArchive

        store = self.workcell.telemetry = TelemetryArchive(self.root, "workcell")
        stamp = time.time() - 2
        row = {
            "time": stamp,
            "system": {"cpu_percent": 17},
            "depth_percent": 43,
            "arms": {"arm_A": {"voltage_v": 12}},
            "rates": {"arm_A": 3, "capture": 29},
        }
        store.record(row, {device: ("online", stamp) for device in ("workcell", "arm_A", "camera")})
        self.save_monitoring(camera=False, arm_A=False, arm_B=False)

        def read(path):
            status, _, body = self.call(self.research, path, token=self.admin)
            return status, json.loads(body)

        status, live = read("/api/telemetry")
        self.assertEqual(status, 200)
        self.assertEqual(live["devices"]["arm_A"]["state"], "disabled")
        self.assertEqual(live["devices"]["workcell"]["state"], "online")
        self.assertEqual(live["samples"][0]["system"]["cpu_percent"], 17)
        self.assertIsNone(live["samples"][0]["arms"]["arm_A"]["voltage_v"])
        self.save_monitoring(workcell=False)
        with patch("access_gateway.peer_connection") as peer:
            for url in (
                "/api/telemetry",
                "/api/telemetry?status_only=1",
                "/api/monitor",
                "/api/tasks",
                "/api/hardware/discovery",
                "/api/remote/rgb.jpg",
            ):
                self.assertEqual(read(url)[0], 409, url)
            peer.assert_not_called()
        status, history = read("/api/telemetry?before=" + str(stamp + 0.1))
        self.assertEqual(status, 200)
        self.assertEqual(history["samples"], [row])
        self.assertEqual(history["devices"]["workcell"]["state"], "disabled")
        self.assertFalse(history["admission"]["devices"]["workcell"])
        self.assertEqual(read("/api/telemetry?device=arm_A")[1]["transitions"][0]["state"], "online")
        with patch(
            "access_gateway._workcell_json",
            return_value=(200, {"requests": [{"id": "old"}], "arm_online": True, "supervisor_armed": True}, None),
        ):
            _, controls = read("/api/workcell-controls?history=1")
            self.assertEqual(controls["requests"], [{"id": "old"}])
            self.assertTrue(controls["history_only"])
            self.assertFalse(controls["arm_online"] or controls["supervisor_armed"])

    def test_monitor_reply_started_before_a_settings_save_is_discarded(self):
        started = threading.Event()
        release = threading.Event()

        def slow_read(*_):
            started.set()
            self.assertTrue(release.wait(3))
            return 200, {"arms": {"arm_A": {"sample": "previous epoch"}}}, None

        with patch("access_gateway._workcell_json", side_effect=slow_read):
            with ThreadPoolExecutor(max_workers=1) as pool:
                pending = pool.submit(self.call, self.research, "/api/monitor", token=self.admin)
                try:
                    self.assertTrue(started.wait(3))
                    selection = self.save_monitoring(arm_A=False)
                finally:
                    release.set()
                status, _, body = pending.result()
        self.assertEqual(status, 409)
        self.assertEqual(json.loads(body)["code"], "monitoring_changed")
        self.assertEqual(json.loads(body)["admission"], selection)
        self.assertNotIn(b"previous epoch", body)

    def test_excluded_arm_can_withdraw_a_pending_request_and_read_an_archived_trace(self):
        from workcell_controls import change_request, finish, store

        base = "/api/workcell-controls"
        completed = "a" * 32
        pending = "b" * 32
        trace = self.root / "logs/arm-a-feedback-fixture.jsonl"
        trace.parent.mkdir()
        trace.write_bytes(b'{"phase":"fixture","degrees":2}\n')
        with store(self.root) as db:
            for action in ("prepare", "review", "claim"):
                change_request(db, completed, action)
            finish(db, completed, {"ok": True, "trace_file": str(trace)})
            change_request(db, pending, "prepare")

        headers = {"X-Workcell-Action": "wrist-request"}
        self.save_monitoring(workcell=False)
        with patch("workcell_controls.STATE_DIR", self.root), patch("task_feed.ROOT", self.root):
            with patch("access_gateway.peer_connection") as peer:
                status, _, body = self.call(
                    self.research, f"{base}/{'c' * 32}/prepare", "POST", token=self.admin, headers=headers
                )
                self.assertEqual((status, json.loads(body)["code"]), (409, "monitoring_disabled"))
                peer.assert_not_called()
            status, _, body = self.call(self.research, f"{base}/{completed}/feedback", token=self.admin)
            self.assertEqual((status, body), (200, trace.read_bytes()))
            status, _, body = self.call(
                self.research, f"{base}/{pending}/cancel", "POST", token=self.admin, headers=headers
            )
            self.assertEqual(status, 200)
            result = json.loads(body)
            self.assertTrue(result["history_only"])
            self.assertFalse(result["supervisor_armed"] or result["arm_online"])
            saved = next(item for item in result["requests"] if item["id"] == pending)
            self.assertEqual(saved["state"], "cancelled")

    def test_in_flight_camera_transfer_stops_after_a_selection_change(self):
        import access_gateway

        policy = access_gateway.site()
        # Simulate slow network chunks across one polling interval, without slowing the full suite.
        fast = {**policy, "ui": {**policy["ui"], "monitor_poll_ms": 10}}

        class Peer:
            status = 200

            def __init__(self, change):
                self.chunks = iter([b"first", b"second"])
                self.change = change

            def request(self, *args, headers):
                self.headers = headers

            def getresponse(self):
                return self

            def getheaders(self):
                return [("Content-Length", "11"), ("Content-Type", "image/jpeg"), ("ETag", '"raw-tag"')]

            def read1(self, _size):
                chunk = next(self.chunks, b"")
                if chunk == b"second":
                    self.change()
                    time.sleep(0.02)
                return chunk

            def close(self):
                pass

        for restore in (False, True):
            with self.subTest(restore=restore):
                self.save_monitoring(camera=True)

                def change():
                    self.save_monitoring(camera=False)
                    if restore:
                        self.save_monitoring(camera=True)

                peer = Peer(change)
                with (
                    patch("access_gateway.site", return_value=fast),
                    patch("access_gateway.peer_connection", return_value=peer),
                ):
                    with self.assertRaises(IncompleteRead) as missing:
                        self.call(
                            self.research,
                            "/api/remote/rgb.jpg",
                            token=self.admin,
                            headers={"If-None-Match": '"prior-epoch"'},
                        )
                self.assertEqual(missing.exception.partial, b"first")
                self.assertNotIn("If-None-Match", peer.headers)

    def test_retired_browser_and_account_entries(self):
        origin = f"http://127.0.0.1:{self.research.server_port}"
        for path, target in (
            ("/", "/"),
            ("/workbench/?view=metrics", "/workbench/?view=metrics"),
            ("/workbench/index.html", "/workbench/"),
        ):
            for method in ("GET", "HEAD"):
                status, headers, body = self.call(self.workcell, path, method)
                self.assertEqual((status, headers["Location"], body), (302, origin + target, b""))
        for path, method in (
            ("/api/auth/session", "GET"),
            ("/api/auth/login", "POST"),
            ("/api/admin/directory", "GET"),
            ("/api/research/config", "PUT"),
            ("/workbench/site.js", "GET"),
            ("/workbench/model/arm.stl", "HEAD"),
        ):
            self.assertEqual(self.call(self.workcell, path, method, token=self.admin)[0], 404)
        self.workcell.gateway_role = "preview"
        status, headers, _ = self.call(self.workcell, "/index.html")
        self.assertEqual((status, headers["Location"]), (302, origin + "/#depth"))

    def test_error_scene_files_are_public_and_nothing_else(self):
        for name, data in (("workbench/model/roarm.urdf", b"<robot/>"), ("workbench/errors/notFound.webp", b"RIFF"),
                           ("workbench/model/notes.txt", b"private"), ("workbench/errors.json", b"{}")):
            (self.root / name).parent.mkdir(parents=True, exist_ok=True)
            (self.root / name).write_bytes(data)
        for path in ("/workbench/model/roarm.urdf", "/workbench/errors/notFound.webp"):
            self.assertEqual(self.call(self.research, path)[0], 200, path)
        for path in ("/workbench/model/notes.txt", "/workbench/errors.json", "/workbench/errors/../model/roarm.urdf.bak"):
            self.assertEqual(self.call(self.research, path)[0], 404, path)

    def test_sign_in_scene_models_are_public(self):
        model = self.root / "workbench/assets/franka-0a1b2c3d.glb"
        model.parent.mkdir(parents=True, exist_ok=True)
        model.write_bytes(b"glTF")
        self.assertEqual(self.call(self.research, "/workbench/assets/franka-0a1b2c3d.glb")[0], 200)
        self.assertEqual(self.call(self.research, "/workbench/assets/franka-0a1b2c3d.gltf")[0], 404)

    def test_unknown_document_never_depends_on_identity(self):
        page = self.root / "workbench/index.html"
        page.parent.mkdir()
        page.write_text('<html><head><script src="/workbench/assets/entry.js"></script></head><body></body></html>')
        for path in ("/312313dawd", "/departments/unknown/page", "/workbench/missing", "/docs/missing.html"):
            for token in (None, self.admin):
                for method in ("GET", "HEAD"):
                    with self.subTest(path=path, authenticated=bool(token), method=method):
                        code, headers, body = self.call(self.research, path, method, token=token,
                                                       headers={"Accept": "text/html"})
                        self.assertEqual(code, 404)
                        self.assertIsNone(headers["Location"])
                        self.assertEqual(headers.get_content_type(), "text/html")
                        self.assertIn("no-store", headers["Cache-Control"])
                        self.assertGreater(int(headers["Content-Length"]), 0)
                        if method == "GET":
                            self.assertIn(b'<meta name="dozo-http-status" content="404">', body)
                            self.assertIn(b"/workbench/assets/entry.js", body)
                        else:
                            self.assertEqual(body, b"")

    def test_navigation_login_and_api_clients_have_different_contracts(self):
        directory = self.root / "workbench"
        directory.mkdir()
        shell = b"<html><head></head><body>Sealed workbench</body></html>"
        (directory / "index.html").write_bytes(shell)
        path = "/workbench/?topic=workspace&lang=en"
        for method in ("GET", "HEAD"):
            status, headers, _ = self.call(self.research, path, method, headers={"Accept": "text/html"})
            self.assertEqual(status, 302)
            destination = urlsplit(headers["Location"])
            self.assertEqual((destination.netloc, destination.path), ("", "/login"))
            self.assertEqual(parse_qs(destination.query)["next"], [path])
            self.assertIn("no-store", headers["Cache-Control"])
        for target, token in (("/login", None), (path, self.admin)):
            status, _, body = self.call(self.research, target, token=token, headers={"Accept": "text/html"})
            self.assertEqual((status, body), (200, shell))
        for path, expected in (("/api/not-a-dozo-family", 404), ("/api/scenes/catalog", 401),
                               ("/workbench/assets/missing.js", 404), ("/rgb.jpg", 401)):
            with self.subTest(path=path):
                status, headers, body = self.call(self.research, path, headers={"Accept": "text/html"})
                self.assertEqual(status, expected)
                self.assertIsNone(headers["Location"])
                self.assertEqual(headers.get_content_type(), "application/json")
                self.assertTrue(json.loads(body)["error"])

    def test_authority_and_hardware_access(self):
        path = "/api/tasks"
        self.assertEqual(self.call(self.research, path)[0], 401)
        self.assertEqual(self.call(self.research, path, token=self.admin)[0], 200)
        self.assertEqual(self.call(self.workcell, path, token=self.admin)[0], 403)
        auth = self.research.accounts

        def manage(action, **kwargs):
            auth.manage("admin", {"action": action, **kwargs})

        manage("create_account", user="alex", password="temporary member password")
        for id_ in ("workcell", "other"):
            manage("create_workspace", id=id_, name=id_)
            manage("grant_workspace", id=id_, subject_type="user", subject="alex", role="viewer")
        token = auth.sign_in("alex", "temporary member password")["token"]
        auth.select_workspace(token, "other")
        self.assertEqual(self.call(self.research, path, token=token)[0], 403)
        auth.select_workspace(token, "workcell")
        status, _, body = self.call(self.research, path, token=token)
        self.assertEqual((status, json.loads(body)["runs"]), (200, []))
        self.assertEqual(self.call(self.research, "/api/tasks/" + "a" * 32 + "/sim.jpg", token=token)[0], 403)
        refit = "/api/table/refit"
        headers = {"X-Workcell-Action": "refit", "X-Dozo-Workspace": "workcell"}

        def send_refit(**overrides):
            return self.call(self.research, refit, "POST", token=token, headers={**headers, **overrides})[0]

        with patch("task_feed.Path.touch") as queue:
            self.assertEqual(send_refit(), 403)
            manage("grant_workspace", id="workcell", subject_type="user", subject="alex", role="editor")
            self.assertEqual(send_refit(Origin="https://unrelated.example"), 403)
            self.assertEqual(send_refit(**{"X-Dozo-Workspace": "other"}), 409)
            self.research.operators.clear()
            self.assertEqual(send_refit(**{"X-Workcell-Action": "wrong"}), 403)
            member_stamp = str(int(time.time()))
            key = self.key.read_bytes()
            signed = _workcell_signature(key, "POST", refit, "member", member_stamp)
            self.assertEqual(self.call(self.workcell, refit, "POST", headers={
                "X-Dozo-Workcell-Request": f"member:{member_stamp}:{signed}", "X-Workcell-Action": "refit"
            })[0], 403)
            self.assertEqual(self.call(self.research, refit, "POST", token=token, headers=headers, data={})[0], 400)
            signed = _workcell_signature(key, "POST", refit, "editor", member_stamp)
            self.assertEqual(self.call(self.workcell, refit, "POST", data={}, headers={
                "X-Dozo-Workcell-Request": f"editor:{member_stamp}:{signed}", "X-Workcell-Action": "refit"
            })[0], 400)
            queue.assert_not_called()
            self.assertEqual(send_refit(), 202)
            queue.assert_called_once()
            self.assertEqual(self.call(self.research, refit, "POST", token=self.admin,
                                       headers={"X-Workcell-Action": "refit"})[0], 202)
            self.assertEqual(queue.call_count, 2)
        auth.sign_out(token)
        self.assertEqual(self.call(self.research, path, token=token)[0], 401)

    def test_revoked_administrator_session_cannot_prepare_a_wrist_request(self):
        auth = self.research.accounts
        old_actor = auth.principal(self.admin)
        auth.sign_out(self.admin)
        # Revocation can race the initial lookup and request admission transaction.
        with patch("access_gateway.principal", return_value=old_actor), patch("access_gateway.relay_workcell") as relay:
            status, _, _ = self.call(self.research, "/api/workcell-controls/" + "1" * 32 + "/prepare",
                                     "POST", headers={"X-Workcell-Action": "wrist-request"}, token=self.admin)
        self.assertEqual(status, 403)
        relay.assert_not_called()
        self.assertFalse(any(event["action"] == "wrist_prepare_request" for event in auth.directory("admin")["audit"]))

    def test_supervised_wrist_request_is_admin_only_and_withdrawable_from_gateway(self):
        auth = self.research.accounts
        auth.manage("admin", {"action": "create_account", "user": "editor", "password": "temporary lab password"})
        auth.manage("admin", {"action": "create_workspace", "id": "workcell", "name": "Workcell"})
        auth.manage("admin", {"action": "grant_workspace", "id": "workcell", "subject_type": "user",
                              "subject": "editor", "role": "editor"})
        editor = auth.sign_in("editor", "temporary lab password")["token"]
        auth.select_workspace(editor, "workcell")
        base = "/api/workcell-controls"
        request_id = "e" * 32
        prepare = f"{base}/{request_id}/prepare"
        cancel = f"{base}/{request_id}/cancel"
        feedback = f"{base}/{request_id}/feedback"
        headers = {"X-Workcell-Action": "wrist-request"}
        self.research.operators.clear()

        with patch("workcell_controls.STATE_DIR", self.root), patch("task_feed.ROOT", self.root):
            for path, method in ((base, "GET"), (prepare, "POST"), (cancel, "POST"), (feedback, "GET")):
                with self.subTest(path=path):
                    self.assertEqual(self.call(self.research, path, method, headers=headers)[0], 401)
                    self.assertEqual(self.call(self.research, path, method, token=editor, headers=headers)[0], 403)
                    self.assertEqual(self.call(self.workcell, path, method, token=self.admin, headers=headers)[0], 403)
                    stamp = str(int(time.time()))
                    digest = _workcell_signature(self.key.read_bytes(), method, path, "editor", stamp)
                    proof = {**headers, "X-Dozo-Workcell-Request": f"editor:{stamp}:{digest}"}
                    self.assertEqual(self.call(self.workcell, path, method, headers=proof)[0], 403)

            self.assertEqual(self.call(self.research, prepare, "GET", token=self.admin)[0], 405)
            self.assertEqual(self.call(self.research, prepare, "POST", token=self.admin)[0], 400)
            self.assertEqual(self.call(self.research, prepare, "POST", token=self.admin, headers=headers, data={})[0], 400)
            self.assertEqual(self.call(self.research, prepare, "POST", token=self.admin,
                                       headers={**headers, "Origin": "https://elsewhere.invalid"})[0], 403)
            self.assertEqual(self.call(self.research, prepare, "POST", token=self.admin,
                                       headers={**headers, "X-Dozo-Workspace": "stale"})[0], 409)
            self.assertEqual(self.call(self.research, f"{base}/{request_id}/claim", "POST",
                                       token=self.admin, headers=headers)[0], 404)
            self.assertEqual(json.loads(self.call(self.research, base, token=self.admin)[2])["requests"], [])

            status, _, body = self.call(self.research, prepare, "POST", token=self.admin, headers=headers)
            self.assertEqual(status, 200)
            pending, = json.loads(body)["requests"]
            self.assertEqual((pending["id"], pending["state"], pending["result"]), (request_id, "pending", None))
            self.assertEqual(self.call(self.research, feedback, token=self.admin)[0], 404)
            self.assertEqual(self.call(self.research, cancel, "POST", token=self.admin, headers=headers)[0], 200)
            status, _, body = self.call(self.research, base, token=self.admin)
            self.assertEqual(status, 200)
            saved, = json.loads(body)["requests"]
            self.assertEqual((saved["id"], saved["state"], saved["has_feedback"]), (request_id, "cancelled", False))

        with auth.transaction(write=False) as db:
            events = [tuple(row) for row in db.execute("SELECT actor,action FROM audit WHERE target=? ORDER BY id",
                                                       (request_id,))]
        self.assertEqual(events, [("admin", "wrist_prepare_request"), ("admin", "wrist_cancel_request")])

    def test_software_permissions_follow_live_workspace_role_on_any_client(self):
        self.research.operators.clear()
        auth = self.research.accounts
        auth.manage("admin", {"action": "create_account", "user": "member", "password": "temporary member password"})
        auth.manage("admin", {"action": "create_workspace", "id": "lab", "name": "Lab"})
        def grant(role):
            auth.manage("admin", {"action": "grant_workspace", "id": "lab", "subject_type": "user",
                                  "subject": "member", "role": role})
        grant("editor")
        member = auth.sign_in("member", "temporary member password")["token"]
        auth.select_workspace(member, "lab")

        def capabilities(token):
            status, _, payload = self.call(self.research, "/api/scenes/catalog", token=token)
            self.assertEqual(status, 200)
            return json.loads(payload)

        admin_catalog = capabilities(self.admin)
        editor_catalog = capabilities(member)
        self.assertTrue(admin_catalog["operator"] and admin_catalog["can_manage_assets"])
        self.assertTrue(editor_catalog["operator"])
        self.assertFalse(editor_catalog["can_manage_assets"])
        for token, expected in ((self.admin, True), (member, False)):
            status, _, payload = self.call(self.research, "/api/research/settings", token=token)
            self.assertEqual((status, json.loads(payload)["operator"]), (200, expected))

        def save(token, **changes):
            headers = {"X-Workcell-Action": "scene", "X-Dozo-Config": admin_catalog["revision"], **changes}
            return self.call(self.research, "/api/scenes", "POST", token=token, headers=headers,
                             data={"name": "Workspace scene", "objects": []})

        self.assertEqual(save(None)[0], 401)
        self.assertEqual(save(member, Origin="https://elsewhere.invalid")[0], 403)
        self.assertEqual(save(member, **{"X-Workcell-Action": "wrong"})[0], 403)
        self.assertEqual(save(member, **{"X-Dozo-Workspace": "legacy"})[0], 409)
        self.assertEqual(save(self.admin)[0], 201)
        status, _, saved = save(member)
        self.assertEqual(status, 201)
        scene_id = json.loads(saved)["id"]
        self.assertEqual(self.call(self.research, "/api/scenes/" + scene_id, token=self.admin)[0], 404)
        grant("viewer")
        viewed = capabilities(member)
        self.assertFalse(viewed["operator"] or viewed["can_manage_assets"])
        self.assertEqual(self.call(self.research, "/api/scenes/" + scene_id, token=member)[0], 200)
        self.assertEqual(save(member)[0], 403)

    def test_permissions_summary_matches_routes_and_follows_team_role_changes(self):
        accounts = self.research.accounts
        self.research.operators.clear()

        def manage(action, **fields):
            accounts.manage("admin", {"action": action, **fields})

        def check(token, expected):
            status, _, body = self.call(self.research, "/api/auth/session", token=token)
            self.assertEqual(status, 200)
            caps = json.loads(body)["access"]
            self.assertEqual(caps, dict(zip(
                ("platform_admin", "workspace_view", "workspace_edit", "workcell_view", "workcell_edit"),
                expected,
            )))
            for path, allowed in (("/api/admin/directory", caps["platform_admin"]),
                                  ("/api/admin/hardware", caps["platform_admin"]),
                                  ("/api/calibrations", caps["workcell_view"]),
                                  ("/api/scenes/catalog", caps["workspace_view"])):
                code, _, content = self.call(self.research, path, token=token)
                self.assertEqual(code, 200 if allowed else 403, path)
                if path == "/api/calibrations" and allowed:
                    self.assertEqual(json.loads(content)["permissions"]["edit"], caps["workcell_edit"])
                if path == "/api/scenes/catalog" and allowed:
                    self.assertEqual(json.loads(content)["operator"], caps["workspace_edit"])

        check(self.admin, (True, True, True, True, True))
        manage("create_account", user="reader", password="fixture membership passphrase")
        token = accounts.sign_in("reader", "fixture membership passphrase")["token"]
        check(token, (False, False, False, False, False))
        for workspace in ("lab", "workcell"):
            manage("create_workspace", id=workspace, name=workspace)
            manage("grant_workspace", id=workspace, subject_type="user", subject="reader", role="viewer")
        accounts.select_workspace(token, "lab")
        check(token, (False, True, False, False, False))
        accounts.select_workspace(token, "workcell")
        check(token, (False, True, False, True, False))
        manage("create_team", id="team", name="Lab team")
        manage("set_team_member", id="team", user="reader", member=True)
        manage("grant_workspace", id="workcell", subject_type="team", subject="team", role="editor")
        check(token, (False, True, True, True, True))
        manage("grant_workspace", id="workcell", subject_type="team", subject="team", role="viewer")
        check(token, (False, True, False, True, False))

    def test_workspace_artifact_reads_match_head_and_isolate_foreign_storage(self):
        from dozo.data import DatasetStore
        from dozo.training import TrainingQueue
        from resource_catalog import ResourceCatalog

        auth = self.research.accounts
        auth.manage("admin", {"action": "create_account", "user": "reader", "password": "temporary reader password"})
        for workspace, role in (("alpha", "viewer"), ("beta", "editor")):
            auth.manage("admin", {"action": "create_workspace", "id": workspace, "name": workspace})
            auth.manage("admin", {"action": "grant_workspace", "id": workspace, "subject_type": "user",
                                  "subject": "reader", "role": role})
        reader = auth.sign_in("reader", "temporary reader password")["token"]
        catalog = ResourceCatalog(self.root, auth)
        run = "web-mujoco-" + "a" * 12
        catalog.record("run", run, "alpha", "admin")
        native = self.root / "var/runs" / run
        native.mkdir(parents=True)
        (native / "result.json").write_text('{"status":"finished"}')
        (native / "observation.png").write_bytes(b"alpha image")
        for workspace, allowed in (("alpha", True), ("beta", False)):
            auth.select_workspace(reader, workspace)
            for method in ("GET", "HEAD"):
                status, headers, body = self.call(self.research, f"/api/runs/{run}/frame", method, token=reader)
                self.assertEqual(status, 200 if allowed else 404)
                if allowed:
                    self.assertEqual(int(headers["Content-Length"]), len(b"alpha image"))
                    self.assertEqual(body, b"alpha image" if method == "GET" else b"")

        auth.select_workspace(reader, "alpha")
        # Unreadable records in beta must never be parsed or hashed during alpha's listings.
        for kind, prefix, location in (("vla", "vla-", "vla/runs"), ("scene-run", "scene-run-", "scenes/runs")):
            foreign = prefix + "b" * 32
            catalog.record(kind, foreign, "beta", "admin")
            folder = self.root / "var/dozo" / location / foreign
            folder.mkdir(parents=True)
            (folder / "job.json").write_text("broken foreign publication")
        dataset = "ds-" + "c" * 32
        catalog.record("dataset", dataset, "beta", "admin")
        store = DatasetStore(self.root)
        store._initialize()
        with closing(store._connect()) as db, db:
            db.execute("INSERT INTO versions VALUES(?,?,?,?,?,?)", (dataset, "private", 1, "digest", "{}", "invalid"))
        job = "train-" + "d" * 32
        catalog.record("training", job, "beta", "admin")
        with TrainingQueue(self.root)._db(write=True) as db:
            db.execute("""INSERT INTO jobs(id,version_id,dataset_digest,recipe,epochs,learning_rate,state,
                          created_at,updated_at,checkpoint) VALUES(?,?,?,?,?,?,?,?,?,?)""",
                       (job, dataset, "digest", "private", 1, .01, "completed", 0, 0, "invalid"))
        with patch.object(Research, "gpu_status", return_value={"ready": False, "message": "Fixture GPU offline"}):
            for path, field in (("/api/data/versions", "versions"), ("/api/training/vla", "runs"),
                                ("/api/scenes/runs", "runs"), ("/api/training/checkpoints", "checkpoints")):
                status, _, body = self.call(self.research, path, token=reader)
                self.assertEqual((status, json.loads(body).get(field)), (200, []), path)
        for path in (f"/api/training/jobs/{job}/checkpoint", f"/api/data/versions/{dataset}/manifest"):
            for method in ("GET", "HEAD"):
                self.assertEqual(self.call(self.research, path, method, token=reader)[0], 404)

    def test_run_stream_filters_shared_publisher_and_closes_after_signout(self):
        from resource_catalog import ResourceCatalog

        auth = self.research.accounts
        auth.manage("admin", {"action": "create_account", "user": "viewer", "password": "temporary viewer password"})
        auth.manage("admin", {"action": "create_workspace", "id": "lab", "name": "Lab"})
        auth.manage("admin", {"action": "grant_workspace", "id": "lab", "subject_type": "user",
                              "subject": "viewer", "role": "viewer"})
        token = auth.sign_in("viewer", "temporary viewer password")["token"]
        auth.select_workspace(token, "lab")
        own = "web-mujoco-" + "a" * 12
        other = "web-mujoco-" + "b" * 12
        ResourceCatalog(self.root, auth).record("run", own, "lab", "admin")
        self.assertEqual(self.call(self.research, f"/api/runs/{other}/events", token=token)[0], 404)
        self.assertEqual(self.call(self.research, "/api/mujoco/events", token=token)[0], 403)

        event = self.root / "mujoco-event.json"
        event.write_text(json.dumps({"run": other, "jpeg": "foreign"}))
        conn = HTTPConnection(*self.research.server_address, timeout=5)
        self.addCleanup(conn.close)
        conn.request("GET", f"/api/runs/{own}/events", headers={"Cookie": "dozo_session=" + token})
        with conn.getresponse() as response:
            self.assertEqual(response.status, 200)
            self.assertEqual(response.readline(), b"data: null\n")
            self.assertEqual(response.readline(), b"\n")
            update = event.with_suffix(".tmp")
            update.write_text(json.dumps({"run": own, "jpeg": "scoped"}))
            update.replace(event)
            self.assertEqual(json.loads(response.readline()[6:]), {"run": own, "jpeg": "scoped"})
            auth.sign_out(token)
            self.assertNotIn(b"foreign", response.read())

    def test_depth_metadata_reaches_the_browser(self):
        from PIL import Image

        captures = self.root / "captures/monitor"
        captures.mkdir(parents=True)
        (captures / "calibration.json").write_text('{"depth_scale_m":0.001}')
        sample = struct.pack("<HH", 0, 723)
        frame = captures / "depth_raw.png"
        Image.frombytes("I;16", (2, 1), sample).save(frame)
        with patch("task_feed.ROOT", self.root):
            for method in ("GET", "HEAD"):
                status, headers, body = self.call(
                    self.research, "/api/depth-sample", method, token=self.admin
                )
                self.assertEqual((status, body), (200, sample if method == "GET" else b""))
                self.assertEqual(headers["Content-Length"], str(len(sample)))
                self.assertEqual(
                    [headers[k] for k in ("X-Depth-Width", "X-Depth-Height", "X-Depth-Scale-M")],
                    ["2", "1", "0.001"],
                )
                self.assertAlmostEqual(float(headers["X-Depth-Time"]), frame.stat().st_mtime, places=3)

    def test_login_uses_the_browser_socket(self):
        headers = {"X-Forwarded-For": "192.0.2.27", "X-Dozo-Account-Client": "192.0.2.27"}
        with patch("auth_routes.trusted_operator_client", return_value=False) as device:
            status, _, _ = self.call(
                self.research,
                "/api/auth/login",
                "POST",
                headers=headers,
                data={"user": "admin", "password": "admin"},
            )
        self.assertEqual(status, 403)
        device.assert_called_once_with("127.0.0.1")

    def test_research_browser_origin_on_a_forwarded_port(self):
        authority = "192.0.2.51:8765"
        origin = "http://" + authority
        research = self.research.gateway_nodes["research"]
        research.update(host="192.0.2.52", browser_origins=[origin, "https://workbench.example"])
        page = (ROOT / "workbench/index.html").read_bytes()
        (self.root / "workbench").mkdir()
        (self.root / "workbench/index.html").write_bytes(page)

        for host in (authority, f"127.0.0.1:{self.research.server_port}", f"{research['host']}:{research['port']}"):
            with self.subTest(host=host):
                status, _, content = self.call(self.research, "/", headers={"Host": host})
                self.assertEqual((status, content), (200, page))
        headers = {"Host": authority, "Origin": origin}
        self.assertEqual(self.call(self.research, "/api/sim/telemetry", headers=headers)[0], 401)
        credentials = {"user": "alice", "password": "temporary member password"}
        self.research.accounts.manage("admin", {"action": "create_account", **credentials})
        login = "/api/auth/login"
        wrong_origin = {**headers, "Origin": f"http://127.0.0.1:{self.research.server_port}"}
        self.assertEqual(self.call(self.research, login, "POST", headers=wrong_origin, data=credentials)[0], 403)
        status, response, _ = self.call(self.research, login, "POST", headers=headers, data=credentials)
        self.assertEqual(status, 200)
        headers["Cookie"] = response["Set-Cookie"].split(";", 1)[0]
        status, _, session = self.call(self.research, "/api/auth/session", headers=headers)
        self.assertEqual((status, json.loads(session)["user"]), (200, "alice"))

        for host in ("192.0.2.51:8766", "192.0.2.53:8765", "workbench.example"):
            with self.subTest(host=host):
                self.assertEqual(self.call(self.research, "/", headers={"Host": host})[0], 400)
        for role in ("workcell", "preview"):
            with self.subTest(role=role), patch.object(self.workcell, "gateway_role", role):
                self.assertEqual(self.call(self.workcell, "/", headers={"Host": authority})[0], 400)

    def test_internal_proof_and_native_worker_are_separate(self):
        workcell = self.workcell
        key = self.key.read_bytes()
        stamp = str(int(time.time()))
        path = "/api/tasks"

        def proof(method, path, at):
            return {
                "X-Dozo-Workcell-Request": "member:"
                + at
                + ":"
                + _workcell_signature(key, method, path, "member", at)
            }

        headers = proof("GET", path, stamp)
        self.assertEqual(self.call(workcell, path, headers=headers)[0], 200)
        for supplied in (
            proof("HEAD", path, stamp),
            proof("GET", path + "?other=1", stamp),
            proof("GET", path, str(int(stamp) - 120)),
        ):
            self.assertEqual(self.call(workcell, path, headers=supplied)[0], 403)
        image = "/api/tasks/" + "c" * 32 + "/real.jpg"
        for method in ("GET", "HEAD"):
            self.assertEqual(self.call(workcell, image, method, headers=proof(method, image, stamp))[0], 403)
        snapshot = "/api/isaac-snapshot"
        native = {"X-Dozo-Snapshot-Key": key.decode()}
        with patch("task_feed.subprocess.run") as capture:
            capture.return_value.stdout = b"test snapshot"
            self.assertEqual(self.call(workcell, snapshot, headers=proof("GET", snapshot, stamp))[0], 403)
            self.assertEqual(self.call(self.research, snapshot, token=self.admin, headers=native)[0], 403)
            capture.assert_not_called()
            status, _, data = self.call(workcell, snapshot, headers=native)
            self.assertEqual((status, data), (200, b"test snapshot"))
            capture.assert_called_once()
            # A correct credential from a different TCP peer still has no access.
            nodes = {
                **workcell.gateway_nodes,
                "research": {"host": "192.0.2.1", "port": self.research.server_port},
            }
            with patch.object(workcell, "gateway_nodes", nodes):
                for endpoint, supplied in ((path, headers), (snapshot, native)):
                    self.assertEqual(
                        self.call(workcell, endpoint, headers={**supplied, "X-Forwarded-For": "192.0.2.1"})[
                            0
                        ],
                        403,
                    )

    def test_research_stays_available_during_device_outage(self):
        self.workcell.shutdown()
        self.workcell.server_close()
        self.assertEqual(self.call(self.research, "/api/tasks", token=self.admin)[0], 502)
        self.assertEqual(self.call(self.research, "/api/auth/session", token=self.admin)[0], 200)
        self.key.unlink()
        self.assertEqual(self.call(self.research, "/api/tasks", token=self.admin)[0], 503)
        self.assertEqual(self.call(self.research, "/api/auth/session", token=self.admin)[0], 200)
