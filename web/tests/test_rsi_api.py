"""RSI lines over HTTP as a viewer, an editor and a member of another workspace, and the driver thread.

Generation runs are real Studies runs: the supervisor and the recipe run as subprocesses
with the interpreter from ``DOZO_STUDY_PYTHON``, on line settings small enough to finish in a few seconds.
"""
from contextlib import ExitStack, closing, redirect_stdout
from functools import partial
import hashlib
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
import io
import json
import os
from pathlib import Path
import runpy
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
from urllib.parse import urlsplit
import uuid

WEB = Path(__file__).resolve().parents[1]
TESTS = WEB.parent / "tests"
sys.path[:0] = [str(WEB), str(TESTS)]
import fixture_study_coin_flip as coin
from tests.test_rsi_profile import use_release_profile
from tests.test_rsi_recipe import wait_for_supervisor
from test_workspace_scope import Request, actor
from dozo.core import research_components
from dozo.core.records import write_json
from dozo.robot_learning.evaluation import study_registry, study_runs
from dozo.robot_learning.rsi import driver, profile, records, store
import rsi_api
from rsi_api import ACTION_HEADER, BASE, REVISION_HEADER, serve_rsi
import study_api
from study_api import serve_studies
from workbench_http import WorkbenchHTTPServer
from workspace_scope import authorize

RELEASE = WEB.parent / "configs/robot_learning/studies.json"
LIVE = study_runs.ACTIVE | {study_runs.WAITING}
A = {"kind": "rule_table_v1", "rules": []}
B = {"kind": "rule_table_v1", "rules": [{"id": "b"}]}
C = {"kind": "rule_table_v1", "rules": [{"id": "c"}]}
HIDDEN = {"error": "Unknown research route."}


def body(**changes):
    """An example line small enough that one generation takes a few seconds."""
    value = {"plugin": "example", "title": "Tilted lift", "params": {"difficulty": "default"}, "credit": "outcome",
             "proposer": "single_rule", "gate": "paired_fixed",
             "gate_params": {"gain_margin": 0.05, "healthy_loss_tolerance": 0.1}, "approval": "auto",
             "generations": 2, "seed": 4, "ledger_cases": 8, "promotion_cases": 8, "library_cases": 16,
             "shortlist_cases": 4, "shortlist": 4}
    value.update(changes)
    return value


def registry():
    """coin-flip with an RSI revision parameter, and the managed study RSI starts."""
    document = coin.registry()
    document["studies"][0]["parameters"].append(
        {"name": "supervisor", "type": "rsi_revision", "default": "", "doc": "The revision to evaluate."})
    release = json.loads(RELEASE.read_text())
    document["studies"].append(next(row for row in release["studies"] if row["id"] == "rsi-generation"))
    return document


class Fixture(unittest.TestCase):
    def setUp(self):
        use_release_profile(self)
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        source = self.root / "studies.json"
        source.write_text(json.dumps(registry()))
        for started in (
            patch.object(study_registry, "SOURCE", source),
            patch.dict(os.environ, {"PYTHONPATH": str(TESTS), study_runs.INTERPRETER_ENV: sys.executable}),
        ):
            started.start()
            self.addCleanup(started.stop)
        self.enable()
        self.alice = actor()
        self.viewer = actor("v", "alpha", "viewer")
        self.bob = actor("bob", "beta")
        self.addCleanup(self.settle_runs)

    # ---- helpers ----------------------------------------------------------------------------------

    def enable(self, on=True):
        receipt = self.root / research_components.RECEIPT
        receipt.parent.mkdir(parents=True, exist_ok=True)
        write_json(receipt, {"schema_version": 1, "enabled": ["rsi"] if on else []})

    def request(self, principal, url, payload=None, *, method=None, revision=True, trusted=True, wake=None):
        command = method or ("GET" if payload is None else "POST")
        request = Request(self.root, url, command, b"" if payload is None else payload)
        if revision:
            request.headers[REVISION_HEADER] = profile.revision() if revision is True else revision
        request.headers["Cookie"] = "dozo_session=fixture"
        request.server.accounts.principal = lambda token: principal if token == "fixture" else None
        request.operator_request = lambda action: trusted and action == ACTION_HEADER
        if wake is not None:
            request.server.rsi_driver_wake = wake
        path = urlsplit(url).path
        if authorize(request, path, principal, principal["workspace"]):
            serve_rsi(request, path, writing=command == "POST")
        return request

    def studies(self, principal, url, payload=None):
        request = Request(self.root, url, "GET" if payload is None else "POST",
                          b"" if payload is None or payload == {} and url.endswith("/cancel") else payload)
        request.headers[study_api.REVISION_HEADER] = study_registry.catalog(self.root, principal["workspace"])[2]
        request.operator_request = lambda action: action == "study"
        path = urlsplit(url).path
        if authorize(request, path, principal, principal["workspace"]):
            serve_studies(request, path, writing=payload is not None)
        return request

    def create(self, principal=None, **changes):
        made = self.request(principal or self.alice, BASE + "/lines", body(**changes))
        self.assertEqual(made.status, 202, made.body)
        return made.body

    def read(self, line_id, workspace="alpha"):
        return store.read(self.root, workspace, line_id)

    def set(self, line_id, workspace="alpha", **fields):
        return store.update(self.root, workspace, line_id, None, lambda line: {**line, **fields})

    def act(self, principal, line_id, action, wake=None, **extra):
        payload = {"base_revision": self.read(line_id)["n"], **extra}
        return self.request(principal, f"{BASE}/lines/{line_id}/{action}", payload, wake=wake)

    def seed(self, line_id, workspace="alpha"):
        """An initial revision, a promotion on it, and a revision a superseded run left behind."""
        initial = store.add_revision(self.root, workspace, line_id, A, parent=None, generation=0, kind="initial",
                                     decision=None)
        promoted = store.add_revision(self.root, workspace, line_id, B, parent=initial["id"], generation=1,
                                      kind="promote", decision="promote")
        orphan = store.add_revision(self.root, workspace, line_id, C, parent=initial["id"], generation=1,
                                    kind="promote", decision="promote")
        self.set(line_id, workspace, state="paused", generation=2, current=promoted["id"],
                 current_sha256=promoted["sha256"])
        return initial, promoted, orphan

    def pend(self, line_id, g, kind="promote", artifact=C):
        """Generation ``g`` proposed ``artifact`` and waits for an editor, as the driver leaves it."""
        store.write_generation_file(self.root, "alpha", line_id, g, "candidate.json" if kind == "promote"
                                    else "rollback.json", artifact)
        return self.set(line_id, state="awaiting_approval", generation=g + 1,
                        pending={"generation": g, "kind": kind, "sha256": records.digest(artifact)})

    def settle_runs(self):
        """Cancel what is still live and wait for it, so the temporary root is removed after the runs end."""
        for job in study_runs.runs(self.root, None):
            if job["state"] in LIVE:
                study_runs.cancel(self.root, job["workspace"], job["id"])
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            if not any(job["state"] in LIVE for job in study_runs.runs(self.root, None)):
                break
            time.sleep(0.05)
        else:
            self.fail("The fixture still has live study runs.")
        for job in study_runs.runs(self.root, None):
            wait_for_supervisor(self.root, job["id"], deadline)

    def until(self, check, limit=120, message="The condition did not hold in time."):
        deadline = time.monotonic() + limit
        while time.monotonic() < deadline:
            value = check()
            if value:
                return value
            time.sleep(0.05)
        self.fail(message)

    def finished(self, run_id, workspace="alpha"):
        return self.until(lambda: (lambda job: job if job["state"] in study_runs.ENDED else None)(
            study_runs.get(self.root, workspace, run_id)[1]), message=f"Run {run_id} did not end.")


