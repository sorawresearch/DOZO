"""Local model server detection against loopback stubs of Ollama, LM Studio and plain OpenAI-compatible servers."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import socket
import threading
import time
import unittest
from unittest.mock import patch

from dozo.assistant import local_servers

KEY = "test-local-key"


class _Server(ThreadingHTTPServer):
    # The default listen backlog of 5 refuses some of the parallel /api/show connections on macOS.
    request_queue_size = 64


class Stub:
    """A loopback HTTP server that answers from a route table and records each request.

    ``routes`` maps ``(method, path)`` to ``(status, body)`` or ``(status, body, headers)``; ``body`` may be a
    callable that receives the parsed JSON request body. Unknown routes answer 404. With ``key`` set, every request
    without ``Authorization: Bearer <key>`` answers 401 and the body echoes the header it received.
    """

    def __init__(self, routes, key=None):
        self.routes, self.key, self.requests = routes, key, []
        stub = self

        class Handler(BaseHTTPRequestHandler):
            def _answer(self, method):
                length = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(length) if length else b""
                auth = self.headers.get("Authorization")
                stub.requests.append((method, self.path, auth))
                if stub.key is not None and auth != "Bearer " + stub.key:
                    status, body, headers = 401, {"error": f"bad credential {auth}"}, {}
                else:
                    route = stub.routes.get((method, self.path), (404, {"error": "not found"}))
                    status, body, headers = (*route, {}) if len(route) == 2 else route
                    if callable(body):
                        body = body(json.loads(raw or b"null"))
                data = body if isinstance(body, bytes) else json.dumps(body).encode()
                self.send_response(status)
                for name, value in headers.items():
                    self.send_header(name, value)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self):
                self._answer("GET")

            def do_POST(self):
                self._answer("POST")

            def log_message(self, *args):
                pass

        self.server = _Server(("127.0.0.1", 0), Handler)
        self.endpoint = f"http://127.0.0.1:{self.server.server_address[1]}/v1"
        threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


def _models(*ids):
    return {"object": "list", "data": [{"id": model_id, "object": "model"} for model_id in ids]}


def _ollama_show(request):
    shown = {
        # Loaded at 32768 by /api/ps; its num_ctx and trained maximum must both lose.
        "llama3.2:latest": {"parameters": "num_ctx                        4096\nstop \"<|eot_id|>\"",
                            "model_info": {"llama.context_length": 131072}},
        "qwen3:8b": {"parameters": "num_ctx                        8192\nstop                           \"<|im_end|>\"",
                     "thinking": {"values": [False, True], "default": True},
                     "model_info": {"qwen3.context_length": 40960}},
        "gpt-oss:20b": {"parameters": "temperature                    1",
                        "thinking": {"values": ["high", "persistent", "low", "medium"], "default": "medium"},
                        "model_info": {"gptoss.context_length": 131072}},
        "plain:7b": {"model_info": {"llama.context_length": 8192}},
    }
    return shown.get(request.get("model"), {"error": "model not found"})


def _closed_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


class LocalServersTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.ollama = Stub({
            ("GET", "/v1/models"): (200, {"object": "list", "data": [
                {"id": "llama3.2:latest"}, {"id": "qwen3:8b"}, {"id": "gpt-oss:20b"}, {"id": "plain:7b"},
                {"id": "qwen3:8b"}, {"id": " padded"}, {"id": ""}, {"id": 42}, {"id": "x" * 161}, {"id": "bad\nid"},
                "not-an-object"]}),
            ("GET", "/api/tags"): (200, {"models": [{"name": "llama3.2:latest", "model": "llama3.2:latest"}]}),
            ("POST", "/api/show"): (200, _ollama_show),
            ("GET", "/api/ps"): (200, {"models": [
                {"name": "llama3.2:latest", "model": "llama3.2:latest", "context_length": 32768}]}),
        })
        cls.lmstudio = Stub({
            ("GET", "/v1/models"): (200, _models("qwen2.5-7b-instruct", "mistral-small", "phi-4")),
            ("GET", "/api/v1/models"): (200, {"models": [
                {"type": "llm", "key": "qwen2.5-7b-instruct", "max_context_length": 32768,
                 "loaded_instances": [{"id": "qwen2.5-7b-instruct", "config": {"context_length": 16384}}],
                 "capabilities": {"vision": False}},
                {"type": "llm", "id": "mistral-small", "max_context_length": 131072, "loaded_instances": []},
                {"type": "llm", "key": "phi-4", "max_context_length": None, "loaded_instances": []},
            ]}),
        })
        cls.openai = Stub({("GET", "/v1/models"): (200, _models("Qwen/Qwen3-8B"))})
        cls.keyed = Stub({("GET", "/v1/models"): (200, _models("served-model"))}, key=KEY)
        cls.target = Stub({("GET", "/v1/models"): (200, _models("elsewhere"))})
        cls.redirect = Stub({("GET", "/v1/models"): (302, {}, {"Location": cls.target.endpoint + "/models"})})
        cls.stubs = (cls.ollama, cls.lmstudio, cls.openai, cls.keyed, cls.target, cls.redirect)
        cls.closed = f"http://127.0.0.1:{_closed_port()}/v1"

    @classmethod
    def tearDownClass(cls):
        for stub in cls.stubs:
            stub.close()

    def setUp(self):
        local_servers.clear_cache()
        for stub in self.stubs:
            stub.requests.clear()

    def keys(self, mapping=None):
        mapping = mapping if mapping is not None else {self.keyed.endpoint: KEY}
        return lambda endpoint: mapping.get(endpoint)

    def by_id(self, result):
        return {model["id"]: model for model in result["models"]}

    def test_kinds_order_and_errors(self):
        endpoints = [self.ollama.endpoint, self.lmstudio.endpoint, self.openai.endpoint, self.keyed.endpoint,
                     self.redirect.endpoint, self.closed]
        before = time.time()
        results = local_servers.scan(endpoints, self.keys())
        self.assertEqual([result["endpoint"] for result in results], endpoints)
        self.assertEqual([result["kind"] for result in results], ["ollama", "lmstudio", "openai", "openai", None, None])
        self.assertEqual([result["running"] for result in results], [True, True, True, True, False, False])
        self.assertEqual([result["error"] for result in results[:4]], [None] * 4)
        self.assertEqual(results[5]["error"], "Not reachable.")
        self.assertEqual(results[5]["models"], [])
        for result in results:
            self.assertEqual(set(result), {"endpoint", "kind", "running", "models", "error", "checked_at"})
            self.assertIsInstance(result["checked_at"], float)
            self.assertGreaterEqual(result["checked_at"], before)
        self.assertEqual(results[2]["models"],
                         [{"id": "Qwen/Qwen3-8B", "window": None, "efforts": [], "effort_default": None}])

    def test_ollama_windows_and_efforts(self):
        [result] = local_servers.scan([self.ollama.endpoint], self.keys({}))
        # Invalid and repeated ids are skipped; the server's order is kept.
        self.assertEqual([model["id"] for model in result["models"]],
                         ["llama3.2:latest", "qwen3:8b", "gpt-oss:20b", "plain:7b"])
        models = self.by_id(result)
        self.assertEqual(models["llama3.2:latest"],
                         {"id": "llama3.2:latest", "window": 32768, "efforts": [], "effort_default": None})
        self.assertEqual(models["qwen3:8b"],
                         {"id": "qwen3:8b", "window": 8192, "efforts": [], "effort_default": None})
        self.assertEqual(models["gpt-oss:20b"], {"id": "gpt-oss:20b", "window": None,
                                                 "efforts": ["low", "medium", "high"], "effort_default": "medium"})
        # model_info's trained context length is never the window.
        self.assertEqual(models["plain:7b"], {"id": "plain:7b", "window": None, "efforts": [], "effort_default": None})
        paths = [(method, path) for method, path, _ in self.ollama.requests]
        self.assertEqual(paths.count(("POST", "/api/show")), 4)
        self.assertEqual(paths.count(("GET", "/api/ps")), 1)
        self.assertNotIn(("GET", "/api/v1/models"), paths)

    def test_ollama_default_outside_the_levels_is_dropped(self):
        stub = Stub({
            ("GET", "/v1/models"): (200, _models("think:1b")),
            ("GET", "/api/tags"): (200, {"models": []}),
            ("POST", "/api/show"): (200, {"thinking": {"values": ["low", "high"], "default": "turbo"}}),
            ("GET", "/api/ps"): (500, {"error": "boom"}),
        })
        self.addCleanup(stub.close)
        [result] = local_servers.scan([stub.endpoint], self.keys({}))
        self.assertEqual(result["kind"], "ollama")
        self.assertEqual(result["models"],
                         [{"id": "think:1b", "window": None, "efforts": ["low", "high"], "effort_default": None}])

    def test_lmstudio_loaded_context_over_maximum(self):
        [result] = local_servers.scan([self.lmstudio.endpoint], self.keys({}))
        models = self.by_id(result)
        self.assertEqual(models["qwen2.5-7b-instruct"]["window"], 16384)
        self.assertEqual(models["mistral-small"]["window"], 131072)
        self.assertIsNone(models["phi-4"]["window"])
        for model in result["models"]:
            self.assertEqual((model["efforts"], model["effort_default"]), ([], None))
        paths = [(method, path) for method, path, _ in self.lmstudio.requests]
        self.assertEqual(paths, [("GET", "/v1/models"), ("GET", "/api/tags"), ("GET", "/api/v1/models")])

    def test_key_goes_only_to_its_endpoint(self):
        keys = {self.ollama.endpoint: "ollama-key", self.keyed.endpoint: KEY, self.redirect.endpoint: "redirect-key"}
        local_servers.scan([self.ollama.endpoint, self.lmstudio.endpoint, self.openai.endpoint, self.keyed.endpoint,
                            self.redirect.endpoint], self.keys(keys))
        self.assertTrue(self.ollama.requests)
        # Every Ollama request carries its key, the native /api/... ones included.
        self.assertEqual({auth for _, _, auth in self.ollama.requests}, {"Bearer ollama-key"})
        self.assertEqual({auth for _, _, auth in self.keyed.requests}, {"Bearer " + KEY})
        self.assertEqual({auth for _, _, auth in self.lmstudio.requests + self.openai.requests}, {None})
        self.assertEqual({auth for _, _, auth in self.redirect.requests}, {"Bearer redirect-key"})
        self.assertEqual(self.target.requests, [])

    def test_missing_or_wrong_key_reports_status_without_secrets(self):
        [missing] = local_servers.scan([self.keyed.endpoint], self.keys({}))
        self.assertEqual((missing["running"], missing["kind"], missing["models"]), (False, None, []))
        self.assertEqual(missing["error"], "The server returned HTTP 401.")
        [wrong] = local_servers.scan([self.keyed.endpoint], self.keys({self.keyed.endpoint: "wrong-secret-key"}))
        self.assertEqual(wrong["error"], "The server returned HTTP 401.")
        # The stub's 401 body echoes the credential it received; neither the body nor the key reaches the error.
        self.assertIn(("GET", "/v1/models", "Bearer wrong-secret-key"), self.keyed.requests)
        self.assertNotIn("wrong-secret-key", json.dumps(wrong))
        self.assertNotIn("bad credential", json.dumps(wrong))

    def test_remote_http_cannot_receive_a_local_key(self):
        url = "http://models.example.test/v1"
        with patch.object(local_servers, "_request", return_value={"data": []}) as request:
            blocked = local_servers._probe(url, KEY)
            self.assertFalse(blocked["running"])
            self.assertIn("HTTPS", blocked["error"])
            request.assert_not_called()
            for endpoint, key in ((url, None), ("https://models.example.test/v1", KEY),
                                  ("http://[::1]/v1", KEY), ("http://localhost/v1", KEY)):
                request.reset_mock()
                local_servers._probe(endpoint, key)
                request.assert_any_call(endpoint + "/models", key)

    def test_unsendable_key_is_refused_before_any_request(self):
        [result] = local_servers.scan([self.keyed.endpoint], self.keys({self.keyed.endpoint: KEY + "\r\nX: y"}))
        self.assertEqual(result["error"], "The saved key cannot be sent in an HTTP header.")
        self.assertNotIn(KEY, json.dumps(result))
        self.assertEqual(self.keyed.requests, [])

    def test_redirect_is_refused(self):
        [result] = local_servers.scan([self.redirect.endpoint], self.keys({}))
        self.assertEqual((result["running"], result["kind"], result["models"]), (False, None, []))
        self.assertEqual(result["error"], "The server answered with a redirect, which is not followed.")
        self.assertEqual(self.target.requests, [])

    def test_only_web_addresses_are_opened(self):
        [result] = local_servers.scan(["file:///etc/hosts"], self.keys({}))
        self.assertEqual((result["running"], result["error"]), (False, "The address is not an http or https URL."))

    def test_bad_bodies_are_not_running(self):
        stub = Stub({("GET", "/v1/models"): (200, b"<html>not json</html>")})
        self.addCleanup(stub.close)
        large = Stub({("GET", "/v1/models"): (200, b" " * (local_servers.BODY_LIMIT + 1))})
        self.addCleanup(large.close)
        shapeless = Stub({("GET", "/v1/models"): (200, {"models": []})})
        self.addCleanup(shapeless.close)
        results = local_servers.scan([stub.endpoint, large.endpoint, shapeless.endpoint], self.keys({}))
        self.assertEqual([result["running"] for result in results], [False, False, False])
        self.assertEqual([result["error"] for result in results],
                         ["The server's answer was not JSON.", "The server's answer was larger than 4 MiB.",
                          "The server did not return a model list."])

    def test_model_and_show_caps(self):
        ids = [f"m{index:03d}:1b" for index in range(250)]
        stub = Stub({
            ("GET", "/v1/models"): (200, _models(*ids)),
            ("GET", "/api/tags"): (200, {"models": []}),
            ("POST", "/api/show"): (200, {"parameters": "num_ctx 2048",
                                          "thinking": {"values": ["low", "high"], "default": "high"}}),
            ("GET", "/api/ps"): (200, {"models": [{"name": "m120:1b", "model": "m120:1b", "context_length": 4096}]}),
        })
        self.addCleanup(stub.close)
        [result] = local_servers.scan([stub.endpoint], self.keys({}))
        self.assertEqual([model["id"] for model in result["models"]], ids[:local_servers.MODEL_LIMIT])
        self.assertEqual(sum(1 for method, _, _ in stub.requests if method == "POST"), local_servers.SHOW_LIMIT)
        models = self.by_id(result)
        self.assertEqual(models["m049:1b"],
                         {"id": "m049:1b", "window": 2048, "efforts": ["low", "high"], "effort_default": "high"})
        self.assertEqual(models["m050:1b"], {"id": "m050:1b", "window": None, "efforts": [], "effort_default": None})
        # /api/ps is one request, so a loaded model past the /api/show cap still reports its running context.
        self.assertEqual(models["m120:1b"]["window"], 4096)

    def test_cache_per_endpoint_and_key(self):
        endpoints = [self.ollama.endpoint, self.keyed.endpoint, self.closed]
        first = local_servers.scan(endpoints, self.keys())
        counts = [len(self.ollama.requests), len(self.keyed.requests)]
        self.assertTrue(all(counts))
        self.assertEqual(local_servers.scan(endpoints, self.keys()), first)
        self.assertEqual([len(self.ollama.requests), len(self.keyed.requests)], counts)
        # A returned result is a copy; changing it does not change the cache.
        first[0]["models"].clear()
        self.assertTrue(local_servers.scan(endpoints, self.keys())[0]["models"])
        # A different key is a different cache entry.
        local_servers.scan([self.keyed.endpoint], self.keys({}))
        self.assertEqual(len(self.keyed.requests), counts[1] + 1)
        local_servers.clear_cache()
        local_servers.scan(endpoints, self.keys())
        self.assertEqual([len(self.ollama.requests), len(self.keyed.requests)], [counts[0] * 2, counts[1] * 2 + 1])

    def test_cache_expires_after_fifteen_seconds(self):
        local_servers.scan([self.openai.endpoint], self.keys({}))
        self.assertEqual(len(self.openai.requests), 3)
        now = time.monotonic()
        with patch.object(local_servers.time, "monotonic", return_value=now + local_servers.CACHE_S - 1):
            local_servers.scan([self.openai.endpoint], self.keys({}))
        self.assertEqual(len(self.openai.requests), 3)
        with patch.object(local_servers.time, "monotonic", return_value=now + local_servers.CACHE_S + 1):
            local_servers.scan([self.openai.endpoint], self.keys({}))
        self.assertEqual(len(self.openai.requests), 6)

    def test_describe(self):
        self.assertEqual(local_servers.describe(self.ollama.endpoint, "gpt-oss:20b", None),
                         {"window": None, "efforts": ["low", "medium", "high"], "effort_default": "medium"})
        requests = len(self.ollama.requests)
        self.assertEqual(local_servers.describe(self.ollama.endpoint, "llama3.2:latest", None),
                         {"window": 32768, "efforts": [], "effort_default": None})
        self.assertIsNone(local_servers.describe(self.ollama.endpoint, "missing:1b", None))
        self.assertEqual(len(self.ollama.requests), requests)
        self.assertEqual(local_servers.describe(self.keyed.endpoint, "served-model", KEY),
                         {"window": None, "efforts": [], "effort_default": None})
        self.assertIsNone(local_servers.describe(self.keyed.endpoint, "served-model", None))
        self.assertIsNone(local_servers.describe(self.closed, "anything", None))
        self.assertIsNone(local_servers.describe(self.redirect.endpoint, "elsewhere", None))
        self.assertEqual(self.target.requests, [])

    def test_describe_shares_the_scan_cache(self):
        local_servers.scan([self.lmstudio.endpoint], self.keys({}))
        requests = len(self.lmstudio.requests)
        self.assertEqual(local_servers.describe(self.lmstudio.endpoint, "qwen2.5-7b-instruct", None)["window"], 16384)
        self.assertEqual(len(self.lmstudio.requests), requests)

    def test_concurrent_callers_share_one_probe(self):
        threads = [threading.Thread(target=local_servers.scan, args=([self.openai.endpoint], self.keys({})))
                   for _ in range(6)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual(len(self.openai.requests), 3)

    def test_no_endpoints(self):
        self.assertEqual(local_servers.scan([], self.keys()), [])


if __name__ == "__main__":
    unittest.main()
