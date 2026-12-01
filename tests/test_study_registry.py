"""Registry, parameter and report validation for registered studies. No process is started."""
import copy
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import fixture_study_coin_flip as coin
from dozo.robot_learning.evaluation import study_registry as registry


def report():
    return {"schema_version": 1, "study": "coin-flip", "phase": "pilot", "headline": "Measured.",
            "summary": [{"label": "Difference", "value": 0.0, "ci_low": -0.1, "ci_high": 0.1, "n": 0}],
            "tables": [{"title": "T", "columns": ["a", "b"], "rows": [["x", 1], [None, False]]}],
            "series": [{"title": "S", "x_label": "x", "y_label": "y",
                        "lines": [{"name": "l", "points": [[0, 1], [1, 2, None, 3]]}]}],
            "pins": {"seed": 7}, "limitations": []}


class RegistryTests(unittest.TestCase):
    def test_shipped_registry_is_valid_and_revisioned(self):
        studies, limits, revision = registry.registry()
        self.assertIsInstance(studies, dict)
        self.assertEqual(set(limits), set(registry.LIMITS))
        self.assertRegex(revision, r"[a-f0-9]{64}")

    def test_a_changed_file_gets_a_new_revision(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "studies.json"
            path.write_text(json.dumps(coin.registry()))
            with patch.object(registry, "SOURCE", path):
                first = registry.registry()[2]
                path.write_text(json.dumps(coin.registry({"run_timeout_s": 61})))
                self.assertNotEqual(first, registry.registry()[2])

    def test_rejects_malformed_entries(self):
        def broken(change):
            document = copy.deepcopy(coin.registry())
            change(document["studies"][0], document)
            with self.assertRaises(ValueError):
                registry.validate(document)

        broken(lambda s, d: s.update(id="Coin"))
        broken(lambda s, d: s.update(module="os; rm"))
        broken(lambda s, d: s.update(needs_gpu=0))
        broken(lambda s, d: s["phases"][0].update(requires=["confirm"]))
        broken(lambda s, d: s["phases"].append(dict(s["phases"][0])))
        broken(lambda s, d: s["parameters"][0].update(default=-1))
        broken(lambda s, d: s["parameters"][0].pop("max"))
        broken(lambda s, d: s["parameters"][3].update(min=0))
        broken(lambda s, d: s["parameters"][2].update(phases=["missing"]))
        broken(lambda s, d: s["parameters"][4].update(default="other"))
        broken(lambda s, d: s["parameters"].append(dict(s["parameters"][0])))
        broken(lambda s, d: d["studies"].append(dict(s)))
        broken(lambda s, d: d["limits"].update(run_timeout_s=0))
        broken(lambda s, d: d.update(schema_version=2))
        broken(lambda s, d: s.update(gpu_memory_gb=8))  # Only a GPU study states a GPU memory need.
        broken(lambda s, d: s.update(needs_gpu=True, gpu_memory_gb=0))
        broken(lambda s, d: s.update(needs_gpu=True, gpu_memory_gb="8"))
        document = copy.deepcopy(coin.registry())
        document["studies"][0].update(needs_gpu=True, gpu_memory_gb=18)
        self.assertEqual(registry.validate(document)[0]["coin-flip"]["gpu_memory_gb"], 18)

    def test_parameters_take_defaults_ranges_and_phase_scope(self):
        studies, limits, _ = registry.validate(coin.registry())
        entry = studies["coin-flip"]
        self.assertEqual(registry.resolve(entry, "pilot", {"flips": 3}, limits),
                         {"seed": 7, "flips": 3, "bias": 0.7, "label": "fixture", "behavior": "normal"})
        self.assertNotIn("bias", registry.resolve(entry, "confirm", {}, limits))
        for params in ({"flips": 0}, {"flips": 2.0}, {"flips": True}, {"bias": float("nan")},
                       {"behavior": "other"}, {"label": "x" * 65}, {"label": "a\nb"}, {"unknown": 1}):
            with self.assertRaises(ValueError, msg=params):
                registry.resolve(entry, "pilot", params, limits)
        with self.assertRaises(ValueError):
            registry.resolve(entry, "confirm", {"bias": 0.5}, limits)
        with self.assertRaises(ValueError):
            registry.resolve(entry, "missing", {}, limits)

    def test_report_schema(self):
        self.assertEqual(registry.validate_report(report(), "coin-flip", "pilot")["headline"], "Measured.")

        def broken(change):
            value = report()
            change(value)
            with self.assertRaises(ValueError):
                registry.validate_report(value, "coin-flip", "pilot")

        broken(lambda r: r.pop("limitations"))
        broken(lambda r: r.update(extra=1))
        broken(lambda r: r.update(phase="confirm"))
        broken(lambda r: r["summary"][0].update(value="high"))
        broken(lambda r: r["summary"][0].update(value=float("inf")))
        broken(lambda r: r["summary"][0].pop("ci_high"))
        broken(lambda r: r["summary"][0].update(ci_low=1.0))
        broken(lambda r: r["summary"][0].update(n=-1))
        broken(lambda r: r["tables"][0]["rows"].append(["only one cell"]))
        broken(lambda r: r["tables"][0]["rows"].append([{}, 1]))
        broken(lambda r: r["series"][0]["lines"][0]["points"].append([1, 2, 3]))
        broken(lambda r: r["series"][0].update(lines=[]))
        broken(lambda r: r.update(pins=[]))
        broken(lambda r: r.update(limitations=[3]))


if __name__ == "__main__":
    unittest.main()
