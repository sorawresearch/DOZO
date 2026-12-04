"""Closed-loop scene tests retain model identity, recorded settings, raw outputs, and measured outcomes."""

import hashlib
from io import BytesIO
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

import numpy as np
from PIL import Image
from scipy.spatial.transform import Rotation

from dozo.data.integrity import IntegrityError
from dozo.core.research_config import ConfigChanged
from dozo.scenes import SceneStore, policy_registry, runtime
from dozo.scenes.policy_rollout import joint_command
from dozo.scenes.tasks import SweepLeftReturn
from dozo.training import vla_runs


class ProbeArm:
    def control_joints(self):
        return np.zeros(6)

    def control_bounds(self):
        return np.array([[-1.0, 1.0]] * 5 + [[0.0, 0.75]])

    def tcp_for(self, joints):
        pose = np.eye(4)
        pose[:3, 3] = joints[:3]
        pose[:3, :3] = Rotation.from_rotvec([*joints[3:5], 0]).as_matrix()
        return pose


class ScenePolicyTests(unittest.TestCase):
    def setUp(self):
        area = tempfile.TemporaryDirectory()
        self.addCleanup(area.cleanup)
        self.root = Path(area.name)
        store = SceneStore(self.root)
        self.scene = store.save(
            {
                "name": "rollout",
                "objects": [
                    dict(
                        id="arm",
                        asset_id="roarm-m3",
                        position_m=[0, 0, 0],
                        rotation_deg=[0, 0, 0],
                        scale=[1, 1, 1],
                    )
                ],
            }
        )
        self.id = "vla-" + "a" * 32
        self.body = {
            "mode": "policy",
            "engine": "isaac",
            "scene_id": self.scene["id"],
            "robot_id": "arm",
            "checkpoint_id": self.id,
            "checkpoint_digest": "a" * 64,
        }

    def test_admission_requires_exact_model_version_and_robot(self):
        plan = runtime.plan_run(self.root, self.body)
        self.assertEqual(plan["robot_id"], "arm")
        for body in (
            {**self.body, "robot_id": None},
            {**self.body, "checkpoint_digest": "short"},
            {**self.body, "checkpoint_id": "train-bad"},
            {**self.body, "mode": "preview"},
        ):
            with self.assertRaises(ValueError):
                runtime.plan_run(self.root, body)
        with self.assertRaises(KeyError):
            runtime.launch(self.root, self.body, lambda refresh: {"ready": True})
        self.assertEqual(runtime.list_runs(self.root), [])

    def test_model_is_trained_in_the_correct_coordinates(self):
        folder = vla_runs.run_path(self.root, self.id)
        (folder / "inputs").mkdir(parents=True)
        (folder / "checkpoint").mkdir()
        source = {"scene_id": "scene-old", "scene_revision": "old"}
        vla_runs.write(
            folder / "inputs/demonstrations.json",
            {
                **source,
                "action_schema": policy_registry.ACTION_SCHEMA,
                "schema_version": 1,
                "instruction": SweepLeftReturn.instruction,
            },
        )
        source["manifest_sha256"] = vla_runs.file_digest(
            folder / "inputs/demonstrations.json"
        )
        job = {"artifact_digest": "a" * 64, "scene_input": source}
        config = {
            "scene_input": source,
            "input": "scene_demonstrations",
            "base_revision": "base",
        }
        vla_runs.write(
            folder / "checkpoint/normalization.json",
            {"action_schema": policy_registry.ACTION_SCHEMA},
        )
        with (
            patch.object(vla_runs, "checkpoint", return_value=job),
            patch.object(vla_runs, "snapshot", return_value=config),
        ):
            pinned = policy_registry.pin(self.root, self.id, "a" * 64)
            self.assertEqual(pinned["instruction"], SweepLeftReturn.instruction)
            self.assertEqual(pinned["task_id"], SweepLeftReturn.id)
            with self.assertRaises(ConfigChanged):
                policy_registry.pin(self.root, self.id, "b" * 64)
            vla_runs.write(
                folder / "checkpoint/normalization.json", {"action_schema": "libero"}
            )
            with self.assertRaises(IntegrityError):
                policy_registry.pin(self.root, self.id, "a" * 64)
            vla_runs.write(
                folder / "inputs/demonstrations.json", {"instruction": "Substituted"}
            )
            with self.assertRaises(IntegrityError):
                policy_registry.pin(self.root, self.id, "a" * 64)

    def test_native_ik_is_bounded_and_binary_jaw_respects_openvla_convention(self):
        cfg = runtime.plan_run(self.root, self.body)["settings"]["policy"]
        arm = ProbeArm()
        action = [1.0, 0, 0, 0, 0, 0.1, -1]
        q = joint_command(arm, action, cfg, 0.75, 0.0)
        self.assertGreater(q[0], 0.0)
        self.assertLessEqual(
            q[0], min(cfg["max_joint_step_rad"], cfg["max_translation_m"])
        )
        np.testing.assert_allclose(q[1:5], 0.0)
        self.assertEqual(q[-1], 0.75)
        action[-1] = 1
        self.assertEqual(joint_command(arm, action, cfg, 0.75, 0.0)[-1], 0.0)
        for invalid in ([0.0] * 7, [0.0] * 6 + [float("nan")], [0.0] * 6):
            with self.assertRaises(ValueError):
                joint_command(arm, invalid, cfg, 0.75, 0.0)

    def test_station_budget_bounds_jaw_in_both_directions(self):
        arm = ProbeArm()
        normal = dict(orientation_weight_m=.08, ik_damping_m=.01, max_translation_m=.005,
                      max_rotation_rad=.04, max_joint_step_rad=.08)
        output = joint_command(arm, [0,0,0,0,0,0,-1], normal, .75, 0, station=True)
        self.assertAlmostEqual(output[5], .08)
        arm.control_joints = lambda: output.copy()
        self.assertAlmostEqual(joint_command(arm,[0,0,0,0,0,0,1], normal,.75,0,station=True)[5],0)

    def test_model_dependencies_survive_terminal_runs_and_archiving(self):
        row = {
            "kind": "adapter",
            "scene_input": {"scene_id": "recorded"},
            "card": {},
            "files": [{"bytes": 99}],
            "state": "completed",
        }
        self.assertTrue(policy_registry.eligibility(row)["compatible"])
        for changes in (
            {"kind": "dynamics"},
            {"scene_input": None},
            {"card": {"trashed": True}},
            {"files": []},
            {"state": "failed"},
        ):
            self.assertFalse(
                policy_registry.eligibility({**row, **changes})["compatible"]
            )
        folder = runtime.run_folder(self.root, "scene-run-" + "b" * 32)
        folder.mkdir(parents=True)
        runtime.write(
            folder / "job.json",
            {
                "id": folder.name,
                "mode": "policy",
                "checkpoint_id": self.id,
                "state": "completed",
            },
        )
        self.assertEqual(
            policy_registry.dependencies(self.root), {self.id: folder.name}
        )

    def test_finalization_cross_checks_the_renderer_against_the_policy_process(self):
        folder = self.root / "native"
        exchange = folder / "policy-exchange"
        exchange.mkdir(parents=True)
        plan = runtime.plan_run(self.root, self.body)
        plan["settings"]["policy"]["steps"] = 1
        plan["settings"]["image_size_px"] = [2, 2]
        plan["policy_runtime"] = {"python": sys.executable}
        model = {
            "id": self.id,
            "digest": "a" * 64,
            "task_id": SweepLeftReturn.id,
            "instruction": SweepLeftReturn.instruction,
        }
        plan["checkpoint"] = model
        rgb = np.zeros((2, 2, 3), dtype=np.uint8)
        image = BytesIO()
        Image.fromarray(rgb).save(image, format="PNG")
        reply = {
            "step": 0,
            "rgb_sha256": hashlib.sha256(image.getvalue()).hexdigest(),
            "pixels_sha256": hashlib.sha256(rgb.tobytes()).hexdigest(),
            "token_ids": [30000] * 7,
            "normalized": [0.0] * 7,
            "action": [0.0] * 6 + [-1.0],
            "inference_ms": 1.2,
        }
        pose = np.eye(4)
        pose[0, 3] = 0.3
        row = {
            **reply,
            "checkpoint_id": self.id,
            "measured_action": reply["action"],
            "target_joints_rad": [0.0] * 6,
            "tcp_before_world": pose.tolist(),
            "tcp_after_world": pose.tolist(),
            "metrics": {
                "policy_steps": 1,
                "task_success": False,
                "tcp_path_length_m": 0.0,
                "max_excursion_m": 0.0,
                "left_excursion_m": 0.0,
                "return_error_m": 0.0,
                "mean_tracking_error_m": 0.0,
                "mean_inference_ms": 1.2,
            },
        }
        vla_runs.write(folder / "plan.json", plan)
        (exchange / "0.png").write_bytes(image.getvalue())
        vla_runs.write(exchange / "0.json", reply)
        (folder / "frame.jpg").write_bytes(b"frame")
        (folder / "replay.mp4").write_bytes(b"fixture")
        arrays = dict(
            rgb=rgb[None],
            final_rgb=rgb,
            predicted_action=np.array([reply["action"]]),
            target_joints_rad=np.zeros((1, 6)),
            measured_action=np.array([row["measured_action"]]),
        )
        np.savez_compressed(folder / "rollout.npz", **arrays)
        # Media decoding is independently exercised on both native GPU runtimes.
        # The integrity fixture isolates the NPZ and inference/physics records.
        probe = self.root / "ffprobe"
        meta = {
            "streams": [
                {"width": 2, "height": 2, "nb_read_frames": "2", "codec_name": "h264"}
            ]
        }
        probe.write_text(
            "#!" + sys.executable + "\nprint(" + repr(json.dumps(meta)) + ")\n"
        )
        probe.chmod(0o755)

        def publish_report():
            (folder / "trace.jsonl").write_text(json.dumps(row) + "\n")
            vla_runs.write(
                folder / "report.json",
                {
                    "checkpoint": model,
                    "instruction": model["instruction"],
                    "task_id": model["task_id"],
                    "mode": "policy",
                    "engine": "isaac",
                    "scene_id": self.scene["id"],
                    "frames": 2,
                    "image_size_px": [2, 2],
                    "metrics": row["metrics"],
                    "artifacts": {
                        key: vla_runs.file_digest(folder / key)
                        for key in ("trace.jsonl", "rollout.npz", "replay.mp4")
                    },
                },
            )

        publish_report()
        with patch.dict(
            os.environ, {"PATH": str(self.root) + os.pathsep + os.environ["PATH"]}
        ):
            self.assertIsNone(runtime.finish(folder, plan))
            for damaged in (
                {**arrays, "rgb": np.ones_like(arrays["rgb"])},
                {
                    **arrays,
                    "predicted_action": np.ones_like(arrays["predicted_action"]),
                },
            ):
                np.savez_compressed(folder / "rollout.npz", **damaged)
                publish_report()
                with self.assertRaisesRegex(IntegrityError, "Invalid policy archive"):
                    runtime.finish(folder, plan)
            (folder / "rollout.npz").write_bytes(b"not an archive")
            publish_report()
            with self.assertRaisesRegex(IntegrityError, "Invalid policy archive"):
                runtime.finish(folder, plan)
            self.assertTrue((exchange / "0.png").is_file())
        row["action"] = [1.0] * 7
        publish_report()
        with self.assertRaisesRegex(IntegrityError, "policy prediction"):
            runtime.finish(folder, plan)