class RsiApiTests(Fixture):
    def test_the_catalog_states_plugins_defaults_limits_the_revision_and_the_callers_capability(self):
        document = profile.load()
        mine = self.request(self.alice, BASE + "/catalog")
        self.assertEqual(mine.status, 200, mine.body)
        self.assertEqual(mine.body, {"revision": profile.revision(), "workspace": "alpha", "can_edit": True,
                                     "plugins": document["plugins"], "gate_defaults": document["gate_defaults"],
                                     "line_defaults": document["line_defaults"], "limits": document["limits"]})
        example = mine.body["plugins"][0]
        for field in ("parameters", "credit", "proposers", "gates"):
            self.assertIn(field, example)
        self.assertFalse(self.request(self.viewer, BASE + "/catalog").body["can_edit"])
        self.assertEqual(self.request(self.bob, BASE + "/catalog").body["workspace"], "beta")
        self.assertEqual(self.request(actor("x", "", "editor"), BASE + "/catalog").status, 403)
        for url in (BASE + "/unknown", BASE + "/lines/rsi-line-nope", BASE + "/catalog/x"):
            self.assertEqual(self.request(self.alice, url).status, 404, url)

    def test_with_the_component_off_every_route_is_unknown(self):
        line = self.create()
        self.enable(False)
        base = f"{BASE}/lines/{line['id']}"
        for url in (BASE + "/catalog", BASE + "/lines", base, base + "/revisions/rsi-rev-" + "0" * 32 + ".json"):
            for principal in (self.alice, self.viewer):
                found = self.request(principal, url)
                self.assertEqual((found.status, found.body), (404, HIDDEN), url)
        for url, payload in ((BASE + "/lines", body()), (base + "/pause", {"base_revision": 1})):
            refused = self.request(self.alice, url, payload)
            self.assertEqual((refused.status, refused.body), (404, HIDDEN), url)
        self.assertEqual([row["id"] for row in store.lines(self.root, "alpha")], [line["id"]])
        self.assertEqual(self.read(line["id"])["state"], "running")
        self.enable()
        self.assertEqual(self.request(self.viewer, base).status, 200)

    def test_writes_need_an_editor_a_same_origin_request_and_the_current_catalog_revision(self):
        url = BASE + "/lines"
        wake = threading.Event()
        self.assertEqual(self.request(self.viewer, url, body(), wake=wake).status, 403)
        self.assertEqual(self.request(self.alice, url, body(), trusted=False, wake=wake).status, 403)
        self.assertEqual(self.request(self.alice, url, body(), revision=False, wake=wake).status, 428)
        self.assertEqual(self.request(self.alice, url, body(), revision="0" * 64, wake=wake).status, 409)
        for wrong in (body(generations=0), body(plugin="missing"), body(approval="later"), {"title": "x"}):
            self.assertEqual(self.request(self.alice, url, wrong, wake=wake).status, 400, wrong)
        self.assertEqual(self.request(self.alice, url, b"not json", wake=wake).status, 400)
        self.assertEqual(self.request(self.alice, BASE + "/catalog", {}, wake=wake).status, 404)
        self.assertEqual(store.lines(self.root, "alpha"), [])
        self.assertFalse(wake.is_set())
        made = self.request(self.alice, url, body(), wake=wake)
        self.assertEqual(made.status, 202, made.body)
        self.assertTrue(wake.is_set())  # the driver admits the first generation without waiting 2 s
        row = made.body
        self.assertEqual((row["state"], row["generation"], row["generations"], row["approval"], row["current"],
                          row["pending"], row["active_run"], row["n"], row["created_by"], row["revisions"],
                          row["integrity_error"]), ("running", 0, 2, "auto", None, None, None, 1, "alice", [], None))

    def test_a_repeated_request_id_returns_the_same_line_and_a_full_workspace_is_a_conflict(self):
        first = self.create(request_id="request-0123456789abcdef")
        again = self.create(request_id="request-0123456789abcdef")
        self.assertEqual(again["id"], first["id"])
        reused = self.request(self.alice, BASE + "/lines", body(request_id="request-0123456789abcdef", seed=5))
        self.assertEqual(reused.status, 409)
        self.assertIn("request ID", reused.body["error"])
        self.assertEqual(len(store.lines(self.root, "alpha")), 1)
        limit = profile.load()["limits"]["max_lines_per_workspace"]
        for _ in range(limit - 1):
            store.create(self.root, "alpha", "alice", body())
        full = self.request(self.alice, BASE + "/lines", body())
        self.assertEqual(full.status, 409)
        self.assertIn(f"{limit} lines", full.body["error"])
        self.assertEqual(self.act(self.alice, first["id"], "cancel").status, 200)
        self.create()  # an ended line does not count

    def test_the_line_list_and_detail_belong_to_the_workspace(self):
        first = self.create(title="First")
        theirs = self.create(self.bob, title="Theirs")
        second = self.create(title="Second")
        for principal in (self.alice, self.viewer):
            listed = self.request(principal, BASE + "/lines")
            self.assertEqual(listed.status, 200)
            self.assertEqual([row["id"] for row in listed.body["lines"]], [second["id"], first["id"]])
        self.assertEqual([row["id"] for row in self.request(self.bob, BASE + "/lines").body["lines"]], [theirs["id"]])
        for principal in (self.alice, self.viewer):
            detail = self.request(principal, f"{BASE}/lines/{first['id']}")
            self.assertEqual(detail.status, 200, detail.body)
            self.assertEqual(detail.body["line"], self.read(first["id"]))
            self.assertEqual((detail.body["revisions"], detail.body["generations"], detail.body["active_run"],
                              detail.body["pending"], detail.body["credit"], detail.body["gains"],
                              detail.body["calibration"]),
                             ([], [], None, None, None, [], {"generations": [], "residuals": []}))
        for url in (f"{BASE}/lines/{first['id']}", f"{BASE}/lines/rsi-line-{'0' * 32}"):
            self.assertEqual(self.request(self.bob, url).status, 404, url)
        self.assertEqual(self.request(self.alice, f"{BASE}/lines/{theirs['id']}").status, 404)
        self.assertEqual(self.request(self.bob, f"{BASE}/lines/{theirs['id']}").status, 200)

    def test_one_unreadable_record_flags_its_row_and_the_rest_of_the_list_stays_readable(self):
        healthy = self.create(title="Healthy")
        ended = self.create(title="Ended")
        broken = self.create(title="Broken")
        theirs = self.create(self.bob, title="Theirs")
        kept, _, _ = self.seed(healthy["id"])
        damaged, _, _ = self.seed(ended["id"])
        self.assertEqual(self.act(self.alice, ended["id"], "cancel").status, 200)
        path = self.root / store.STORE / "alpha" / ended["id"] / "revisions" / (damaged["id"] + ".json")
        path.chmod(0o644)
        path.write_bytes(b"{not json")
        (self.root / store.STORE / "alpha" / broken["id"] / "line.json").write_bytes(b"{")
        for principal in (self.alice, self.viewer):
            listed = self.request(principal, BASE + "/lines")
            self.assertEqual(listed.status, 200, listed.body)
            rows = listed.body["lines"]
            self.assertEqual([row["id"] for row in rows], [ended["id"], healthy["id"], broken["id"]])
            good, flagged, unreadable = rows[1], rows[0], rows[2]
            self.assertIsNone(good["integrity_error"])
            self.assertEqual(len(good["revisions"]), 3)
            self.assertEqual((flagged["state"], flagged["title"], flagged["revisions"]), ("cancelled", "Ended", []))
            self.assertIn(damaged["id"], flagged["integrity_error"])
            self.assertEqual((unreadable["state"], unreadable["revisions"]), (None, []))
            self.assertIn(broken["id"], unreadable["integrity_error"])
            self.assertEqual(set(unreadable), set(good))
        self.assertEqual([row["id"] for row in self.request(self.bob, BASE + "/lines").body["lines"]], [theirs["id"]])
        for line in (ended, broken):
            self.assertEqual(self.request(self.viewer, f"{BASE}/lines/{line['id']}").status, 409)
        self.assertEqual(self.request(self.viewer, f"{BASE}/lines/{healthy['id']}").status, 200)
        self.assertEqual(self.request(self.viewer, f"{BASE}/lines/{healthy['id']}/revisions/{kept['id']}.json").status, 200)

    def test_file_read_errors_are_local_to_one_row_but_workspace_errors_still_fail_the_list(self):
        good = self.create()
        broken = self.create()
        partial = self.create(title="Partial")
        damaged, _, _ = self.seed(partial["id"])
        base = self.root / store.STORE / "alpha"
        for path in (base / broken["id"] / "line.json",
                     base / partial["id"] / "revisions" / (damaged["id"] + ".json")):
            path.unlink()
            path.mkdir()  # IsADirectoryError even when running as a privileged user
        listed = self.request(self.viewer, BASE + "/lines")
        self.assertEqual(listed.status, 200, listed.body)
        rows = {row["id"]: row for row in listed.body["lines"]}
        self.assertEqual(rows[good["id"]], good)
        self.assertIsNone(rows[broken["id"]]["state"])
        self.assertEqual(rows[partial["id"]]["title"], "Partial")
        for line in (broken, partial):
            row = rows[line["id"]]
            self.assertEqual(row["revisions"], [])
            self.assertIn(line["id"], row["integrity_error"])
            self.assertNotIn(str(base), row["integrity_error"])
        for error, status in ((PermissionError(), 403), (OSError(), 503)):
            with patch.object(store, "line_ids", side_effect=error):
                self.assertEqual(self.request(self.viewer, BASE + "/lines").status, status)

    def test_each_completed_generation_states_the_verdict_that_settled_it(self):
        line_id = self.create(approval="editor")["id"]

        def generation(g, outcome, previous=None, decision=True):
            files = [("run.json", {"run": f"study-run-{g:032x}"})]
            if decision:
                files.append(("decision.json", {"generation": g, "outcome": outcome, "approval": "editor",
                                                "previous": previous, "proposal": None, "gate": None, "credit": {},
                                                "calibration": None}))
            for name, value in files:
                store.write_generation_file(self.root, "alpha", line_id, g, name, value)

        def verdicts():
            detail = self.request(self.viewer, f"{BASE}/lines/{line_id}").body
            self.assertTrue(all("applied" not in row for row in detail["generations"]))
            return [(row["generation"], row["completed"], row["verdict"]) for row in detail["generations"]]

        generation(0, "promote")
        self.pend(line_id, 0)
        self.assertEqual(verdicts(), [(0, True, None)])  # awaiting the editor
        self.assertEqual(self.act(self.alice, line_id, "approve").status, 200)
        self.assertEqual(verdicts(), [(0, True, "approve")])
        generation(1, "reject", {"generation": 0, "outcome": "promote", "verdict": "approve"})
        self.set(line_id, generation=2, next_verdict=None)  # the driver applied generation 1
        self.assertEqual(verdicts(), [(0, True, "approve"), (1, True, "auto")])
        generation(2, "promote", {"generation": 1, "outcome": "reject", "verdict": "auto"})
        self.pend(line_id, 2)
        self.assertEqual(verdicts()[2], (2, True, None))
        self.assertEqual(self.act(self.alice, line_id, "decline").status, 200)
        generation(3, None, decision=False)  # a run whose records were cut short: not completed
        self.assertEqual(verdicts(), [(0, True, "approve"), (1, True, "auto"), (2, True, "decline"), (3, False, None)])
        self.assertEqual(self.act(self.alice, line_id, "pause").status, 200)
        current = self.read(line_id)["current"]
        self.assertEqual(self.act(self.alice, line_id, "rollback", revision=current).status, 200)
        self.assertEqual(verdicts()[2], (2, True, "manual"))  # the editor's rollback supersedes the decline
        # The line page reads its head and its generations as two parts, which together are the whole line.
        url = f"{BASE}/lines/{line_id}"
        for principal in (self.alice, self.viewer):
            whole = self.request(principal, url).body
            head = self.request(principal, url + "?part=line")
            rows = self.request(principal, url + "?part=generations")
            self.assertEqual((head.status, rows.status), (200, 200))
            self.assertEqual(set(head.body), {"line", "revisions", "active_run", "pending"})
            self.assertEqual({**head.body, **{k: v for k, v in rows.body.items() if k not in ("line_id", "n")}}, whole)
            self.assertEqual((rows.body["line_id"], rows.body["n"]), (line_id, whole["line"]["n"]))
        for part in ("line", "generations"):
            self.assertEqual(self.request(self.bob, f"{url}?part={part}").status, 404)
        self.assertEqual(self.request(self.alice, url + "?part=history").status, 400)

    def test_each_row_states_the_newest_generation_decision_from_the_history(self):
        line = self.create(approval="editor")
        line_id = line["id"]
        self.assertIsNone(line["last_decision"])  # nothing has been decided yet

        def history(*entries):
            """Append the driver's records of admitted runs and applied generation results."""
            added = [{"state": "running", "actor": driver.ACTOR, "at": store._now(), **entry} for entry in entries]
            self.set(line_id, history=self.read(line_id)["history"] + added)

        def listed():
            return next(row for row in self.request(self.viewer, BASE + "/lines").body["lines"] if row["id"] == line_id)

        self.assertIsNone(listed()["last_decision"])
        history({"action": "admit", "generation": 0, "run": f"study-run-{0:032x}", "attempt": 0},
                {"action": "generation", "generation": 0, "run": f"study-run-{0:032x}", "outcome": "promote"})
        self.assertEqual(listed()["last_decision"], {"generation": 0, "outcome": "promote"})
        # A rejection writes no revision, so the current revision still names the promotion; the row does not.
        history({"action": "admit", "generation": 1, "run": f"study-run-{1:032x}", "attempt": 0},
                {"action": "generation", "generation": 1, "run": f"study-run-{1:032x}", "outcome": "reject"},
                {"action": "admit", "generation": 2, "run": f"study-run-{2:032x}", "attempt": 0})
        self.assertEqual(listed()["last_decision"], {"generation": 1, "outcome": "reject"})
        paused = self.act(self.alice, line_id, "pause")  # an editor's action is not a decision
        self.assertEqual(paused.status, 200, paused.body)
        self.assertEqual(paused.body["last_decision"], {"generation": 1, "outcome": "reject"})
        self.assertEqual(listed()["last_decision"], {"generation": 1, "outcome": "reject"})

    def test_studies_refuses_to_cancel_or_annotate_only_the_runs_rsi_owns(self):
        for kind, expected in (("other", 200), ("rsi", 400)):
            identity = "study-run-" + uuid.uuid4().hex
            folder = study_runs.directory(self.root) / identity
            folder.mkdir(parents=True)
            write_json(folder / "job.json", {
                "id": identity, "study_id": "coin-flip", "phase": "pilot", "workspace": "alpha", "state": "completed",
                "reason": "completed", "message": None, "created_at": time.time(), "params": {},
                "owner": {"kind": kind, "line": "rsi-line-" + "0" * 32, "cap": 1}, "artifact_sha256": {}})
            url = "/api/studies/runs/" + identity
            self.assertEqual(self.studies(self.alice, url + "/cancel", {}).status, expected, kind)
            self.assertEqual(self.studies(self.alice, url + "/notes", {"note": "x", "tags": []}).status, expected, kind)

    def test_access_is_checked_again_after_reading_a_request_or_revision(self):
        line = self.create()
        line_id = line["id"]
        with patch.object(rsi_api, "ownership_write", side_effect=PermissionError("Role changed")):
            self.assertEqual(self.act(self.alice, line_id, "pause").status, 403)
        self.assertEqual(store.read(self.root, "alpha", line_id)["n"], line["n"])
        initial, _, _ = self.seed(line_id)
        url = f"{BASE}/lines/{line_id}/revisions/{initial['id']}.json"
        for principal in (None, self.alice, actor("v", "beta"), {**self.viewer, "workspaces": []}):
            with self.subTest(current=principal), patch("access_gateway.principal", return_value=principal):
                response = self.request(self.viewer, url)
                self.assertEqual((response.status, response.wfile.getvalue()), (403, b""))
                self.assertNotIn("Content-Disposition", response.response_headers)

    def test_revisions_download_verified_and_only_inside_their_workspace(self):
        line = self.create()
        other = self.create(title="Other")
        initial, promoted, orphan = self.seed(line["id"])
        elsewhere = store.add_revision(self.root, "alpha", other["id"], A, parent=None, generation=0, kind="initial",
                                       decision=None)
        rows = {row["id"]: row for row in self.request(self.viewer, BASE + "/lines").body["lines"]}[line["id"]]["revisions"]
        self.assertEqual(rows, [{"id": r["id"], "kind": r["kind"], "generation": r["generation"], "sha256": r["sha256"],
                                 "superseded": r is orphan} for r in (initial, promoted, orphan)])
        base = f"{BASE}/lines/{line['id']}/revisions/"
        for principal in (self.alice, self.viewer):
            for record, artifact in ((initial, A), (promoted, B), (orphan, C)):
                download = self.request(principal, base + record["id"] + ".json")
                self.assertEqual(download.status, 200)
                content = download.wfile.getvalue()
                self.assertEqual(content, records.canonical(artifact))
                self.assertEqual(hashlib.sha256(content).hexdigest(), record["sha256"])
                self.assertEqual(download.response_headers["Content-Type"], "application/json")
                self.assertIn(record["id"] + ".json", download.response_headers["Content-Disposition"])
        head = self.request(self.viewer, base + initial["id"] + ".json", method="HEAD")
        self.assertEqual((head.status, head.wfile.getvalue()), (200, b""))
        self.assertEqual(head.response_headers["Content-Length"], str(len(records.canonical(A))))
        for url in (base + initial["id"] + ".json", base + "rsi-rev-" + "0" * 32 + ".json",
                    base + elsewhere["id"] + ".json"):
            self.assertEqual(self.request(self.bob, url).status, 404, url)
        for url in (base + "rsi-rev-" + "0" * 32 + ".json", base + elsewhere["id"] + ".json", base + initial["id"],
                    base + "../" + initial["id"] + ".json"):
            self.assertEqual(self.request(self.alice, url).status, 404, url)
        path = self.root / store.STORE / "alpha" / line["id"] / "revisions" / (initial["id"] + ".json")
        path.chmod(0o644)
        path.write_bytes(records.canonical({**initial, "artifact": B}))
        tampered = self.request(self.viewer, base + initial["id"] + ".json")
        self.assertEqual((tampered.status, tampered.wfile.getvalue()), (409, b""))

    def test_damaged_candidate_allows_recovery_but_not_approval(self):
        line_id = self.create()["id"]
        self.seed(line_id)
        before = self.pend(line_id, 2)
        path = store.generation_dir(self.root, "alpha", line_id, 2) / "candidate.json"
        path.chmod(0o600)
        path.write_bytes(records.canonical(A))
        detail = self.request(self.alice, f"{BASE}/lines/{line_id}?part=line")
        self.assertEqual(detail.status, 200)
        self.assertIsNone(detail.body["pending"]["sha256"])
        self.assertTrue(detail.body["revisions"])
        self.assertEqual(self.act(self.alice, line_id, "approve").status, 409)
        self.assertEqual(self.read(line_id), before)
        self.assertEqual(self.act(self.alice, line_id, "decline").status, 200)
        self.assertEqual(self.read(line_id)["current"], before["current"])

    def test_every_action_is_an_editors_and_unknown_to_another_workspace(self):
        line = self.create()
        line_id = line["id"]
        initial, _, _ = self.seed(line_id)
        wake = threading.Event()
        steps = (
            ("pause", {}, lambda: self.set(line_id, state="running"), "paused"),
            ("resume", {}, None, "running"),
            ("approve", {}, lambda: self.pend(line_id, 2), "running"),
            ("decline", {}, lambda: self.pend(line_id, 3), "running"),
            ("retry", {}, lambda: self.set(line_id, state="failed", reason="exit_code"), "running"),
            ("rollback", {"revision": initial["id"]}, lambda: self.set(line_id, state="paused"), "paused"),
            ("cancel", {}, None, "cancelled"),
        )
        for action, extra, prepare, after in steps:
            with self.subTest(action=action):
                if prepare:
                    prepare()
                before = self.read(line_id)
                self.assertEqual(self.act(self.viewer, line_id, action, wake, **extra).status, 403)
                self.assertEqual(self.act(self.bob, line_id, action, wake, **extra).status, 404)
                self.assertEqual(self.read(line_id), before)
                self.assertFalse(wake.is_set())
                done = self.act(self.alice, line_id, action, wake, **extra)
                self.assertEqual(done.status, 200, done.body)
                self.assertEqual((done.body["id"], done.body["state"], done.body["n"]), (line_id, after, before["n"] + 1))
                self.assertEqual(self.read(line_id)["history"][-1]["actor"], "alice")
                self.assertTrue(wake.is_set())
                wake.clear()
        saved = self.read(line_id)
        self.assertEqual([entry.get("action") for entry in saved["history"][-7:]], [step[0] for step in steps])
        restored = [row for row in self.request(self.alice, f"{BASE}/lines/{line_id}").body["revisions"]
                    if row["kind"] == "rollback"]
        self.assertEqual([(row["restored"], row["superseded"]) for row in restored], [(initial["id"], False)])

    def test_actions_reject_a_catalog_change_while_reading_the_body(self):
        line_id = self.create()["id"]
        wake = threading.Event()
        read_body = rsi_api.read_body

        def change_catalog(handler, limit):
            write_json(profile.SOURCE.with_name("rsi.local.json"), {"schema_version": 1, "plugins": [replacement]})
            return read_body(handler, limit)

        for action in ("pause", "resume"):
            if action == "resume":
                self.set(line_id, state="paused", reason="code_changed")
            before = self.read(line_id)
            replacement = {**profile.plugin("example"), "title": f"Changed during {action}"}
            with patch.object(rsi_api, "read_body", change_catalog):
                refused = self.act(self.alice, line_id, action, wake)
            self.assertEqual(refused.status, 409, refused.body)
            self.assertIn("catalog", refused.body["error"])
            self.assertEqual(self.read(line_id), before)
            self.assertFalse(wake.is_set())
        self.assertEqual(self.act(self.alice, line_id, "resume", wake).status, 200)
        self.assertEqual(self.read(line_id)["plugin_digest"], records.digest(replacement))
        self.assertTrue(wake.is_set())

    def test_a_write_on_a_line_needs_its_current_base_revision(self):
        line = self.create()
        url = f"{BASE}/lines/{line['id']}/pause"
        self.assertEqual(self.request(self.alice, url, {"base_revision": 1}, revision=False).status, 428)
        self.assertEqual(self.request(self.alice, url, {"base_revision": 1}, revision="0" * 64).status, 409)
        missing = self.request(self.alice, url, {})
        self.assertEqual(missing.status, 428, missing.body)
        self.assertEqual(self.request(self.alice, url, {"base_revision": 0}).status, 409)
        for wrong in ({"base_revision": "1"}, {"base_revision": 1, "reason": "x"}, b"[]"):
            self.assertEqual(self.request(self.alice, url, wrong).status, 400, wrong)
        self.assertEqual(self.request(self.alice, url, b"").status, 400)
        self.assertEqual(self.act(self.alice, line["id"], "approve").status, 400)  # nothing pending while running
        self.assertEqual(self.request(self.alice, f"{BASE}/lines/{line['id']}/rollback", {"base_revision": 1}).status, 400)
        for path in ("/explode", ""):
            self.assertEqual(self.request(self.alice, f"{BASE}/lines/{line['id']}{path}", {"base_revision": 1}).status, 404)
        self.assertEqual(self.read(line["id"])["n"], 1)
        self.assertEqual(self.request(self.alice, url, {"base_revision": 1}).status, 200)
        self.assertEqual(self.request(self.alice, url.replace("pause", "resume"), {"base_revision": 1}).status, 409)

    def test_malformed_superseded_record_keeps_current_history_and_rollback_available(self):
        key = self.create()["id"]
        initial, promoted, orphan = self.seed(key)
        path = store._line_dir(self.root, "alpha", key) / "revisions" / (orphan["id"] + ".json")
        path.chmod(0o644)
        del orphan["at"]
        path.write_text(json.dumps(orphan))
        response = self.request(self.viewer, f"{BASE}/lines/{key}?part=line")
        self.assertEqual(response.status, 200)
        self.assertEqual([r["id"] for r in response.body["revisions"]], [initial["id"], promoted["id"]])
        self.assertEqual(self.act(self.alice, key, "rollback", revision=initial["id"]).status, 200)

    def test_generations_are_listed_by_folder_number_and_a_superseded_revision_is_not_restored(self):
        line = self.create()
        line_id = line["id"]
        initial, promoted, orphan = self.seed(line_id)
        run = "study-run-" + "a" * 32
        decision = {
            "schema": "dozo.rsi.decision.v1", "replay": records.REPLAY, "generation": 0, "outcome": "promote",
            "approval": "auto", "previous": None, "incumbent_sha256": initial["sha256"], "adjusted_sha256": None,
            "proposal": {"rule": "r1", "changed": [["r1", "b"]], "base_sha256": initial["sha256"],
                         "candidate_sha256": promoted["sha256"], "predicted_gain": 0.2, "standard_error": 0.05,
                         "interval": [0.1, 0.3], "proposer": "single_rule", "credit": "outcome"},
            "gate": {"gate": "paired_fixed", "decision": "promote", "assigned": 10, "incumbent": 4, "candidate": 7,
                     "healthy_flipped": 0.0, "probability": None, "executions": 20, "provisional": False,
                     "stopped_early": False, "cases": 8},
            "rollback": {"checked": False, "fired": False, "probability": None, "parent_sha256": None},
            "credit": {"r2": 0.5, "r1": 2.0, "r3": 0.5},
            "cases": {"keys": 8, "handled": 6, "succeeded": 3, "failed": 2, "abstained": 1, "executions": 20},
            "calibration": {"cases": 5, "predicted": 0.6, "observed": 0.5}, "executions": 40, "provisional": False}
        for name, value in (("run.json", {"run": run}), ("decision.json", decision),
                            ("carried.json", {"replay": records.REPLAY, "residuals": [0.1, -0.2]})):
            store.write_generation_file(self.root, "alpha", line_id, 0, name, value)
        store.write_generation_file(self.root, "alpha", line_id, 1, "run.json", {"run": "study-run-" + "b" * 32})
        folder = store.generation_dir(self.root, "alpha", line_id, 1)
        folder.rename(folder.with_name("1.superseded-study-run-" + "b" * 32))
        detail = self.request(self.viewer, f"{BASE}/lines/{line_id}").body
        shown = {key: value for key, value in decision.items() if key not in ("schema", "replay", "credit")}
        self.assertEqual(detail["generations"], [{"generation": 0, "run": run, "run_state": None, "completed": True,
                                                  "verdict": "auto", "decision": shown, "approval": None}])
        self.assertEqual(detail["credit"], {"generation": 0, "rows": [{"rule": "r1", "score": 2.0}, {"rule": "r2", "score": 0.5},
                                                                     {"rule": "r3", "score": 0.5}]})
        [gain] = detail["gains"]
        self.assertAlmostEqual(gain.pop("measured_gain"), 0.3)
        self.assertEqual(gain, {"generation": 0, "rule": "r1", "predicted_gain": 0.2, "interval": [0.1, 0.3],
                                "outcome": "promote"})
        self.assertEqual(detail["calibration"], {"generations": [{"generation": 0, "cases": 5, "predicted": 0.6,
                                                                  "observed": 0.5}], "residuals": [0.1, -0.2]})
        self.assertEqual([(row["id"], row["superseded"]) for row in detail["revisions"]],
                         [(initial["id"], False), (promoted["id"], False), (orphan["id"], True)])
        refused = self.act(self.alice, line_id, "rollback", revision=orphan["id"])
        self.assertEqual((refused.status, refused.body), (400, {"error": "That revision is not on this line."}))
        self.assertEqual(self.read(line_id)["current"], promoted["id"])
        self.assertEqual(self.act(self.alice, line_id, "rollback", revision=initial["id"]).status, 200)
        pending = self.pend(line_id, 2)
        shown = self.request(self.viewer, f"{BASE}/lines/{line_id}").body["pending"]
        self.assertEqual(shown, {**pending["pending"], "sha256": records.digest(C)})

    def test_generation_runs_are_read_through_studies_and_cannot_be_cancelled_or_annotated_there(self):
        line = self.create(generations=1)
        [event] = driver.step(self.root)
        run_id = self.read(line["id"])["active_run"]
        self.assertEqual(event, f"{line['id']} g0 admitted {run_id}")
        detail = self.request(self.viewer, f"{BASE}/lines/{line['id']}").body
        self.assertEqual(detail["active_run"]["id"], run_id)
        self.assertIn(detail["active_run"]["state"], LIVE | study_runs.ENDED)
        url = BASE.replace("rsi", "studies") + "/runs/" + run_id
        for principal in (self.viewer, self.alice):
            read = self.studies(principal, url)
            self.assertEqual(read.status, 200)
            self.assertEqual(read.body["owner"]["line"], line["id"])
            self.assertIn(run_id, [row["id"] for row in self.studies(principal, "/api/studies/runs").body["runs"]])
        self.assertEqual(self.studies(self.bob, url).status, 404)
        self.assertEqual(self.studies(self.bob, "/api/studies/runs").body["runs"], [])
        self.assertEqual(self.studies(self.viewer, url + "/cancel", {}).status, 403)
        self.assertEqual(self.studies(self.bob, url + "/cancel", {}).status, 404)
        self.assertEqual(self.studies(self.bob, url + "/notes", {"note": "x", "tags": []}).status, 404)
        cancel = self.studies(self.alice, url + "/cancel", {})
        self.assertEqual((cancel.status, cancel.body), (400, {"error": "Cancel the RSI line instead."}))
        notes = self.studies(self.alice, url + "/notes", {"note": "x", "tags": []})
        self.assertEqual((notes.status, notes.body), (400, {"error": "This run is managed by RSI."}))
        launch = self.studies(self.alice, "/api/studies/runs", {"study_id": "rsi-generation", "phase": "generation",
                                                                "params": {}})
        self.assertEqual((launch.status, launch.body), (400, {"error": "This study is started by RSI."}))
        self.assertEqual(self.finished(run_id)["state"], "completed")
        self.assertIn(f"{line['id']} completed", driver.step(self.root))
        self.assertEqual(self.studies(self.alice, url + "/cancel", {}).status, 400)
        detail = self.request(self.viewer, f"{BASE}/lines/{line['id']}").body
        self.assertEqual((detail["line"]["state"], detail["active_run"]), ("completed", None))
        folder = store.generation_dir(self.root, "alpha", line["id"], 0)
        decision = json.loads((folder / "decision.json").read_bytes())
        [generation] = detail["generations"]
        self.assertEqual((generation["generation"], generation["run"], generation["run_state"], generation["completed"],
                          generation["verdict"]), (0, run_id, "completed", True, "auto"))
        self.assertEqual(generation["decision"]["outcome"], decision["outcome"])
        self.assertNotIn("credit", generation["decision"])
        ranked = sorted(decision["credit"].items(), key=lambda item: (-item[1], item[0]))
        self.assertEqual(detail["credit"], {"generation": 0, "rows": [{"rule": r, "score": s} for r, s in ranked]})
        carried = json.loads((folder / "carried.json").read_bytes())
        self.assertEqual(detail["calibration"]["residuals"], carried["residuals"])
        self.assertEqual(len(detail["gains"]), 1 if decision["proposal"] else 0)
        kinds = [row["kind"] for row in detail["revisions"]]
        self.assertEqual(kinds[0], "initial")
        self.assertFalse(any(row["superseded"] for row in detail["revisions"]))
        download = self.request(self.viewer, f"{BASE}/lines/{line['id']}/revisions/{detail['line']['current']}.json")
        self.assertEqual(hashlib.sha256(download.wfile.getvalue()).hexdigest(), detail["line"]["current_sha256"])

    def test_a_revision_is_a_study_input_of_its_own_workspace_only(self):
        mine = self.create()
        theirs = self.create(self.bob)
        initial, _, _ = self.seed(mine["id"])
        foreign = store.add_revision(self.root, "beta", theirs["id"], A, parent=None, generation=0, kind="initial",
                                     decision=None)

        def launch(principal, revision):
            return self.studies(principal, "/api/studies/runs", {"study_id": "coin-flip", "phase": "pilot",
                                                                 "params": {"supervisor": revision, "flips": 3}})

        self.assertEqual(launch(self.viewer, initial["id"]).status, 403)
        for principal, revision in ((self.alice, foreign["id"]), (self.bob, initial["id"])):
            refused = launch(principal, revision)
            self.assertEqual((refused.status, refused.body), (400, {"error": "Choose a revision of this workspace."}))
        self.assertEqual(study_runs.runs(self.root, None), [])
        accepted = launch(self.alice, initial["id"])
        self.assertEqual(accepted.status, 202, accepted.body)
        self.assertEqual(accepted.body["rsi_inputs"], {"supervisor": {"revision": initial["id"], "sha256": initial["sha256"],
                                                                      "line": mine["id"]}})
        url = "/api/studies/runs/" + accepted.body["id"]
        self.assertEqual(self.studies(self.viewer, url).body["params"]["supervisor"], initial["id"])
        self.assertEqual(self.studies(self.bob, url).status, 404)
        self.assertEqual(self.finished(accepted.body["id"])["state"], "completed")


