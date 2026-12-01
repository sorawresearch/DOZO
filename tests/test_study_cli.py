"""Drive the fixture study from the shell entry point."""
import contextlib
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

TESTS = Path(__file__).resolve().parent
sys.path.insert(0, str(TESTS))
import fixture_study_coin_flip as coin
from dozo.robot_learning.evaluation import study_cli, study_registry, study_runs


class StudyCliTests(unittest.TestCase):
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

    def call(self, *argv):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = study_cli.main(["--root", str(self.root), *argv])
        return code, out.getvalue()

    def test_a_pilot_and_its_confirmation_run_from_the_shell(self):
        _, text = self.call("launch", "coin-flip", "pilot", "--param", "flips=20", "--param", "bias=0.9")
        pilot = json.loads(text)
        self.assertEqual(pilot["state"], "queued")
        code, text = self.call("wait", pilot["id"], "--interval", "0.1")
        self.assertEqual((code, json.loads(text)["state"]), (0, "completed"))
        _, text = self.call("show", pilot["id"])
        shown = json.loads(text)
        self.assertIn("report.json", shown["files"])
        self.assertEqual(shown["summary"][1]["n"], 20)  # The string "20" reached the recipe as an integer.
        _, text = self.call("launch", "coin-flip", "confirm", "--parent", "pilot=" + pilot["id"])
        code, _ = self.call("wait", json.loads(text)["id"], "--interval", "0.1")
        self.assertEqual(code, 0)
        _, text = self.call("list", "--study", "coin-flip")
        self.assertEqual(len(text.splitlines()), 2)

    def test_a_failed_run_makes_wait_exit_nonzero(self):
        _, text = self.call("launch", "coin-flip", "pilot", "--param", "behavior=exit_nonzero")
        code, text = self.call("wait", json.loads(text)["id"], "--interval", "0.1")
        self.assertEqual((code, json.loads(text)["reason"]), (1, "exit_code"))

    def test_mistakes_are_reported_in_words(self):
        for argv, phrase in (
            (("launch", "no-such-study", "pilot"), "Unknown study"),
            (("launch", "coin-flip", "pilot", "--param", "flips=many"), "declared as int"),
            (("launch", "coin-flip", "pilot", "--param", "flips"), "name=value"),
            (("launch", "coin-flip", "confirm"), "required phase"),
            (("show", "study-run-" + "0" * 32), "Unknown study run"),
        ):
            with self.assertRaises(SystemExit) as raised:
                self.call(*argv)
            self.assertIn(phrase, str(raised.exception))

    def test_the_catalog_lists_phases_and_parameters(self):
        _, text = self.call("catalog")
        entry = json.loads(text)["studies"][0]
        self.assertEqual([phase["id"] for phase in entry["phases"]], ["pilot", "confirm"])
        self.assertIn("seed", [row["name"] for row in entry["parameters"]])


if __name__ == "__main__":
    unittest.main()
