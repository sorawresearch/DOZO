"""Scientific parity checks for the frozen yellow-cube grasp protocol."""
from copy import deepcopy
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from xml.etree import ElementTree as ET

from dozo.simulation.grasp_settings import (
    CONFIG_PATH, archive_grasp_settings, grasp_revision, load_grasp_settings, passed_grasp, validate_grasp_settings,
)
from dozo.robot_learning.evaluation.archive import experiment_record, summarize_records

BASE = Path(__file__).resolve().parents[1]


class GraspSettingsTest(unittest.TestCase):
    def setUp(self):
        self.settings = load_grasp_settings(CONFIG_PATH)

    def test_task_protocol_thresholds_and_native_clock(self):
        evaluation = self.settings["evaluation"]
        self.assertTrue(passed_grasp(evaluation, 50.0, 0.95, 0))
        for measurement in [(49.99999, 1, 0), (100, .949999, 0), (100, 1, 1)]:
            self.assertFalse(passed_grasp(evaluation, *measurement))
        for key, expected, frames in [("isaac", [480, 384, 288, 480, 240], 16),
                                       ("mujoco", [750, 600, 350, 750, 500], 25)]:
            engine = self.settings[key]
            durations = engine["phase_seconds"] + [self.settings["motion"]["hold_seconds"]]
            self.assertEqual([round(t * engine["physics_hz"]) for t in durations], expected)
            self.assertEqual(engine["physics_hz"] // engine["render_fps"], frames)

    def test_changed_protocol_read_from_launch_snapshot_and_pinned(self):
        tuned = deepcopy(self.settings)
        tuned["evaluation"]["min_lift_mm"] = 65
        with TemporaryDirectory() as folder:
            folder = Path(folder)
            plan = folder / "launch.json"
            plan.write_text(json.dumps({"grasp": tuned, "preset": "isaac-grasp"}))
            with patch.dict("os.environ", {"DOZO_GRASP_CONFIG": str(plan)}):
                resolved = load_grasp_settings()
                revision = archive_grasp_settings(folder, resolved)
            self.assertEqual(resolved, load_grasp_settings(folder / "grasp-config.json"))
            self.assertNotEqual(revision, grasp_revision(self.settings))
            self.assertFalse(passed_grasp(resolved["evaluation"], 60, 1.0, 0))
            row = {"id": "r", "simulator":"isaac", "task":"yellow_cube_grasp", "state":"finished"}
            records = [experiment_record(row, {"status":"grasp_passed","grasp_config_revision":rev}, "agent")
                       for rev in (None, revision, grasp_revision(self.settings))]
            self.assertEqual(len(summarize_records(records)["by_method"]), 3)
        for section, name, wrong in (("isaac", "render_fps", 17), ("scene", "image_size_px", [639, 480]),
                                     ("evaluation", "min_bilateral_fraction", 1.01),
                                     ("motion", "ik_axis_weights", [1])):
            invalid = deepcopy(self.settings)
            invalid[section][name] = wrong
            with self.assertRaises(ValueError):
                validate_grasp_settings(invalid)

    def test_mujoco_scene_uses_physics_and_camera_values_from_same_snapshot(self):
        from simulation.mujoco.model import make_scene
        settings = deepcopy(self.settings)
        settings["mujoco"].update(physics_hz=1000, overhead_fovy_deg=44, solver_iterations=61)
        settings["scene"].update(cube_mass_kg=.012, image_size_px=[512, 384])
        with TemporaryDirectory() as folder:
            output = Path(folder) / "scene.xml"
            desc = BASE / "third_party/roarm_ws/src/roarm_main/roarm_description"
            make_scene(desc, output, validate_grasp_settings(settings))
            root = ET.parse(output)
            self.assertAlmostEqual(float(root.find("option").get("timestep")), .001)
            self.assertEqual(root.find("option").get("iterations"), "61")
            self.assertEqual(root.find("visual/global").get("offheight"), "384")
            self.assertEqual(root.find(".//camera[@name='top']").get("fovy"), "44")
            self.assertEqual(float(root.find(".//geom[@name='yellow']").get("mass")), .012)
