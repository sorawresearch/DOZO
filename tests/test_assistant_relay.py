"""The loopback relay forwards only a turn's own model operation, with only the provider's key header."""
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import threading
import time
import unittest
import urllib.error
import urllib.request

from dozo.assistant import registry, relay, store


@contextmanager
def upstream(*, status=200, redirect=None, hold=None):
    """A stub provider on loopback that records each request and streams two SSE events."""
    calls = []

    class Upstream(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            raw = self.rfile.read(int(self.headers["Content-Length"]))
            calls.append({"path": self.path, "headers": {k.lower(): v for k, v in self.headers.items()},
                          "body": json.loads(raw)})
            if redirect:
                self.send_response(307)
                self.send_header("Location", redirect)
                self.end_headers()
                return
            if status != 200:
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b'{"error":{"message":"private upstream diagnostic sk-test-secret"}}')
                return
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            self.wfile.write(b"data: one\n\n")
            self.wfile.flush()
            if hold:
                hold.wait(10)
            self.wfile.write(b"data: two\n\n")

    with ThreadingHTTPServer(("127.0.0.1", 0), Upstream) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", calls
        finally:
            if hold:
                hold.set()
            server.shutdown()
            thread.join(2)


def post(url, body, headers, timeout=10):
    """POST JSON and return ``(status, body bytes)`` without raising on HTTP errors."""
    request = urllib.request.Request(url, data=json.dumps(body).encode(), method="POST",
                                     headers={"Content-Type": "application/json", **headers})
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return response.status, response.read()
    except urllib.error.HTTPError as exc:
        with exc:
            return exc.code, exc.read()