class RsiDriverThreadTests(Fixture):
    def server(self):
        return SimpleNamespace(launch_root=self.root, study_dispatch_wake=threading.Event())

    def test_start_driver_does_nothing_while_the_component_is_off(self):
        self.enable(False)
        driver.drain(self.root)
        server = self.server()
        rsi_api.start_driver(server)
        self.assertIsNone(getattr(server, "rsi_driver", None))
        self.assertTrue(driver.drained(self.root))
        rsi_api.stop_driver(server)

    def test_the_thread_admits_a_line_created_over_http_and_stops_cleanly(self):
        driver.drain(self.root)  # left by the release that installed this gateway
        server = self.server()
        rsi_api.start_driver(server)
        self.addCleanup(rsi_api.stop_driver, server)
        self.assertEqual(server.rsi_driver.name, "rsi-driver")
        self.assertFalse(driver.drained(self.root))
        rsi_api.start_driver(server)  # a listener rebind keeps the one thread
        self.assertEqual([t.name for t in threading.enumerate()].count("rsi-driver"), 1)
        line = self.request(self.alice, BASE + "/lines", body(generations=1), wake=server.rsi_driver_wake).body
        admitted = self.until(lambda: next((entry["run"] for entry in self.read(line["id"])["history"]
                                            if entry.get("action") == "admit"), None), 30, "The thread admitted nothing.")
        self.until(server.study_dispatch_wake.is_set, 10, "The admission did not wake the study dispatcher.")
        done = self.until(lambda: (lambda row: row if row["state"] != "running" else None)(self.read(line["id"])))
        self.assertEqual((done["state"], done["generation"]), ("completed", 1), done["history"][-1])
        self.assertEqual([entry.get("action") for entry in done["history"]], [None, "admit", "generation"])
        self.assertEqual(json.loads((store.generation_dir(self.root, "alpha", line["id"], 0) / "run.json").read_bytes()),
                         {"run": admitted})
        rsi_api.stop_driver(server)
        self.assertFalse(server.rsi_driver.is_alive())

    def test_the_thread_logs_a_failed_step_keeps_going_and_passes_the_studies_placer(self):
        calls, placer = [], Mock(name="placer")

        def step(root, place=None, *, placer=None):
            calls.append((root, place, placer))
            if len(calls) == 1:
                raise RuntimeError("the disk is full")
            return ["rsi-line-x g0 admitted study-run-y"] if len(calls) == 2 else []

        server = self.server()
        with patch.object(driver, "step", step), patch.object(study_api, "_placer", return_value=placer) as made, \
                self.assertLogs("rsi_api", "ERROR") as logged:
            rsi_api.start_driver(server)
            self.until(lambda: calls, 10)
            server.rsi_driver_wake.set()
            self.until(lambda: len(calls) >= 2 and server.study_dispatch_wake.is_set(), 10)
            self.assertTrue(server.rsi_driver.is_alive())
            rsi_api.stop_driver(server)
        self.assertFalse(server.rsi_driver.is_alive())
        made.assert_called_once_with(server)
        self.assertEqual(calls[0], (self.root, None, placer))
        self.assertIn("the disk is full", "\n".join(logged.output))


