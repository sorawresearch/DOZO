"""The RSI driver chains generation runs through Studies; the shell CLI and the release check drain it.

Generation runs are real Studies runs: the supervisor and the recipe run as subprocesses with the
interpreter from ``DOZO_STUDY_PYTHON``. Each expected result comes from the same generations run in this
process, so a driver that passes the wrong incumbent, carried state or verdict shows up as a different
decision. Rare outcomes the example plug-in does not reach in a few generations (rollbacks) use run
folders written here as Studies records them.
"""
import contextlib
from concurrent.futures import ThreadPoolExecutor
import hashlib
import io
import json
import os
import shlex
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
import uuid

from dozo.core import research_components
from dozo.core.records import write_json
from dozo.core.research_config import ConfigChanged
from dozo.data.integrity import IntegrityError
from dozo.robot_learning.evaluation import study_registry, study_runs
from dozo.robot_learning.rsi import cli, driver, lines, loop, plugins, profile, recipe, records, store
from tests.test_rsi_profile import EXAMPLE_ENTRY as ENTRY, use_release_profile
from tests.test_rsi_recipe import wait_for_supervisor

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
sys.path.insert(0, str(ROOT / "tests"))
import fixture_study_coin_flip as coin  # noqa: E402
import research_deploy as lifecycle  # noqa: E402

WS = "lab"
LIVE = study_runs.ACTIVE | {study_runs.WAITING}
FAILING_HANDLE = """from dozo.robot_learning.rsi.example import improver


def handle(self, artifact, key, streams):
    raise RuntimeError("handle failed on purpose")


improver.Environment.handle = handle
"""
SLOW_HANDLE = """import time

from dozo.robot_learning.rsi.example import improver


def handle(self, artifact, key, streams):
    time.sleep(60)  # stays live until the driver or the test cancels it


improver.Environment.handle = handle
"""
P = {"kind": "rule_table_v1", "rules": [{"id": "parent"}]}
C = {"kind": "rule_table_v1", "rules": [{"id": "candidate"}]}
D = {"kind": "rule_table_v1", "rules": [{"id": "next"}]}


def body(**changes):
    """An example line small enough to run three generations in a few seconds."""
    value = {"plugin": "example", "title": "Tilted lift", "params": {"difficulty": "default"}, "credit": "outcome",
             "proposer": "single_rule", "gate": "paired_fixed",
             "gate_params": {"gain_margin": 0.05, "healthy_loss_tolerance": 0.1}, "approval": "auto",
             "generations": 3, "seed": 4, "ledger_cases": 8, "promotion_cases": 8, "library_cases": 16,
             "shortlist_cases": 4, "shortlist": 4}
    value.update(changes)
    return value


def simulate(settings, generations, verdicts=None):
    """The line's generations run in this process: ``[(output, current artifact after the verdict)]``."""
    verdicts = verdicts or {}
    plugin = plugins.load(ENTRY)
    evaluator = plugins.load_evaluator(plugin)
    chosen = loop.Settings(**{name: settings[name] for name in recipe.SETTINGS})
    incumbent, carried, previous, rows = None, loop.Carried(), None, []
    for g in range(generations):
        out = loop.run_generation(plugin=plugin, evaluator=evaluator, settings=chosen, seed=settings["seed"],
                                  stream_key=settings["stream_key"], generation=g, incumbent=incumbent,
                                  carried=carried, previous=previous)
        decision = out.decision
        awaits = chosen.approval == "editor" and decision["outcome"] in ("promote", "rollback")
        verdict = verdicts[g] if awaits else "auto"
        current = out.adjusted or out.rolled_back_to or incumbent or out.initial
        if decision["outcome"] == "promote" and verdict in ("auto", "approve"):
            current = out.candidate
        elif decision["outcome"] == "rollback" and verdict == "approve":
            current = out.carried.pending["parent"]
        rows.append((out, current))
        incumbent, carried, previous = current, out.carried, loop.Previous(decision, verdict)
    return rows


def expected_kinds(rows, approval):
    """``(generation, kind)`` of every revision the driver writes for ``rows`` (approvals come from lines.act)."""
    kinds = []
    for g, (out, _) in enumerate(rows):
        if g == 0:
            kinds.append((g, "initial"))
        if approval == "auto" and out.rolled_back_to is not None:
            kinds.append((g, "rollback"))
        if out.adjusted is not None:
            kinds.append((g, "adjust"))
        if approval == "auto" and out.decision["outcome"] == "promote":
            kinds.append((g, "promote"))
    return kinds


class Crash(BaseException):
    """A process that dies in the middle of a step: no handler in the driver catches it."""