class RelayTest(unittest.TestCase):
    def route(self, base, provider="anthropic", api=None, model="claude-opus-5-5", key="sk-test-secret"):
        spec = store.profile()["providers"][provider]
        route = relay.Route(provider=provider, label=spec["label"], api=api or spec["run_api"], model=model,
                            upstream=base + "/v1", headers=registry.key_headers(spec, key) if key else {})
        url, token = relay.open(route)
        self.addCleanup(relay.close, token)
        return url, token

    def test_each_api_reaches_its_one_operation_with_only_the_provider_key(self):
        cases = [
            ("anthropic", "claude-opus-5-5", "/v1/messages?beta=true", {"x-api-key": None},
             "/v1/messages", "x-api-key", "sk-test-secret"),
            ("openai", "gpt-6-sol", "/v1/responses", {"Authorization": "Bearer "},
             "/v1/responses", "authorization", "Bearer sk-test-secret"),
            ("flock", "kimi-k3", "/v1/chat/completions", {"Authorization": "Bearer "},
             "/v1/chat/completions", "x-litellm-api-key", "sk-test-secret"),
            ("google", "gemini-4-neon", "/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse",
             {"x-goog-api-key": None}, "/v1/models/gemini-4-neon:streamGenerateContent?alt=sse",
             "x-goog-api-key", "sk-test-secret"),
        ]
        for provider, model, path, auth, upstream_path, header, value in cases:
            with self.subTest(provider=provider), upstream() as (base, calls):
                url, token = self.route(base, provider, model=model)
                origin = url.split("/v1")[0]
                header_name, prefix = next(iter(auth.items()))
                body = {"model": model, "stream": True} if provider != "google" else {"contents": []}
                status, data = post(origin + path, body, {header_name: (prefix or "") + token,
                                                          "anthropic-beta": "fine-grained-tool-streaming-2025-05-14",
                                                          "X-Stainless-OS": "MacOS", "Cookie": "a=b"})
                self.assertEqual((status, data), (200, b"data: one\n\ndata: two\n\n"))
                self.assertEqual(len(calls), 1)
                sent = calls[0]
                self.assertEqual(sent["path"], upstream_path)
                self.assertEqual(sent["body"], body)
                self.assertEqual(sent["headers"][header], value)
                expected = {"content-type", "accept", "user-agent", "host", "content-length", "accept-encoding", header}
                if provider == "anthropic":
                    expected |= {"anthropic-version", "anthropic-beta"}
                    self.assertEqual(sent["headers"]["anthropic-version"], "2023-06-01")
                self.assertEqual(set(sent["headers"]) - {"connection"}, expected)
                self.assertNotIn(token, json.dumps(sent))

    def test_refuses_wrong_token_operation_model_and_non_stream(self):
        with upstream() as (base, calls):
            url, token = self.route(base, "openai", model="gpt-6-sol")
            bearer = {"Authorization": "Bearer " + token}
            for target, body, headers, status in (
                (url + "/responses", {"model": "gpt-6-sol", "stream": True}, {"Authorization": "Bearer wrong"}, 401),
                (url + "/chat/completions", {"model": "gpt-6-sol", "stream": True}, bearer, 404),
                (url + "/responses?x=1", {"model": "gpt-6-sol", "stream": True}, bearer, 404),
                (url + "/responses", {"model": "gpt-6-luna", "stream": True}, bearer, 403),
                (url + "/responses", {"model": "gpt-6-sol"}, bearer, 400),
            ):
                with self.subTest(target=target, body=body):
                    self.assertEqual(post(target, body, headers)[0], status)
            self.assertEqual(calls, [])
            relay.close(token)
            self.assertEqual(post(url + "/responses", {"model": "gpt-6-sol", "stream": True}, bearer)[0], 401)
            self.assertEqual(calls, [])

    def test_gemini_model_comes_from_the_path(self):
        with upstream() as (base, calls):
            url, token = self.route(base, "google", model="gemini-4-neon")
            status, _ = post(url + "/models/gemini-4-carbon:streamGenerateContent?alt=sse", {"contents": []},
                             {"x-goog-api-key": token})
            self.assertEqual((status, calls), (403, []))
            status, _ = post(url + "/models/gemini-4-neon:generateContent", {"contents": []}, {"x-goog-api-key": token})
            self.assertEqual((status, calls), (404, []))

    def test_upstream_errors_and_redirects_lose_their_bodies(self):
        with upstream(status=401) as (base, calls):
            url, token = self.route(base, "flock", model="kimi-k3")
            status, data = post(url + "/chat/completions", {"model": "kimi-k3", "stream": True},
                                {"Authorization": "Bearer " + token})
            self.assertEqual(status, 401)
            self.assertEqual(json.loads(data)["error"]["message"], "FLock returned HTTP 401.")
            self.assertNotIn(b"private", data)
        with upstream() as (target, elsewhere), upstream(redirect=target + "/v1/chat/completions") as (base, calls):
            url, token = self.route(base, "flock", model="kimi-k3")
            status, data = post(url + "/chat/completions", {"model": "kimi-k3", "stream": True},
                                {"Authorization": "Bearer " + token})
            self.assertEqual((status, len(calls), elsewhere), (307, 1, []))
            self.assertEqual(json.loads(data)["error"]["message"], "FLock returned HTTP 307.")

    def test_keyless_local_route_sends_no_credential(self):
        with upstream() as (base, calls):
            url, token = self.route(base, "local", api="openai-completions", model="qwen3:8b", key=None)
            status, _ = post(url + "/chat/completions", {"model": "qwen3:8b", "stream": True},
                             {"Authorization": "Bearer " + token})
            self.assertEqual(status, 200)
            self.assertNotIn("authorization", calls[0]["headers"])

    def test_closing_a_route_cuts_an_open_stream(self):
        hold = threading.Event()
        with upstream(hold=hold) as (base, calls):
            url, token = self.route(base, "openai", model="gpt-6-sol")
            result = {}

            def call():
                result["value"] = post(url + "/responses", {"model": "gpt-6-sol", "stream": True},
                                       {"Authorization": "Bearer " + token}, timeout=15)

            thread = threading.Thread(target=call)
            thread.start()
            for _ in range(100):
                if calls:
                    break
                time.sleep(0.05)
            time.sleep(0.2)
            started = time.monotonic()
            relay.close(token)
            thread.join(5)
            self.assertFalse(thread.is_alive())
            self.assertLess(time.monotonic() - started, 5)
            self.assertEqual(result["value"], (200, b"data: one\n\n"))


if __name__ == "__main__":
    unittest.main()
