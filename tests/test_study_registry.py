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

    def test_new_installation_has_no_experiments_and_registration_is_workspace_local(self):
        with tempfile.TemporaryDirectory() as root:
            self.assertEqual(registry.catalog(root, "alpha")[0], {})
            self.assertFalse((Path(root) / "var").exists())
            row = coin.registry()["studies"][0]
            registry.save_study(root, "alpha", "editor", row, None)
            self.assertEqual(list(registry.catalog(root, "alpha")[0]), [row["id"]])
            self.assertEqual(registry.catalog(root, "beta")[0], {})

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


class ManagedStudyTests(unittest.TestCase):
    def enable(self, root, names):
        path = Path(root) / "var/dozo/releases/research-components.json"
        path.parent.mkdir(parents=True)
        path.write_text(json.dumps({"schema_version": 1, "enabled": names}))

    def test_the_release_registers_the_managed_study(self):
        entry = registry.registry()[0]["rsi-generation"]
        self.assertEqual(entry["managed_by"], "rsi")
        self.assertEqual([p["name"] for p in entry["parameters"]], ["line", "generation", "input_sha256"])

    def test_catalog_lists_it_only_while_the_component_is_installed(self):
        with tempfile.TemporaryDirectory() as root:
            self.assertNotIn("rsi-generation", registry.catalog(root, "lab")[0])
            self.enable(root, ["studio"])
            self.assertNotIn("rsi-generation", registry.catalog(root, "lab")[0])
        with tempfile.TemporaryDirectory() as root:
            self.enable(root, ["rsi"])
            studies, _, revision = registry.catalog(root, "lab")
            self.assertEqual(studies["rsi-generation"]["managed_by"], "rsi")
            self.assertEqual(studies["rsi-generation"]["source"], "release")
            self.assertEqual(revision, registry.registry()[2])

    def test_only_rsi_can_manage_a_study(self):
        document = copy.deepcopy(coin.registry())
        document["studies"][0]["managed_by"] = "usd"
        with self.assertRaises(ValueError):
            registry.validate(document)
        document["studies"][0]["managed_by"] = "rsi"
        registry.validate(document)

    def test_a_workspace_cannot_save_or_shadow_a_managed_study(self):
        with tempfile.TemporaryDirectory() as root:
            row = copy.deepcopy(coin.STUDY)
            with self.assertRaises(ValueError):
                registry.save_study(root, "lab", "ana", {**row, "managed_by": "rsi"}, None)
            with self.assertRaises(ValueError):
                registry.save_study(root, "lab", "ana", {**row, "id": "rsi-generation"}, None)
            self.assertEqual(registry.workspace_studies(root, "lab"), {})


class RevisionParameterTests(unittest.TestCase):
    PARAM = {"name": "supervisor", "type": "rsi_revision", "default": "", "doc": "The revision to evaluate."}

    def enable(self, root, names):
        path = Path(root) / "var/dozo/releases/research-components.json"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps({"schema_version": 1, "enabled": names}))

    def document(self, **changes):
        document = copy.deepcopy(coin.registry())
        document["studies"][0]["parameters"].append({**self.PARAM, **changes})
        return document

    def test_the_type_takes_only_an_empty_default_and_no_bounds_or_choices(self):
        registry.validate(self.document())
        for change in ({"default": "rsi-rev-" + "a" * 32}, {"default": "x"}, {"min": 0, "max": 1},
                       {"choices": ["a"]}, {"unit": "s"}):
            with self.assertRaises(ValueError, msg=change):
                registry.validate(self.document(**change))
        self.assertEqual(registry.check_value(self.PARAM, "rsi-rev-" + "b" * 32, 256), "rsi-rev-" + "b" * 32)
        for value in ("rsi-rev-short", "../x", 3, None):
            with self.assertRaises(ValueError, msg=value):
                registry.check_value(self.PARAM, value, 256)

    def test_a_release_entry_with_the_type_is_listed_only_while_rsi_is_installed(self):
        entry = self.document()["studies"][0]
        with tempfile.TemporaryDirectory() as root:
            self.assertFalse(registry.listed(root, entry))
            self.enable(root, [])
            self.assertFalse(registry.listed(root, entry))
            self.enable(root, ["rsi"])
            self.assertTrue(registry.listed(root, entry))
            (Path(root) / registry.research_components.RECEIPT).write_text("{")
            self.assertFalse(registry.listed(root, entry))
            self.assertTrue(registry.listed(root, coin.registry()["studies"][0]))

    def test_the_catalog_hides_the_entry_while_rsi_is_off(self):
        with tempfile.TemporaryDirectory() as root, tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / "studies.json"
            source.write_text(json.dumps(self.document()))
            with patch.object(registry, "SOURCE", source):
                self.assertNotIn("coin-flip", registry.catalog(root, "lab")[0])
                self.enable(root, ["rsi"])
                self.assertIn("coin-flip", registry.catalog(root, "lab")[0])

    def test_a_workspace_saves_the_type_only_while_rsi_is_installed(self):
        row = copy.deepcopy(coin.STUDY)
        row["parameters"].append(dict(self.PARAM))
        with tempfile.TemporaryDirectory() as root:
            with self.assertRaisesRegex(ValueError, "RSI is not installed."):
                registry.save_study(root, "lab", "ana", row, None)
            self.assertEqual(registry.workspace_studies(root, "lab"), {})
            self.enable(root, ["rsi"])
            self.assertEqual(registry.save_study(root, "lab", "ana", row, None), 1)
            self.enable(root, [])
            self.assertNotIn(row["id"], registry.catalog(root, "lab")[0])


if __name__ == "__main__":
    unittest.main()
