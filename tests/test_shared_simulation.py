"""Cross-track observation/transition contracts and calibrated geometry."""

import json
from pathlib import Path
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np
from PIL import Image

from dozo.core.geometry import locate
from dozo.simulation.robodojo import CAMERAS, RoboDojoSession
from dozo.robot_learning.world_models.transitions import transitions


class SharedSimulationTests(unittest.TestCase):
    def test_public_observation_and_native_clock(self):
        calibration = {name: {"resolution": [6, 4]} for name in CAMERAS}
        image = np.arange(72, dtype=np.uint8).reshape(4, 6, 3)
        raw = dict(
            observation_id="episode:0",
            step_id=0,
            camera_calibration=calibration,
            images={n: image for n in CAMERAS},
            native_terminal=False,
            object_truth="private",
        )
        env = RoboDojoSession(SimpleNamespace(observation=raw))
        obs = env.observe()
        self.assertNotIn("object_truth", obs.state)
        self.assertEqual([i.shape for i in obs.images], [(4, 6, 3)] * 3)
        with self.assertRaisesRegex(ValueError, "advanced"):
            env.move({"observation_id": "stale"})

        with tempfile.TemporaryDirectory() as tmp:
            sim = Path(tmp)
            (sim / "native_result.json").write_text(
                json.dumps({"native_control_steps": 2})
            )
            for i in range(3):
                directory = sim / "observations" / f"{i:06d}"
                directory.mkdir(parents=True)
                (directory / "state.json").write_text(
                    json.dumps({"camera_calibration": calibration, "step_id": i})
                )
                Image.fromarray(image + i).save(directory / "cam_high.png")
            records = [dict(step=i, command=[i] * 14) for i in (1, 2)]
            log = sim / "actions.jsonl"
            log.write_text("".join(json.dumps(a) + "\n" for a in records))
            samples = list(transitions(sim))
            np.testing.assert_array_equal(samples[0][1], image)
            np.testing.assert_array_equal(samples[1][1], samples[0][3])
            np.testing.assert_array_equal(samples[1][2], [2] * 14)
            np.testing.assert_array_equal(samples[1][3], image + 2)
            log.write_text(json.dumps(records[-1]))
            with self.assertRaisesRegex(ValueError, "Nonconsecutive"):
                list(transitions(sim))

    def test_vla_cli_uses_recorded_wrist_image_and_instruction(self):
        from dozo.robot_learning.policies.vla.openvla.openvla_inference import main

        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            name = "cam_right_wrist"
            state = {
                "instruction": "pick up the block",
                "camera_calibration": {name: {"resolution": [7, 3]}},
            }
            (directory / "state.json").write_text(json.dumps(state))
            image = np.arange(63, dtype=np.uint8).reshape(3, 7, 3)
            Image.fromarray(image).save(directory / (name + ".png"))
            with patch("dozo.robot_learning.policies.vla.openvla.openvla_inference.predict_openvla_action", return_value={}) as predict, patch(
                "builtins.print"
            ):
                main(["--observation", str(directory), "--camera", name])
            _, actual, instruction = predict.call_args.args
            np.testing.assert_array_equal(np.asarray(actual), image)
            self.assertEqual(instruction, state["instruction"])

    def test_ray_triangulates_known_point_and_reports_invalid_geometry(self):
        def camera(x):
            transform = np.eye(4)
            transform[0, 3] = x
            return {
                "camera_to_environment": transform,
                "intrinsic": [[100, 0, 50], [0, 100, 40], [0, 0, 1]],
                "resolution": [100, 80],
            }

        history = {0: {"camera_calibration": {"a": camera(0), "b": camera(0.1)}}}
        a = {"camera": "a", "step": 0, "pixel_xy": [50, 40]}
        def result(xy):
            return locate({"first": a, "second": {**a, "camera": "b", "pixel_xy": xy} if xy else None}, history)

        ray = result(None)
        self.assertFalse(ray["metric_position_available"])
        np.testing.assert_allclose(ray["ray_direction"], [0, 0, 1])
        # With a 0.1 m baseline and 100 px focal length, a 10 px disparity
        # reconstructs a point exactly one metre from the left camera.
        matched = result([40, 40])
        self.assertTrue(matched["metric_position_available"])
        np.testing.assert_allclose(matched["position"], [0, 0, 1], atol=1e-10)
        self.assertIn("parallax_too_small", result([49, 40])["rejection_reasons"])
        self.assertIn("intersection_behind_camera", result([60, 40])["rejection_reasons"])
        self.assertIn("ray_residual_too_large", result([40, 48])["rejection_reasons"])
