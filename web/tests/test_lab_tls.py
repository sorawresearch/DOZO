"""CA verification and session cookies on an actual local TLS workbench connection."""

from contextlib import closing
from datetime import datetime, timedelta, timezone
from functools import partial
import http.client
import ipaddress
import json
import os
from pathlib import Path
import ssl
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.append(str(Path(__file__).resolve().parents[2] / "jetson/src"))
from task_feed import Handler as WorkcellHandler
from accounts import Accounts
from lab_tls import endpoint, peer_connection, setup_listener
from preview_server import Handler
from workbench_http import WorkbenchHTTPServer


class LabTLSTest(unittest.TestCase):
    def setUp(self):
        from cryptography import x509
        from cryptography.hazmat.primitives import hashes, serialization
        from cryptography.hazmat.primitives.asymmetric import ec
        from cryptography.x509.oid import NameOID

        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        ca_key = ec.generate_private_key(ec.SECP256R1())
        leaf_key = ec.generate_private_key(ec.SECP256R1())
        ca_name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "DOZO test CA")])
        leaf_name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "localhost")])
        now = datetime.now(timezone.utc)
        bounds = (
            x509.CertificateBuilder()
            .not_valid_before(now - timedelta(minutes=1))
            .not_valid_after(now + timedelta(days=1))
        )
        ca = (
            bounds.subject_name(ca_name)
            .issuer_name(ca_name)
            .public_key(ca_key.public_key())
            .serial_number(1)
            .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
            .add_extension(
                x509.KeyUsage(True, False, False, False, False, True, True, False, False), critical=True
            )
            .add_extension(x509.SubjectKeyIdentifier.from_public_key(ca_key.public_key()), critical=False)
            .sign(ca_key, hashes.SHA256())
        )
        leaf = (
            bounds.subject_name(leaf_name)
            .issuer_name(ca_name)
            .public_key(leaf_key.public_key())
            .serial_number(2)
            .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
            .add_extension(
                x509.AuthorityKeyIdentifier.from_issuer_public_key(ca_key.public_key()), critical=False
            )
            .add_extension(
                x509.SubjectAlternativeName(
                    [x509.IPAddress(ipaddress.IPv4Address("127.0.0.1")), x509.DNSName("localhost")]
                ),
                critical=False,
            )
            .sign(ca_key, hashes.SHA256())
        )
        (self.root / "ca.pem").write_bytes(ca.public_bytes(serialization.Encoding.PEM))
        (self.root / "cert.pem").write_bytes(leaf.public_bytes(serialization.Encoding.PEM))
        (self.root / "key.pem").write_bytes(
            leaf_key.private_bytes(
                serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
            )
        )
        self.env = {
            "DOZO_TLS_CA_FILE": str(self.root / "ca.pem"),
            "DOZO_TLS_CERT_FILE": str(self.root / "cert.pem"),
            "DOZO_TLS_KEY_FILE": str(self.root / "key.pem"),
        }

    def test_verified_peer_and_secure_cookie(self):
        server = WorkbenchHTTPServer(("127.0.0.1", 0), partial(Handler, directory=self.root))
        self.addCleanup(server.server_close)
        origin = f"https://127.0.0.1:{server.server_port}"
        with patch.dict(os.environ, {**self.env, "DOZO_RESEARCH_ORIGIN": origin}):
            self.assertEqual(setup_listener(server), "https")
            server.gateway_role = "research"
            server.gateway_nodes = {"research": {
                "host": "127.0.0.1", "port": server.server_port,
                "browser_origins": ["https://research.example:9443", "http://research.example:9080"],
            }}
            server.launch_root = self.root
            server.accounts = Accounts(self.root)
            password = "test-only secret phrase for HTTPS"
            server.accounts.bootstrap("admin", password)
            threading.Thread(target=server.serve_forever, daemon=True).start()
            self.addCleanup(server.shutdown)
            for host, expected in (("research.example:9443", 401), ("research.example:9080", 400)):
                with self.subTest(host=host), closing(peer_connection("research")) as conn:
                    conn.request("GET", "/api/auth/session", headers={"Host": host})
                    with conn.getresponse() as response:
                        self.assertEqual(response.status, expected)
            conn = peer_connection("research")
            try:
                conn.request(
                    "POST",
                    "/api/auth/login",
                    json.dumps({"user": "admin", "password": password}),
                    {"Content-Type": "application/json", "Origin": origin},
                )
                res = conn.getresponse()
                self.assertEqual(res.status, 200)
                self.assertIn("Secure", res.getheader("Set-Cookie"))
                self.assertNotIn("token", json.loads(res.read()))
            finally:
                conn.close()
            with patch.dict(os.environ, {"DOZO_TLS_CA_FILE": ""}):
                conn = peer_connection("research")
                with self.assertRaises(ssl.SSLCertVerificationError):
                    conn.connect()
                conn.close()

    def test_tls_research_gateway_to_private_workcell(self):
        self.enterContext(patch("hardware_registry.initial_admission", return_value=dict(
            workcell=True, camera=True, arm_A=False, arm_B=False)))
        research = WorkbenchHTTPServer(("127.0.0.1", 0), partial(Handler, directory=self.root))
        workcell = WorkbenchHTTPServer(("127.0.0.1", 0), WorkcellHandler)
        for server in (research, workcell):
            self.addCleanup(server.server_close)
        nodes = {
            role: {"host": "127.0.0.1", "port": server.server_port}
            for role, server in (("research", research), ("workcell", workcell))
        }
        research.gateway_nodes = workcell.gateway_nodes = nodes
        research.gateway_role = "research"
        workcell.gateway_role = "workcell"
        research.launch_root = self.root
        workcell.workcell_root = self.root
        research.accounts = Accounts(self.root)
        password = "test-only password on private network"
        research.accounts.bootstrap("admin", password)
        key = self.root / "var/dozo/private/snapshot.key"
        key.parent.mkdir(parents=True)
        key.write_text("e" * 64)
        origin = f"https://127.0.0.1:{research.server_port}"
        private_origin = f"https://127.0.0.1:{workcell.server_port}"
        with patch.dict(os.environ, {**self.env, "DOZO_WORKCELL_ORIGIN": private_origin, "DOZO_RESEARCH_ORIGIN": origin}):
            for server in (research, workcell):
                self.assertEqual(setup_listener(server), "https")
                threading.Thread(target=server.serve_forever, daemon=True).start()
                self.addCleanup(server.shutdown)
            # Internal service listeners accept only their configured TLS transport.
            with closing(http.client.HTTPConnection(*workcell.server_address, timeout=3)) as plain:
                plain.request("GET", "/api/tasks")
                with self.assertRaises((ConnectionResetError, http.client.RemoteDisconnected)):
                    plain.getresponse()
            headers = {"Content-Type": "application/json", "Origin": origin}

            def call(method, path, body=None, cookie=None):
                conn = peer_connection("research", nodes)
                try:
                    conn.request(
                        method,
                        path,
                        json.dumps(body) if body is not None else None,
                        {**headers, **({"Cookie": cookie} if cookie else {})},
                    )
                    res = conn.getresponse()
                    return res.status, json.loads(res.read()), res.getheader("Set-Cookie")
                finally:
                    conn.close()

            self.assertEqual(call("GET", "/api/auth/session")[0], 401)
            self.assertEqual(call("GET", "/api/tasks")[0], 401)
            status, _, cookie = call("POST", "/api/auth/login", {"user": "admin", "password": password})
            self.assertEqual(status, 200)
            self.assertIn("Secure", cookie)
            pair = cookie.split(";", 1)[0]
            self.assertEqual(call("GET", "/api/auth/session", cookie=pair)[1]["user"], "admin")
            self.assertEqual(call("GET", "/api/tasks", cookie=pair)[0], 200)
            self.assertEqual(call("POST", "/api/auth/logout", {}, pair)[0], 200)
            self.assertEqual(call("GET", "/api/tasks", cookie=pair)[0], 401)

    def test_config_rejects_incomplete_keypair_and_unverified_peer_overrides(self):
        with patch.dict(os.environ, {"DOZO_TLS_KEY_FILE": "", "DOZO_TLS_CERT_FILE": "only-cert"}):
            with self.assertRaises(ValueError):
                setup_listener(None)
        with patch.dict(os.environ, {"DOZO_RESEARCH_ORIGIN": "http://unverified.example"}):
            with self.assertRaises(ValueError):
                endpoint("research")
