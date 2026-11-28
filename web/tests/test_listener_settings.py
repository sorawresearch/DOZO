"""The research administrator can stage, apply, and recover a real HTTP listener."""
from concurrent.futures import ThreadPoolExecutor
from functools import partial
import http.client
import json
from pathlib import Path
import socket
import sys
import tempfile
import threading
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from accounts import Accounts
from listener_settings import ListenerControl, configured_host
from preview_server import Handler
from site_config import FILE
from workbench_http import WorkbenchHTTPServer


class QuietHandler(Handler):
    def log_message(self, *args):
        pass


class ListenerSettingsTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        folder = self.root / "configs/project"
        folder.mkdir(parents=True)
        profile = json.loads(FILE.read_text())
        profile["network"]["research"]["listen_host"] = "*"
        self.source = json.dumps(profile).encode()
        (folder / "site.json").write_bytes(self.source)
        self.local = folder / "listener.local.json"
        self.server = WorkbenchHTTPServer(("127.0.0.1", 0), partial(QuietHandler, directory=temporary.name))
        self.server.launch_root = self.root
        self.server.gateway_role = "research"
        self.server.accounts = accounts = Accounts(self.root)
        password = "Disposable test passphrase"
        accounts.bootstrap("admin", password)
        accounts.manage("admin", {"action": "create_account", "user": "member", "password": password})
        self.admin = accounts.sign_in("admin", password)["token"]
        self.member = accounts.sign_in("member", password)["token"]
        self.server.listener_control = ListenerControl(self.server, "127.0.0.1")
        self.worker = threading.Thread(target=self.server.listener_control.serve_forever, daemon=True)
        self.worker.start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def request(self, method="GET", *, body=None, revision=None, host="127.0.0.1",
                token="admin", origin=None, apply=False):
        port = self.server.server_port
        connection = http.client.HTTPConnection(host, port, timeout=8)
        headers = {"Origin": origin or "http://" + (f"[{host}]" if ":" in host else host) + f":{port}",
                   "Content-Type": "application/json"}
        if token:
            headers["Cookie"] = "dozo_session=" + (self.admin if token == "admin" else self.member)
        if revision:
            headers["X-Dozo-Config"] = revision
        try:
            path = "/api/admin/listener" + ("/apply" if apply else "")
            connection.request(method, path, json.dumps(body) if body is not None else None, headers)
            response = connection.getresponse()
            return response.status, json.loads(response.read() or b"null")
        finally:
            connection.close()

    def test_access_validation_and_freshness(self):
        status, initial = self.request()
        self.assertEqual((status, initial["role"], initial["listen_host"], initial["active_listen_host"]),
                         (200, "research", "*", "127.0.0.1"))
        rev = initial["revision"]
        self.assertEqual(self.request("HEAD")[0], 200)
        for token, code in ((None, 401), ("member", 403)):
            for method, apply in (("GET", False), ("POST", False), ("POST", True)):
                self.assertEqual(self.request(method, token=token, apply=apply, body={} if method == "POST" else None)[0], code)
        self.assertEqual(self.request("POST", body={}, origin="https://example.invalid", apply=True, revision=rev)[0], 403)
        self.assertEqual(self.request("POST", body={"listen_host": "*"})[0], 428)
        for value in ("not-a-host", "192.0.2.234", "225.1.2.3", True, None, "[::1]"):
            with self.subTest(value=value):
                self.assertEqual(self.request("POST", body={"listen_host": value}, revision=rev)[0], 400)
        self.assertFalse(self.local.exists())
        with ThreadPoolExecutor(2) as clients:
            writes = [clients.submit(self.request, "POST", body={"listen_host": "127.0.0.1"}, revision=rev)
                      for _ in range(2)]
            self.assertEqual(sorted(call.result()[0] for call in writes), [200, 409])
        self.assertEqual(configured_host(self.root), "127.0.0.1")
        saved = self.request()[1]
        self.assertFalse(saved["restart_required"])
        self.local.write_text('{"listen_host":"0.0.0.0"}')
        self.assertEqual(self.request("POST", body={}, apply=True, revision=saved["revision"])[0], 409)
        self.assertEqual(self.request()[1]["source"], "local")
        saved = self.request("POST", body={"listen_host": "*"}, revision=self.request()[1]["revision"])[1]
        self.assertEqual(saved["source"], "default")
        self.assertFalse(self.local.exists())
        self.assertEqual((self.local.parent / "site.json").read_bytes(), self.source)
        self.server.gateway_role = "workcell"
        self.assertEqual(self.request()[0], 404)

    @unittest.skipUnless(socket.has_dualstack_ipv6(), "needs dual-stack loopback")
    def test_apply_uses_running_socket_and_rolls_back_occupied_port(self):
        state = self.request()[1]
        status, state = self.request("POST", apply=True, body={}, revision=state["revision"])
        self.assertEqual((status, state["active_listen_host"], state["restart_required"]), (200, "*", False))
        self.assertEqual(self.request(host="::1")[1], state)
        status, saved = self.request("POST", body={"listen_host": "127.0.0.1"}, revision=state["revision"])
        self.assertEqual((status, saved["active_listen_host"], saved["restart_required"]), (200, "*", True))
        status, state = self.request("POST", apply=True, body={}, revision=saved["revision"], host="::1")
        self.assertEqual((status, state["active_listen_host"]), (200, "127.0.0.1"))
        with self.assertRaises(OSError):
            self.request(host="::1")
        self.assertEqual(self.request()[1], state)
        with socket.socket(socket.AF_INET6) as competing:
            competing.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
            # A previous IPv6 client connection may still be in TIME_WAIT.
            competing.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            competing.bind(("::", self.server.server_port))
            competing.listen()
            _, wider = self.request("POST", body={"listen_host": "*"}, revision=state["revision"])
            status, _ = self.request("POST", apply=True, body={}, revision=wider["revision"])
            self.assertEqual(status, 422)
            self.assertEqual(self.request()[1]["active_listen_host"], "127.0.0.1")
            original_socket = self.server.socket
            descriptor = original_socket.fileno()
            status, saved = self.request("POST", body={"listen_host": "::"}, revision=wider["revision"])
            self.assertEqual(status, 200)
            status, _ = self.request("POST", apply=True, body={}, revision=saved["revision"])
            self.assertEqual(status, 422)
            self.assertIs(original_socket, self.server.socket)
            self.assertEqual(self.server.socket.fileno(), descriptor)
            self.assertTrue(self.request()[1]["restart_required"])
            self.assertEqual(self.request()[1]["active_listen_host"], "127.0.0.1")
        status, state = self.request("POST", apply=True, body={}, revision=saved["revision"])
        self.assertEqual((status, state["active_listen_host"]), (200, "::"))
        self.assertEqual(self.request(host="::1")[1], state)