class RsiGatewayTests(Fixture):
    """The production handler and gateway: dispatch, the route family switch and the thread lifecycle."""

    def serve(self):
        from preview_server import Handler

        class QuietHandler(Handler):
            def log_message(self, *args):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), partial(QuietHandler, directory=str(self.root)))
        server.launch_root = self.root
        server.gateway_role = "research"
        server.allow_unauthenticated_fixture = True
        server.operators = {"127.0.0.1"}
        server.handle_error = Mock()
        self.addCleanup(server.server_close)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.shutdown)
        return server

    def call(self, server, method, path, payload=None, **headers):
        host, port = server.server_address
        if method == "POST":
            headers = {"Origin": f"http://{host}:{port}", "X-Workcell-Action": ACTION_HEADER,
                       REVISION_HEADER: profile.revision(), "Content-Type": "application/json", **headers}
        with closing(HTTPConnection(host, port, timeout=10)) as connection:
            connection.request(method, path, body=None if payload is None else json.dumps(payload).encode(),
                               headers=headers)
            with connection.getresponse() as response:
                return response.status, response.headers, response.read()

    def test_the_gateway_serves_rsi_only_while_the_component_is_on(self):
        server = self.serve()
        self.enable(False)
        for method, path, payload in (("GET", BASE + "/catalog", None), ("GET", BASE + "/lines", None),
                                      ("POST", BASE + "/lines", body())):
            status, _, content = self.call(server, method, path, payload)
            self.assertEqual((status, json.loads(content)), (404, HIDDEN), path)
            # The gateway refuses the family itself, before any session check or handler.
            with patch.object(rsi_api, "serve_rsi") as handler:
                self.assertEqual(self.call(server, method, path, payload)[0], 404)
            handler.assert_not_called()
        self.enable()
        status, _, content = self.call(server, "GET", BASE + "/catalog")
        self.assertEqual((status, json.loads(content)["can_edit"]), (200, True))
        status, _, content = self.call(server, "POST", BASE + "/lines", body())
        self.assertEqual(status, 202, content)
        line = json.loads(content)
        status, _, content = self.call(server, "POST", f"{BASE}/lines/{line['id']}/pause", {"base_revision": 1})
        self.assertEqual((status, json.loads(content)["state"]), (200, "paused"))
        status, _, _ = self.call(server, "POST", f"{BASE}/lines/{line['id']}/resume", {"base_revision": 2},
                                 **{"X-Workcell-Action": "study"})
        self.assertEqual(status, 403)
        status, _, content = self.call(server, "GET", f"{BASE}/lines/{line['id']}")
        self.assertEqual((status, json.loads(content)["line"]["state"]), (200, "paused"))
        record = store.add_revision(self.root, "local", line["id"], A, parent=None, generation=0, kind="initial",
                                    decision=None)
        url = f"{BASE}/lines/{line['id']}/revisions/{record['id']}.json"
        status, headers, content = self.call(server, "GET", url)
        self.assertEqual((status, content), (200, records.canonical(A)))
        status, headers, content = self.call(server, "HEAD", url)
        self.assertEqual((status, headers["Content-Length"], content), (200, str(len(records.canonical(A))), b""))

    def test_the_gateway_starts_the_driver_beside_the_dispatcher_and_stops_both(self):
        line = store.create(self.root, "lab", "editor", body(generations=1))
        driver.drain(self.root)  # the release that installed this gateway drained the previous one
        root, seen, stopped = self.root, {}, []

        class Listener(WorkbenchHTTPServer):
            def __init__(self, address, handler):
                super().__init__((address[0], 0), handler)

            def serve_forever(self):
                # No HTTP requests: the driver thread admits the line's first generation by itself.
                seen["undrained"] = not driver.drained(root)
                deadline = time.monotonic() + 60
                while time.monotonic() < deadline and not store.read(root, "lab", line["id"])["active_run"]:
                    time.sleep(0.05)
                seen["admitted"] = store.read(root, "lab", line["id"])["active_run"]
                seen["thread"] = self.rsi_driver.name

            def server_close(self):
                stopped.append((self.rsi_driver.is_alive(), self.study_dispatcher.is_alive()))
                super().server_close()

        with ExitStack() as scope:
            for target in ("hardware_library.start_package_maintenance", "dozo.model_arena.snapshot.ArenaSnapshot",
                           "dozo.training.checkpoints.warm_registry", "dozo.assistant.store.start_catalog_maintenance",
                           "simulation_telemetry.research_sampler", "telemetry_archive.TelemetryArchive",
                           "hardware_instances.InstanceCollector", "notification_api.ensure_watcher"):
                scope.enter_context(patch(target))
            scope.enter_context(patch("lab_tls.setup_listener", return_value="http"))
            scope.enter_context(patch("workbench_http.WorkbenchHTTPServer", Listener))
            scope.enter_context(patch.object(sys, "argv", ["preview_server.py", "--root", str(root), "--launch-root",
                                                           str(root), "--bind", "127.0.0.1", "--port", "1"]))
            scope.enter_context(redirect_stdout(io.StringIO()))  # the listener banner
            runpy.run_path(str(WEB / "preview_server.py"), run_name="__main__")
        self.assertEqual((seen["undrained"], seen["thread"]), (True, "rsi-driver"))
        self.assertRegex(seen["admitted"] or "", study_runs.RUN_ID.pattern)
        self.assertEqual(stopped, [(False, False)])


if __name__ == "__main__":
    unittest.main()
