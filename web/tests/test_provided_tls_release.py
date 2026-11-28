"""Verify the sealed candidate and live release across a change of TLS authority."""
from datetime import datetime, timedelta, timezone
import hashlib
from http.server import BaseHTTPRequestHandler
import json
import os
from pathlib import Path
import ssl
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

from cryptography.hazmat.primitives.asymmetric import ec

REPO = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(REPO / "scripts"), str(REPO / "web"), str(REPO)]
from lab_tls import setup_listener
from provision_gateway_tls import issue, key_bytes, pem, provision
from research_deploy import https_entry
from research_release_health import check
from workbench_http import WorkbenchHTTPServer


class ProvidedTLSReleaseTest(unittest.TestCase):
    def test_dns_only_certificate_after_a_release_ca_install(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            config = root / "configs/project"
            config.mkdir(parents=True)
            profile_file = config / "ingress.json"
            profile = json.loads((REPO / "configs/project/ingress.json").read_bytes())
            profile_file.write_text(json.dumps(profile))
            site = json.loads((REPO / "configs/project/site.json").read_bytes())
            hostname = "dozo.example.invalid"
            origin = f"https://{hostname}"
            node = site["network"]["research"]
            entry = b"sealed workbench"
            seen_hosts, seen_sni = [], []

            class Acceptance(BaseHTTPRequestHandler):
                def do_GET(self):
                    seen_hosts.append(self.headers.get("Host"))
                    self.send_response(200)
                    self.send_header("X-DOZO-Acceptance", "current-release")
                    self.end_headers()
                    self.wfile.write(entry)

                def log_message(self, *_):
                    pass

            with WorkbenchHTTPServer(("127.0.0.1", 0), Acceptance) as live:
                node.update(host="192.0.2.20", port=live.server_port, listen_host="*",
                            browser_origins=[origin, "https://192.0.2.21"])
                (config / "site.json").write_text(json.dumps(site))
                provision(root, "a" * 64)
                digest = hashlib.sha256(entry).hexdigest()
                files = {"workbench/index.html": {"sha256": digest}}
                (root / "workbench").mkdir()
                (root / "workbench/index.html").write_bytes(entry)
                (root / "workbench/bundle.json").write_text(json.dumps(
                    {"schema_version": 1, "inputs_sha256": "test", "files": {"index.html": digest}}))
                receipt = {"files": files, "bundle_input_sha256": "test"}
                check(root, receipt)

                # Only the DNS identity is certified by this independent authority.
                now = datetime.now(timezone.utc)
                ca_key = ec.generate_private_key(ec.SECP256R1())
                ca = issue("Institution", ca_key, now, now + timedelta(days=30), depth=0)
                key = ec.generate_private_key(ec.SECP256R1())
                cert = issue(hostname, key, now, now + timedelta(days=7), ca, ca_key, hosts=[hostname])
                (root / "ca.crt").write_bytes(pem(ca))
                (root / "server.crt").write_bytes(pem(cert))
                (root / "server.key").write_bytes(key_bytes(key))
                env = {"DOZO_TLS_CA_FILE": str(root / "ca.crt"), "DOZO_TLS_CERT_FILE": str(root / "server.crt"),
                       "DOZO_TLS_KEY_FILE": str(root / "server.key")}
                profile.update(mode="provided_tls", canonical_origin=origin)
                profile_file.write_text(json.dumps(profile))
                with patch.dict(os.environ, env):
                    check(root, receipt)
                    profile.update(certificate_file=env["DOZO_TLS_CERT_FILE"], private_key_file=env["DOZO_TLS_KEY_FILE"])
                    profile_file.write_text(json.dumps(profile))
                    with patch.dict(os.environ, {"DOZO_TLS_CERT_FILE": "", "DOZO_TLS_KEY_FILE": ""}):
                        check(root, receipt)
                    self.assertEqual(setup_listener(live, root), "https")
                    live.research_tls_context.set_servername_callback(lambda sock, name, ctx: seen_sni.append(name))
                    thread = threading.Thread(target=live.serve_forever, kwargs={"poll_interval": 0.05})
                    thread.start()
                    try:
                        self.assertEqual(https_entry(root, files, "current-release"), origin + "/workbench/")
                        self.assertEqual((seen_sni, seen_hosts), ([hostname], [hostname]))
                        # A sealed TLS response alone must not accept a listener with broken HTTP routing.
                        with patch.object(live, "approved_tls_origins", frozenset()):
                            with self.assertRaisesRegex(ValueError, "HTTP-to-HTTPS redirect"):
                                https_entry(root, files, "current-release")
                        bookmark = (origin + "/workbench/?view=metrics").encode()
                        with patch("http_upgrade._destination", return_value=bookmark):
                            with self.assertRaisesRegex(ValueError, "for POST"):
                                https_entry(root, files, "current-release")
                        with self.assertRaisesRegex(ValueError, "write-protected"):
                            https_entry(root, files, "stale-release")
                        with self.assertRaisesRegex(ValueError, "sealed"):
                            https_entry(root, {"workbench/index.html": {"sha256": "wrong"}})
                        with patch.dict(os.environ, {"DOZO_TLS_CA_FILE": ""}):
                            with self.assertRaises(ssl.SSLCertVerificationError):
                                https_entry(root, files)
                            with patch.dict(os.environ, {"SSL_CERT_FILE": str(root / "ca.crt")}):
                                self.assertEqual(https_entry(root, files), origin + "/workbench/")
                        profile["canonical_origin"] = "https://192.0.2.21"
                        profile_file.write_text(json.dumps(profile))
                        with self.assertRaises(ssl.SSLCertVerificationError):
                            https_entry(root, files)
                        profile["canonical_origin"] = "https://unlisted.example.invalid"
                        profile_file.write_text(json.dumps(profile))
                        with self.assertRaisesRegex(ValueError, "approved HTTPS"):
                            check(root, receipt)
                    finally:
                        live.shutdown()
                        thread.join()
