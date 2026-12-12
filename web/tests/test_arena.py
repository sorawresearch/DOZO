"""Model arena: published values wait for confirmation, pulls find source changes, lab runs are attributed."""
from functools import partial
import http.client
import json
import gzip
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch
from http.server import ThreadingHTTPServer

sys.path[:0] = [str(Path(__file__).resolve().parents[1]), str(Path(__file__).resolve().parents[2])]
from dozo.model_arena import leaderboards as arena
from preview_server import Handler


def fake_fetch(pages):
    def fetch(url):
        for prefix, body in sorted(pages.items(), key=lambda kv: -len(kv[0])):
            if url.startswith(prefix):
                if isinstance(body, Exception):
                    raise body
                return body if isinstance(body, bytes) else json.dumps(body).encode()
        raise OSError("offline")
    return fetch


class ArenaTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)

    def test_seed_values_start_unconfirmed_and_are_confirmed_per_source(self):
        data = arena.overview(self.root)
        openvla = [p for p in data["published"] if p["model"] == "openvla"]
        self.assertTrue(openvla and all(p["status"] == "unconfirmed" for p in openvla))
        self.assertEqual(next(s for s in data["sources"] if s["id"] == "1")["unconfirmed"], 10)
        data = arena.review(self.root, [{"id": "seed:1", "accept": True}], "alex")
        statuses = {p["status"] for p in data["published"] if p["source"] == "1"}
        self.assertEqual(statuses, {"confirmed"})
        self.assertEqual(data["log"][0]["by"], "alex")
        with self.assertRaises(ValueError):
            arena.review(self.root, [{"id": "seed:1"}], "alex")
        with self.assertRaises(KeyError):
            arena.review(self.root, [{"id": "missing", "accept": True}], "alex")

    def test_pull_records_versions_then_flags_a_new_version_for_review(self):
        pages = {
            "https://arxiv.org/abs/2410.24164": b'<a href="https://arxiv.org/html/2410.24164v3">HTML</a>',
            "https://api.github.com/": [{"sha": "7f3c2e1a" * 5}],
            "https://huggingface.co/api/models/nvidia/GR00T-N1.5-3B": {"sha": "a41b9d0f" * 5, "safetensors": {"total": 2_700_000_000}},
            "https://huggingface.co/api/models/": {"sha": "0" * 40},
            "https://x2robot.com/": b"<html>release</html>",
        }
        arena.start_pull(self.root, "alex", fake_fetch(pages), background=False)
        data = arena.overview(self.root)
        self.assertEqual(data["pull"]["state"], "done")
        states = {s["id"]: s["state"] for s in data["sources"]}
        self.assertEqual(states["8"], "current")
        self.assertEqual(next(s for s in data["sources"] if s["id"] == "8")["version"], "arXiv v3")
        # The model card states a different parameter count than the registry: that waits for review.
        params = [p for p in data["pending"] if p["kind"] == "value"]
        self.assertEqual([(p["model"], p["was"], p["now"]) for p in params], [("gr00t-n15", 3, 2.7)])
        # A new paper version and an unreachable model card on the next pull.
        pages["https://arxiv.org/abs/2410.24164"] = b'<a href="https://arxiv.org/html/2410.24164v4">HTML</a>'
        pages["https://huggingface.co/api/models/XiaomiMiMo/"] = OSError("HTTP 404")
        arena.start_pull(self.root, "alex", fake_fetch(pages), background=False)
        data = arena.overview(self.root)
        self.assertEqual(data["pull"]["sources"]["7"]["state"], "unreachable")
        version = next(p for p in data["pending"] if p["kind"] == "version" and p["source"] == "8")
        self.assertEqual((version["was"], version["now"]), ("arXiv v3", "arXiv v4"))
        # Keeping a version stops it being raised again; accepting a value applies it.
        data = arena.review(self.root, [{"id": version["id"], "accept": False}, {"id": params[0]["id"], "accept": True}], "alex")
        self.assertEqual(next(m for m in data["models"] if m["id"] == "gr00t-n15")["params"]["value"], 2.7)
        arena.start_pull(self.root, "alex", fake_fetch(pages), background=False)
        self.assertFalse([p for p in arena.overview(self.root)["pending"] if p["source"] == "8"])
        self.assertEqual(len(arena.overview(self.root)["history"]), 3)

    def test_lab_benchmarks_are_attributed_to_the_checkpoint_and_its_base_model(self):
        runs = self.root / "var/dozo/vla/runs"
        for run_id, job, bench in [
            ("vla-" + "a" * 32, {"kind": "finetune", "state": "completed", "recipe": "openvla-lora", "label": "OpenVLA 7B · LoRA"}, None),
            ("vla-" + "b" * 32, {"kind": "benchmark", "state": "completed", "parent_id": "vla-" + "a" * 32, "suite": "libero-spatial-coverage"},
             {"metrics": {"success_rate": 0.871}, "episodes": 200, "kind": "native"}),
            ("vla-" + "c" * 32, {"kind": "benchmark", "state": "failed", "parent_id": "vla-" + "a" * 32, "suite": "libero-spatial-coverage"}, None),
        ]:
            (runs / run_id).mkdir(parents=True)
            (runs / run_id / "job.json").write_text(json.dumps({"id": run_id, "created_at": 1, "updated_at": 2, **job}))
            if bench:
                (runs / run_id / "benchmark.json").write_text(json.dumps(bench))
        data = arena.overview(self.root)
        self.assertEqual([(r["checkpoint"][-1], r["value"], r["episodes"]) for r in data["lab"]], [("a", 87.1, 200)])
        self.assertEqual(data["checkpoints"][0]["base_model"], "openvla")

    def test_memory_keeps_stated_bounds_and_estimates_the_rest(self):
        models = {m["id"]: m for m in arena.overview(self.root)["models"]}
        self.assertEqual(models["pi0"]["memory"]["lora"], {"gb": 22.5, "bound": "min", "source": "3", "kind": "stated"})
        self.assertEqual(models["openvla"]["memory"]["inference"]["kind"], "estimated")
        self.assertIsNone(models["molmoact2"]["memory"]["inference"])


class ArenaHttpTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        (self.root / "logs").mkdir()
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), partial(Handler, directory=str(self.root)))
        self.server.allow_unauthenticated_fixture = True
        self.server.launch_root = self.root
        self.server.operators = {"127.0.0.1"}
        self.server.gpu_mutex = threading.Lock()
        self.server.gpu_expires = 0
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def call(self, method, path, body=None, headers=None):
        client = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=10)
        try:
            payload = None if body is None else json.dumps(body)
            client.request(method, path, payload, {"Origin": f"http://127.0.0.1:{self.server.server_port}", **(headers or {})})
            response = client.getresponse()
            return response.status, json.loads(response.read() or b"{}")
        finally:
            client.close()

    def test_read_cache_and_publisher_mark(self):
        mark = Path(arena.registry()["families"][0]["logo_url"].lstrip("/"))
        static = self.root / mark
        static.parent.mkdir(parents=True)
        static.write_bytes((Path(__file__).resolve().parents[2] / "workbench/public" / mark.relative_to("workbench")).read_bytes())
        connection = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=10)
        self.addCleanup(connection.close)
        connection.request("GET", "/api/arena")
        response = connection.getresponse()
        self.assertEqual(response.status, 200)
        tag = response.getheader("ETag")
        self.assertTrue(tag)
        identity = response.read()
        connection.request("GET", "/api/arena", headers={"Accept-Encoding": "br, gzip;q=0.7"})
        compressed = connection.getresponse()
        self.assertEqual((compressed.getheader("Content-Encoding"), compressed.getheader("Vary")), ("gzip", "Accept-Encoding"))
        wire = compressed.read()
        self.assertEqual(gzip.decompress(wire), identity)
        self.assertLess(len(wire), len(identity) // 2)
        connection.request("HEAD", "/api/arena", headers={"Accept-Encoding": "gzip"})
        head = connection.getresponse()
        self.assertEqual((head.status, int(head.getheader("Content-Length")), head.read()), (200, len(wire), b""))
        connection.request("GET", "/api/arena", headers={"Accept-Encoding": "gzip;q=0, *;q=1"})
        declined = connection.getresponse()
        self.assertIsNone(declined.getheader("Content-Encoding"))
        self.assertEqual(declined.read(), identity)
        connection.request("GET", "/api/arena", headers={"Accept-Encoding": "identity;q=1, gzip;q=0.5"})
        preferred = connection.getresponse()
        self.assertIsNone(preferred.getheader("Content-Encoding"))
        self.assertEqual(preferred.read(), identity)
        connection.request("GET", "/api/arena", headers={"Accept-Encoding": "*;q=0"})
        unavailable = connection.getresponse()
        self.assertEqual((unavailable.status, unavailable.read()), (406, b""))
        connection.request("GET", "/api/arena", headers={"If-None-Match": '"other", ' + tag.removeprefix("W/"),
                                                        "Accept-Encoding": "gzip"})
        fresh = connection.getresponse()
        self.assertEqual((fresh.status, fresh.getheader("Vary"), fresh.read()), (304, "Accept-Encoding", b""))
        # The production gateway enforces its own cache policy after the file handler.
        self.server.gateway_role = "research"
        self.server.approved_tls_origins = {f"http://127.0.0.1:{self.server.server_port}"}
        connection.request("GET", "/" + str(mark))
        image = connection.getresponse()
        self.assertEqual((image.status, image.getheader("Content-Type")), (200, "image/webp"))
        self.assertIn("immutable", image.getheader("Cache-Control"))
        self.assertEqual(image.read(), static.read_bytes())

    def test_stop_only_applies_to_the_refresh_selected_by_the_browser(self):
        path = "/api/arena/stop"
        headers = {"X-Workcell-Action": "arena"}
        self.assertEqual(self.call("POST", "/api/arena/pull", [], headers)[0], 400)
        self.assertIsNone(arena.load_state(self.root)["pull"])
        # Hold the worker lease while two browser views refer to different generations.
        arena.save_state(self.root, arena.load_state(self.root))
        with arena._pull_lease(self.root):
            state = arena.load_state(self.root)
            state["pull"] = {"id": "current", "state": "running", "sources": {}}
            arena.save_state(self.root, state)
            self.assertEqual(self.call("POST", path, {}, headers)[0], 400)
            self.assertEqual(self.call("POST", path, {"pull_id": "previous"}, headers)[0], 409)
            self.assertEqual(arena.load_state(self.root)["pull"]["state"], "running")
            for _ in range(2):
                status, selected = self.call("POST", path, {"pull_id": "current"}, headers)
                self.assertEqual((status, selected["state"]), (200, "stopping"))

    def test_pull_over_http_can_name_the_sources_to_read(self):
        headers = {"X-Workcell-Action": "arena"}
        self.assertEqual(self.call("POST", "/api/arena/pull", {"sources": ["no-such-source"]}, headers)[0], 400)
        self.assertIsNone(arena.load_state(self.root)["pull"])
        chosen = arena.registry()["sources"][1]["id"]
        def offline(url):
            raise OSError("offline")
        real = arena.start_pull
        with patch.object(arena, "start_pull", lambda root, by, **kw: real(root, by, fetch=offline, background=False, **kw)):
            status, pull = self.call("POST", "/api/arena/pull", {"sources": [chosen]}, headers)
        self.assertEqual((status, pull["only"]), (202, [chosen]))

    def test_read_and_review_over_http(self):
        status, data = self.call("GET", "/api/arena")
        self.assertEqual(status, 200)
        self.assertGreater(len(data["models"]), 10)
        self.assertEqual(self.call("POST", "/api/arena/review", {"decisions": [{"id": "seed:2", "accept": True}]})[0], 403)
        status, data = self.call("POST", "/api/arena/review", {"decisions": [{"id": "seed:2", "accept": True}]}, {"X-Workcell-Action": "arena"})
        self.assertEqual(status, 200, data)
        self.assertTrue(all(p["status"] == "confirmed" for p in data["published"] if p["source"] == "2"))
        self.assertEqual(self.call("POST", "/api/arena/review", {"decisions": "all"}, {"X-Workcell-Action": "arena"})[0], 400)


if __name__ == "__main__":
    unittest.main()
