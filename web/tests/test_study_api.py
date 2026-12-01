"""Exercise the HTTP ownership boundary of registered study runs as a viewer, an editor and another workspace."""
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest.mock import patch
from urllib.parse import urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "tests"))
import fixture_study_coin_flip as coin
from test_workspace_scope import Request, actor
from dozo.robot_learning.evaluation import study_registry, study_runs
from study_api import BASE, REVISION_HEADER, serve_studies
from workspace_scope import authorize

TESTS = Path(__file__).resolve().parents[2] / "tests"


class StudyApiTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        source = self.root / "studies.json"
        source.write_text(json.dumps(coin.registry()))
        for started in (
            patch.object(study_registry, "SOURCE", source),
            patch.dict(os.environ, {"PYTHONPATH": str(TESTS), study_runs.INTERPRETER_ENV: sys.executable}),
        ):
            started.start()
            self.addCleanup(started.stop)
        self.alice = actor()
        self.viewer = actor("v", "alpha", "viewer")
        self.bob = actor("bob", "beta")

    def request(self, principal, url, body=None, *, revision=True, trusted=True):
        request = Request(self.root, url, "GET" if body is None else "POST", b"" if body == {} and url.endswith("/cancel") else (b"" if body is None else body))
        if revision:
            request.headers[REVISION_HEADER] = study_registry.registry()[2] if revision is True else revision
        request.operator_request = lambda action: trusted and action == "study"
        path = urlsplit(url).path
        if authorize(request, path, principal, principal["workspace"]):
            serve_studies(request, path, writing=body is not None)
        return request

    def launch(self, principal=None, phase="pilot", parents=None, **params):
        body = {"study_id": "coin-flip", "phase": phase, "params": params}
        if parents is not None:
            body["parents"] = parents
        return self.request(principal or self.alice, BASE + "/runs", body)

    def finished(self, identity, principal=None):
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            row = self.request(principal or self.alice, BASE + "/runs/" + identity).body
            if row["state"] in ("completed", "failed", "cancelled"):
                return row
            time.sleep(0.05)
        self.fail("The study run did not finish.")

    def test_catalog_states_the_callers_capability_and_revision(self):
        mine = self.request(self.alice, BASE + "/catalog").body
        self.assertEqual([s["id"] for s in mine["studies"]], ["coin-flip"])
        self.assertEqual((mine["can_edit"], mine["workspace"], mine["interpreter"]["available"]), (True, "alpha", True))
        self.assertEqual(mine["revision"], study_registry.registry()[2])
        self.assertFalse(self.request(self.viewer, BASE + "/catalog").body["can_edit"])
        self.assertEqual(self.request(actor("x", "", "editor"), BASE + "/catalog").status, 403)
        self.assertEqual(self.request(self.alice, BASE + "/unknown").status, 404)

    def test_writes_need_an_editor_a_trusted_request_and_the_current_revision(self):
        self.assertEqual(self.launch(self.viewer).status, 403)
        self.assertEqual(self.request(self.alice, BASE + "/runs", {"study_id": "coin-flip", "phase": "pilot"}, trusted=False).status, 403)
        self.assertEqual(self.request(self.alice, BASE + "/runs", {"study_id": "coin-flip", "phase": "pilot"}, revision=False).status, 428)
        self.assertEqual(self.request(self.alice, BASE + "/runs", {"study_id": "coin-flip", "phase": "pilot"}, revision="0" * 64).status, 409)
        self.assertEqual(self.launch(flips=0).status, 400)
        self.assertEqual(self.launch(phase="missing").status, 400)
        self.assertEqual(self.request(self.alice, BASE + "/runs", {"study_id": "missing", "phase": "pilot"}).status, 404)
        self.assertEqual(self.request(self.alice, BASE + "/elsewhere", {}).status, 404)
        self.assertEqual(study_runs.runs(self.root, "alpha"), [])

    def test_runs_reports_and_files_stay_inside_their_workspace(self):
        accepted = self.launch(seed=5, flips=12)
        self.assertEqual(accepted.status, 202, accepted.body)
        self.assertEqual((accepted.body["actor"], accepted.body["workspace"]), ("alice", "alpha"))
        key = accepted.body["id"]
        done = self.finished(key)
        self.assertEqual(done["state"], "completed", done)
        self.assertEqual(done["report"]["summary"][0]["n"], 12)
        self.assertEqual(done["progress"], {"stage": "Flipping", "done": 12, "total": 12})
        base = BASE + "/runs/" + key
        self.assertEqual([r["id"] for r in self.request(self.viewer, BASE + "/runs").body["runs"]], [key])
        self.assertEqual(len(self.request(self.viewer, BASE + "/runs?study=coin-flip").body["runs"]), 1)
        self.assertEqual(self.request(self.viewer, BASE + "/runs?study=other").body["runs"], [])
        self.assertEqual(self.request(self.viewer, base).body["report"], done["report"])
        self.assertEqual(self.request(self.bob, BASE + "/runs").body["runs"], [])
        for url in (base, base + "/files/flips.json", base + "/files/log.txt"):
            self.assertEqual(self.request(self.bob, url).status, 404, url)
        self.assertEqual(self.request(self.bob, base + "/cancel", {}).status, 404)
        self.assertEqual(self.request(self.viewer, base + "/cancel", {}).status, 403)
        self.assertEqual(self.launch(self.bob, "confirm", {"pilot": key}).status, 400)
        self.assertEqual(study_runs.runs(self.root, "beta"), [])
        download = self.request(self.viewer, base + "/files/flips.json")
        self.assertEqual(download.status, 200)
        self.assertEqual(hashlib.sha256(download.wfile.getvalue()).hexdigest(), done["artifact_sha256"]["flips.json"])
        self.assertIn(b"coin flip pilot", self.request(self.viewer, base + "/files/log.txt").wfile.getvalue())
        for name in ("job.json", "worker.lock", "missing.json", "../" + key + "/flips.json", "%2e%2e/job.json"):
            self.assertEqual(self.request(self.alice, base + "/files/" + name).status, 404, name)
        self.assertEqual(self.request(self.alice, base + "/cancel", {}).body["state"], "completed")
        child = self.launch(phase="confirm", parents={"pilot": key})
        self.assertEqual(child.status, 202, child.body)
        self.assertEqual(self.finished(child.body["id"])["parents"]["pilot"]["run_id"], key)
        (study_runs.run_folder(self.root, key) / "flips.json").write_text("changed")
        self.assertEqual(self.request(self.alice, base + "/files/flips.json").status, 409)
        self.assertEqual(self.launch(phase="confirm", parents={"pilot": key}).status, 409)

    def test_one_active_run_per_study_and_cancel(self):
        slow = self.launch(behavior="slow")
        self.assertEqual(slow.status, 202)
        self.assertEqual(self.launch().status, 409)
        other = self.launch(self.bob, flips=3)
        self.assertEqual(other.status, 202)
        self.assertEqual(self.finished(other.body["id"], self.bob)["state"], "completed")
        base = BASE + "/runs/" + slow.body["id"]
        self.assertEqual(self.request(self.alice, base + "/cancel", {"reason": "x"}).status, 400)
        self.assertEqual(self.request(self.alice, base + "/cancel", {}).status, 200)
        self.assertEqual(self.finished(slow.body["id"])["state"], "cancelled")
        again = self.launch(flips=3)
        self.assertEqual(again.status, 202)
        self.assertEqual(self.finished(again.body["id"])["state"], "completed")


if __name__ == "__main__":
    unittest.main()
