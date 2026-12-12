"""A method run grounds a host decision, is rescored on the host, and can be sealed without a checkpoint."""

import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import numpy as np

from dozo.scenes import SceneStore, runtime
from dozo.scenes.grasp_evidence import HoldWindow, verify_control
from dozo.scenes.method_target import target_center
from dozo.scenes.sealed_evaluation import reserve, validate
from dozo.scenes.tasks import GraspYellowCube

METHOD = {"id": "visual-target", "digest": "c" * 64, "policy": {"episode_wall_time_s": 1}}
# The camera looks straight down from 0.5 m above the cube. Optical axes are right, down, forward.
CAMERA = {"intrinsics": [[100, 0, 31.5], [0, 100, 31.5], [0, 0, 1]], "rgb_size_px": [64, 64],
          "world_from_color": [[1, 0, 0, .25], [0, -1, 0, 0], [0, 0, -1, .5], [0, 0, 0, 1]]}


class MethodRunTests(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        scene = SceneStore(self.root).save({"name": "Method", "objects": [
            {"id": key, "asset_id": asset, "position_m": [x, 0, 0], "scale": [1, 1, 1], "rotation_deg": [0, 0, 0]}
            for key, asset, x in (("arm", "roarm-m3", 0), ("a", "cube", .25))]})
        self.body = {"scene_id": scene["id"], "engine": "mujoco", "mode": "method", "method": "visual-target",
                     "task_id": GraspYellowCube.id}
        self.plan = {**runtime.plan_run(self.root, self.body), "method": METHOD, "capture_camera": CAMERA}
        self.plan["settings"]["image_size_px"] = [64, 64]

    def test_admission(self):
        for change in ({"method": "unknown"}, {"mode": "control"}, {"method": None}):
            body = {k: v for k, v in {**self.body, **change}.items() if v is not None}
            with self.subTest(change=change), self.assertRaises(ValueError):
                runtime.plan_run(self.root, body)

    def test_pixel_is_grounded_on_the_top_face(self):
        edge = self.plan["grasp"]["scene"]["cube_edge_m"]
        center = target_center(self.plan, {"u": 31.5, "v": 31.5})
        np.testing.assert_allclose(center, [.25, 0, edge / 2], atol=1e-9)
        moved = target_center(self.plan, {"u": 41.5, "v": 31.5})
        np.testing.assert_allclose(moved[0] - .25, .1 * (.5 - edge), atol=1e-9)

    def test_report_is_bound_to_the_host_decision(self):
        settings = self.plan["settings"]
        settings["demo_frames"] = settings["fps"]
        window = HoldWindow(self.plan, [.01, 0, True])
        rows = []
        for i in range(settings["demo_frames"]):
            samples = [[.09, 2, False]] * window.interval_steps
            window.extend(samples)
            rows.append(dict(frame=i, episode=settings["episodes"][0]["id"], target_joints_rad=[0] * 6, action=[0] * 6 + [1],
                             target_id="a", grasp_initial=window.initial, grasp_samples=samples,
                             state={"body_centers_m": {"a": [0, 0, .09]}}))
        (self.root / "trace.jsonl").write_text("".join(json.dumps(r) + "\n" for r in rows))
        decision = {"step": 0, "decision": {"arguments": {"found": True, "u": 3, "v": 4}}}
        (self.root / "policy-exchange").mkdir()
        (self.root / "policy-exchange/0.json").write_text(json.dumps(decision))
        report = dict(frames=len(rows), task_id=GraspYellowCube.id, target_id="a", metrics=window.metrics(),
                      method={"id": METHOD["id"], "digest": METHOD["digest"]}, decision=decision)
        self.assertTrue(report["metrics"]["task_success"])
        verify_control(self.root, self.plan, report)
        for change in ({"decision": {**decision, "step": 1}}, {"method": {"id": "visual-target", "digest": "d" * 64}}):
            with self.subTest(change=change), self.assertRaisesRegex(ValueError, "host decision"):
                verify_control(self.root, self.plan, {**report, **change})

    def test_sealed_reservation_uses_the_method_digest(self):
        family = {"id": "family", "revision": 3, "events": []}
        plan = {**self.plan, "world_binding": {"family_id": "family", "world_id": "variant-005"}}
        plan["sealed_evaluation"] = {"layout_sha256": validate(self.root, family, plan)}
        job = {"id": "scene-run-" + "1" * 32, "scene_id": plan["scene"]["id"], "task_id": GraspYellowCube.id,
               "engine": "mujoco", "plan_digest": "e" * 64, "method_id": METHOD["id"], "method_digest": METHOD["digest"]}

        class Store:
            def bind(_, family_id, event, receipt, revision):
                self.bound = (event, receipt)
        reserve(Store(), family, plan, job)
        event, receipt = self.bound
        self.assertEqual((event, receipt["checkpoint_id"], receipt["checkpoint_digest"]),
                         ("evaluation_reserved", "method:visual-target", METHOD["digest"]))
        family["events"].append({"event": event, "receipt": receipt})
        from dozo.scenes.worlds import WorldConflict
        with patch("dozo.scenes.evaluation_matrix.blocked_pairs", return_value=set()), self.assertRaises(WorldConflict):
            validate(self.root, family, plan)


if __name__ == "__main__":
    unittest.main()
