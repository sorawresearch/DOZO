"""The rsi-generation recipe: pinned inputs in, one generation's records out, run by Studies."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

from dozo.core import research_components
from dozo.core.records import write_json
from dozo.robot_learning.evaluation import study_runs
from dozo.robot_learning.rsi import loop, plugins, recipe, records
from tests.test_rsi_profile import EXAMPLE_ENTRY as ENTRY

ROOT = Path(__file__).resolve().parents[1]
LINE = "rsi-line-" + "5" * 32
REVISION = "rsi-rev-" + "6" * 32
# A line's settings hold more than loop.Settings (generations, seed, stream_key); inputs() keeps what the loop takes.
SETTINGS = {"params": {"difficulty": "default"}, "credit": "outcome", "proposer": "search", "gate": "paired_fixed",
            "gate_params": {"gain_margin": 0.05, "healthy_loss_tolerance": 0.1}, "approval": "auto",
            "ledger_cases": 8, "promotion_cases": 8, "library_cases": 16, "shortlist_cases": 4, "shortlist": 4,
            "min_predicted_gain": 0.02, "generations": 3, "seed": 11, "stream_key": 0}
OWNER = {"kind": "rsi", "line": LINE, "cap": 4}
INPUT_KEYS = {"schema", "replay", "line", "workspace", "generation", "seed", "stream_key", "plugin", "plugin_digest",
              "settings", "incumbent", "carried", "previous"}
FAILING_HANDLE = """from dozo.robot_learning.rsi.example import improver


def handle(self, artifact, key, streams):
    raise RuntimeError("handle failed on purpose")


