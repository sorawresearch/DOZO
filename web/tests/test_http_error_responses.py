"""The same gateway failure should reach a browser document and an API client with its real status."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from io import BytesIO, StringIO
import logging
from functools import partial
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
import gzip
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from threading import Thread
import unittest
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "web"), str(ROOT)]
from preview_server import Handler, wait_for_release_acceptance
from dozo.core.service_logging import ServiceFormatter, http_log


class HTTPErrorResponses(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.build = root / "workbench"
        self.build.mkdir()
        (self.build / "index.html").write_text(
            '<!doctype html><html><head><script src="/workbench/assets/app.js"></script></head>'
            '<body><div id="root"></div></body></html>'
        )
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), partial(Handler, directory=tmp.name))
        self.server.launch_root = root
        self.server.gateway_role = "research"
        self.server.allow_unauthenticated_fixture = True
        self.server.handle_error = Mock()
        self.output = StringIO()
        stream = logging.StreamHandler(self.output)
        stream.setFormatter(ServiceFormatter("gateway"))
        self.addCleanup(http_log.setLevel, http_log.level)
        self.addCleanup(http_log.removeHandler, stream)
        http_log.addHandler(stream)
        http_log.setLevel(logging.INFO)
        self.addCleanup(self.server.server_close)
        Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.shutdown)

    def request(self, method, path, **headers):
        with closing(HTTPConnection(*self.server.server_address, timeout=3)) as conn:
            conn.request(method, path, headers=headers)
            with conn.getresponse() as response:
                return response.status, response.headers, response.read()

    def test_access_log_keeps_the_status_and_omits_search_terms(self):
        def read(i):
            status, headers, _ = self.request("GET", f"/docs/en/private-{i}.html?search=unpublished",
                                              **{"X-Request-ID": "untrusted", "Authorization": "Bearer private"})
            self.assertEqual(status, 404)
            return headers["X-Request-ID"]

        with ThreadPoolExecutor(4) as pool:
            ids = list(pool.map(read, range(4)))
        self.server.shutdown()
        self.assertEqual(len(set(ids)), 4)
        lines = self.output.getvalue()
        self.assertNotRegex(lines, "unpublished|private|untrusted|Bearer")
        events = [json.loads(line) for line in lines.splitlines()]
        self.assertCountEqual([event["request_id"] for event in events], ids)
        for event in events:
            self.assertEqual((event["route"], event["status"], event["method"]), ("/docs", 404, "GET"))
            self.assertGreaterEqual(event["wait_ms"], 0)
            self.assertGreaterEqual(event["duration_ms"], event["handler_ms"])
            self.assertGreaterEqual(event["handler_ms"], 0)

    def test_early_disconnect_and_timeout_are_distinct_from_success(self):
        def broken_reply(handler, path):
            handler.wfile.write = Mock(side_effect=[None, BrokenPipeError()])
            handler.json_reply(200, {"ok": True})

        for failure in (broken_reply, TimeoutError("private timeout detail")):
            connection = Mock()
            connection.getsockname.return_value = self.server.server_address
            connection.makefile.return_value = BytesIO(b"GET /api/studies/catalog HTTP/1.0\r\nHost: localhost:8000\r\n\r\n")
            with patch("study_api.serve_studies", side_effect=failure):
                self.server.RequestHandlerClass(connection, ("127.0.0.1", 1), self.server)
        lines = self.output.getvalue()
        self.assertNotIn("private", lines)
        events = [json.loads(line) for line in lines.splitlines()]
        self.assertEqual([(e["status"], e["outcome"]) for e in events], [(200, "disconnected"), (None, "timeout")])

    def test_release_acceptance_uses_the_same_bounded_diagnostics(self):
        marker = self.server.launch_root / "var/dozo/releases/.https-acceptance"
        marker.parent.mkdir(parents=True)
        marker.write_text('"pending"')
        connection = Mock()
        connection.makefile.return_value = BytesIO(b"GET /docs/private?token=secret HTTP/1.0\r\n\r\n")

        def accept_once():
            marker.unlink()
            self.server.RequestHandlerClass(connection, ("127.0.0.1", 1), self.server)

        with patch.object(self.server, "handle_request", side_effect=accept_once):
            wait_for_release_acceptance(self.server, self.server.launch_root)
        event = json.loads(self.output.getvalue())
        self.assertEqual((event["route"], event["status"]), ("/docs", 503))
        self.assertNotRegex(self.output.getvalue(), "private|secret|127.0.0.1")
        self.assertIn(event["request_id"].encode(), connection.sendall.call_args_list[0].args[0])

    def test_telemetry_and_study_catalog_negotiate_gzip_on_large_responses(self):
        from telemetry_archive import TelemetryArchive
        self.server.telemetry = TelemetryArchive(self.server.launch_root, "research")
        data = {"samples": [{"time": i, "load": None} for i in range(500)]}
        with patch.object(self.server.telemetry, "snapshot", return_value=data), \
                patch("study_api.serve_studies", side_effect=lambda h, path: h.json_reply(200, data)):
            for path in ("/api/sim/telemetry", "/api/studies/catalog"):
                status, headers, wire = self.request("GET", path, **{"Accept-Encoding": "gzip"})
                self.assertEqual((status, headers["Content-Encoding"], headers["Vary"]), (200, "gzip", "Accept-Encoding"))
                self.assertEqual(json.loads(gzip.decompress(wire)), data)
                status, raw, body = self.request("GET", path, **{"Accept-Encoding": "gzip;q=0"})
                self.assertIsNone(raw["Content-Encoding"])
                self.assertEqual(gzip.decompress(wire), body)
                self.assertLess(len(wire), len(body))
                if path.endswith("catalog"):
                    status, _, body = self.request("GET", path, **{"If-None-Match": headers["ETag"]})
                    self.assertEqual((status, body), (304, b""))
                else:
                    self.assertIn("no-store", headers["Cache-Control"])

    def test_missing_files_and_negotiated_document(self):
        path = "/docs/en/missing.html?private=unrelated"
        status, headers, body = self.request("GET", path, Accept="text/html")
        self.assertEqual(status, 404)
        self.assertEqual(headers.get_content_type(), "text/html")
        self.assertIn(b'<meta name="dozo-http-status" content="404">', body)
        self.assertIn(b'/workbench/assets/app.js', body)
        self.assertNotIn(b'unrelated', body)
        self.assertIn("no-store", headers["Cache-Control"])
        head_status, head_headers, head = self.request("HEAD", path, Accept="text/html")
        self.assertEqual((head_status, head_headers["Content-Length"], head), (404, str(len(body)), b""))
        for url, accept in (
                (path, "application/json,text/html;q=0.3"), (path, "text/html;q=0,*/*;q=0.8"),
                ("/workbench/assets/missing.js", "text/html"), ("/workbench/model/missing.stl", "text/html"),
                ("/api/unknown", "text/html")):
            with self.subTest(url=url, accept=accept):
                status, headers, body = self.request("GET", url, Accept=accept)
                self.assertEqual((status, headers.get_content_type()), (404, "application/json"))
                self.assertIn("error", json.loads(body))
        (self.build / "index.html").unlink()
        status, _, body = self.request("GET", path, Accept="text/html")
        self.assertEqual(status, 404)
        self.assertIn(b'<a href="/workbench/">Open workbench</a>', body)

    def test_unhandled_application_error_has_no_exception_detail(self):
        with patch("preview_server.access_gateway.allow", side_effect=RuntimeError("private database detail")):
            for path, mime in (("/docs/en/start.html", "text/html"), ("/api/test", "application/json")):
                with self.subTest(path=path):
                    status, headers, body = self.request("GET", path, Accept="text/html")
                    self.assertEqual((status, headers.get_content_type()), (500, mime))
                    self.assertNotIn(b"private database detail", body)
                    self.assertNotIn(b'dozo-updating', body)
        self.server.shutdown()
        self.server.handle_error.assert_not_called()
        lines = self.output.getvalue()
        self.assertNotIn("private database detail", lines)
        events = [json.loads(line) for line in lines.splitlines()]
        errors = [e for e in events if e.get("error_type") == "RuntimeError"]
        self.assertEqual(len(errors), 2)
        self.assertTrue(all(e["frames"] for e in errors))
        self.assertCountEqual([e["request_id"] for e in errors],
                              [e["request_id"] for e in events if e.get("status") == 500])
