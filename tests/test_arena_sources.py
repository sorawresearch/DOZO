"""Exercise a real manual pull and review against deterministic publisher table bytes."""
import hashlib
from http.client import IncompleteRead
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from dozo.model_arena import leaderboards as arena
from dozo.model_arena.sources import extract, markdown_tables, read_source


class ArenaSourcesTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.source = next(s for s in arena.registry()["sources"] if s["id"] == "18")
        self.successes = 1781
        self.broken = False
        self.registry = arena.registry()
        self.all_sources = list(self.registry["sources"])
        self.registry["sources"] = [self.source]
        self.registry["results"] = [e for e in self.registry["results"] if e["source"] == "18"]
        self.rev = self.registry["results"][0]["evidence"]["source_revision"].split()[1]
        self.addCleanup(patch.stopall)
        patch.object(arena, "registry", return_value=self.registry).start()

    def fetch(self, url):
        if url.startswith("https://huggingface.co/api/models/"):
            return json.dumps({"sha": self.rev}).encode()
        self.assertIn("/raw/" + self.rev + "/README.md", url)
        rate = "?" if self.broken else f"{self.successes / 2400 * 100:.2f}%"
        return ("| Metric | Value |\n| --- | ---: |\n| Episodes | 2400 |\n"
                f"| Successes | {self.successes} |\n| Episode success rate | {rate} |").encode()

    def pull(self):
        arena.start_pull(self.root, "researcher", fetch=self.fetch, background=False)
        return arena.overview(self.root)

    def test_pull_reads_only_the_chosen_sources_and_keeps_the_rest(self):
        other = next(s for s in self.all_sources if s["id"] != "18")
        self.registry["sources"] = [self.source, other]
        read = []
        def fetch(url):
            read.append(url)
            if "huggingface.co" in url:
                return self.fetch(url)
            raise OSError("publisher offline")
        arena.start_pull(self.root, "researcher", fetch=fetch, background=False)
        first = {s["id"]: s for s in arena.overview(self.root)["sources"]}
        self.assertEqual((first["18"]["state"], first[other["id"]]["state"]), ("current", "unreachable"))
        kept = arena.overview(self.root)["pull"]["sources"]["18"]
        read.clear()
        pull = arena.start_pull(self.root, "researcher", fetch=fetch, background=False, sources=[other["id"]])
        self.assertEqual(pull["only"], [other["id"]])
        self.assertTrue(read)
        self.assertFalse(any("huggingface.co" in url for url in read))
        state = arena.overview(self.root)["pull"]
        self.assertEqual(state["state"], "done")
        self.assertEqual(state["sources"]["18"], kept)
        self.assertEqual(state["sources"][other["id"]]["state"], "unreachable")
        for bad in ([], ["no-such-source"], "18", [18]):
            with self.assertRaises(ValueError):
                arena.start_pull(self.root, "researcher", fetch=fetch, background=False, sources=bad)

    def test_publish_accept_keep_stale_version_and_retry(self):
        base = self.pull()["published"][0]
        self.assertEqual((base["value"], base["successes"], base["episodes"]), (74.21, 1781, 2400))
        self.assertEqual(base["verification"], "publisher_snapshot")
        self.successes += 1
        new = self.pull()
        self.assertEqual(new["published"][0]["value"], base["value"])
        pending = new["pending"][0]
        self.assertEqual((pending["kind"], pending["now"], pending["successes"]), ("score", 74.25, 1782))
        self.successes += 1
        new = self.pull()
        with self.assertRaises(KeyError):
            arena.review(self.root, [{"id": pending["id"], "accept": True}], "admin")
        accepted = arena.review(self.root, [{"id": new["pending"][0]["id"], "accept": True}], "admin")
        row = accepted["published"][0]
        self.assertEqual((row["value"], row["successes"], row["verification"]), (74.29, 1783, "operator"))
        self.assertEqual(row["source_revision"], "rev " + self.rev)
        self.assertIn("/" + self.rev + "/README.md#", row["evidence_url"])
        snapshot = self.root / "var/dozo/arena/snapshots" / row["source_sha256"]
        self.assertEqual(hashlib.sha256(snapshot.read_bytes()).hexdigest(), row["source_sha256"])
        self.assertFalse(self.pull()["pending"])
        self.successes += 1
        pending = self.pull()["pending"][0]
        arena.review(self.root, [{"id": pending["id"], "accept": False}], "admin")
        self.assertFalse(self.pull()["pending"])
        self.broken = True
        failed = self.pull()
        self.assertEqual(failed["sources"][0]["state"], "unreachable")
        self.assertEqual(failed["published"][0]["value"], row["value"])

    def test_process_lease_stop_and_interrupted_owner(self):
        entered, finish = threading.Event(), threading.Event()

        def slow(url):
            entered.set()
            finish.wait(10)
            return self.fetch(url)

        arena.start_pull(self.root, "first", slow)
        try:
            self.assertTrue(entered.wait(3))
            # A different interpreter uses the same persistent state and exclusion lock.
            code = ("import sys; from dozo.model_arena import leaderboards as arena;\ntry: arena.start_pull(sys.argv[1], 'second')\n"
                    "except RuntimeError: sys.exit(0)\nelse: sys.exit(1)")
            process = subprocess.run([sys.executable, "-c", code, str(self.root)], check=False)
            self.assertEqual(process.returncode, 0)
            self.assertEqual(arena.stop_pull(self.root)["state"], "stopping")
            with self.assertRaises(RuntimeError):
                arena.start_pull(self.root, "second", self.fetch)
        finally:
            finish.set()
        for _ in range(100):
            if arena.load_state(self.root)["pull"]["state"] == "stopped":
                break
            time.sleep(0.01)
        state = arena.load_state(self.root)
        self.assertFalse(state["observed"])
        self.assertNotEqual(state["pull"]["sources"]["18"]["state"], "reading")
        state["pull"]["state"] = "running"
        arena.save_state(self.root, state)
        self.assertEqual(arena.load_state(self.root)["pull"]["state"], "stopped")
        self.assertEqual(self.pull()["pull"]["state"], "done")

    def test_new_revision_does_not_move_the_citation_before_review(self):
        initial = self.pull()["published"][0]
        self.rev = "2" * 40
        data = self.pull()
        change = next(p for p in data["pending"] if p["kind"] == "version")
        self.assertEqual(data["published"][0]["source_revision"], initial["source_revision"])
        data = arena.review(self.root, [{"id": change["id"], "accept": True}], "admin")
        self.assertEqual(data["published"][0]["source_revision"], "rev " + self.rev)

    def test_same_rate_changed_trial_count_requires_protocol_registration(self):
        self.pull()
        self.rev = "3" * 40
        body = self.fetch("https://fixture/raw/" + self.rev + "/README.md")
        body = body.replace(b"2400", b"4800").replace(b"1781", b"3562")
        def fetch(url):
            return self.fetch(url) if "/api/models/" in url else body
        arena.start_pull(self.root, "editor", fetch, background=False)
        data = arena.overview(self.root)
        entries = [p for p in data["pending"] if p["kind"] == "score"]
        self.assertEqual(len(entries), 1)
        pending = entries[0]
        self.assertEqual(pending["was"], pending["now"])
        self.assertEqual(data["published"][0]["protocol"], "reference")
        accepted = arena.review(self.root, [{"id": pending["id"], "accept": True}], "admin")
        score = accepted["published"][0]
        self.assertEqual((score["episodes"], score["protocol"]), (4800, "deviation"))
        self.assertIn("protocol review", score["deviation"])
        log = accepted["log"][0]
        self.assertEqual((log["previous_counts"]["episodes"], log["counts"]["episodes"]), (2400, 4800))

    def test_withdrawn_parameter_count_and_pinned_approval(self):
        model = self.registry["models"][0]
        model["params"] = {"value": 2.7, "kind": "stated", "source": "18"}
        def fetch(url):
            if "/api/models/" in url:
                return json.dumps({"sha": self.rev, "safetensors": {"total": 3_000_000_000}}).encode()
            return self.fetch(url)
        arena.start_pull(self.root, "editor", fetch, background=False)
        proposal = arena.overview(self.root)["pending"][0]
        self.pull()  # The publisher withdrew the field in its latest response.
        with self.assertRaises(KeyError):
            arena.review(self.root, [{"id": proposal["id"], "accept": True}], "admin")
        arena.start_pull(self.root, "editor", fetch, background=False)
        fresh = arena.overview(self.root)["pending"][0]
        self.assertNotEqual(fresh["id"], proposal["id"])
        # Upgrade a pre-release pending proposal that stored the moving model-card URL.
        old_state = arena.load_state(self.root)
        old_state["pending"][0]["evidence_url"] = self.source["url"]
        arena.save_state(self.root, old_state)
        accepted = arena.review(self.root, [{"id": fresh["id"], "accept": True}], "admin")["models"][0]["params"]
        self.assertEqual(accepted["value"], 3.0)
        self.assertEqual(accepted["source_revision"], "rev " + self.rev)
        self.assertTrue(accepted["evidence_url"].endswith("/revision/" + self.rev))

    def test_one_unreadable_source_does_not_stop_the_other_sources(self):
        other = {**self.source, "id": "other", "repo": "publisher/metadata"}
        self.registry["sources"].insert(0, other)
        def fetch(url):
            if "publisher/metadata" in url:
                if case == "truncated":
                    raise IncompleteRead(b"partial", 120)
                return b"[]"
            return self.fetch(url)
        for case in ("truncated", "wrong-shape"):
            with self.subTest(case=case):
                arena.start_pull(self.root, "editor", fetch, background=False)
                pull = arena.load_state(self.root)["pull"]
                self.assertEqual(pull["state"], "done")
                self.assertEqual(pull["sources"]["other"]["state"], "unreachable")
                self.assertEqual(pull["sources"]["18"]["state"], "current")

    def test_refresh_repairs_snapshot_and_rejects_missing_mapped_cell(self):
        first = self.pull()
        key = first["published"][0]["key"]
        state = arena.load_state(self.root)
        snapshot = self.root / "var/dozo/arena/snapshots" / state["observed"][key]["source_sha256"]
        original = snapshot.read_bytes()
        snapshot.write_bytes(b"truncated")
        self.pull()
        self.assertEqual(snapshot.read_bytes(), original)
        self.registry["results"][0]["values"]["extra"] = 74.0
        failed = self.pull()
        self.assertEqual(failed["sources"][0]["state"], "unreachable")
        self.assertIn("missing", failed["sources"][0]["note"])
        self.assertEqual(set(arena.load_state(self.root)["observed"]), {key})

    def test_latex_rank_columns_and_repeated_method_rows(self):
        from dozo.model_arena.sources import Tables
        html = """<figure id="S4.T2"><table><tr><th>Method</th><th>Spatial</th><th>Rank</th></tr>
        <tr><td>Model</td><td>92</td><td>1</td></tr>
        <tr><td>Final setting</td></tr>
        <tr><td>Model</td><td>85 <math><semantics><mo>±</mo>
        <annotation>TeX alternative</annotation></semantics></math> 1%</td><td>2</td></tr></table></figure>"""
        parser = Tables()
        parser.feed(html)
        spec = {"header":["Method", "Spatial", "Rank"], "locator":"Table 2", "row_width":3,
                "columns":{"spatial":1}, "rows":[{"model":"m","method":"Model","after":"Final setting"}]}
        self.assertEqual(extract(parser.tables["S4.T2"], spec), [{"model":"m","suite":"spatial","value":85.0}])
        del spec["rows"][0]["after"]
        with self.assertRaisesRegex(ValueError, "ambiguous"):
            extract(parser.tables["S4.T2"], spec)

    def test_lerobot_and_openpi_reproductions_have_separate_tables(self):
        spec = {"header": ["Model", "Average"], "locator": "Reproduction results", "row_width": 2,
                "columns": {"average": 1}, "rows": [{"method": "**Pi0.5 (LeRobot)**", "model": "lerobot"}]}
        lerobot = "| Model | Average |\n| --- | --- |\n| **Pi0.5 (LeRobot)** | **97.5** |"
        openpi = lerobot.replace("LeRobot", "OpenPI").replace("97.5", "96.85")
        self.assertEqual(extract(markdown_tables(lerobot + "\n\n" + openpi), spec),
                         [{"model": "lerobot", "suite": "average", "value": 97.5}])
        with self.assertRaisesRegex(ValueError, "ambiguous"):
            extract(markdown_tables(lerobot + "\n\n" + lerobot), spec)

    def test_seed_requires_immutable_matching_source_to_rank_or_confirm(self):
        row = self.registry["results"][0]
        evidence = row["evidence"]
        for field, invalid in (("source_sha256", "bad"), ("source_revision", "main"),
                               ("locator", ""), ("evidence_url", "https://example.org/unrelated#results")):
            with self.subTest(field=field):
                original = evidence[field]
                evidence[field] = invalid
                with self.assertRaisesRegex(ValueError, "versioned source"):
                    arena.review(self.root, [{"id":"seed:18","accept":True}], "admin")
                value = arena.overview(self.root)["published"][0]
                self.assertIsNone(value["verification"])
                self.assertEqual(value["status"], "unconfirmed")
                evidence[field] = original
        arena.review(self.root, [{"id":"seed:18","accept":True}], "admin")
        d = arena.review(self.root, [{"id":"seed:18","accept":True}], "admin")
        self.assertEqual((d["published"][0]["verification"],len(d["log"])), ("operator",1))

    def test_table_layout_and_denominator_changes_fail_closed(self):
        table = "| Metric | Value |\n| --- | --- |\n| Episodes | 100 |\n| Successes | 70 |\n| Episode success rate | 71% |"
        spec = {"header":["Metric", "Value"], "locator":"Reference results", "layout":"counted_rate","model":"example"}
        with self.assertRaisesRegex(ValueError, "disagree"):
            extract(markdown_tables(table), spec)
        self.broken = True
        with self.assertRaises(ValueError):
            read_source(self.source, self.fetch)
        self.broken = False
        self.rev = "unresolved"
        with self.assertRaisesRegex(ValueError, "valid model revision"):
            read_source(self.source, self.fetch)


if __name__ == "__main__":
    unittest.main()
