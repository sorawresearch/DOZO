"""The same gateway failure should reach a browser document and an API client with its real status."""
from contextlib import closing
from functools import partial
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from threading import Thread
import unittest
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "web"), str(ROOT)]
from preview_server import Handler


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
        self.addCleanup(self.server.server_close)
        Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.shutdown)

    def request(self, method, path, **headers):
        with closing(HTTPConnection(*self.server.server_address, timeout=3)) as conn:
            conn.request(method, path, headers=headers)
            with conn.getresponse() as response:
                return response.status, response.headers, response.read()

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
        self.assertEqual(self.server.handle_error.call_count, 2)
