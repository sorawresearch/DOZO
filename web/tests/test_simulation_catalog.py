"""Native launch contracts, site overrides, archival integrity and model admission."""

import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "web"), str(ROOT / "simulation/deploy")]
from dozo.robot_learning.policies.agentic_robotics.profile import load_policy
from simulation_catalog import get_catalog, resolve_method, resolve_task, launch_plan, load_catalog, digest
from simulation_profile import ALTERNATE_MODEL, DEFAULT_MODEL, configured_catalog
import web_run


class CatalogTest(unittest.TestCase):
    def test_menu_routes_only_supported_combinations(self):
        catalog = get_catalog()
        self.assertEqual({s["id"] for s in catalog["simulators"]}, {"isaac", "mujoco"})
        self.assertEqual([s["id"] for s in catalog["archive_simulators"]], ["robodojo"])
        for sim in catalog["simulators"]:
            for task in sim["tasks"]:
                for method in task["methods"]:
                    self.assertEqual(resolve_task(method["preset"], task["id"]), task["id"])
        with self.assertRaises(ValueError):
            resolve_task("isaac-grasp", "unknown-task")

    def test_five_native_routes_pin_model_and_readable_measurements(self):
        with configured_catalog():
            for preset, method in [
                ("workcell", "visual-target"), ("isaac-grasp", "agentic_policy_base"),
                ("isaac-grasp", "open-jaw"), ("mujoco", "visual-target"), ("mujoco", "open-jaw"),
            ]:
                with self.subTest(preset=preset, method=method), tempfile.TemporaryDirectory() as tmp:
                    root = Path(tmp)
                    run_id = f"web-{preset}-123456abcdef"
                    run = root / "var/runs" / run_id
                    run.mkdir(parents=True)
                    (root / "logs").mkdir()
                    (run / "result.json").write_text('{"status":"finished"}')
                    task = resolve_task(preset)
                    env = {"DOZO_SIM_TASK": task, "DOZO_SIM_LOCK_FDS": "1", "DOZO_SIM_METHOD": method,
                           "DOZO_SIM_MODEL": ALTERNATE_MODEL}
                    with patch.object(web_run, "ROOT", root), patch.dict(os.environ, env, clear=True), \
                            patch.object(web_run.subprocess, "run") as launch:
                        self.assertTrue(web_run.execute(preset, run_id))
                    snapshot = json.loads((root / "logs" / (run_id + ".launch.json")).read_bytes())
                    report = json.loads((root / "logs" / (run_id + ".json")).read_bytes())
                    self.assertEqual((report["method_id"], report["model"]), (method, ALTERNATE_MODEL))
                    self.assertEqual(snapshot, launch_plan(preset, task, method, ALTERNATE_MODEL))
                    self.assertEqual(report["recording_sha256"], digest(report["recording"]))
                    self.assertEqual(report["recording"]["launch_digest"], digest(snapshot))
                    self.assertIn("result", report["recording"]["artifacts"])
                    runtime_env = launch.call_args.kwargs["env"]
                    self.assertEqual(json.loads(Path(runtime_env["DOZO_SIM_CONFIG"]).read_bytes()), snapshot["protocol"])
                    self.assertEqual(runtime_env["DOZO_GPU_INDEX"], str(snapshot["execution"]["gpu_index"]))
                    command = launch.call_args.args[0]
                    self.assertEqual("--open-jaw" in command, method == "open-jaw")
                    self.assertEqual("--agentic-policy-base" in command, method == "agentic_policy_base")

    def test_private_partial_override_is_offered_and_does_not_override_a_pinned_model(self):
        with configured_catalog(default=None, models=()) as source:
            first = load_catalog(source)[0]
            with self.assertRaisesRegex(ValueError, "Configure a vision model"):
                launch_plan("mujoco", "yellow_cube_grasp", "open-jaw", None)
            local = source / "robot_learning/policies/agentic_robotics/agentic_policy_base/policy.local.json"
            local.parent.mkdir(parents=True, exist_ok=True)
            local.write_text(json.dumps({"model": DEFAULT_MODEL, "models": [ALTERNATE_MODEL]}))
            menu, _, policy, _, _ = load_catalog(source)
            self.assertNotEqual(first["revision"], menu["revision"])
            for sim in menu["simulators"]:
                for task in sim["tasks"]:
                    for method in task["methods"]:
                        self.assertEqual((method["models"], method["default_model"]), ([ALTERNATE_MODEL, DEFAULT_MODEL], DEFAULT_MODEL))
            self.assertEqual(policy["provider"], "codex")
            pinned = source / "frozen.json"
            pinned.write_text(json.dumps({**policy, "model": ALTERNATE_MODEL}))
            with patch.dict(os.environ, {"DOZO_SIM_CONFIG": str(pinned)}):
                self.assertEqual(load_policy(config_dir=source)["model"], ALTERNATE_MODEL)
                self.assertEqual(load_catalog(source)[2]["model"], DEFAULT_MODEL)
            local.write_text(json.dumps({"invalid": "unexpected"}))
            with self.assertRaisesRegex(ValueError, "Unknown policy override"):
                load_catalog(source)

    def test_bad_method_and_model_rejected_and_valid_override_resolves(self):
        with configured_catalog(default=None):
            with self.assertRaises(KeyError):
                resolve_method("workcell", "d455_reconstruction", "unlisted")
            with self.assertRaises(ValueError):
                resolve_method("mujoco", "yellow_cube_grasp", "open-jaw", "unlisted")
            plan = launch_plan("mujoco", "yellow_cube_grasp", "visual-target", ALTERNATE_MODEL)
            self.assertEqual(plan["protocol"]["model"], ALTERNATE_MODEL)

    def test_pinned_launch_is_independent_of_live_catalog_and_tampering_stops_execution(self):
        with configured_catalog(), tempfile.TemporaryDirectory() as tmp:
            root, run_id = Path(tmp), "web-mujoco-123456abcdef"
            logs = root / "logs"
            logs.mkdir()
            plan = launch_plan("mujoco", "yellow_cube_grasp", "open-jaw", None)
            pin = logs / (run_id + ".launch.json")
            pin.write_text(json.dumps(plan))
            run = root / "var/runs" / run_id
            run.mkdir(parents=True)
            (run / "result.json").write_text('{"status":"finished"}')
            env = {"DOZO_SIM_LOCK_FDS": "1", "DOZO_LAUNCH_DIGEST": digest(plan)}
            with patch.object(web_run, "ROOT", root), patch.dict(os.environ, env, clear=True), \
                    patch.dict(sys.modules, {"simulation_catalog": None}), patch.object(web_run.subprocess, "run") as launch:
                self.assertTrue(web_run.execute("mujoco", run_id))
                launch.assert_called_once()
                launch.reset_mock()
                pin.write_text(json.dumps({**plan, "task": "another-task"}))
                self.assertFalse(web_run.execute("mujoco", run_id))
                launch.assert_not_called()
            self.assertIn("integrity check", json.loads((logs / (run_id + ".json")).read_bytes())["error"])