class DriverTests(unittest.TestCase):
    def setUp(self):
        use_release_profile(self)
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.enable()
        started = patch.dict(os.environ, {study_runs.INTERPRETER_ENV: sys.executable})
        started.start()
        self.addCleanup(started.stop)
        self.addCleanup(self.settle_runs)

    # ---- helpers ----------------------------------------------------------------------------------

    def enable(self, on=True):
        receipt = self.root / research_components.RECEIPT
        receipt.parent.mkdir(parents=True, exist_ok=True)
        write_json(receipt, {"schema_version": 1, "enabled": ["rsi"] if on else []})

    def create(self, **changes):
        return store.create(self.root, WS, "editor", body(**changes))

    def read(self, line):
        return store.read(self.root, WS, line["id"])

    def set(self, line, **fields):
        return store.update(self.root, WS, line["id"], None, lambda current: {**current, **fields})

    def act(self, line, action, **extra):
        current = self.read(line)
        return lines.act(self.root, WS, line["id"], "ed", action, {"base_revision": current["n"], **extra})

    def runs(self):
        return study_runs.runs(self.root, WS)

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
        # A supervisor writes the ended job.json, then its notification: wait until it lets go of the run.
        for job in study_runs.runs(self.root, None):
            wait_for_supervisor(self.root, job["id"], deadline)

    def wait_run(self, run_id):
        deadline = time.monotonic() + 120
        while time.monotonic() < deadline:
            _, job = study_runs.get(self.root, WS, run_id)
            if job["state"] in study_runs.ENDED:
                return job
            time.sleep(0.05)
        self.fail(f"Run {run_id} did not end.")

    def drive(self, line, until, limit=120):
        """Step and dispatch until ``until(line)`` holds, as the gateway thread would."""
        deadline = time.monotonic() + limit
        current = self.read(line)
        while time.monotonic() < deadline:
            driver.step(self.root)
            study_runs.dispatch(self.root)
            current = self.read(line)
            if until(current):
                return current
            time.sleep(0.05)
        self.fail(f"The line stopped at {current['state']} generation {current['generation']}: {current['history'][-1]}")

    def generation_file(self, line, g, name):
        return (store.generation_dir(self.root, WS, line["id"], g) / name).read_bytes()

    def revisions(self, line):
        folder = self.root / store.STORE / WS / line["id"] / "revisions"
        return {path.stem: json.loads(path.read_bytes()) for path in folder.glob("*.json")} if folder.is_dir() else {}

    def chain(self, line):
        """``(generation, kind)`` from the first revision to the current one, following parents."""
        revisions, rows, cursor = self.revisions(line), [], self.read(line)["current"]
        while cursor is not None:
            rows.append((revisions[cursor]["generation"], revisions[cursor]["kind"]))
            cursor = revisions[cursor]["parent"]
        return rows[::-1]

    def run_input(self, run_id):
        return (study_runs.run_folder(self.root, run_id) / "input.json").read_bytes()

    def history(self, line, action):
        return [row for row in self.read(line)["history"] if row.get("action") == action]

    def fake_run(self, line, files, state="completed", reason="completed"):
        """A finished generation run of ``line``, written as Studies records one, made the line's active run."""
        identity = "study-run-" + uuid.uuid4().hex
        folder = study_runs.directory(self.root) / identity
        folder.mkdir(parents=True)
        files = {**files, "report.json": b"{}"}
        for name, data in files.items():
            (folder / name).write_bytes(data)
        job = {"id": identity, "study_id": driver.STUDY, "phase": "generation", "workspace": WS, "state": state,
               "reason": reason, "message": None, "created_at": time.time(),
               "params": {"line": line["id"], "generation": line["generation"],
                          "input_sha256": hashlib.sha256(files["input.json"]).hexdigest()},
               "owner": {"kind": "rsi", "line": line["id"], "cap": 4},
               "artifact_sha256": {name: hashlib.sha256(data).hexdigest() for name, data in files.items()}
               if state == "completed" else None}
        write_json(folder / "job.json", job)
        self.set(line, active_run=identity)
        return folder

    def at_g1(self):
        """A drained auto line whose generation 0 is applied, and the ID of its initial revision."""
        driver.drain(self.root)
        line = self.create()
        driver.undrain(self.root)
        driver.step(self.root)
        driver.drain(self.root)
        line = self.drive(line, lambda current: current["generation"] == 1)
        initial = next(rid for rid, row in self.revisions(line).items() if row["kind"] == "initial")
        return line, initial

    @contextlib.contextmanager
    def hooked(self, source):
        """Runs started inside the block load ``source`` as sitecustomize."""
        hooks = self.root / ("hooks-" + uuid.uuid4().hex)
        hooks.mkdir()
        (hooks / "sitecustomize.py").write_text(source)
        with patch.dict(os.environ, {"PYTHONPATH": str(hooks)}):
            yield

    def live_runs(self, line):
        return [job["id"] for job in self.runs() if job["owner"]["line"] == line["id"] and job["state"] in LIVE]

    def at_generation(self, line, g, artifact, kind="initial"):
        """Put ``line`` at generation ``g`` with ``artifact`` current, as if earlier generations ran."""
        record = store.add_revision(self.root, WS, line["id"], artifact, parent=line["current"], generation=g - 1,
                                    kind=kind, decision=None)
        return self.set(line, generation=g, current=record["id"], current_sha256=record["sha256"])

    # ---- full lines -------------------------------------------------------------------------------

    def test_one_generation_line_never_finishes_on_a_provisional_promotion(self):
        from tests.test_rsi_loop import SEQUENTIAL
        line = self.create(generations=1, seed=7, stream_key=0, proposer="search", gate="paired_sequential",
                           gate_params=SEQUENTIAL, ledger_cases=24, promotion_cases=24, library_cases=48,
                           shortlist_cases=12, shortlist=8)
        self.drive(line, lambda current: current["state"] == "completed")
        decision = json.loads(self.generation_file(line, 0, "decision.json"))
        self.assertFalse(decision["gate"]["stopped_early"])
        self.assertFalse(decision["provisional"])

    def test_an_auto_line_of_three_generations_runs_to_completed(self):
        before = study_runs.code_revision(recipe.__name__)["revision"]
        line = self.create()
        rows = simulate(line["settings"], 3)
        kinds = expected_kinds(rows, "auto")
        self.assertIn((0, "adjust"), kinds)  # the example line exercises an adjustment and promotions
        self.assertIn((2, "promote"), kinds)
        done = self.drive(line, lambda current: current["state"] == "completed")
        self.assertEqual((done["generation"], done["active_run"], done["pending"], done["reason"]), (3, None, None, None))
        self.assertEqual(done["current_sha256"], records.digest(rows[-1][1]))
        self.assertEqual(self.chain(line), kinds)
        self.assertEqual(len(self.revisions(line)), len(kinds))
        jobs = self.runs()
        self.assertEqual(len(jobs), 3)
        self.assertTrue(all(job["state"] == "completed" and job["actor"] == driver.ACTOR for job in jobs))
        for g, (out, _) in enumerate(rows):
            self.assertEqual(self.generation_file(line, g, "decision.json"), records.canonical(out.decision))
            self.assertEqual(self.generation_file(line, g, "carried.json"), records.canonical(out.carried.to_json()))
            self.assertEqual(self.generation_file(line, g, "cases.jsonl"),
                             b"".join(records.canonical(case) + b"\n" for case in out.cases))
            admitted = [row for row in self.history(line, "admit") if row["generation"] == g]
            self.assertEqual(len(admitted), 1)
            self.assertEqual(self.generation_file(line, g, "input.json"), self.run_input(admitted[0]["run"]))
        self.assertEqual(len(self.history(line, "generation")), 3)
        # Completed: a further step admits nothing and the run count stays.
        self.assertEqual(driver.step(self.root), [])
        self.assertEqual(len(self.runs()), 3)
        # Nothing was written under dozo/ or configs/, so a running study would not see code_changed.
        self.assertEqual(study_runs.code_revision(recipe.__name__)["revision"], before)

    def test_editor_mode_waits_for_approval_and_completes_only_after_the_final_approve(self):
        line = self.create(approval="editor")
        rows = simulate(line["settings"], 3, {1: "approve", 2: "approve"})
        self.assertEqual([out.decision["outcome"] for out, _ in rows][1:], ["promote", "promote"])
        waiting = self.drive(line, lambda current: current["state"] == "awaiting_approval")
        self.assertEqual((waiting["pending"], waiting["generation"], waiting["active_run"]),
                         ({"generation": 1, "kind": "promote", "sha256": records.digest(rows[1][1])}, 2, None))
        self.assertEqual(self.chain(line), [(0, "initial"), (0, "adjust")])
        self.assertEqual(driver.step(self.root), [])  # nothing moves while an editor decides
        self.assertEqual(len(self.runs()), 2)
        self.act(line, "approve")
        waiting = self.drive(line, lambda current: current["state"] == "awaiting_approval" and current["generation"] == 3)
        self.assertEqual(waiting["pending"], {"generation": 2, "kind": "promote", "sha256": records.digest(rows[2][1])})
        decision = json.loads(self.generation_file(line, 2, "decision.json"))
        self.assertEqual(decision["previous"]["verdict"], "approve")
        self.assertEqual(self.generation_file(line, 2, "decision.json"), records.canonical(rows[2][0].decision))
        self.assertEqual(driver.step(self.root), [])  # the final promotion waits too
        self.act(line, "approve")
        self.assertEqual(self.read(line)["state"], "running")
        self.assertEqual(driver.step(self.root), [f"{line['id']} completed"])
        done = self.read(line)
        self.assertEqual(done["state"], "completed")
        self.assertEqual(done["current_sha256"], records.digest(rows[2][1]))
        self.assertEqual(len(self.runs()), 3)

    def test_editor_decline_becomes_an_adjust_revision_on_the_next_generation(self):
        line = self.create(approval="editor")
        rows = simulate(line["settings"], 3, {1: "decline"})
        self.assertIsNotNone(rows[2][0].adjusted)
        self.drive(line, lambda current: current["state"] == "awaiting_approval")
        self.act(line, "decline")
        done = self.drive(line, lambda current: current["state"] == "completed")
        self.assertEqual(self.chain(line), [(0, "initial"), (0, "adjust"), (2, "adjust")])
        decision = json.loads(self.generation_file(line, 2, "decision.json"))
        self.assertEqual(decision["previous"], {"generation": 1, "outcome": "promote", "verdict": "decline"})
        # Generation 2 rejects its own candidate and adjusts further, so its adjustment records that reject.
        self.assertEqual(decision["outcome"], "reject")
        self.assertNotEqual(decision["adjusted_sha256"], decision["incumbent_sha256"])
        adjusted = [row for row in self.revisions(line).values() if row["kind"] == "adjust" and row["generation"] == 2]
        self.assertEqual([row["decision"] for row in adjusted], ["reject"])
        self.assertEqual(self.generation_file(line, 2, "decision.json"), records.canonical(rows[2][0].decision))
        self.assertEqual(done["current_sha256"], records.digest(rows[2][1]))
        self.assertIsNone(done["next_verdict"])

    def test_replaced_generation_files_cannot_be_republished_as_new_inputs(self):
        line, _ = self.at_g1()
        folder = store.generation_dir(self.root, WS, line["id"], 0)
        driver.undrain(self.root)
        for name, changes in (("carried.json", {"residuals": [42.0]}),
                              ("decision.json", {"incumbent_sha256": "0" * 64})):
            with self.subTest(name=name):
                path = folder / name
                original = path.read_bytes()
                path.unlink()
                records.write_once(path, {**json.loads(original), **changes})
                with self.assertLogs(driver.__name__, "ERROR"):
                    self.assertEqual(driver.step(self.root), [f"{line['id']} g1 failed integrity"])
                self.assertEqual(len(self.runs()), 1)
                path.unlink()
                records.write_once(path, original)
                self.act(line, "retry")

    def test_pre_upgrade_inputs_use_the_original_run_pins(self):
        line, _ = self.at_g1()
        expected = driver._inputs(self.root, WS, line, ENTRY)
        line["history"][-1].pop("replay_sha256")
        older = self.set(line, history=line["history"])
        self.assertEqual(driver._inputs(self.root, WS, older, ENTRY), expected)
        path = store.generation_dir(self.root, WS, line["id"], 0) / "carried.json"
        changed = {**json.loads(path.read_bytes()), "residuals": [42.0]}
        path.unlink()
        records.write_once(path, changed)
        with self.assertRaises(IntegrityError):
            driver._inputs(self.root, WS, older, ENTRY)

    def test_only_manual_rollback_allows_a_missing_previous_decision(self):
        line, initial = self.at_g1()
        (store.generation_dir(self.root, WS, line["id"], 0) / "decision.json").unlink()
        with self.assertRaises(IntegrityError):
            driver._inputs(self.root, WS, line, ENTRY)
        self.act(line, "pause")
        rolled = self.act(line, "rollback", revision=initial)
        files = driver._inputs(self.root, WS, rolled, ENTRY)
        self.assertNotIn("previous-decision.json", files)
        self.assertEqual(json.loads(files["input.json"])["previous"], {"decision_sha256": None, "verdict": "manual"})

    def test_a_manual_rollback_runs_the_next_generation_with_verdict_manual(self):
        driver.drain(self.root)
        line = self.create()
        self.assertEqual(driver.step(self.root), [])
        driver.undrain(self.root)
        driver.step(self.root)
        driver.drain(self.root)  # apply generation 0 without admitting generation 1
        line = self.drive(line, lambda current: current["generation"] == 1)
        self.assertIsNone(line["active_run"])
        initial = next(rid for rid, row in self.revisions(line).items() if row["kind"] == "initial")
        self.act(line, "pause")
        self.act(line, "rollback", revision=initial)
        self.act(line, "resume")
        rolled = self.read(line)
        self.assertEqual(rolled["next_verdict"], "manual")
        driver.undrain(self.root)
        events = driver.step(self.root)
        admitted = self.read(line)["active_run"]
        self.assertEqual(events, [f"{line['id']} g1 admitted {admitted}"])
        document = json.loads(self.run_input(admitted))
        self.assertEqual(document["previous"]["verdict"], "manual")
        self.assertEqual(document["incumbent"], {"revision": rolled["current"], "sha256": rolled["current_sha256"]})
        driver.drain(self.root)
        self.drive(line, lambda current: current["generation"] == 2)
        decision = json.loads(self.generation_file(line, 1, "decision.json"))
        self.assertEqual(decision["previous"]["verdict"], "manual")
        self.assertEqual(decision["incumbent_sha256"], rolled["current_sha256"])

    # ---- admission and crashes --------------------------------------------------------------------

    def test_directory_sync_failure_recovers_the_published_job(self):
        line = self.create(generations=1)
        with patch.object(study_runs, "sync_directory", side_effect=OSError("sync failed")), \
                self.assertLogs(driver.__name__, "WARNING"):
            events = driver.step(self.root)
        [job] = self.runs()
        self.assertEqual(job["state"], "waiting")
        self.assertEqual(events, [f"{line['id']} g0 admitted {job['id']}"])
        self.assertEqual(self.read(line)["active_run"], job["id"])
        self.drive(line, lambda current: current["state"] == "completed")
        self.assertEqual([run["id"] for run in self.runs()], [job["id"]])

    def test_unpublished_storage_error_still_fails_the_line(self):
        line = self.create()
        with patch.object(study_runs, "_create", side_effect=OSError("write failed")), \
                self.assertLogs(driver.__name__, "ERROR"):
            self.assertEqual(driver.step(self.root), [f"{line['id']} g0 failed driver"])
        self.assertEqual(self.runs(), [])

    def test_storage_error_recording_admission_preserves_the_same_attempt(self):
        line = self.create()
        with patch.object(study_runs, "_start", side_effect=ConfigChanged("held")), \
                patch.object(store, "_replace_line", side_effect=OSError("write failed")), \
                self.assertLogs(driver.__name__, "ERROR"):
            self.assertEqual(driver.step(self.root), [])
        [job] = self.runs()
        self.assertEqual(self.read(line)["state"], "running")
        driver.drain(self.root)
        self.assertEqual(driver.step(self.root), [f"{line['id']} g0 admitted {job['id']}"])
        self.assertEqual(self.read(line)["active_run"], job["id"])
        self.assertEqual(len(self.runs()), 1)

    def test_a_crash_after_admission_finds_the_same_run_again(self):
        line = self.create()
        with patch.object(store, "update", side_effect=Crash), self.assertRaises(Crash):
            driver.step(self.root)
        self.assertIsNone(self.read(line)["active_run"])
        first = self.runs()
        self.assertEqual(len(first), 1)
        events = driver.step(self.root)
        self.assertEqual(events, [f"{line['id']} g0 admitted {first[0]['id']}"])
        self.assertEqual(self.read(line)["active_run"], first[0]["id"])
        self.assertEqual(driver.step(self.root), [])  # the run is active: nothing more is admitted
        self.assertEqual([job["id"] for job in self.runs()], [first[0]["id"]])
        self.assertEqual(len(self.history(line, "admit")), 1)

    def test_drain_recovers_published_run_without_opening_another_admission(self):
        line = self.create()
        with patch.object(study_runs, "_start", side_effect=ConfigChanged("held")), \
                patch.object(store, "update", side_effect=Crash), self.assertRaises(Crash):
            driver.step(self.root)
        [job] = self.runs()
        self.assertEqual(job["state"], "waiting")
        driver.drain(self.root)
        another = self.create(title="Another")
        with patch.object(study_runs, "code_revision", side_effect=AssertionError("not a new admission")):
            driver.step(self.root)
        self.assertEqual(self.read(line)["active_run"], job["id"])
        self.assertIsNone(self.read(another)["active_run"])
        self.act(line, "cancel")
        self.assertEqual([run["state"] for run in self.runs()], ["cancelled"])
        self.assertTrue(driver.drained(self.root))

    def test_execution_revision_change_during_admission_pauses_before_launch(self):
        line = self.create()
        with patch.object(study_runs, "code_revision", side_effect=[{"revision": "old"}, {"revision": "new"}]):
            driver.step(self.root)
        current = self.read(line)
        self.assertEqual((current["state"], current["reason"]), ("paused", "code_changed"))
        self.assertEqual(current["attempts"]["0"], 1)
        self.assertEqual(self.runs(), [])

    def test_cancel_after_publication_before_handoff_stops_only_that_line(self):
        with patch.object(study_runs, "_start", side_effect=ConfigChanged("held")):
            other = self.create(title="Other")
            driver.step(self.root)
            line = self.create()
            with patch.object(store, "update", side_effect=Crash), self.assertRaises(Crash):
                driver.step(self.root)
        [orphan] = self.live_runs(line)
        self.assertIsNone(self.read(line)["active_run"])
        # After reconciliation, cancellation must not scan every historical run under the account lock.
        with study_runs.cancellation(self.root, WS):
            list(study_runs._live_records(self.root, reconcile=True))
        with patch.object(study_runs, "run_records", side_effect=AssertionError("full scan")):
            self.act(line, "cancel")
        self.assertEqual(study_runs.get(self.root, WS, orphan)[1]["state"], "cancelled")
        self.assertEqual(self.live_runs(other), [self.read(other)["active_run"]])
        self.assertEqual(driver.step(self.root), [])

    def test_cancel_before_publication_prevents_a_delayed_launch(self):
        line = self.create()
        launch = study_runs.launch_managed

        def racing(*args, **kwargs):
            self.act(line, "cancel")
            return launch(*args, **kwargs)

        with patch.object(study_runs, "launch_managed", racing), \
                patch.object(study_runs, "_start", side_effect=ConfigChanged("held")):
            self.assertEqual(driver.step(self.root), [])
        self.assertEqual(self.read(line)["state"], "cancelled")
        self.assertEqual(self.runs(), [])

    def test_resume_with_new_plugin_prevents_publication_of_captured_inputs(self):
        line = self.create()
        entry = {**ENTRY, "title": "New plug-in"}
        launch = study_runs.launch_managed

        def racing(*args, **kwargs):
            write_json(profile.SOURCE.with_name("rsi.local.json"), {"schema_version": 1, "plugins": [entry]})
            self.assertEqual(driver.step(self.root), [f"{line['id']} g0 paused code_changed"])
            self.act(line, "resume")
            return launch(*args, **kwargs)

        with patch.object(study_runs, "_start", side_effect=ConfigChanged("held")):
            with patch.object(study_runs, "launch_managed", racing):
                self.assertEqual(driver.step(self.root), [])
            self.assertEqual(self.runs(), [])
            driver.step(self.root)
        [job] = self.runs()
        self.assertEqual(self.read(line)["active_run"], job["id"])
        self.assertEqual(json.loads(self.run_input(job["id"]))["plugin"], entry)

    def test_resume_with_new_plugin_rejects_late_handoff_and_recovery_of_old_attempt(self):
        line = self.create()
        entry = {**ENTRY, "title": "New plug-in"}
        with patch.object(study_runs, "_start", side_effect=ConfigChanged("held")):
            with patch.object(store, "update", side_effect=Crash), self.assertRaises(Crash):
                driver.step(self.root)
            [old] = self.runs()
            # A second driver checked for a published run before the first driver published it.
            write_json(profile.SOURCE.with_name("rsi.local.json"), {"schema_version": 1, "plugins": [entry]})
            driver._pause(self.root, WS, line)
            self.act(line, "resume")
            self.assertEqual(driver._record_admission(self.root, WS, line, old), [])
            driver.step(self.root)
        [new] = self.live_runs(line)
        self.assertNotEqual(new, old["id"])
        self.assertEqual(json.loads(self.run_input(new))["plugin"], entry)
        self.assertEqual(self.read(line)["active_run"], new)

    def test_ordinary_pause_during_handoff_keeps_the_published_run(self):
        line = self.create()
        launch = study_runs.launch_managed

        def racing(*args, **kwargs):
            job = launch(*args, **kwargs)
            self.act(line, "pause")
            return job

        with patch.object(study_runs, "launch_managed", racing), \
                patch.object(study_runs, "_start", side_effect=ConfigChanged("held")):
            driver.step(self.root)
        [run] = self.live_runs(line)
        paused = self.read(line)
        self.assertEqual((paused["state"], paused["active_run"]), ("paused", run))

    def test_a_crash_while_applying_a_result_repeats_to_one_generation_record(self):
        driver.drain(self.root)
        line = self.create()
        driver.undrain(self.root)
        driver.step(self.root)
        driver.drain(self.root)
        run_id = self.read(line)["active_run"]
        self.assertEqual(self.wait_run(run_id)["state"], "completed")
        real = store.write_generation_file

        def crash_after_decision(root, workspace, line_id, g, name, value):
            digest = real(root, workspace, line_id, g, name, value)
            if name == "decision.json":
                raise Crash()
            return digest

        with patch.object(store, "write_generation_file", crash_after_decision), self.assertRaises(Crash):
            driver.step(self.root)
        self.assertTrue((store.generation_dir(self.root, WS, line["id"], 0) / "decision.json").is_file())
        self.assertEqual(self.read(line)["generation"], 0)
        # Later: every file and revision is written, then the process dies before line.json is replaced.
        with patch.object(store, "_replace_line", side_effect=Crash), self.assertRaises(Crash):
            driver.step(self.root)
        self.assertEqual(self.read(line)["generation"], 0)
        written = set(self.revisions(line))
        self.assertTrue(written)
        events = driver.step(self.root)
        outcome = json.loads(self.generation_file(line, 0, "decision.json"))["outcome"]
        self.assertEqual(events, [f"{line['id']} g0 {outcome}"])
        done = self.read(line)
        self.assertEqual((done["generation"], done["active_run"]), (1, None))
        self.assertEqual(set(self.revisions(line)), written)
        self.assertEqual(len(self.history(line, "generation")), 1)
        self.assertEqual(driver.step(self.root), [])
        self.assertEqual(self.read(line)["generation"], 1)

    def test_a_write_that_fails_part_way_does_not_block_the_generation(self):
        line, initial = self.at_g1()
        driver.undrain(self.root)
        driver.step(self.root)
        driver.drain(self.root)
        failed_run = self.read(line)["active_run"]
        self.assertEqual(self.wait_run(failed_run)["state"], "completed")
        real = store.add_revision

        def disk_full(*args, **kwargs):
            real(*args, **kwargs)  # the record lands, then the disk fills
            raise OSError("disk full")

        with patch.object(store, "add_revision", disk_full), self.assertLogs(driver.__name__, "ERROR"):
            self.assertEqual(driver.step(self.root), [f"{line['id']} g1 failed driver"])
        folder = store.generation_dir(self.root, WS, line["id"], 1)
        self.assertEqual(json.loads((folder / "run.json").read_bytes()), {"run": failed_run})
        before = set(self.revisions(line))
        # The editor rolls back and retries: the next run has other inputs and finds the earlier records.
        self.act(line, "rollback", revision=initial)
        self.act(line, "retry")
        driver.undrain(self.root)
        driver.step(self.root)
        driver.drain(self.root)
        retried = self.read(line)["active_run"]
        done = self.drive(line, lambda current: current["state"] != "running" or current["generation"] == 2)
        self.assertEqual((done["state"], done["generation"], done["reason"]), ("running", 2, None))
        self.assertEqual(json.loads((folder / "run.json").read_bytes()), {"run": retried})
        self.assertEqual(self.generation_file(line, 1, "input.json"), self.run_input(retried))
        aside = folder.with_name(f"1.superseded-{failed_run}")
        self.assertEqual(json.loads((aside / "run.json").read_bytes()), {"run": failed_run})
        self.assertEqual((aside / "input.json").read_bytes(), self.run_input(failed_run))
        self.assertTrue(before <= set(self.revisions(line)))  # nothing removed
        self.assertEqual(json.loads(self.generation_file(line, 1, "decision.json"))["previous"]["verdict"], "manual")

    def test_a_rollback_while_admitting_records_no_stale_run(self):
        line, initial = self.at_g1()
        driver.undrain(self.root)
        real = study_runs.launch_managed

        def racing(*args, **kwargs):
            job = real(*args, **kwargs)
            self.act(line, "pause")
            self.act(line, "rollback", revision=initial)
            return job

        with self.hooked(SLOW_HANDLE), patch.object(study_runs, "launch_managed", racing):
            self.assertEqual(driver.step(self.root), [])
        [stale] = [job["id"] for job in self.runs() if job["params"]["generation"] == 1]
        paused = self.read(line)
        self.assertEqual((paused["state"], paused["active_run"], paused["next_verdict"]), ("paused", None, "manual"))
        self.assertEqual(self.wait_run(stale)["state"], "cancelled")
        self.act(line, "resume")
        events = driver.step(self.root)
        admitted = self.read(line)["active_run"]
        self.assertEqual(events, [f"{line['id']} g1 admitted {admitted}"])
        self.assertNotEqual(admitted, stale)
        self.assertEqual(json.loads(self.run_input(admitted))["previous"]["verdict"], "manual")
        done = self.drive(line, lambda current: current["state"] != "running" or current["generation"] == 2)
        self.assertEqual((done["state"], done["generation"]), ("running", 2))

    def test_a_crash_after_admission_then_a_rollback_leaves_one_live_run(self):
        line, initial = self.at_g1()
        driver.undrain(self.root)
        with self.hooked(SLOW_HANDLE), patch.object(store, "update", side_effect=Crash), self.assertRaises(Crash):
            driver.step(self.root)
        [orphan] = self.live_runs(line)
        self.act(line, "pause")
        self.act(line, "rollback", revision=initial)
        self.act(line, "resume")
        events = driver.step(self.root)
        admitted = self.read(line)["active_run"]
        self.assertEqual(events, [f"{line['id']} g1 admitted {admitted}"])
        self.assertNotEqual(admitted, orphan)
        self.assertEqual(self.wait_run(orphan)["state"], "cancelled")
        self.assertIn(self.live_runs(line), ([admitted], []))
        driver.drain(self.root)
        done = self.drive(line, lambda current: current["state"] != "running" or current["generation"] == 2)
        self.assertEqual((done["state"], done["generation"]), ("running", 2))
        self.assertEqual(json.loads(self.generation_file(line, 1, "run.json")), {"run": admitted})

    def test_the_cli_step_starts_only_rsi_runs(self):
        document = json.loads((ROOT / "configs/robot_learning/studies.json").read_text())
        document["studies"].append(coin.registry()["studies"][0])
        source = self.root / "studies.json"
        source.write_text(json.dumps(document))
        with patch.object(study_registry, "SOURCE", source):
            with patch.object(study_runs, "_start", side_effect=ConfigChanged("held")):
                other = study_runs.launch(self.root, WS, "alice", {"study_id": "coin-flip", "phase": "pilot",
                                                                   "params": {"flips": 3}, "queue": True})
            self.assertEqual((other["state"], other["message"]), ("waiting", "Waiting: held"))
            with contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(cli.main(["--root", str(self.root), "step"]), 0)
            _, held = study_runs.get(self.root, WS, other["id"])
            self.assertEqual((held["state"], held["message"]), ("waiting", "Waiting: held"))

    def test_a_failed_run_fails_the_line_and_retry_reruns_the_same_input(self):
        driver.drain(self.root)
        line = self.create()
        driver.undrain(self.root)
        hooks = self.root / "hooks"
        hooks.mkdir()
        (hooks / "sitecustomize.py").write_text(FAILING_HANDLE)  # Patches the example in the run's processes.
        with patch.dict(os.environ, {"PYTHONPATH": str(hooks)}):
            driver.step(self.root)
        failed_run = self.read(line)["active_run"]
        driver.drain(self.root)
        failed = self.drive(line, lambda current: current["state"] == "failed")
        self.assertEqual((failed["reason"], failed["active_run"], failed["generation"]), ("exit_code", None, 0))
        self.assertEqual(self.history(line, "run_ended")[-1]["run"], failed_run)
        self.assertEqual(driver.step(self.root), [])  # a failed line waits for an editor
        self.act(line, "retry")
        driver.undrain(self.root)
        driver.step(self.root)
        driver.drain(self.root)
        retried = self.read(line)["active_run"]
        self.assertNotEqual(retried, failed_run)
        self.assertEqual(self.run_input(retried), self.run_input(failed_run))
        done = self.drive(line, lambda current: current["generation"] == 1)
        self.assertEqual(done["state"], "running")
        self.assertEqual(self.generation_file(line, 0, "input.json"), self.run_input(retried))
        self.assertEqual(len(self.runs()), 2)

    def test_drain_during_input_preparation_prevents_admission(self):
        line = self.create()
        prepare = driver._inputs

        def racing(*args):
            files = prepare(*args)
            driver.drain(self.root)
            return files

        with patch.object(driver, "_inputs", racing):
            self.assertEqual(driver.step(self.root), [])
        self.assertEqual(self.runs(), [])
        self.assertEqual(self.read(line), line)

    def test_drain_waits_for_an_in_flight_studies_publication(self):
        self.create()
        started, release = threading.Event(), threading.Event()
        launch = study_runs.launch_managed

        def held(*args, **kwargs):
            started.set()
            if not release.wait(10):
                raise TimeoutError("Study publication was not released.")
            return launch(*args, **kwargs)

        with patch.object(study_runs, "launch_managed", held), \
                patch.object(study_runs, "_start", side_effect=ConfigChanged("held")), \
                ThreadPoolExecutor(max_workers=2) as pool:
            step = pool.submit(driver.step, self.root)
            self.assertTrue(started.wait(10))
            drain = pool.submit(driver.drain, self.root)
            try:
                with self.assertRaises(TimeoutError):
                    drain.result(timeout=0.1)
                self.assertFalse(driver.drained(self.root))
            finally:
                release.set()
            drain.result(timeout=10)
            self.assertTrue(driver.drained(self.root))
            self.assertEqual(len(self.runs()), 1)
            self.assertEqual(len(step.result(timeout=10)), 1)

    def test_the_drain_marker_blocks_admission_and_the_release_check_names_running_lines(self):
        driver.drain(self.root)
        self.assertTrue(driver.drained(self.root))
        line = self.create()
        with patch.object(lifecycle.shutil, "which", return_value=None):
            self.assertEqual(driver.step(self.root), [])
            self.assertEqual(self.runs(), [])
            self.assertEqual(lifecycle.pending(self.root), [])  # drained: the release can proceed
            driver.undrain(self.root)
            self.assertFalse(driver.drained(self.root))
            [message] = lifecycle.pending(self.root)
            runtime = self.root / "runtime"
            self.assertEqual(message, f"rsi: 1 line active; run PYTHONPATH={shlex.quote(str(runtime))} "
                                      f"{shlex.quote(str(runtime / '.venv/bin/python'))} -P "
                                      f"-m dozo.robot_learning.rsi.cli --root {shlex.quote(str(self.root))} drain")
            events = driver.step(self.root)
            self.assertEqual(len(events), 1)
            run_id = self.read(line)["active_run"]
            self.assertIn(run_id, lifecycle.pending(self.root))
            driver.drain(self.root)
            self.assertNotIn(message, lifecycle.pending(self.root))

    def test_a_changed_plugin_entry_or_code_revision_pauses_the_line(self):
        changed = self.create(title="Changed entry")
        moved = self.create(title="Moved code")
        self.set(changed, plugin_digest="0" * 64)
        self.set(moved, code_revision={"source": "checkout-runtime", "revision": "0" * 64, "dirty": False})
        events = driver.step(self.root)
        self.assertCountEqual(events, [f"{changed['id']} g0 paused code_changed", f"{moved['id']} g0 paused code_changed"])
        for line in (changed, moved):
            self.assertEqual((self.read(line)["state"], self.read(line)["reason"]), ("paused", "code_changed"))
        self.assertEqual(self.runs(), [])
        self.act(changed, "resume")  # an editor accepts the new code
        resumed = self.read(changed)
        self.assertEqual(resumed["plugin_digest"], records.digest(ENTRY))
        events = driver.step(self.root)
        self.assertEqual(events, [f"{changed['id']} g0 admitted {self.read(changed)['active_run']}"])
        self.assertEqual(self.read(changed)["code_revision"], study_runs.code_revision(recipe.__name__))

    def test_with_the_component_off_nothing_moves_and_a_completed_run_is_applied_once_it_is_on(self):
        line = self.create()
        driver.step(self.root)
        run_id = self.read(line)["active_run"]
        self.assertEqual(self.wait_run(run_id)["state"], "completed")
        self.enable(False)
        errors = io.StringIO()
        with contextlib.redirect_stderr(errors):
            self.assertEqual(cli.main(["--root", str(self.root), "step"]), 2)
        self.assertIn("rsi", errors.getvalue())
        self.assertEqual(driver.step(self.root), [])
        self.assertEqual((self.read(line)["generation"], self.read(line)["active_run"]), (0, run_id))
        self.enable(True)
        driver.drain(self.root)
        events = driver.step(self.root)
        outcome = json.loads(self.generation_file(line, 0, "decision.json"))["outcome"]
        self.assertEqual(events, [f"{line['id']} g0 {outcome}"])
        self.assertEqual(self.read(line)["generation"], 1)

    def test_the_cli_drains_undrains_lists_and_steps(self):
        line = self.create()
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(cli.main(["--root", str(self.root), "drain"]), 0)
            self.assertTrue(driver.drained(self.root))
            self.assertEqual(cli.main(["--root", str(self.root), "step"]), 0)
            self.assertEqual(self.runs(), [])
            self.assertEqual(cli.main(["--root", str(self.root), "undrain"]), 0)
            self.assertFalse(driver.drained(self.root))
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(cli.main(["--root", str(self.root), "step"]), 0)
        self.assertIn(f"{line['id']} g0 admitted", out.getvalue())
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(cli.main(["--root", str(self.root), "list", "--workspace", WS]), 0)
            self.assertEqual(cli.main(["--root", str(self.root), "list", "--workspace", "other"]), 0)
        [row] = [json.loads(text) for text in out.getvalue().splitlines()]
        self.assertEqual((row["id"], row["workspace"], row["state"], row["generation"], row["generations"]),
                         (line["id"], WS, "running", 0, 3))
        self.assertEqual(row["active_run"], self.read(line)["active_run"])

    def test_a_placer_gives_each_workspace_its_own_place(self):
        line = self.create()
        other = store.create(self.root, "other", "editor", body())
        places = {name: (lambda entry, choice, name=name: name) for name in (WS, "other")}
        seen, real = [], study_runs.launch_managed

        def spy(root, workspace, actor, request, owner, files, place=None, **options):
            seen.append((workspace, place))
            return real(root, workspace, actor, request, owner, files, place, **options)

        with patch.object(study_runs, "launch_managed", spy):
            events = driver.step(self.root, placer=places.__getitem__)
        self.assertEqual(sorted(seen), sorted([(WS, places[WS]), ("other", places["other"])]))
        self.assertEqual(len(events), 2)
        self.assertTrue(self.read(line)["active_run"])
        self.assertTrue(store.read(self.root, "other", other["id"])["active_run"])

    def test_late_run_error_cannot_fail_or_cancel_the_next_generation(self):
        line = self.set(self.create(), active_run="study-run-" + "0" * 32)
        next_run = "study-run-" + "1" * 32

        def racing(*args):
            self.set(line, generation=1, active_run=next_run)
            raise OSError("late read error")

        with patch.object(study_runs, "get", racing), patch.object(study_runs, "cancel") as cancel, \
                self.assertLogs(driver.__name__, "ERROR"):
            self.assertEqual(driver.step(self.root), [])
        cancel.assert_not_called()
        self.assertEqual(self.read(line)["active_run"], next_run)
        self.assertEqual(self.read(line)["state"], "running")

    def test_late_admission_failure_cannot_fail_a_retry(self):
        line = self.create()

        def racing(*args, **kwargs):
            self.set(line, attempts={"0": 1})
            raise ConfigChanged("old admission failed")

        with patch.object(study_runs, "launch_managed", racing):
            self.assertEqual(driver.step(self.root), [])
        self.assertEqual(self.read(line)["state"], "running")

    def test_an_error_after_settlement_fails_the_new_admission(self):
        line = self.at_generation(self.create(), 1, C)
        self.fake_run(line, self.none_files(line, 1))
        with patch.object(driver, "_inputs", side_effect=OSError("read error")), self.assertLogs(driver.__name__, "ERROR"):
            self.assertEqual(driver.step(self.root), [f"{line['id']} g1 none", f"{line['id']} g2 failed driver"])
        self.assertEqual(self.read(line)["state"], "failed")

    def test_late_cleanup_cannot_cancel_a_newer_generation(self):
        line = self.create()
        first, second = ("study-run-" + n * 32 for n in ("0", "1"))

        def racing(*args, **kwargs):
            self.assertEqual(self.read(line)["active_run"], first)
            self.set(line, generation=1, active_run=second)
            return [{"owner": {"line": line["id"]}, "state": study_runs.WAITING, "id": second}]

        with patch.object(study_runs, "launch_managed", return_value={"id": first, "code_revision": None}), \
                patch.object(study_runs, "runs", racing), patch.object(study_runs, "cancel") as cancel:
            self.assertEqual(driver.step(self.root), [f"{line['id']} g0 admitted {first}"])
        cancel.assert_not_called()
        self.assertEqual(self.read(line)["active_run"], second)

    def test_one_broken_line_fails_alone_and_the_others_still_step(self):
        broken = self.create(title="Broken")
        healthy = self.create(title="Healthy")
        self.set(broken, active_run="study-run-" + "0" * 32)  # names a run that does not exist
        with self.assertLogs(driver.__name__, "ERROR") as logged:
            events = driver.step(self.root)
        self.assertIn(broken["id"], logged.output[0])
        self.assertIn(f"{healthy['id']} g0 admitted {self.read(healthy)['active_run']}", events)
        self.assertIn(f"{broken['id']} g0 failed driver", events)
        failed = self.read(broken)
        self.assertEqual((failed["state"], failed["reason"], failed["active_run"]), ("failed", "driver", None))
        self.assertTrue(failed["history"][-1]["message"])

    def test_an_unreadable_line_record_is_skipped_and_the_others_still_step(self):
        broken = self.create(title="Broken")
        healthy = self.create(title="Healthy")
        (self.root / store.STORE / WS / broken["id"] / "line.json").write_bytes(b"{")
        with self.assertLogs(driver.__name__, "WARNING") as logged:
            events = driver.step(self.root)
        self.assertEqual(events, [f"{healthy['id']} g0 admitted {self.read(healthy)['active_run']}"])
        self.assertTrue(any(broken["id"] in row for row in logged.output))
        self.assertEqual((self.root / store.STORE / WS / broken["id"] / "line.json").read_bytes(), b"{")

    def test_the_cli_lists_an_unreadable_line_as_a_row_with_its_error(self):
        driver.drain(self.root)
        healthy = self.create(title="Healthy")
        broken = self.create(title="Broken")
        (self.root / store.STORE / WS / broken["id"] / "line.json").write_bytes(b"{")
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(cli.main(["--root", str(self.root), "list"]), 0)
        rows = {row["id"]: row for row in map(json.loads, out.getvalue().splitlines())}
        self.assertEqual(set(rows), {healthy["id"], broken["id"]})
        self.assertEqual((rows[healthy["id"]]["state"], rows[healthy["id"]]["error"]), ("running", None))
        self.assertEqual((rows[broken["id"]]["workspace"], rows[broken["id"]]["state"]), (WS, None))
        self.assertIn("unreadable", rows[broken["id"]]["error"])

    def test_admission_waits_with_a_message_while_studies_does_not_list_the_generation_study(self):
        line = self.create()
        document = json.loads((ROOT / "configs/robot_learning/studies.json").read_text())
        document["studies"] = [entry for entry in document["studies"] if entry["id"] != driver.STUDY]
        source = self.root / "studies.json"
        source.write_text(json.dumps(document))
        with patch.object(study_registry, "SOURCE", source):
            self.assertEqual(driver.step(self.root), [f"{line['id']} g0 held, {driver.STUDY} is not listed"])
            self.assertEqual(driver.step(self.root), [])  # recorded once
        held = self.read(line)
        self.assertEqual((held["state"], held["active_run"]), ("running", None))
        [entry] = self.history(line, "not_admitted")
        self.assertIn(driver.STUDY, entry["message"])
        self.assertEqual(self.runs(), [])
        # Listed again, the line admits its generation.
        events = driver.step(self.root)
        self.assertEqual(events, [f"{line['id']} g0 admitted {self.read(line)['active_run']}"])

    def test_another_key_error_during_admission_fails_the_line(self):
        line = self.create()
        with patch.object(study_runs, "launch_managed", side_effect=KeyError("parents")), \
                self.assertLogs(driver.__name__, "ERROR"):
            self.assertEqual(driver.step(self.root), [f"{line['id']} g0 failed driver"])
        self.assertEqual((self.read(line)["state"], self.read(line)["reason"]), ("failed", "driver"))

    # ---- rare outcomes from written run folders ---------------------------------------------------

    def editor_promotion(self, scored=D):
        line = self.at_generation(self.create(approval="editor"), 1, C)
        files = self.none_files(line, 1)
        files.update({
            "decision.json": records.canonical({"generation": 1, "outcome": "promote", "approval": "editor",
                                                "proposal": {"candidate_sha256": records.digest(scored)}}),
            "next-carried.json": records.canonical({"pending": {"applied_sha256": records.digest(D),
                                                                "kept_sha256": records.digest(C)}}),
            "candidate.json": records.canonical(D),
        })
        self.fake_run(line, files)
        return line

    def test_editor_cannot_receive_an_unscored_candidate(self):
        line = self.editor_promotion(scored=P)
        with self.assertLogs(driver.__name__, "ERROR"):
            self.assertEqual(driver.step(self.root), [f"{line['id']} g1 failed integrity"])
        self.assertIsNone(self.read(line)["pending"])
        self.assertFalse(store.generation_dir(self.root, WS, line["id"], 1).exists())

    def test_pre_upgrade_approval_uses_the_original_studies_run(self):
        line = self.editor_promotion()
        driver.step(self.root)
        before = self.set(line, pending={"kind": "promote", "generation": 1})
        path = store.generation_dir(self.root, WS, line["id"], 1) / "candidate.json"
        path.chmod(0o644)
        path.write_bytes(records.canonical(P))
        with self.assertRaises(IntegrityError):
            self.act(line, "approve")
        self.assertEqual(self.read(line), before)
        path.write_bytes(records.canonical(D))
        self.assertEqual(self.act(line, "approve")["current_sha256"], records.digest(D))

    def test_an_editor_rollback_awaits_approval_with_the_parent_stored(self):
        line = self.create(approval="editor")
        parent = store.add_revision(self.root, WS, line["id"], P, parent=None, generation=0, kind="initial", decision=None)
        line = self.set(line, current=parent["id"], current_sha256=parent["sha256"])
        line = self.at_generation(line, 1, C, kind="approve")
        files = {
            "input.json": records.canonical({"incumbent": {"revision": line["current"], "sha256": line["current_sha256"]}}),
            "decision.json": records.canonical({"generation": 1, "outcome": "rollback", "approval": "editor",
                                                "rollback": {"checked": True, "fired": True, "probability": 0.1,
                                                             "parent_sha256": records.digest(P)}}),
            "next-carried.json": records.canonical({"pending": {"parent": P, "applied_sha256": records.digest(P),
                                                                "kept_sha256": records.digest(C)}}),
            "cases.jsonl": b"",
        }
        self.fake_run(line, files)
        self.assertEqual(driver.step(self.root), [f"{line['id']} g1 rollback, awaiting approval"])
        waiting = self.read(line)
        self.assertEqual((waiting["state"], waiting["pending"], waiting["generation"], waiting["current"]),
                         ("awaiting_approval", {"generation": 1, "kind": "rollback", "sha256": records.digest(P)},
                          2, line["current"]))
        self.assertEqual(self.generation_file(line, 1, "rollback.json"), records.canonical(P))
        self.act(line, "approve")
        approved = self.read(line)
        self.assertEqual(approved["current_sha256"], records.digest(P))
        rollback = self.revisions(line)[approved["current"]]
        self.assertEqual((rollback["kind"], rollback["parent"], rollback["restored"]),
                         ("rollback", line["current"], parent["id"]))

    def test_an_auto_rollback_then_promotion_writes_both_revisions_in_order(self):
        line = self.create()
        root = store.add_revision(self.root, WS, line["id"], P, parent=None, generation=0, kind="initial", decision=None)
        promoted = store.add_revision(self.root, WS, line["id"], C, parent=root["id"], generation=0, kind="promote",
                                      decision="promote")
        line = self.set(line, generation=1, current=promoted["id"], current_sha256=promoted["sha256"])
        files = {
            "input.json": records.canonical({"incumbent": {"revision": promoted["id"], "sha256": promoted["sha256"]}}),
            "decision.json": records.canonical({"generation": 1, "outcome": "promote", "approval": "auto"}),
            "next-carried.json": records.canonical({"pending": {"applied_sha256": records.digest(D),
                                                                "kept_sha256": records.digest(P)}}),
            "cases.jsonl": b"", "rollback.json": records.canonical(P), "candidate.json": records.canonical(D),
        }
        self.fake_run(line, files)
        driver.drain(self.root)
        self.assertEqual(driver.step(self.root), [f"{line['id']} g1 promote"])
        self.assertEqual(self.chain(line), [(0, "initial"), (0, "promote"), (1, "rollback"), (1, "promote")])
        rollback = next(row for row in self.revisions(line).values() if row["kind"] == "rollback")
        self.assertEqual((rollback["restored"], rollback["artifact"]), (root["id"], P))
        self.assertEqual(self.read(line)["current_sha256"], records.digest(D))

    def test_an_adjustment_from_a_declined_promotion_records_the_decline(self):
        driver.drain(self.root)
        E = {"kind": "rule_table_v1", "rules": [{"id": "adjusted again"}]}
        # Outcome none: the decline's adjustment is the only one. Outcome reject: this generation adjusts further.
        for outcome, adjusted, expected in (("none", D, "decline"), ("reject", E, "reject")):
            line = self.at_generation(self.create(approval="editor", generations=4, title=outcome), 2, C)
            files = {
                "input.json": records.canonical({"incumbent": {"revision": line["current"],
                                                               "sha256": line["current_sha256"]}}),
                "decision.json": records.canonical({
                    "generation": 2, "outcome": outcome, "approval": "editor",
                    "previous": {"generation": 1, "outcome": "promote", "verdict": "decline"},
                    "incumbent_sha256": records.digest(D), "adjusted_sha256": records.digest(adjusted)}),
                "next-carried.json": records.canonical({"pending": {"applied_sha256": None,
                                                                    "kept_sha256": records.digest(adjusted)}}),
                "cases.jsonl": b"", "adjusted.json": records.canonical(adjusted),
            }
            self.fake_run(line, files)
            self.assertEqual(driver.step(self.root), [f"{line['id']} g2 {outcome}"])
            [adjust] = [row for row in self.revisions(line).values() if row["kind"] == "adjust"]
            self.assertEqual((adjust["decision"], adjust["artifact"], adjust["parent"]),
                             (expected, adjusted, line["current"]))

    def test_a_run_that_does_not_fit_the_line_fails_it_with_integrity(self):
        line = self.at_generation(self.create(), 1, C)
        files = {"input.json": records.canonical({"incumbent": None}),  # not the line's current revision
                 "decision.json": records.canonical({"generation": 1, "outcome": "none", "approval": "auto"}),
                 "next-carried.json": records.canonical({"pending": {"applied_sha256": None,
                                                                     "kept_sha256": records.digest(C)}}),
                 "cases.jsonl": b""}
        self.fake_run(line, files)
        with self.assertLogs(driver.__name__, "ERROR"):
            self.assertEqual(driver.step(self.root), [f"{line['id']} g1 failed integrity"])
        self.assertEqual(self.read(line)["reason"], "integrity")
        # The result was refused before the first write: no generation folder and no revision.
        self.assertFalse(store.generation_dir(self.root, WS, line["id"], 1).exists())
        self.assertEqual(len(self.revisions(line)), 1)
        # A pinned file changed after the run closed.
        other = self.at_generation(self.create(title="Other"), 1, C)
        files["input.json"] = records.canonical({"incumbent": {"revision": other["current"],
                                                               "sha256": other["current_sha256"]}})
        folder = self.fake_run(other, files)
        (folder / "decision.json").write_bytes(b"{}")
        with self.assertLogs(driver.__name__, "ERROR"):
            self.assertEqual(driver.step(self.root), [f"{other['id']} g1 failed integrity"])
        self.assertIn("changed after completion", self.read(other)["history"][-1]["message"])

    # ---- a paused line records its run ------------------------------------------------------------

    def none_files(self, line, g):
        """A recorded generation ``g`` of ``line`` that proposes nothing: the incumbent stays current."""
        return {"input.json": records.canonical({"incumbent": {"revision": line["current"],
                                                               "sha256": line["current_sha256"]}}),
                "decision.json": records.canonical({"generation": g, "outcome": "none", "approval": "auto"}),
                "next-carried.json": records.canonical({"pending": {"applied_sha256": None,
                                                                    "kept_sha256": line["current_sha256"]}}),
                "cases.jsonl": b""}

    def test_a_paused_line_records_its_finished_run_admits_nothing_and_can_roll_back(self):
        line = self.create()
        driver.step(self.root)
        run_id = self.read(line)["active_run"]
        self.act(line, "pause")
        self.assertEqual(self.wait_run(run_id)["state"], "completed")
        events = driver.step(self.root)
        outcome = json.loads(self.generation_file(line, 0, "decision.json"))["outcome"]
        self.assertEqual(events, [f"{line['id']} g0 {outcome}, paused"])
        paused = self.read(line)
        self.assertEqual((paused["state"], paused["generation"], paused["active_run"], paused["pending"]),
                         ("paused", 1, None, None))
        self.assertEqual(paused["history"][-1]["action"], "generation")
        self.assertEqual(driver.step(self.root), [])  # nothing is admitted while paused
        self.assertEqual([job["id"] for job in self.runs()], [run_id])
        initial = next(rid for rid, row in self.revisions(line).items() if row["kind"] == "initial")
        self.act(line, "rollback", revision=initial)
        rolled = self.read(line)
        self.assertEqual((rolled["state"], rolled["next_verdict"]), ("paused", "manual"))
        self.act(line, "resume")
        events = driver.step(self.root)
        admitted = self.read(line)["active_run"]
        self.assertEqual(events, [f"{line['id']} g1 admitted {admitted}"])
        self.assertEqual(json.loads(self.run_input(admitted))["previous"]["verdict"], "manual")

    def test_a_paused_line_keeps_its_live_run_and_admits_nothing(self):
        line = self.create()
        with self.hooked(SLOW_HANDLE):
            driver.step(self.root)
        run_id = self.read(line)["active_run"]
        self.act(line, "pause")
        before = self.read(line)
        self.assertEqual(driver.step(self.root), [])
        self.assertEqual(self.read(line), before)
        self.assertEqual(self.live_runs(line), [run_id])

    def test_an_editor_line_paused_during_a_promotion_keeps_it_pending_until_resume(self):
        line = self.editor_promotion()
        self.act(line, "pause")
        self.assertEqual(driver.step(self.root), [f"{line['id']} g1 promote, awaiting approval, paused"])
        paused = self.read(line)
        self.assertEqual((paused["state"], paused["pending"], paused["generation"], paused["active_run"], paused["current"]),
                         ("paused", {"generation": 1, "kind": "promote", "sha256": records.digest(D)},
                          2, None, line["current"]))
        self.assertEqual(driver.step(self.root), [])
        self.act(line, "resume")
        self.assertEqual(self.read(line)["state"], "awaiting_approval")
        self.act(line, "approve")
        self.assertEqual(self.read(line)["current_sha256"], records.digest(D))

    def test_a_run_that_fails_while_its_line_is_paused_fails_the_line(self):
        line = self.create()
        with self.hooked(FAILING_HANDLE):
            driver.step(self.root)
        failed_run = self.read(line)["active_run"]
        self.act(line, "pause")
        self.assertEqual(self.wait_run(failed_run)["state"], "failed")
        self.assertEqual(driver.step(self.root), [f"{line['id']} g0 failed exit_code"])
        failed = self.read(line)
        self.assertEqual((failed["state"], failed["reason"], failed["active_run"], failed["generation"]),
                         ("failed", "exit_code", None, 0))
        self.assertEqual(self.history(line, "run_ended")[-1]["run"], failed_run)
        self.act(line, "retry")
        driver.step(self.root)
        retried = self.read(line)["active_run"]
        self.assertNotEqual(retried, failed_run)
        self.assertEqual(self.run_input(retried), self.run_input(failed_run))

    def test_a_code_changed_run_of_a_paused_line_keeps_it_paused_with_a_new_attempt(self):
        line = self.at_generation(self.create(), 1, C)
        self.fake_run(line, {"input.json": b"{}"}, state="failed", reason="code_changed")
        self.act(line, "pause")
        self.assertEqual(driver.step(self.root), [f"{line['id']} g1 paused code_changed"])
        paused = self.read(line)
        self.assertEqual((paused["state"], paused["reason"], paused["active_run"], paused["attempts"]),
                         ("paused", "code_changed", None, {"1": 1}))

    def test_a_paused_line_that_records_its_last_generation_completes_only_after_resume(self):
        line = self.at_generation(self.create(generations=2), 1, C)
        self.fake_run(line, self.none_files(line, 1))
        self.act(line, "pause")
        self.assertEqual(driver.step(self.root), [f"{line['id']} g1 none, paused"])
        paused = self.read(line)
        self.assertEqual((paused["state"], paused["generation"], paused["active_run"]), ("paused", 2, None))
        self.assertEqual(driver.step(self.root), [])
        self.act(line, "resume")
        self.assertEqual(driver.step(self.root), [f"{line['id']} completed"])
        self.assertEqual(self.read(line)["state"], "completed")

    def test_a_paused_line_whose_result_does_not_fit_fails_with_integrity(self):
        line = self.at_generation(self.create(), 1, C)
        files = self.none_files(line, 1)
        files["input.json"] = records.canonical({"incumbent": None})  # not the line's current revision
        self.fake_run(line, files)
        self.act(line, "pause")
        with self.assertLogs(driver.__name__, "ERROR"):
            self.assertEqual(driver.step(self.root), [f"{line['id']} g1 failed integrity"])
        failed = self.read(line)
        self.assertEqual((failed["state"], failed["reason"], failed["active_run"]), ("failed", "integrity", None))

    def test_a_cancelled_or_code_changed_run_ends_the_line_or_pauses_it(self):
        cancelled = self.at_generation(self.create(title="Cancelled"), 1, C)
        self.fake_run(cancelled, {"input.json": b"{}"}, state="cancelled", reason="cancelled")
        moved = self.at_generation(self.create(title="Moved"), 1, C)
        self.fake_run(moved, {"input.json": b"{}"}, state="failed", reason="code_changed")
        events = driver.step(self.root)
        self.assertCountEqual(events, [f"{cancelled['id']} g1 failed cancelled", f"{moved['id']} g1 paused code_changed"])
        self.assertEqual((self.read(cancelled)["state"], self.read(cancelled)["reason"]), ("failed", "cancelled"))
        paused = self.read(moved)
        self.assertEqual((paused["state"], paused["reason"], paused["active_run"]), ("paused", "code_changed", None))
        self.assertEqual(paused["attempts"], {"1": 1})  # resuming admits a new run, not the spent one


if __name__ == "__main__":
    unittest.main()
