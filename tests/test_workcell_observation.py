"""Physical snapshot grounding, with the external model replaced by a scripted session for tests."""

import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from PIL import Image

from dozo.robot_learning.policies.agentic_robotics.workcell_observation import read_observation, run


class WorkcellObservationTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.folder = Path(temp.name)
        self.write("capture.json", {"snapshot_unix_s": 70.5, "cloud_published_unix_s": 70.2})
        self.write("cloud-meta.json", {"depth_frame_number": 421.0, "coordinate_frame": "color_optical",
                   "units": "metres", "aligned_depth_intrinsics": {"width": 8, "height": 6}})
        self.arm = {"online": True, "received_at": 70.1, "age_s": 0.2,
                    "sample": {"T": 1051, **dict.fromkeys("bsetrg", 0.0)}}
        self.write_status()
        Image.new("RGB", (8, 6), "yellow").save(self.folder / "cloud-rgb.jpg")

    def write(self, name, data):
        (self.folder / name).write_text(json.dumps(data))

    def write_status(self):
        self.write("monitor-status.json", {"updated_unix_s": 70.3, "arms": {"arm_A": self.arm}})

    def model_run(self, name, u, v):
        def decide(observation, feedback, turn):
            image, = observation.images
            self.assertEqual((image.shape, image.data), ((6, 8, 3), (self.folder / "cloud-rgb.jpg").read_bytes()))
            self.assertIsNone(feedback)
            self.assertEqual(turn, 0)
            return {"name": name, "arguments": {"observation_id": observation.state["observation_id"], "u": u, "v": v,
                                               "description": "Controlled model response."}}

        with patch("dozo.robot_learning.policies.agentic_robotics.agentic_policy_base.agentic_policy_transport.make_decider", return_value=decide) as create:
            config = {"provider": "codex", "model": "test-model", "effort": "medium", "episode_wall_time_s": 60}
            result = run(self.folder, config, "test-codex", target="test object", camera_name="tabletop")
            self.assertEqual(create.call_args.args[0]["codex_bin"], "test-codex")
            self.assertEqual(set(create.call_args.args[2]), {"hold", "select_target"})
            return result

    def test_selection_preserves_frame_and_evidence(self):
        result = self.model_run("select_target", 5, 3)
        self.assertEqual(result["decision"], {"found": True, "u": 5, "v": 3, "description": "Controlled model response."})
        self.assertEqual((result["frame"], result["motor_commands"], result["actuated"]), (421, 0, False))
        self.assertGreaterEqual(result["model_timing"]["request_elapsed_s"], 0)
        self.assertEqual(result, json.loads((self.folder / "result.json").read_text()))
        trace = [json.loads(line) for line in (self.folder / "turns.jsonl").read_text().splitlines()]
        self.assertEqual([row["event"] for row in trace], ["protocol", "observation", "decision", "feedback"])
        self.assertEqual(trace[1]["data"]["rgb_shapes"], {"tabletop": [6, 8, 3]})
        with self.assertRaises(FileExistsError):
            self.model_run("hold", -1, -1)

    def test_hold_is_a_valid_non_detection(self):
        self.arm["online"] = False
        self.write_status()
        result = self.model_run("hold", -1, -1)
        self.assertEqual((result["selected_tool"], result["decision"]["found"], result["motor_commands"]), ("hold", False, 0))

    def test_offline_arm_cannot_accept_target_and_records_rejection(self):
        self.arm["sample"].pop("s")
        self.write_status()
        with self.assertRaisesRegex(ValueError, "No valid annotation"):
            self.model_run("select_target", 1, 3)
        result = json.loads((self.folder / "result.json").read_text())
        self.assertEqual((result["status"], result["motor_commands"]), ("failed", 0))
        self.assertIn("tool_rejected", json.loads((self.folder / "turns.jsonl").read_text().splitlines()[-1])["data"])

    def test_feedback_freshness_uses_receipt_and_snapshot_clocks(self):
        for received, age in ((68.5, .2), (71, .2), (70.1, float("nan")), (None, 0), (70.1, -1)):
            with self.subTest(received=received, age=age):
                self.arm.update(received_at=received, age_s=age)
                self.write_status()
                state = read_observation(self.folder).state
                self.assertFalse(state["arm"]["feedback_valid_at_capture"])
                self.assertIsNone(state["arm"]["joints_rad"])
                json.dumps(state, allow_nan=False)

    def test_instance_selection_uses_the_requested_feedback(self):
        self.write("monitor-status.json", {"updated_unix_s": 70.3, "arms": {
            "feeder": {**self.arm, "online": False}, "picker": self.arm}})
        with self.assertRaisesRegex(ValueError, "arm-id"):
            read_observation(self.folder)
        obs = read_observation(self.folder, arm_id="feeder", camera_name="inspection")
        self.assertEqual(obs.images[0].name, "inspection")
        self.assertEqual(obs.state["arm"]["id"], "feeder")
        self.assertFalse(obs.state["arm"]["feedback_valid_at_capture"])

    def test_mismatched_dimensions_and_old_telemetry_are_rejected(self):
        Image.new("RGB", (6, 8), "yellow").save(self.folder / "cloud-rgb.jpg")
        with self.assertRaisesRegex(ValueError, "dimensions"):
            read_observation(self.folder)
        self.write("capture.json", {"snapshot_unix_s": 90, "cloud_published_unix_s": 89.5})
        with self.assertRaisesRegex(ValueError, "fresh capture"):
            read_observation(self.folder)
