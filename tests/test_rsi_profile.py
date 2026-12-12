"""The RSI release profile: shape, plug-in entries, gate defaults and the managed study."""
import copy
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from dozo.robot_learning.evaluation import study_registry
from dozo.robot_learning.rsi import credit, plugins, profile


RELEASE_SOURCE = Path(__file__).resolve().parents[1] / "configs/robot_learning/rsi.json"
EXAMPLE_ENTRY = profile.plugin("example", document=profile.validate(json.loads(RELEASE_SOURCE.read_bytes())))


def use_release_profile(test):
    """Read only the shipped profile. A recipe subprocess receives this entry pinned in input.json."""
    folder = test.enterContext(tempfile.TemporaryDirectory())
    source = Path(folder) / "rsi.json"
    source.write_bytes(RELEASE_SOURCE.read_bytes())
    test.enterContext(patch.object(profile, "SOURCE", source))


def document():
    return profile.load()


class ProfileTest(unittest.TestCase):
    def setUp(self):
        use_release_profile(self)

    def test_release_file_loads_and_is_revisioned(self):
        loaded = profile.load()
        self.assertEqual(loaded["limits"], {"max_lines_per_workspace": 32, "max_active_lines_per_workspace": 4,
                                            "max_generations": 64, "max_ledger_cases": 64,
                                            "max_promotion_cases": 64, "max_library_cases": 64})
        self.assertEqual([row["id"] for row in loaded["plugins"]], ["example"])
        self.assertEqual(loaded["gate_defaults"]["paired_sequential"]["accept"], 0.95)
        self.assertIsNone(loaded["gate_defaults"]["paired_fixed"]["gain_margin"])
        self.assertRegex(profile.revision(), r"[a-f0-9]{64}")
        self.assertEqual(profile.plugin("example")["module"], "dozo.robot_learning.rsi.example.improver")
        with self.assertRaises(KeyError):
            profile.plugin("missing")

    def test_local_plugins_replace_the_example_and_are_revisioned(self):
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / "rsi.json"
            source.write_bytes(profile.SOURCE.read_bytes())
            local = source.with_name("rsi.local.json")
            with patch.object(profile, "SOURCE", source):
                initial = profile.revision()
                entry = {**profile.plugin("example"), "id": "lab"}
                local.write_text(json.dumps({"schema_version": 1, "plugins": [entry]}))
                document, revision = profile.snapshot()
                self.assertEqual(document["plugins"], [entry])
                self.assertEqual(revision, profile.digest_json(document))
                self.assertNotEqual(initial, revision)
                with self.assertRaises(KeyError):
                    profile.plugin("example")
                local.write_text('{"schema_version":1,"plugins":[]}')
                self.assertEqual(profile.load()["plugins"], [])
                for changes in ({"schema_version": 2}, {"limits": {}}, {"plugins": [entry, entry]}):
                    local.write_text(json.dumps({"schema_version": 1, "plugins": [], **changes}))
                    with self.assertRaises(ValueError):
                        profile.load()
                local.unlink()
                self.assertEqual(initial, profile.revision())

    def test_load_returns_a_copy(self):
        profile.load()["limits"]["max_generations"] = 1
        self.assertEqual(profile.load()["limits"]["max_generations"], 64)

    def test_built_in_credit_names_match_the_credit_module(self):
        self.assertLessEqual(profile.BUILT_IN_CREDIT, set(credit.BUILT_IN))
        self.assertEqual(profile.BUILT_IN_CREDIT, {"outcome", "forecast_miss", "random"})

    def test_the_release_plugin_loads(self):
        for entry in profile.load()["plugins"]:
            self.assertEqual(plugins.load(entry).entry, entry)

    def test_max_generations_agrees_with_the_managed_study(self):
        entry = study_registry.registry()[0]["rsi-generation"]
        generation = next(p for p in entry["parameters"] if p["name"] == "generation")
        self.assertEqual(generation["max"], profile.load()["limits"]["max_generations"] - 1)

    def test_a_changed_file_gets_a_new_revision(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "rsi.json"
            path.write_text(json.dumps(document()))
            with patch.object(profile, "SOURCE", path):
                first = profile.revision()
                changed = document()
                changed["limits"]["max_library_cases"] = 65
                path.write_text(json.dumps(changed))
                self.assertNotEqual(first, profile.revision())

    def rejects(self, change):
        value = document()
        change(value)
        with self.assertRaises(ValueError):
            profile.validate(value)

    def test_rejects_malformed_documents(self):
        self.rejects(lambda d: d.update(extra=1))
        self.rejects(lambda d: d.update(schema_version=2))
        self.rejects(lambda d: d["limits"].update(max_ledger_cases=0))
        self.rejects(lambda d: d["limits"].update(max_ledger_cases=True))
        self.rejects(lambda d: d["limits"].update(max_active_lines_per_workspace=33))
        self.rejects(lambda d: d["limits"].pop("max_generations"))
        self.rejects(lambda d: d["plugins"][0].update(unknown=1))
        self.rejects(lambda d: d["plugins"].append(copy.deepcopy(d["plugins"][0])))
        self.rejects(lambda d: d["plugins"][0].update(module="json"))
        self.rejects(lambda d: d["plugins"][0]["parameters"][0].update(default="other"))
        self.rejects(lambda d: d["plugins"][0].update(needs_gpu=0))

    def test_a_plugin_runs_without_a_gpu_in_this_release(self):
        self.assertFalse(profile.load()["plugins"][0]["needs_gpu"])
        value = document()
        value["plugins"][0].update(needs_gpu=True)
        with self.assertRaisesRegex(ValueError, "^RSI plug-ins run without a GPU lease in this release; "
                                                "set needs_gpu to false.$"):
            profile.validate(value)
        value["plugins"][0].update(gpu_memory_gb=18)
        with self.assertRaisesRegex(ValueError, "GPU lease"):
            profile.validate(value)
        self.rejects(lambda d: d["plugins"][0].update(gpu_memory_gb=18))
        self.rejects(lambda d: d["plugins"][0].update(gpu_memory_gb=-1))
        for accepted in ({"gpu_memory_gb": 0}, {"gpu_memory_gb": 0.0}):
            value = document()
            value["plugins"][0].update(accepted)
            profile.validate(value)
        value = document()
        value["plugins"][0].pop("gpu_memory_gb", None)
        profile.validate(value)

    def test_line_defaults_are_checked(self):
        self.assertEqual(profile.load()["line_defaults"], {
            "stream_key": 0, "ledger_cases": 12, "promotion_cases": 24, "library_cases": 48,
            "shortlist_cases": 12, "shortlist": 8, "min_predicted_gain": 0.02})
        defaults = lambda **kw: (lambda d: d["line_defaults"].update(**kw))
        for change in (dict(stream_key=-1), dict(stream_key=1.5), dict(stream_key=True), dict(ledger_cases=0),
                       dict(ledger_cases=65), dict(promotion_cases=65), dict(library_cases=65),
                       dict(shortlist_cases=65), dict(shortlist=0), dict(shortlist=True),
                       dict(min_predicted_gain=-0.1), dict(min_predicted_gain=float("nan")),
                       dict(min_predicted_gain="0.02")):
            self.rejects(defaults(**change))
        self.rejects(lambda d: d["line_defaults"].pop("shortlist"))
        self.rejects(lambda d: d["line_defaults"].update(extra=1))
        self.rejects(lambda d: d.pop("line_defaults"))

    def test_a_credit_rule_must_be_built_in_or_declared_by_the_plugin(self):
        self.rejects(lambda d: d["plugins"][0].update(credit=["outcome", "decision_linked"]))
        value = document()
        value["plugins"][0].update(credit=["outcome", "decision_linked"], plugin_credit=["decision_linked"])
        profile.validate(value)
        self.rejects(lambda d: d["plugins"][0].update(plugin_credit=["outcome"]))

    def test_gates_and_the_predictor(self):
        self.rejects(lambda d: d["plugins"][0].update(gates=["paired_fixed", "bonferroni"]))
        self.rejects(lambda d: d["plugins"][0].update(predictor=False))
        value = document()
        value["plugins"][0].update(predictor=False, gates=["paired_fixed"])
        profile.validate(value)

    def test_gate_defaults_are_checked(self):
        sequential = lambda **kw: (lambda d: d["gate_defaults"]["paired_sequential"].update(**kw))
        for change in (dict(reject=0.96), dict(reject=0.0), dict(accept=1.0), dict(final_accept=1.0),
                       dict(rollback=0.0), dict(outcome_variance_floor=0.0), dict(untrusted_bias=-0.1),
                       dict(min_signal=-1), dict(healthy_loss_tolerance=-1), dict(accept=True), dict(accept="0.9")):
            self.rejects(sequential(**change))
        self.rejects(lambda d: d["gate_defaults"]["paired_sequential"].pop("min_signal"))
        self.rejects(lambda d: d["gate_defaults"]["paired_fixed"].update(gain_margin="high"))
        self.rejects(lambda d: d["gate_defaults"]["paired_fixed"].update(gain_margin=True))
        self.rejects(lambda d: d["gate_defaults"]["paired_fixed"].update(healthy_loss_tolerance=-0.5))
        value = document()
        value["gate_defaults"]["paired_fixed"].update(gain_margin=0.1, healthy_loss_tolerance=0)
        profile.validate(value)


if __name__ == "__main__":
    unittest.main()