improver.Environment.handle = handle
"""


def wait_for_supervisor(root, run_id, deadline):
    """The terminal job record precedes the notification. Wait for both before removing the test root."""
    worker = study_runs.run_folder(root, run_id) / "worker.lock"
    if worker.is_file():
        with worker.open() as lock:
            while True:
                try:
                    fcntl.flock(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
                    return
                except BlockingIOError:
                    if time.monotonic() >= deadline:
                        raise AssertionError(f"Supervisor for {run_id} did not release worker.lock.") from None
                    time.sleep(0.05)


def inputs(generation=0, **pinned):
    return recipe.inputs(line=LINE, workspace="alpha", generation=generation, seed=SETTINGS["seed"],
                         stream_key=SETTINGS["stream_key"], plugin=ENTRY, settings=SETTINGS, **pinned)


def expected(generation=0, incumbent=None, carried=None, previous=None):
    """The same generation run in this process."""
    plugin = plugins.load(ENTRY)
    return loop.run_generation(plugin=plugin, evaluator=plugins.load_evaluator(plugin),
                               settings=loop.Settings(**{name: SETTINGS[name] for name in recipe.SETTINGS}),
                               seed=SETTINGS["seed"], stream_key=SETTINGS["stream_key"], generation=generation,
                               incumbent=incumbent, carried=carried or loop.Carried(), previous=previous)


def next_incumbent(output):
    """The revision current after an automatic verdict on ``output``."""
    if output.decision["outcome"] == "promote":
        return output.candidate
    if output.adjusted is not None:
        return output.adjusted
    return output.rolled_back_to if output.rolled_back_to is not None else output.initial


class RecipeTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        receipt = self.root / research_components.RECEIPT
        receipt.parent.mkdir(parents=True)
        write_json(receipt, {"schema_version": 1, "enabled": ["rsi"]})
        started = patch.dict(os.environ, {study_runs.INTERPRETER_ENV: sys.executable})
        started.start()
        self.addCleanup(started.stop)

    def folder(self, files, generation=0, input_sha256=None):
        """A run folder holding ``files`` and the request Studies would write."""
        folder = Path(tempfile.mkdtemp(dir=self.root))
        for name, data in files.items():
            (folder / name).write_bytes(data)
        digest = input_sha256 or hashlib.sha256(files["input.json"]).hexdigest()
        write_json(folder / "request.json", {"study_id": "rsi-generation", "phase": "generation", "parents": {},
                                             "params": {"line": LINE, "generation": generation, "input_sha256": digest},
                                             "seed_note": study_runs.SEED_NOTE})
        return folder

    def run_recipe(self, folder):
        return subprocess.run(
            [sys.executable, "-m", "dozo.robot_learning.rsi.recipe", "--phase", "generation", "--out", str(folder),
             "--request", str(folder / "request.json")],
            cwd=ROOT, env={**os.environ, "PYTHONPATH": str(ROOT)}, capture_output=True, text=True, timeout=300)

    def launch(self, files, request_id, generation=0):
        body = {"study_id": "rsi-generation", "phase": "generation", "request_id": request_id,
                "params": {"line": LINE, "generation": generation,
                           "input_sha256": hashlib.sha256(files["input.json"]).hexdigest()}}
        return study_runs.launch_managed(self.root, "alpha", "rsi-driver", body, OWNER, files)

    def wait(self, job):
        deadline = time.monotonic() + 120
        while time.monotonic() < deadline:
            _, current = study_runs.get(self.root, "alpha", job["id"])
            if current["state"] in study_runs.ENDED:
                wait_for_supervisor(self.root, job["id"], deadline)
                return current
            time.sleep(0.1)
        self.fail("The generation run did not end.")

    def test_studies_runs_a_generation_and_a_rerun_of_the_same_files_writes_the_same_decision(self):
        files = inputs()
        self.assertEqual(set(files), {"input.json"})
        document = json.loads(files["input.json"])
        self.assertEqual(set(document), INPUT_KEYS)
        self.assertEqual(set(document["settings"]), set(recipe.SETTINGS))
        self.assertEqual((document["schema"], document["replay"]), ("dozo.rsi.input.v1", records.REPLAY))
        self.assertEqual(document["plugin_digest"], records.digest(ENTRY))
        jobs = [self.wait(self.launch(files, request_id)) for request_id in ("rsi-first-" + "0" * 16, "rsi-again-" + "0" * 16)]
        same = expected()
        decisions = []
        for job in jobs:
            self.assertEqual((job["state"], job["reason"]), ("completed", "completed"), job.get("message"))
            folder = study_runs.run_folder(self.root, job["id"])
            pinned = job["artifact_sha256"]
            self.assertTrue({"input.json", "decision.json", "next-carried.json", "cases.jsonl", "initial.json",
                             "progress.json", "report.json"} <= set(pinned))
            data = (folder / "decision.json").read_bytes()
            self.assertEqual(pinned["decision.json"], hashlib.sha256(data).hexdigest())
            self.assertEqual(job["inputs_sha256"]["input.json"], pinned["input.json"])
            decisions.append(data)
            self.assertEqual(data, records.canonical(same.decision))
            self.assertEqual((folder / "next-carried.json").read_bytes(), records.canonical(same.carried.to_json()))
            self.assertEqual((folder / "cases.jsonl").read_bytes(),
                             b"".join(records.canonical(case) + b"\n" for case in same.cases))
            self.assertEqual(json.loads((folder / "initial.json").read_bytes()), same.initial)
            self.assertEqual((folder / "candidate.json").is_file(), same.candidate is not None)
            view = study_runs.detail(self.root, "alpha", job["id"])
            self.assertIsNone(view["report_error"])
            report = view["report"]
            self.assertIn(same.decision["outcome"], report["headline"])
            rates = [row for row in report["summary"] if "verified rate" in row["label"]]
            self.assertEqual(len(rates), 2)
            self.assertTrue(all(type(row["n"]) is int for row in rates))
            self.assertIn("Credit", [table["title"] for table in report["tables"]])
            self.assertTrue(any("Development checks only" in line for line in report["limitations"]))
            self.assertEqual(report["pins"]["decision_sha256"], pinned["decision.json"])
            self.assertEqual(view["progress"]["done"], view["progress"]["total"])
        self.assertEqual(decisions[0], decisions[1])

    def test_credit_report_limits_preserve_full_decision(self):
        folder = self.folder(inputs())
        request = json.loads((folder / "request.json").read_bytes())
        output = expected()
        scores = {f"r{i:04d}": 1.0 for i in range(2000)}
        scores["x" * 401] = 2.0
        scores["x" * 400] = 3.0
        output.decision["credit"] = dict(scores)
        with patch.object(loop, "run_generation", return_value=output):
            recipe.run("generation", folder, request)
        report, problem = study_runs.read_report(folder, {**request, "limits": {"max_report_bytes": 4194304}})
        self.assertIsNone(problem)
        rows = report["tables"][0]["rows"]
        self.assertEqual(len(rows), 2000)
        self.assertEqual(rows[0], ["x" * 400, 3.0])
        self.assertLessEqual(len(rows[1][0]), 400)
        self.assertNotEqual(rows[1][0], rows[0][0])
        self.assertEqual(rows[1][1], 2.0)
        self.assertEqual(rows[-1], ["r1997", 1.0])
        self.assertIn("2000 of 2002", report["limitations"][-1])
        self.assertIn("shortened", report["limitations"][-1])
        self.assertIn("decision.json", report["limitations"][-1])
        decision = json.loads((folder / "decision.json").read_bytes())
        self.assertEqual(decision["credit"], scores)
        self.assertEqual(report["pins"]["decision_sha256"], records.digest(decision))

    def test_credit_table_bounds_escaped_bytes_and_control_characters(self):
        scores = {"\U00010000" * 395 + f"{i:05d}": 1.0 for i in range(2000)}
        scores["control\x00character"] = 2.0
        limitations = []
        rows = recipe._credit_table(scores, limitations)["rows"]
        self.assertNotIn("\x00", rows[0][0])
        self.assertLess(len(rows), 2000)
        self.assertLessEqual(len(records.canonical(rows)), recipe.MAX_CREDIT_BYTES)
        self.assertIn(f"{len(rows)} of 2001", limitations[-1])

    def test_a_later_generation_reads_its_pinned_incumbent_carried_state_and_previous_decision(self):
        first = expected()
        incumbent = next_incumbent(first)
        previous = loop.Previous(first.decision, "auto")
        files = inputs(1, incumbent=(REVISION, incumbent), carried=first.carried, previous=previous)
        self.assertEqual(set(files), {"input.json", "incumbent.json", "carried.json", "previous-decision.json"})
        document = json.loads(files["input.json"])
        self.assertEqual(document["incumbent"], {"revision": REVISION, "sha256": records.digest(incumbent)})
        self.assertEqual(document["carried"], {"sha256": hashlib.sha256(files["carried.json"]).hexdigest()})
        self.assertEqual(document["previous"], {"decision_sha256": records.digest(first.decision), "verdict": "auto"})
        folder = self.folder(files, 1)
        result = self.run_recipe(folder)
        self.assertEqual(result.returncode, 0, result.stderr)
        second = expected(1, incumbent, first.carried, previous)
        self.assertEqual((folder / "decision.json").read_bytes(), records.canonical(second.decision))
        for attribute, name in recipe.ARTIFACTS:
            self.assertEqual((folder / name).is_file(), getattr(second, attribute) is not None, name)
        # A manual verdict without a record pins no previous decision file.
        manual = inputs(1, incumbent=(REVISION, incumbent), carried=first.carried, previous=loop.Previous(None, "manual"))
        self.assertNotIn("previous-decision.json", manual)
        self.assertEqual(json.loads(manual["input.json"])["previous"], {"decision_sha256": None, "verdict": "manual"})

    def test_an_input_or_pinned_file_that_does_not_match_exits_nonzero(self):
        folder = self.folder(inputs(), input_sha256="0" * 64)
        result = self.run_recipe(folder)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("input does not match", result.stderr)
        self.assertFalse((folder / "decision.json").exists())
        first = expected()
        files = inputs(1, incumbent=(REVISION, next_incumbent(first)), carried=first.carried,
                       previous=loop.Previous(first.decision, "auto"))
        for name in ("incumbent.json", "carried.json", "previous-decision.json"):
            changed = {**files, name: records.canonical({"changed": name})}
            result = self.run_recipe(self.folder(changed, 1))
            self.assertNotEqual(result.returncode, 0, name)
            self.assertIn(name + " does not match", result.stderr)
        missing = {key: value for key, value in files.items() if key != "carried.json"}
        result = self.run_recipe(self.folder(missing, 1))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("carried.json", result.stderr)
        # input.json pins the plug-in entry by digest; an entry edited after pinning is refused.
        document = json.loads(files["input.json"])
        document["plugin"] = {**document["plugin"], "title": "Edited"}
        edited = {**files, "input.json": records.canonical(document)}
        result = self.run_recipe(self.folder(edited, 1))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("does not match", result.stderr)

    def test_a_plugin_that_raises_fails_the_run_with_exit_code(self):
        hooks = self.root / "hooks"
        hooks.mkdir()
        (hooks / "sitecustomize.py").write_text(FAILING_HANDLE)  # Patches the example in every child process.
        with patch.dict(os.environ, {"PYTHONPATH": str(hooks)}):
            job = self.wait(self.launch(inputs(), "rsi-failing-" + "0" * 16))
        self.assertEqual((job["state"], job["reason"]), ("failed", "exit_code"))
        self.assertNotEqual(job["exit_code"], 0)
        self.assertIn("handle failed on purpose", study_runs.detail(self.root, "alpha", job["id"])["log_tail"])
        self.assertFalse((study_runs.run_folder(self.root, job["id"]) / "decision.json").exists())


if __name__ == "__main__":
    unittest.main()
