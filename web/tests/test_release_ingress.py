"""Exercise the release PKI and approved origins with an actual TLS socket and workspace sessions."""
from contextlib import closing
from functools import partial
import hashlib
import http.client
import json
from pathlib import Path
import shutil
import socket
import ssl
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "web"), str(ROOT)]
from scripts.provision_gateway_tls import provision
from lab_tls import setup_listener
from listener_settings import ListenerControl
from preview_server import Handler
from workbench_http import WorkbenchHTTPServer
from accounts import Accounts
from dozo.scenes.verification_client import evidence_reader


class ReleaseIngressTest(unittest.TestCase):
    def test_release_chain_rotation_and_authenticated_tls_gateway(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            config = root / "configs/project"
            config.mkdir(parents=True)
            shutil.copy(ROOT / "configs/project/ingress.json", config)
            server = WorkbenchHTTPServer(("127.0.0.1", 0), partial(Handler, directory=temp))
            self.addCleanup(server.server_close)
            port = server.server_port
            node = {"host": "127.0.0.1", "port": port, "browser_origins": []}
            (config / "site.json").write_text(json.dumps({"network": {"research": node}}))
            with self.assertRaises(FileNotFoundError):
                setup_listener(server, research_root=root)
            pki = root / "var/dozo/private/pki"
            provision(root, "a" * 64)
            authority = (pki / "authority/root.crt").read_bytes()
            first = (pki / "current/chain.pem").read_bytes()
            provision(root, "a" * 64)
            self.assertEqual((pki / "current/chain.pem").read_bytes(), first)
            provision(root, "b" * 64)
            self.assertEqual((pki / "authority/root.crt").read_bytes(), authority)
            self.assertNotEqual((pki / "current/chain.pem").read_bytes(), first)
            self.assertEqual((pki / "current/server.key").stat().st_mode & 0o777, 0o600)
            self.assertEqual((pki / "authority/root.key").stat().st_mode & 0o777, 0o600)
            self.assertEqual(setup_listener(server, research_root=root), "https")
            server.gateway_role, server.launch_root, server.operators = "research", root, set()
            server.gateway_nodes = {"research": node}
            server.accounts = Accounts(root)
            password = "temporary verified gateway test account"
            server.accounts.bootstrap("admin", password)
            for user in ("alice", "betty"):
                server.accounts.manage("admin", {"action": "create_account", "user": user, "password": password})
                server.accounts.manage("admin", {"action": "create_workspace", "id": user, "name": user})
                server.accounts.manage("admin", {"action": "grant_workspace", "id": user,
                                                 "subject_type": "user", "subject": user, "role": "viewer"})
            threading.Thread(target=server.serve_forever, daemon=True).start()
            self.addCleanup(server.shutdown)
            trusted = ssl.create_default_context(cadata=authority.decode())
            origin = f"https://127.0.0.1:{port}"

            def request(method, path, body=None, session=None, **extra):
                with closing(http.client.HTTPSConnection("127.0.0.1", port, context=trusted, timeout=3)) as conn:
                    headers = {"Origin": origin, "Content-Type": "application/json", **extra}
                    if session:
                        headers["Cookie"] = session
                    conn.request(method, path, body=json.dumps(body) if body is not None else None, headers=headers)
                    with conn.getresponse() as res:
                        return res.status, res.read(), res.headers

            def call(method, path, body=None, session=None, **extra):
                status, content, headers = request(method, path, body, session, **extra)
                return status, json.loads(content), headers.get("Set-Cookie")

            guide = root / "workbench/docs/en/start.html"
            guide.parent.mkdir(parents=True)
            guide.write_bytes(b"Public guide")
            code, content, headers = request("GET", "/docs/en/start.html")
            self.assertEqual((code, content, headers["Cache-Control"]), (200, b"Public guide", "public, max-age=0, must-revalidate"))
            self.assertEqual(request("GET", "/docs/en/start.html", **{"If-None-Match":headers["ETag"]})[:2], (304, b""))
            examples = root / "workbench/docs/examples/world-transfer"
            examples.mkdir(parents=True)
            (examples / "capture.json").write_bytes(b'{"origin":"simulated"}')
            (examples / "operator.json").write_bytes(b"not published")
            self.assertEqual(request("GET", "/docs/examples/world-transfer/capture.json")[:2],
                             (200, b'{"origin":"simulated"}'))
            self.assertEqual(request("GET", "/docs/examples/world-transfer/operator.json")[0], 404)
            font = root / "workbench/docs/assets/fonts/figtree.woff2"
            font.parent.mkdir(parents=True)
            font.write_bytes(b"wOF2 font")
            code, content, headers = request("GET", "/docs/assets/fonts/figtree.woff2")
            self.assertEqual((code, content, headers["Content-Type"]), (200, b"wOF2 font", "font/woff2"))
            self.assertEqual(request("GET", "/docs/assets/fonts/../reader.css")[0], 404)
            model = root / "workbench/model/arm.stl"
            model.parent.mkdir(parents=True)
            model.write_bytes(b"Original geometry")
            asset = "/workbench/model/arm.stl"

            with closing(http.client.HTTPConnection("127.0.0.1", port, timeout=3)) as plain:
                plain.request("GET", "/api/auth/session")
                with plain.getresponse() as response:
                    self.assertEqual(response.status, 308)
                    self.assertEqual(response.getheader("Location"), origin + "/api/auth/session")
                    self.assertIsNone(response.getheader("Set-Cookie"))
            with closing(http.client.HTTPSConnection("127.0.0.1", port, timeout=3)) as untrusted:
                with self.assertRaises(ssl.SSLCertVerificationError):
                    untrusted.connect()
            self.assertEqual(call("GET", "/api/auth/session", Host=f"other.test:{port}")[0], 400)
            self.assertEqual(call("POST", "/api/auth/login", {}, Origin="http://invalid.test")[0], 403)
            for user in ("alice", "betty"):
                code, _, cookie = call("POST", "/api/auth/login", {"user": user, "password": password})
                self.assertEqual(code, 200)
                self.assertIn("Secure", cookie)
                pair = cookie.split(";")[0]
                code, session, _ = call("GET", "/api/auth/session", session=pair)
                self.assertEqual(code, 200)
                self.assertEqual([w["id"] for w in session["workspaces"]], [user])
                state = root / "private-state.json"
                state.write_text(json.dumps({"cookies": [{
                    "name": "dozo_session", "value": pair.partition("=")[2], "domain": "127.0.0.1",
                    "path": "/", "expires": -1, "secure": True, "httpOnly": True,
                }]}))
                reader = evidence_reader(origin, state, root / "var/dozo/private/pki/authority/root.crt")
                self.assertEqual(json.loads(reader("/api/auth/session", 3))["workspaces"], session["workspaces"])
                with self.assertRaises(ValueError):
                    evidence_reader("http://127.0.0.1", state)
                with self.assertRaises(ValueError):
                    evidence_reader("https://other.test", state)
                with self.assertRaises(ValueError):
                    reader("https://other.test/api/test", 3)
                other = "betty" if user == "alice" else "alice"
                self.assertNotEqual(call("POST", "/api/auth/workspace", {"workspace": other}, pair)[0], 200)
                if user == "alice":
                    code, content, headers = request("GET", asset, session=pair)
                    self.assertEqual((code, content), (200, model.read_bytes()))
                    self.assertEqual(headers["Cache-Control"], "private, no-cache, must-revalidate")
                    self.assertEqual(headers["Vary"], "Accept-Encoding")
                    validator = {"If-None-Match": headers["ETag"]}
                    self.assertEqual(request("GET", asset, session=pair, **validator)[:2], (304, b""))
                    model.write_bytes(b"Replaced geometry")
                    code, content, changed = request("GET", asset, session=pair, **validator)
                    self.assertEqual((code, content), (200, model.read_bytes()))
                    self.assertNotEqual(changed["ETag"], headers["ETag"])
                    self.assertEqual(call("POST", "/api/auth/logout", {}, pair)[0], 200)
                    code, _, denied = request("GET", asset, session=pair, **{"If-None-Match": changed["ETag"]})
                    self.assertEqual(code, 401)
                    self.assertIn("no-store", denied["Cache-Control"])
                else:
                    with server.accounts.transaction() as db:
                        db.execute("UPDATE sessions SET expires=0 WHERE digest=?",
                                   (hashlib.sha256(pair.partition("=")[2].encode()).hexdigest(),))
                self.assertEqual(call("GET", "/api/auth/session", session=pair)[0], 401)


class HTTPUpgradeTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        config = root / "configs/project"
        config.mkdir(parents=True)
        shutil.copy(ROOT / "configs/project/ingress.json", config)
        self.server = WorkbenchHTTPServer(("127.0.0.1", 0), partial(Handler, directory=root))
        self.addCleanup(self.server.server_close)
        self.host = "127.0.0.1"
        self.port = self.server.server_port
        self.origin = f"https://{self.host}:{self.port}"
        self.forward = "https://lab.example.test:18443"
        node = {"host": self.host, "port": self.port, "browser_origins": [self.forward, f"https://[::1]:{self.port}"]}
        (config / "site.json").write_text(json.dumps({"network": {"research": node}}))
        provision(root, "c" * 64)
        setup_listener(self.server, research_root=root)
        self.tls = ssl.create_default_context(cafile=str(root / "var/dozo/private/pki/authority/root.crt"))
        self.server.gateway_role, self.server.launch_root = "research", root
        self.server.gateway_nodes = {"research": node}
        self.server.accounts = Accounts(root)
        self.server.operators = set()
        self.control = ListenerControl(self.server, self.host)
        thread = threading.Thread(target=self.control.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 4)
        self.addCleanup(self.server.shutdown)

    def request(self, method, target, *, tls=False, headers=None, body=None):
        connection = (http.client.HTTPSConnection(self.host, self.port, timeout=3, context=self.tls)
                      if tls else http.client.HTTPConnection(self.host, self.port, timeout=3))
        with closing(connection):
            connection.request(method, target, body=body, headers=headers or {})
            with connection.getresponse() as response:
                return response.status, response.headers, response.read()

    def test_upgrade_keeps_host_port_and_escaped_target_then_uses_https_routing(self):
        target = "/workbench/?topic=workspace&filter=red%2Bblue&filter=%E2%98%83&empty="
        with patch("access_gateway.allow", side_effect=AssertionError("Plain HTTP dispatched to application")) as app:
            for method in ("GET", "HEAD"):
                for authority, expected in ((f"{self.host}:{self.port}", self.origin),
                                             ("LAB.example.test:18443", self.forward)):
                    with self.subTest(method=method, authority=authority):
                        status, headers, content = self.request(method, target, headers={"Host": authority})
                        self.assertEqual((status, headers["Location"]), (308, expected + target))
                        self.assertIn("no-store", headers["Cache-Control"])
                        self.assertIsNone(headers["Set-Cookie"])
                        if method == "HEAD":
                            self.assertEqual(content, b"")
            app.assert_not_called()
        for path, expected in (("/312313dawd", 404), ("/api/auth/session", 401)):
            self.assertEqual(self.request("GET", path)[1]["Location"], self.origin + path)
            self.assertEqual(self.request("GET", path, tls=True, headers={"Accept": "text/html"})[0], expected)
        self.assertEqual(self.request("GET", target, tls=True, headers={"Accept": "text/html"})[0], 302)

    def test_plain_http_refuses_writes_credentials_and_unapproved_destinations(self):
        cases = [
            ("POST", "/api/auth/login", {}, b"{}"), ("PUT", "/api/scenes", {}, b"{}"),
            ("DELETE", "/api/scenes", {}, None), ("GET", "/workbench/", {}, b"x"),
            ("GET", "/workbench/", {"Cookie": "example=fixture"}, None),
            ("GET", "/api/scenes", {"Authorization": "Bearer fixture"}, None),
            ("GET", "/api/scenes", {"Proxy-Authorization": "Basic fixture"}, None),
            ("GET", "/api/scenes", {"X-API-Key": "fixture"}, None),
            ("GET", "/login?access_token=fixture", {}, None),
            ("GET", "/workbench/?pass%77ord=fixture", {}, None),
            ("GET", "/", {"Host": "other.example.test"}, None),
            ("GET", "/", {"Host": f"{self.host}:{self.port}/"}, None),
            ("GET", "/", {"Host": "lab.example.test:8765"}, None),
            ("GET", "//other.example.test/file", {}, None), ("GET", "/folder\\file", {}, None),
            ("GET", "http://other.example.test/file", {}, None),
        ]
        with patch("access_gateway.allow", side_effect=AssertionError("Plain HTTP dispatched to application")) as app:
            for method, path, fields, body in cases:
                with self.subTest(method=method, target=path, fields=list(fields)):
                    status, headers, response = self.request(method, path, headers=fields, body=body)
                    self.assertEqual(status, 400)
                    self.assertIsNone(headers["Location"])
                    self.assertIsNone(headers["Set-Cookie"])
                    self.assertEqual(response, b"Use the approved HTTPS address for this request.\n")
            status, headers, response = self.request("HEAD", "/", headers={"Host": "other.example.test"})
            self.assertEqual((status, response), (400, b""))
            self.assertGreater(int(headers["Content-Length"]), 0)
            app.assert_not_called()

    def test_busy_listener_recovers_without_sending_cleartext_to_tls_clients(self):
        # Reserve the one worker, then release it. A TLS client can still be at the
        # very start of its handshake when the busy listener accepts its socket.
        slots = threading.BoundedSemaphore(1)
        with patch.object(self.server, "worker_slots", slots), slots:
            with closing(socket.create_connection((self.host, self.port), timeout=2)) as client:
                self.assertEqual(client.recv(64), b"")
        self.assertEqual(self.request("GET", "/api/auth/session", tls=True)[0], 401)

    def test_incomplete_request_expires_without_keeping_a_worker(self):
        self.server.read_timeout = 0.3
        with closing(socket.create_connection((self.host, self.port), timeout=2)) as client:
            client.sendall(b"GET /workbench/ HTTP/1.1\r\n")
            self.assertEqual(client.recv(1), b"")
        self.assertEqual(self.request("GET", "/312313dawd", tls=True)[0], 404)

    def test_incomplete_client_and_listener_replacement_preserve_both_protocols(self):
        with closing(socket.create_connection((self.host, self.port), timeout=3)) as partial_client:
            partial_client.sendall(b"GET")
            self.assertEqual(self.request("HEAD", "/workbench/")[0], 308)
            self.assertEqual(self.request("GET", "/api/auth/session", tls=True)[0], 401)
        # Apply opens a new socket on the running server, as when settings change.
        # Reopen the same interface on IPv4-only hosts so the test stays on loopback.
        if socket.has_ipv6:
            try:
                with closing(socket.socket(socket.AF_INET6)) as probe:
                    probe.bind(("::1", 0))
            except OSError:
                pass
            else:
                self.host = "::1"
        self.control.apply(self.host)
        status, headers, _ = self.request("GET", "/312313dawd")
        authority = f"[::1]:{self.port}" if self.host == "::1" else f"{self.host}:{self.port}"
        self.assertEqual((status, headers["Location"]), (308, "https://" + authority + "/312313dawd"))
        self.assertEqual(self.request("GET", "/312313dawd", tls=True)[0], 404)
