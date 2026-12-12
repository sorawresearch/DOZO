"""Exercise the HTTP ownership boundary of registered study runs as a viewer, an editor and another workspace."""
import copy
from contextlib import contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile
import time
import unittest
import zipfile
import io
from unittest.mock import patch
from urllib.parse import urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "tests"))
import fixture_study_coin_flip as coin
from test_workspace_scope import Request, actor
from dozo.core import research_components
from dozo.data.integrity import verified_copy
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
            request.headers[REVISION_HEADER] = (study_registry.catalog(self.root, principal["workspace"])[2] if principal["workspace"] else study_registry.registry()[2]) if revision is True else revision
        request.headers["Cookie"] = "dozo_session=fixture"
        request.server.accounts.principal = lambda token: principal if token == "fixture" else None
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

    def test_download_rechecks_the_viewer_after_verification(self):
        key = self.launch().body["id"]
        self.assertEqual(self.finished(key)["state"], "completed")
        base = f"{BASE}/runs/{key}/"

        @contextmanager
        def verify_then_switch(*args):
            with verified_copy(*args) as stream:
                session.return_value = current
                yield stream

        for name in ("files/flips.json", "archive.zip"):
            for current in (None, self.alice, actor("v", "beta"), {**self.viewer, "workspaces": []}):
                with self.subTest(name=name, current=current), patch("access_gateway.principal", return_value=self.viewer) as session, \
                        patch("study_api.verified_copy", verify_then_switch):
                    response = self.request(self.viewer, base + name)
                    self.assertEqual((response.status, response.wfile.getvalue()), (403, b""))
                    self.assertNotIn("Content-Length", response.response_headers)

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

    # Workspace registry, queue, sweeps, notes and archives ----------------------------------------------

    def study(self, sid="coin-lab", **change):
        row = copy.deepcopy(coin.STUDY)
        row.update(id=sid, title="Lab coin flip", **change)
        return row

    def save(self, row, base=None, principal=None):
        return self.request(principal or self.alice, BASE + "/registry", {"action": "save", "study": row, "base_revision": base})

    def test_registry_edit_during_admission_refuses_publication(self):
        for route, extra in (("runs", {}), ("sweeps", {"vary": {"seed": [1, 2]}})):
            for action in ("save", "archive"):
                with self.subTest(route=route, action=action):
                    sid = f"lab-{route}-{action}"
                    self.assertEqual(self.save(self.study(sid)).status, 200)
                    body = {"study_id": sid, "phase": "pilot", "request_id": f"submit-{sid}", **extra}

                    # Commit an edit after parameter resolution, while admission identifies the code.
                    def edit(_module):
                        if action == "save":
                            changed = self.save(self.study(sid, description="New definition."), base=1)
                        else:
                            changed = self.request(self.alice, BASE + "/registry", {
                                "action": "archive", "id": sid, "archived": True, "base_revision": 1})
                        self.assertEqual(changed.status, 200, changed.body)

                    with patch.object(study_runs, "code_revision", side_effect=edit), patch.object(study_runs, "_start") as start:
                        refused = self.request(self.alice, BASE + "/" + route, body)
                    self.assertEqual(refused.status, 409, refused.body)
                    self.assertIn("catalog", refused.body["error"])
                    start.assert_not_called()
                    self.assertEqual(study_runs.runs(self.root, "alpha"), [])
                    self.assertEqual(study_runs.sweeps(self.root, "alpha"), [])

    def test_workspace_registry_revisions_conflicts_and_pinning(self):
        release_revision = self.request(self.alice, BASE + "/catalog").body["revision"]
        self.assertEqual(self.save(self.study(), principal=self.viewer).status, 403)
        self.assertEqual(self.save(self.study("coin-flip")).status, 400)  # The release owns that ID.
        first = self.save(self.study())
        self.assertEqual((first.status, first.body["revision"]), (200, 1), first.body)
        catalog = self.request(self.alice, BASE + "/catalog").body
        self.assertNotEqual(catalog["revision"], release_revision)
        lab = next(s for s in catalog["studies"] if s["id"] == "coin-lab")
        self.assertEqual((lab["source"], lab["revision"], lab["author"]), ("workspace", 1, "alice"))
        self.assertEqual([s["id"] for s in self.request(self.bob, BASE + "/catalog").body["studies"]], ["coin-flip"])
        self.assertEqual(self.save(self.study(), base=None).status, 409)  # Someone else saved first.
        run = self.request(self.alice, BASE + "/runs", {"study_id": "coin-lab", "phase": "pilot", "params": {"behavior": "slow"}})
        self.assertEqual(run.status, 202, run.body)
        self.assertEqual((run.body["study_source"], run.body["study_revision"]), ("workspace", 1))
        second = self.save(self.study(description="Second wording."), base=1)
        self.assertEqual(second.body["revision"], 2)
        pinned = self.request(self.alice, BASE + "/runs/" + run.body["id"]).body
        self.assertEqual(pinned["study_entry"]["description"], coin.STUDY["description"])  # The run keeps revision 1.
        history = self.request(self.viewer, BASE + "/registry").body["workspace"][0]
        self.assertEqual([v["n"] for v in history["revisions"]], [1, 2])
        archived = self.request(self.alice, BASE + "/registry", {"action": "archive", "id": "coin-lab", "archived": True, "base_revision": 2})
        self.assertEqual(archived.status, 200, archived.body)
        self.assertNotIn("coin-lab", [s["id"] for s in self.request(self.alice, BASE + "/catalog").body["studies"]])
        self.assertEqual(self.request(self.alice, BASE + "/runs", {"study_id": "coin-lab", "phase": "pilot"}).status, 404)
        self.request(self.alice, BASE + "/runs/" + run.body["id"] + "/cancel", {})
        # The cancellation is asynchronous. Wait for the supervisor's final writes before deleting its root.
        folder = study_runs.run_folder(self.root, run.body["id"])
        with (folder / "worker.lock").open() as lock:
            fcntl.flock(lock, fcntl.LOCK_SH)
        self.assertEqual(self.finished(run.body["id"])["state"], "cancelled")

    def test_a_study_rsi_starts_is_listed_only_with_its_component_and_never_launched_over_http(self):
        release = json.loads((TESTS.parent / "configs/robot_learning/studies.json").read_text())
        document = coin.registry()
        document["studies"].append(next(row for row in release["studies"] if row["id"] == "rsi-generation"))
        study_registry.SOURCE.write_text(json.dumps(document))
        self.assertEqual(self.request(self.viewer, BASE + "/registry").body["release"], ["coin-flip"])
        receipt = self.root / research_components.RECEIPT
        receipt.parent.mkdir(parents=True)
        receipt.write_text(json.dumps({"schema_version": 1, "enabled": ["rsi"]}))
        self.assertEqual(self.request(self.viewer, BASE + "/registry").body["release"], ["coin-flip", "rsi-generation"])
        body = {"study_id": "rsi-generation", "phase": "generation", "params": {}}
        for url in (BASE + "/runs", BASE + "/sweeps"):
            refused = self.request(self.alice, url, {**body, "vary": {"generation": [0, 1]}} if url.endswith("sweeps") else body)
            self.assertEqual((refused.status, refused.body["error"]), (400, "This study is started by RSI."))
        self.assertEqual(self.request(self.alice, BASE + "/runs").body["runs"], [])

    def test_module_check_imports_and_reads_the_entry_point(self):
        good = self.request(self.alice, BASE + "/registry", {"action": "check", "module": "fixture_study_coin_flip"}).body
        self.assertTrue(good["ok"], good)
        bad = self.request(self.alice, BASE + "/registry", {"action": "check", "module": "fixture_missing_module"}).body
        self.assertFalse(bad["ok"])
        self.assertEqual(self.request(self.alice, BASE + "/registry", {"action": "check", "module": "os; rm"}).status, 400)

    def test_a_queued_run_starts_when_the_active_run_ends(self):
        slow = self.launch(behavior="slow").body
        self.assertEqual(self.launch().status, 409)
        queued = self.request(self.alice, BASE + "/runs", {"study_id": "coin-flip", "phase": "pilot", "params": {"flips": 4}, "queue": True})
        self.assertEqual((queued.status, queued.body["state"]), (202, "waiting"))
        self.assertEqual(study_runs.dispatch(self.root), [])
        self.request(self.alice, BASE + "/runs/" + slow["id"] + "/cancel", {})
        self.finished(slow["id"])
        self.assertEqual(study_runs.dispatch(self.root), [queued.body["id"]])
        self.assertEqual(self.finished(queued.body["id"])["state"], "completed")

    def sweep(self, principal=None, **body):
        payload = {"study_id": "coin-flip", "phase": "pilot", "params": {"flips": 6}, "vary": {"seed": [1, 2, 3]},
                   "max_parallel": 2, "stop_after_failures": 0, **body}
        return self.request(principal or self.alice, BASE + "/sweeps", payload)

    def settle(self, sweep_id, principal=None):
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline:
            study_runs.dispatch(self.root)
            detail = self.request(principal or self.alice, BASE + "/sweeps/" + sweep_id).body
            if detail["state"] in ("completed", "stopped", "cancelled"):
                return detail
            time.sleep(0.1)
        self.fail("The sweep did not settle.")

    def test_sweeps_respect_parallel_limits_pause_and_stop_rules(self):
        self.assertEqual(self.sweep(self.viewer).status, 403)
        self.assertEqual(self.sweep(vary={"seed": list(range(17))}).status, 400)  # Over max_sweep_runs (16).
        self.assertEqual(self.sweep(vary={"nope": [1]}).status, 400)
        self.assertEqual(self.sweep(params={"seed": 4}).status, 400)  # Fixed and varied at once.
        key = "sweep-test-request"
        made = self.sweep(request_id=key)
        self.assertEqual(made.status, 202, made.body)
        replay = self.sweep(request_id=key)
        self.assertEqual(replay.body["id"], made.body["id"])
        self.assertEqual(replay.body["runs"], made.body["runs"])
        self.assertEqual(self.sweep(request_id=key, max_parallel=1).status, 409)
        self.assertEqual(len(study_runs.runs(self.root, "alpha")), 3)
        self.assertLessEqual(made.body["counts"].get("queued", 0) + made.body["counts"].get("running", 0), 2)
        self.assertEqual([r["params"]["seed"] for r in made.body["run_rows"]], [1, 2, 3])
        done = self.settle(made.body["id"])
        self.assertEqual((done["state"], done["counts"]), ("completed", {"completed": 3}), done)
        self.assertEqual(self.request(self.bob, BASE + "/sweeps/" + made.body["id"]).status, 404)
        self.assertEqual(self.request(self.bob, BASE + "/sweeps").body["sweeps"], [])
        failing = self.sweep(params={"behavior": "exit_nonzero"}, max_parallel=1, stop_after_failures=1).body
        stopped = self.settle(failing["id"])
        self.assertEqual((stopped["state"], stopped["counts"]), ("stopped", {"failed": 1, "cancelled": 2}), stopped)
        paused = self.sweep(max_parallel=1, params={"behavior": "slow"}).body
        control = BASE + "/sweeps/" + paused["id"]
        self.assertEqual(self.request(self.alice, control + "/pause", {}).body["state"], "paused")
        self.assertEqual(self.request(self.alice, control + "/stop", {}).body["state"], "cancelled")
        ended = self.request(self.alice, control).body
        for row in ended["run_rows"]:
            if row["state"] not in ("cancelled", "failed"):
                self.finished(row["id"])
        self.assertEqual(self.request(self.alice, control + "/resume", {}).status, 409)

    def test_notes_and_the_verified_archive(self):
        key = self.launch(flips=5).body["id"]
        done = self.finished(key)
        base = BASE + "/runs/" + key
        self.assertEqual(self.request(self.viewer, base + "/notes", {"note": "x", "tags": []}).status, 403)
        self.assertEqual(self.request(self.alice, base + "/notes", {"note": "x", "tags": ["Bad Tag"]}).status, 400)
        saved = self.request(self.alice, base + "/notes", {"note": "First pilot.", "tags": ["baseline"]})
        self.assertEqual((saved.status, saved.body["tags"]), (200, ["baseline"]))
        self.assertEqual(self.request(self.viewer, base).body["notes"]["note"], "First pilot.")
        self.assertEqual(self.request(self.viewer, BASE + "/runs").body["runs"][0]["tags"], ["baseline"])
        self.assertNotIn("notes.json", done["artifact_sha256"])
        draft = {"note": "Second draft", "tags": [], "base_revision": 0}
        self.assertEqual(self.request(self.alice, base + "/notes", draft).status, 409)
        self.assertEqual(self.request(self.viewer, base).body["notes"], saved.body)
        draft["base_revision"] = saved.body["revision"]
        second = self.request(self.alice, base + "/notes", draft)
        self.assertEqual(second.body["revision"], 2)
        self.assertEqual(self.request(self.alice, base + "/notes", draft).body, second.body)
        self.assertTrue(self.request(self.viewer, base).body["log_available"])
        archive = self.request(self.viewer, base + "/archive.zip")
        self.assertEqual(archive.status, 200)
        with zipfile.ZipFile(io.BytesIO(archive.wfile.getvalue())) as bundle:
            names = sorted(n.split("/", 1)[1] for n in bundle.namelist())
            self.assertEqual(names, sorted(done["artifact_sha256"]))
            self.assertEqual(hashlib.sha256(bundle.read(f"{key}/flips.json")).hexdigest(), done["artifact_sha256"]["flips.json"])
        self.assertEqual(self.request(self.bob, base + "/archive.zip").status, 404)
        note = study_runs.run_folder(self.root, key) / "notes.json"
        for damaged in (dict(second.body, revision="invalid"), dict(second.body, tags=[{}])):
            note.write_text(json.dumps(damaged))
            self.assertIn("error", self.request(self.viewer, base).body["notes"])
            self.assertEqual(self.request(self.alice, base + "/notes", draft).status, 409)
            self.assertEqual(json.loads(note.read_bytes()), damaged)
        (study_runs.run_folder(self.root, key) / "flips.json").write_text("changed")
        self.assertEqual(self.request(self.viewer, base + "/archive.zip").status, 409)


if __name__ == "__main__":
    unittest.main()
