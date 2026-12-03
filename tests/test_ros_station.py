"""Non-actuating ROS station contract tests. All topics, services, actions and encoders are fakes."""
import json
from threading import Lock
import time
from types import SimpleNamespace as NS
import unittest
from unittest.mock import MagicMock

import numpy as np

from dozo.robot_learning.robots.ros_station import RosStation
from dozo.robot_learning.robots.station_motion import commissioned, jaw_target, policy_tool_offset, target_pose, trajectory_points
from dozo.core.paths import CONFIG_DIR


def point(positions):
    return NS(positions=positions, velocities=[1.]*5, accelerations=[1.]*5,
              effort=[], time_from_start=NS(sec=0, nanosec=0))


class RosStationTest(unittest.TestCase):
    def setUp(self):
        self.cfg = json.loads((CONFIG_DIR / "project/physical-station.example.json").read_text())
        self.cfg["commissioned"] = True
        self.package = {
            "schema": "dozo.physical.handover.v1", "execution_blockers": [], "real_validation": "pending",
            "world_id": "reference", "scene_id": "scene-test", "policy_tcp": {
                "parent_link":"link5", "translation_m":[0,0,.113], "rotation_xyzw":[0,0,0,1]},
            "device_model": "roarm-m3", "device_id": self.cfg["device_id"], "capture_device_id": self.cfg["camera_id"],
            "calibration": {"id": self.cfg["calibration_id"], "camera_serial": self.cfg["camera_serial"]},
            "driver": "ros2_moveit", "world_from_base": np.eye(4).tolist(),
            "driver_base_frame": "base_link", "driver_base_from_color": np.eye(4).tolist(),
            "reference_scene_id": "scene-test", "base_registration_sha256": "d"*64,
            "limits": json.loads((CONFIG_DIR / "project/physical-transfer.json").read_text()),
        }
        self.q = [0.0, 0.4, 1.0, 0.4, 0.0, 0.4]
        self.package["policy_initial_state"] = dict(joint_names=list(self.cfg["joint_names"]),
            joints_rad=[*self.q[:5], .5], jaw_open_rad=.85, jaw_closed_rad=.1)
        from fixture_qualified_handover import qualify
        qualify(self.package, self.cfg)
        self.limits = self.package["limits"]

    def test_admission_rejects_wrong_hardware_default_template_and_command_bus(self):
        commissioned(self.cfg, self.package)
        for bad in (dict(self.cfg, commissioned=False), dict(self.cfg, camera_serial="another"),
                    dict(self.cfg, measured_joints_topic="joint_states"), dict(self.cfg, namespace="/"),
                    dict(self.cfg, deadman_publisher="/arm_b/other"),
                    dict(self.cfg, joint_names=self.cfg["joint_names"][::-1])):
            with self.assertRaises(ValueError):
                commissioned(bad, self.package)

    def test_staged_offline_capability_report_and_exact_local_receipt(self):
        import os
        from pathlib import Path
        import subprocess
        import sys
        from tempfile import TemporaryDirectory
        from scripts.stage_modules import ROOT, stage
        from dozo.data.integrity import digest_json
        with TemporaryDirectory() as path:
            temp = Path(path)
            stage(ROOT, temp, station=True)
            profile = temp / "commissioned.json"
            profile.write_text(json.dumps(self.cfg))
            proc = subprocess.run([sys.executable, "-m", "dozo.hardware.deployment.station_protocol",
                                   "--commissioning", str(profile)], cwd=temp/"workcell-policy",
                                  env=dict(os.environ, PYTHONPATH=""), check=True, capture_output=True, text=True)
            report = json.loads(proc.stdout)
        self.assertEqual(report["supported_handover_versions"], [2])
        self.assertEqual(report["commissioning_sha256"], digest_json(self.cfg))
        self.assertNotIn("namespace", report)
        commissioned(self.cfg, self.package)
        changed = dict(self.cfg, deadman_timeout_s=self.cfg["deadman_timeout_s"]/2)
        with self.assertRaisesRegex(ValueError, "profile differs"):
            commissioned(changed, self.package)

    def test_world_delta_rotates_back_into_base_and_jaw_increments(self):
        world = np.eye(4)
        world[:2,:2] = [[0,-1],[1,0]]
        xyz, quat = target_pose(np.eye(4), [.004,0,0,0,0,.03,1], world)
        np.testing.assert_allclose(xyz, [0,-.004,0])
        np.testing.assert_allclose(quat, [0,0,np.sin(.015),np.cos(.015)])
        self.assertAlmostEqual(jaw_target(self.cfg, self.limits, .5, 1), .42)
        self.assertAlmostEqual(jaw_target(self.cfg, self.limits, .5, -1), .58)

    def test_rotation_about_policy_grasp_site_compensates_vendor_driver_tcp(self):
        from scipy.spatial.transform import Rotation
        mount = np.eye(4)
        mount[:3,3] = self.cfg["driver_tcp_xyz_m"]
        mount[:3,:3] = Rotation.from_euler("xyz", self.cfg["driver_tcp_rpy_rad"]).as_matrix()
        offset = policy_tool_offset(self.package["policy_tcp"], self.cfg, mount)
        before = np.eye(4)
        before[:3,3] = [0, 0, .113]
        delta = .04
        position, quat = target_pose(before, [0,0,0,0,delta,0,1], np.eye(4), offset)
        expected = Rotation.from_rotvec([0, delta, 0]).as_matrix()
        np.testing.assert_allclose(position, before[:3,3] + expected @ [0,0,.002428])
        np.testing.assert_allclose(Rotation.from_quat(quat).as_matrix(), expected @ mount[:3,:3], atol=1e-12)
        np.testing.assert_allclose(mount @ np.linalg.inv(offset), before, atol=1e-12)
        bad = mount.copy()
        bad[2,3] += .001
        with self.assertRaisesRegex(RuntimeError, "Driver TCP mount"):
            policy_tool_offset(self.package["policy_tcp"], self.cfg, bad)

    def test_retimes_reordered_points_and_rejects_midpath_excursion(self):
        target = self.q[:5].copy()
        target[0] += .02
        points = [point(self.q[:5][::-1]),point(target[::-1])]
        result = NS(joint_trajectory=NS(joint_names=self.cfg["joint_names"][:5][::-1], points=points),
                    multi_dof_joint_trajectory=NS(points=[]))
        self.assertEqual(trajectory_points(result, self.q, self.cfg, self.limits), target)
        self.assertGreaterEqual(points[-1].time_from_start.nanosec * 1e-9, self.limits["min_motion_time_s"])
        self.assertEqual(points[-1].velocities, [])
        points.insert(1, point([1.]*5))
        with self.assertRaisesRegex(ValueError, "envelope"):
            trajectory_points(result, self.q, self.cfg, self.limits)

    def test_deadman_release_and_heartbeat_gap_invalidate_old_observation(self):
        s = RosStation.__new__(RosStation)
        s.cfg, s.lock, s.latest, s.saw_release, s.deadman_epoch = self.cfg, Lock(), {}, False, 0
        s._received("deadman_topic", NS(data=True))
        with self.assertRaises(RuntimeError):
            s._operator()
        s._received("deadman_topic", NS(data=False)); s._received("deadman_topic", NS(data=True))
        previous = s._operator()
        s._received("deadman_topic", NS(data=False)); s._received("deadman_topic", NS(data=True))
        with self.assertRaises(RuntimeError):
            s._operator(previous)
        s.latest["deadman_topic"] = (NS(data=True), time.monotonic()-10.)
        s._received("deadman_topic", NS(data=True))
        with self.assertRaises(RuntimeError):
            s._operator()

    def fake_station(self):
        s = RosStation.__new__(RosStation)
        s.cfg, s.package, s.limits = self.cfg, self.package, self.limits
        s.policy_from_driver = np.eye(4)
        s.last_observation = dict(sample_unix_s=time.time(), joints_rad=list(self.q), tcp_base=np.eye(4).tolist(), deadman_epoch=1)
        s._guard = MagicMock()
        s._registration = MagicMock()
        s._feedback = MagicMock(return_value=(None, list(self.q)))
        s._state = lambda positions: NS(positions=positions)
        s.pose_msg = lambda: NS(position=NS(), orientation=NS())
        s._after = lambda after, desired, *args, **kwargs: list(desired)
        s.services = {"cartesian_service": (None, lambda: NS(header=NS())), "validity_service": (None, NS)}
        s.actions = {"trajectory_action": (None, NS), "gripper_action": (None, lambda: NS(command=NS()))}
        jt = NS(joint_names=self.cfg["joint_names"][:5], points=[point(self.q[:5]), point([.02,*self.q[1:5]])])
        solution = NS(joint_trajectory=jt, multi_dof_joint_trajectory=NS(points=[]))
        def call(name, req, *args):
            if name == "cartesian_service":
                self.assertTrue(req.avoid_collisions)
                self.assertEqual(req.group_name, "hand")
                return NS(solution=solution, error_code=NS(val=1), fraction=1.)
            return NS(valid=True)
        s._call = MagicMock(side_effect=call)
        s._goal = MagicMock(side_effect=lambda name, *args: NS(error_code=NS(val=1), reached_goal=True, stalled=False))
        return s

    def test_collision_checked_action_returns_encoder_feedback_and_consumes_observation(self):
        s = self.fake_station()
        obs = s.last_observation
        action = [.001,0,0,0,0,0,1]
        actual = s.execute(obs, action, self.package)
        self.assertAlmostEqual(actual[0], .02)
        self.assertAlmostEqual(actual[5], .32)
        self.assertEqual([r.args[0] for r in s._goal.call_args_list], ["trajectory_action","gripper_action"])
        self.assertGreater(s._call.call_count, 2)
        with self.assertRaisesRegex(ValueError, "single-use"):
            s.execute(obs, action, self.package)

    def test_failed_plans_stale_inference_and_rejected_gripper_never_send(self):
        action = [.001,0,0,0,0,0,1]
        s = self.fake_station()
        s.last_observation["sample_unix_s"] -= 10
        with self.assertRaisesRegex(RuntimeError, "outlived"):
            s.execute(s.last_observation, action, self.package)
        s._goal.assert_not_called()
        s = self.fake_station()
        s._call.side_effect = lambda *args: NS(error_code=NS(val=1), fraction=.99)
        with self.assertRaisesRegex(RuntimeError, "complete"):
            s.execute(s.last_observation, action, self.package)
        s._goal.assert_not_called()
        s = self.fake_station()
        s._call.side_effect = lambda *args: NS(valid=False)
        with self.assertRaisesRegex(RuntimeError, "validity"):
            s.execute(s.last_observation, [0.,0,0,0,0,0,1], self.package)
        s._goal.assert_not_called()

    def test_deadman_or_feedback_loss_cancels_an_accepted_action(self):
        s = self.fake_station()
        del s._goal
        client = MagicMock()
        handle = MagicMock(accepted=True)
        s.actions["trajectory_action"] = (client, NS)
        s._wait = MagicMock(side_effect=[handle, RuntimeError("deadman lost")])
        with self.assertRaisesRegex(RuntimeError, "deadman"):
            s._goal("trajectory_action", NS(), time.monotonic()+1, 3)
        handle.cancel_goal_async.assert_called_once()
        self.assertIsNone(s.active)

    def test_close_drains_an_ack_before_executor_callback_and_reports_refused_cancel(self):
        from concurrent.futures import Future
        for code in (0, 1):
            station = self.fake_station()
            station.lock, station.closed, station.active = Lock(), False, None
            station.cancel_response = station.cancel_error = None
            station.executor, station.thread, station.node, station.context = (MagicMock() for _ in range(4))
            handle = MagicMock(accepted=True)
            receipt = Future()
            receipt.set_result(NS(return_code=code, goals_canceling=[] if code else ["goal"]))
            handle.cancel_goal_async.return_value = receipt
            ack = station.pending_ack = Future()
            ack.set_result(handle)
            if code:
                with self.assertRaisesRegex(RuntimeError, "independent physical stop"):
                    station.close()
            else:
                station.close()
            station._cancel_late(ack)
            station.close()
            handle.cancel_goal_async.assert_called_once()
            station.node.destroy_node.assert_called_once()

    def test_only_matched_rectified_camera_and_fresh_encoder_samples_reach_the_model(self):
        s = self.fake_station()
        now = time.time()
        sec = int(now)
        header = NS(frame_id=self.cfg["optical_frame"], stamp=NS(sec=sec, nanosec=int((now-sec)*1e9)))
        rgb = NS(header=header, width=2, height=1, step=8, encoding="bgr8", data=b"\1\2\3\4\5\6\0\0")
        k = [[80.,0.,1.],[0.,80.,0.],[0.,0.,1.]]
        info = NS(header=header, width=2, height=1, p=[80.,0.,1.,0.,0.,80.,0.,0.,0.,0.,1.,0.], r=np.eye(3).ravel())
        s.package.update(camera_shape=[1,2,3], intrinsics=k)
        s._fresh = lambda key, _: rgb if key == "rgb_topic" else info
        s._feedback = lambda: (NS(header=header), list(self.q))
        s._transform = lambda child, **kwargs: np.eye(4)
        s.last_frame_time = 0
        # q6=.5 in native [.1,.85] maps to .4 in the physical [0,.75].
        # A positioning joint or jaw that disagrees stops before model/driver
        # dispatch. Failed observations cannot mark the start gate as passed.
        for joint in (0,5):
            mismatch = self.q.copy()
            mismatch[joint] += .05
            s._feedback = lambda: (NS(header=header), mismatch)
            with self.assertRaisesRegex(ValueError, "Initial encoder pose"):
                s._observation(time.monotonic()+1, 2)
            self.assertEqual(s.last_frame_time, 0)
        s._feedback = lambda: (NS(header=header), list(self.q))
        sample = s._observation(time.monotonic()+1, 2)
        self.assertEqual(sample["rgb"].getpixel((0,0)), (3,2,1))
        self.assertEqual(sample["rgb"].getpixel((1,0)), (6,5,4))
        with self.assertRaisesRegex(RuntimeError, "fresh"):
            s._observation(time.monotonic()+1, 2)
        s.last_frame_time = 0
        info.p[2] = 2.0
        with self.assertRaisesRegex(ValueError, "projection"):
            s._observation(time.monotonic()+1, 2)
        rgb.header = NS(frame_id="other_optical", stamp=header.stamp)
        with self.assertRaisesRegex(ValueError, "optical"):
            s._observation(time.monotonic()+1, 2)

    def test_identity_extrinsics_and_planning_scene_are_bound_before_motion(self):
        s = self.fake_station()
        del s._registration
        s._publishers = MagicMock()
        from scipy.spatial.transform import Rotation
        mount = np.eye(4)
        mount[:3,3] = self.cfg["driver_tcp_xyz_m"]
        mount[:3,:3] = Rotation.from_euler("xyz", self.cfg["driver_tcp_rpy_rad"]).as_matrix()
        s._transform = lambda child, **kwargs: mount if kwargs.get("fixed_only") else np.eye(4)
        s.package["calibration"]["base_from_color"] = np.eye(4).tolist()
        s.package["scene_id"] = "receipt-scene"
        s.services = {"camera_info_service": (None, NS), "planning_scene_service": (None, lambda: NS(components=NS()))}
        s.scene_flags = NS(SCENE_SETTINGS=1, WORLD_OBJECT_NAMES=8)
        scene = NS(name="receipt-scene", world=NS(collision_objects=[NS(id="tabletop")]))
        identity = NS(serial_number=self.cfg["camera_serial"])
        s._call = lambda name,*args: identity if name == "camera_info_service" else NS(scene=scene)
        s._registration(time.monotonic()+1, 2)
        scene.world.collision_objects = []
        with self.assertRaisesRegex(RuntimeError, "obstacles"):
            s._registration(time.monotonic()+1, 2)
        s.package["driver_base_from_color"][0][3] = .1
        with self.assertRaisesRegex(RuntimeError, "transform"):
            s._registration(time.monotonic()+1, 2)
        identity.serial_number = "another-device"
        with self.assertRaisesRegex(RuntimeError, "serial"):
            s._registration(time.monotonic()+1, 2)


if __name__ == "__main__":
    unittest.main()
