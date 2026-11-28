"""The archive export, evaluation and field profiles share one visible trial population."""

import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from workbench_insights import run_insights


class InsightsTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.archives = self.root / "var/runs"
        self.rows = []

    def add(self, preset, task, state, result, **metadata):
        run_id = f"web-{preset}-{len(self.rows):012x}"
        folder = self.archives / run_id
        folder.mkdir(parents=True)
        if result is not None:
            (folder / "result.json").write_text(json.dumps(result))
        row = dict(id=run_id, source="web", simulator="robodojo", preset=preset,
                   task=task, state=state, trashed=False)
        row.update(metadata)
        self.rows.append(row)
        return folder

    def test_rate_and_missing_measurements(self):
        self.add("policy", "build_tower", "finished", dict(
            native_success=True, valid_for_success_rate=True, decisions=0, model="model-a"))
        self.add("policy", "build_tower", "finished", dict(
            native_success=False, valid_for_success_rate=True, decisions=2, model="model-a"))
        self.add("policy", "build_tower", "finished", dict(
            native_success=None, valid_for_success_rate=False, status="budget_censored",
            native_control_steps=8, model="model-a"))
        self.add("preview", "build_tower", "finished", dict(
            native_success=False, valid_for_success_rate=True, native_control_steps=35))
        self.add("policy", "build_tower", "finished", dict(
            native_success=True, valid_for_success_rate=True), trashed=True)
        self.add("policy", "build_tower", "failed", None, requested_model="never-called")
        data = run_insights(self.root, self.rows)
        self.assertEqual((data["runs"], data["scored"], data["successes"], data["success_rate"]), (5, 2, 1, 0.5))
        by_model = next(g for g in data["by_method"] if g["model"] == "model-a")
        self.assertEqual((by_model["runs"], by_model["success_rate"]), (3, 0.5))
        fields = {f["name"]: f for f in data["fields"]}
        self.assertEqual((fields["decisions"]["mean"], fields["decisions"]["count"], fields["decisions"]["missing"]), (1, 2, 3))
        self.assertEqual(fields["minimum_hold_lift_mm"]["dtype"], "empty")

    def test_legacy_missing_final_result_and_symlink(self):
        folder = self.add("isaac-grasp", "yellow_cube_grasp", "finished", None, simulator="isaac")
        external = self.root / "other.json"
        external.write_text('{"status":"grasp_passed"}')
        (folder / "result.json").symlink_to(external)
        data = run_insights(self.root, self.rows)
        self.assertIsNone(data["success_rate"])
        self.assertEqual(data["scored"], 0)

    def test_independent_grasp_evaluators_and_open_jaw_controls(self):
        self.add("isaac-grasp", "yellow_cube_grasp", "finished", dict(status="grasp_passed"),
                 simulator="isaac", method="Grasp controller")
        self.add("mujoco", "yellow_cube_grasp", "finished", dict(status="grasp_failed"),
                 simulator="mujoco", method="Open-jaw control")
        self.add("workcell", "d455_reconstruction", "finished", dict(status="localization_verified"), simulator="isaac")
        data = run_insights(self.root, self.rows)
        rates = {(g["simulator"], g["task"], g["method"]): g["success_rate"] for g in data["by_method"]}
        self.assertEqual(rates[("isaac", "yellow_cube_grasp", "Grasp controller")], 1)
        self.assertEqual(rates[("mujoco", "yellow_cube_grasp", "Open-jaw control")], 0)
        self.assertEqual(sum(rate is None for rate in rates.values()), 1)


    def test_export_and_profiles_use_the_same_visible_native_results(self):
        self.add("isaac-grasp", "yellow_cube_grasp", "finished", dict(
            status="grasp_passed", minimum_hold_lift_mm=37.5, decisions=0,
            bilateral_hold_fraction=1, model="recorded"), simulator="isaac", requested_model="requested")
        self.add("isaac-grasp", "yellow_cube_grasp", "failed", dict(
            minimum_hold_lift_mm=float("nan"), bilateral_hold_fraction=True,
            pair_delta_mm=float("inf")), simulator="isaac", requested_model="requested")
        self.add("isaac-grasp", "yellow_cube_grasp", "finished", dict(
            minimum_hold_lift_mm=21), simulator="isaac", trashed=True)
        data = run_insights(self.root, self.rows)
        self.assertEqual([record["id"] for record in data["records"]],
                         [self.rows[0]["id"], self.rows[1]["id"]])
        passed, failed = data["records"]
        self.assertEqual((passed["model"], passed["outcome"], passed["measurements"]),
                         ("recorded", True, dict(decisions=0, minimum_hold_lift_mm=37.5, bilateral_hold_fraction=1)))
        self.assertEqual((failed["model"], failed["outcome"], failed["measurements"]), (None, None, {}))
        profiles = {field["name"]: field for field in data["fields"]}
        self.assertEqual(profiles["minimum_hold_lift_mm"],
                         dict(name="minimum_hold_lift_mm", dtype="float", count=1, missing=1,
                              minimum=37.5, maximum=37.5, mean=37.5, std=0, unique=1))
        self.assertEqual(profiles["pair_delta_mm"], dict(name="pair_delta_mm", dtype="empty", count=0, missing=2))
        # Missing values in the export stay JSON-safe and cannot silently become zero.
        json.dumps(data, allow_nan=False)

    def test_empty_archive_remains_unscored(self):
        data = run_insights(self.root, self.rows)
        self.assertEqual((data["runs"], data["scored"], data["success_rate"]), (0, 0, None))
        self.assertEqual(data["records"], [])
        self.assertEqual(len(data["fields"]), 6)
        self.assertTrue(all(f["count"] == f["missing"] == 0 for f in data["fields"]))
