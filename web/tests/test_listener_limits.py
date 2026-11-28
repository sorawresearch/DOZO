"""A busy workbench releases its request slots when ordinary reads finish."""

from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler
from pathlib import Path
import sys
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from workbench_http import WorkbenchHTTPServer


class ListenerTest(unittest.TestCase):
    def test_busy_response_and_recovery(self):
        entered = threading.Event()
        release = threading.Event()

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                if self.path == "/first":
                    entered.set()
                    release.wait(5)
                self.send_response(200)
                self.send_header("Content-Length", "0")
                self.end_headers()

            def log_message(self, *args):
                pass

        with patch(
            "workbench_http.read_policy", return_value={"http_read_timeout_s": 10, "http_max_connections": 1}
        ):
            server = WorkbenchHTTPServer(("127.0.0.1", 0), Handler)
        server_thread = threading.Thread(target=server.serve_forever, daemon=True)
        server_thread.start()
        first = HTTPConnection(*server.server_address, timeout=5)

        def status():
            conn = HTTPConnection(*server.server_address, timeout=5)
            try:
                conn.request("GET", "/")
                return conn.getresponse().status
            finally:
                conn.close()

        try:
            first.request("GET", "/first")
            self.assertTrue(entered.wait(3))
            self.assertEqual(status(), 503)
            release.set()
            self.assertEqual(first.getresponse().status, 200)
            self.assertTrue(server.worker_slots.acquire(timeout=3))
            server.worker_slots.release()
            self.assertEqual(status(), 200)
        finally:
            release.set()
            first.close()
            server.shutdown()
            server.server_close()
            server_thread.join(3)


class AccountClientTest(unittest.TestCase):
    def test_default_admin_uses_only_a_named_operator_device(self):
        from access_gateway import trusted_operator_client

        network = {
            "research": {"host": "10.250.32.41"},
            "workcell": {"host": "10.250.32.52"},
            "operator_clients": ["10.250.32.87", "10.250.32.41", "10.250.32.52", "127.0.0.1"],
        }
        with patch("access_gateway.site", return_value={"network": network}):
            self.assertTrue(trusted_operator_client("10.250.32.87"))
            for address in ("10.250.32.86", "10.250.32.41", "10.250.32.52", "127.0.0.1"):
                self.assertFalse(trusted_operator_client(address))


class RequestHostTest(unittest.TestCase):
    def test_wildcard_listener_checks_the_accepted_socket_address_and_port(self):
        import os
        from types import SimpleNamespace
        from unittest.mock import Mock
        from access_gateway import valid_host
        from preview_server import Handler

        request = SimpleNamespace(
            headers={},
            connection=Mock(),
            client_address=("192.168.1.8", 51000),
            server=SimpleNamespace(
                server_address=("0.0.0.0", 8769),
                server_port=8769,
                operators={"192.168.1.8"},
                gateway_role="research",
                gateway_nodes={"research": {"host": "10.250.32.41", "port": 8769}},
            ),
        )
        request.resource_scope = SimpleNamespace(editor=True, admin=False)
        request.connection.getsockname.return_value = ("192.168.1.4", 8769)
        with patch.dict(os.environ, {"DOZO_RESEARCH_ORIGIN": "https://lab.example"}):
            for host, allowed in (
                ("192.168.1.4:8769", True),
                ("10.250.32.41:8769", True),
                ("lab.example", True),
                ("localhost:8973", True),
                ("127.0.0.1:8973", True),
                ("192.168.1.4:8768", False),
                ("192.168.1.8:8769", False),
                ("0.0.0.0:8769", False),
                ("other.example:8769", False),
            ):
                with self.subTest(host=host):
                    request.headers = {"Host": host, "Origin": "http://" + host, "X-Workcell-Action": "launch"}
                    self.assertEqual(valid_host(request, "research"), allowed)
                    self.assertEqual(Handler.operator_request(request, "launch"), allowed)

        request.server.server_address = ("::", 8769, 0, 0)
        for address, host, allowed in (
            ("::ffff:192.168.1.4", "192.168.1.4:8769", True),
            ("fd00::4", "[fd00::4]:8769", True),
            ("fd00::4", "[fd00::8]:8769", False),
            ("fd00::4", "[fd00::4]:8768", False),
            ("fd00::4", "[::]:8769", False),
            ("::1", "[::1]:8769", True),
        ):
            with self.subTest(address=address, host=host):
                request.connection.getsockname.return_value = (address, 8769, 0, 0)
                request.headers = {"Host": host, "Origin": "http://" + host, "X-Workcell-Action": "launch"}
                self.assertEqual(valid_host(request, "research"), allowed)
                self.assertEqual(Handler.operator_request(request, "launch"), allowed)

        host = "192.168.1.4:8769"
        request.connection.getsockname.return_value = ("192.168.1.4", 8769)
        request.headers = {"Host": host, "Origin": "http://other.example", "X-Workcell-Action": "launch"}
        self.assertFalse(Handler.operator_request(request, "launch"))
        request.headers["Origin"] = "http://" + host
        self.assertFalse(Handler.operator_request(request, "restore"))
        request.server.operators.clear()
        self.assertTrue(Handler.operator_request(request, "launch"))
        request.resource_scope.editor = False
        self.assertFalse(Handler.operator_request(request, "launch"))
        request.resource_scope = None
        self.assertFalse(Handler.operator_request(request, "launch"))
