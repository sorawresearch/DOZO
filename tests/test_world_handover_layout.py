"""Qualify handovers against the observed reference layout and the instrument that measured it."""

from copy import deepcopy
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
import xml.etree.ElementTree as ET

from dozo.scenes.base_registration import ROOT_FROM_DRIVER_BASE, registration_checks

from dozo.hardware.deployment.transfer import check_package, make_package, profile
from dozo.scenes.action_schema import ACTION_SCHEMA, POLICY_TCP
from dozo.scenes.store import SceneStore
from dozo.scenes.tasks import GraspYellowCube
from dozo.scenes.world_camera import camera_spec
from dozo.scenes.worlds import WorldStore
from test_world_families import placement, png


class HandoverLayoutTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        self.store = WorldStore(root, "lab")
        self.scenes = SceneStore(root)
        self.scene, _ = self.scenes.library.save(dict(name="Reference", objects=[
            placement("right", "roarm-m3", [0, 0, 0]), placement("target", "cube", [.26, 0, 0])]), workspace="lab")
        transform = [[0, 0, 1, 0], [-1, 0, 0, 0], [0, -1, 0, .01], [0, 0, 0, 1]]
        landmarks = [[0,0,0],[.1,0,0],[0,.1,0],[0,0,.1],[.12,.1,.1],[.12,.1,0],[.05,.04,.06],[.1,.08,.07]]
        samples = [dict(firmware_m=point, root_m=point.copy()) for point in landmarks]
        self.reg = dict(schema="dozo.roarm.base_registration.v1", robot_device_id="arm-a", asset_id="roarm-m3",
                        from_frame="firmware_base", to_frame="urdf_world",
                        root_from_firmware=[[1,0,0,0],[0,1,0,0],[0,0,1,0],[0,0,0,1]], fit=samples[:6],holdout=samples[6:])
        cap = dict(base_registration=self.reg,device_id="camera-a", camera_serial="123456", robot_device_id="arm-a", origin="measured",
                   captured_at="2026-11-26T11:00:00Z", calibration_id="cal",
                   intrinsics=[[100,0,1],[0,100,1],[0,0,1]], base_from_color=transform,
                   rgb_png=png(), depth_png=png(True), depth_unit_m=.001, target_pixel=[1,1])
        self.family = self.store.create(self.scene, dict(name="Capture", task_id=GraspYellowCube.id, robot_id="right",
            target_id="target", support_id="@ground", capture=cap, count=1, seed=12, offset_xy_m=.006))
        self.cal = dict(id="cal", camera_serial="123456", revision=2, arm_binding="arm_A", base_from_color=transform)
        self.arm = dict(id="arm-a", model_id="roarm-m3", observation="arm_A")
        self.camera = dict(id="camera-a", model_id="realsense-d455", observation="camera")
        self.model = dict(action_schema=ACTION_SCHEMA, base_revision="baseline", instruction=GraspYellowCube.instruction)
        self.receipt = dict(world_id="reference", scene_id=self.scene["id"], task_success=True)
        self.receipt.update(checkpoint_id="model", checkpoint_digest="c"*64, run_id="reference-run", task_id=GraspYellowCube.id)
        self.held = dict(self.receipt, world_id="variant-001", run_id="independent-run", evaluation_protocol="prospective-world-v1",
                         report_sha256="d"*64, plan_digest="e"*64)
        from dozo.hardware.deployment.station_protocol import report
        self.protocol = report(dict(schema="dozo.physical.ros_station.v1", commissioned=True, device_id=self.arm["id"],
                               camera_id=self.camera["id"], camera_serial=self.cal["camera_serial"], calibration_id=self.cal["id"]), 1)
        self.family["events"].append({"event":"station_protocol", "receipt":{"protocol": self.protocol}})
        self.family["events"].append({"event":"position_check", "receipt":dict(passed=True, observation_digest="b"*64,
                                                                                capture_digest=self.family["capture_digest"])})
        self.initial = [-.7,.2,1.45,1.2,-1.57,.749]
        self.plan = dict(engine="mujoco", grasp={"motion":{"open_jaw_rad":.75},"mujoco":{"closed_jaw_rad":.04}},
                         scene=self.scene, robot_id="right", capture_camera=camera_spec(self.family, self.scene),
                         settings={"image_size_px": [3,2], "station_budget":profile()})

    def package(self):
        return make_package(self.family, self.receipt, self.plan, self.model, self.arm, self.camera, self.cal, initial_joints=self.initial, independent=self.held)

    def test_only_the_world_of_the_observed_reference_can_qualify(self):
        package = self.package()
        check_package(package)
        self.assertEqual(package["policy_tcp"], POLICY_TCP)
        self.assertEqual(package["policy_initial_state"]["joints_rad"], self.initial)
        self.assertEqual(package["policy_initial_state"]["jaw_closed_rad"], .04)
        self.assertEqual(package["reference_scene_id"], self.scene["id"])
        variant = self.family["worlds"][1]
        draft = self.store.candidate_scene(self.family["id"], variant["id"])
        draft["copy_from"] = draft.pop("base_scene")
        shifted, _ = self.scenes.library.save(draft, workspace="lab")
        self.receipt.update(world_id=variant["id"], scene_id=shifted["id"])
        self.plan.update(scene=shifted, capture_camera=camera_spec(self.family, shifted))
        self.assertNotEqual(self.scene["objects"], shifted["objects"])
        for label in (variant["id"], "reference"):
            self.receipt["world_id"] = label
            exported = self.package()
            self.assertTrue(any("reference layout" in reason for reason in exported["execution_blockers"]))
            with self.assertRaises(ValueError):
                check_package(exported)

    def test_station_protocol_pending_v1_v2_and_configuration_changes(self):
        from dozo.data.integrity import digest_json
        from dozo.hardware.deployment.station_protocol import current
        from dozo.hardware.deployment.transfer_model import active_package
        package = self.package()
        self.assertEqual(package["station_protocol"], self.protocol)
        check_package(package)
        current(self.family, package)
        hello = dict(workspace="lab", family_id=self.family["id"], package_sha256=package["package_sha256"])
        with self.assertRaisesRegex(ValueError, "Upgrade the station receiver to v2"):
            active_package(self.scenes.base, hello)
        from unittest.mock import patch
        with patch("dozo.hardware.deployment.transfer_model.WorldStore") as store:
            store.return_value.get.return_value = dict(self.family, events=[*self.family["events"],
                                                           {"event":"handover", "receipt":package}])
            self.assertEqual(active_package(self.scenes.base, dict(hello, receiver_versions=[2])), package)
            for incompatible in ([1], [2.0], None):
                with self.assertRaisesRegex(ValueError, "differs from the pinned protocol"):
                    active_package(self.scenes.base, dict(hello, receiver_versions=incompatible))
        old = dict(package, schema="dozo.physical.handover.v1")
        for key in ("station_protocol","position_check","independent_evaluation","station_budget_sha256","package_sha256"):
            del old[key]
        old["package_sha256"] = digest_json(old)
        check_package(old, historical=True)
        with self.assertRaises(ValueError):
            check_package(old)
        entry = next(e for e in self.family["events"] if e["event"] == "station_protocol")
        entry["receipt"]["protocol"] = dict(self.protocol, commissioning_sha256="1"*64)
        with self.assertRaisesRegex(ValueError, "commissioning profile changed"):
            current(self.family, package)
        entry["receipt"]["protocol"] = dict(self.protocol, supported_handover_versions=[1], max_handover_version=1)
        draft = self.package()
        self.assertTrue(any("v1" in r and "v2" in r for r in draft["execution_blockers"]))
        with self.assertRaises(ValueError):
            check_package(draft)
        self.family["events"].remove(entry)
        draft = self.package()
        self.assertIsNone(draft["station_protocol"])
        self.assertTrue(any("protocol is unknown" in r for r in draft["execution_blockers"]))
        with self.assertRaises(ValueError):
            check_package(draft)

    def test_later_failed_measurement_supersedes_old_package(self):
        from dozo.hardware.deployment.transfer import check_current_measurement
        package = self.package()
        check_current_measurement(self.family, package)
        bad = {**self.family["events"][-1]["receipt"], "passed":False, "observation_digest":"9"*64}
        from dozo.hardware.deployment.station_protocol import report
        self.protocol = report(dict(schema="dozo.physical.ros_station.v1", commissioned=True, device_id=self.arm["id"],
                               camera_id=self.camera["id"], camera_serial=self.cal["camera_serial"], calibration_id=self.cal["id"]), 1)
        self.family["events"].append({"event":"station_protocol", "receipt":{"protocol": self.protocol}})
        self.family["events"].append({"event":"position_check","receipt":bad})
        with self.assertRaisesRegex(ValueError,"Requalify"):
            check_current_measurement(self.family, package)

    def test_two_independent_receipts_and_station_budget(self):
        self.held["checkpoint_digest"] = "9"*64
        self.assertTrue(self.package()["execution_blockers"])
        self.held["checkpoint_digest"] = self.receipt["checkpoint_digest"]
        del self.plan["settings"]["station_budget"]
        self.assertTrue(self.package()["execution_blockers"])
        self.plan["settings"]["station_budget"] = profile()
        self.family["events"][-1]["receipt"]["passed"] = False
        self.assertTrue(self.package()["execution_blockers"])

    def test_camera_and_calibration_binding_rechecked_before_executable_export(self):
        for field, value in (("device_id", "other-camera"), ("robot_device_id", "other-arm"),
                             ("calibration_id", "other-cal"), ("camera_serial", None), ("camera_serial", "654321")):
            with self.subTest(field=field, value=value):
                original = self.family["capture"][field]
                self.family["capture"][field] = value
                self.assertTrue(self.package()["execution_blockers"])
                self.family["capture"][field] = original
        self.plan["capture_camera"] = deepcopy(self.plan["capture_camera"])
        self.plan["capture_camera"]["intrinsics"][0][0] += 5
        self.assertTrue(any("bound capture camera" in reason for reason in self.package()["execution_blockers"]))


    def test_firmware_registration_surveys_separate_points_and_carries_the_driver_base(self):
        cfg = self.store.profile["limits"]["base_registration"]
        verified = registration_checks(self.reg, "arm-a", cfg)
        self.assertEqual(verified["max_error_m"], {"fit":0.0,"holdout":0.0})
        cases = []
        bad = deepcopy(self.reg)
        bad["holdout"][0] = bad["fit"][0]
        cases.append(bad)
        bad = deepcopy(self.reg)
        bad["holdout"][0]["root_m"][2] += .015
        cases.append(bad)
        bad = deepcopy(self.reg)
        bad["root_from_firmware"][0][0] = -1
        cases.append(bad)
        bad = deepcopy(self.reg)
        for record in bad["fit"] + bad["holdout"]:
            record["root_m"][2] = record["firmware_m"][2] = 0
        cases.append(bad)
        for bad in cases:
            with self.assertRaises(ValueError):
                registration_checks(bad, "arm-a", cfg)
        self.assertEqual(self.package()["base_registration_sha256"], verified["evidence_sha256"])
        self.assertEqual(self.package()["world_from_base"], ROOT_FROM_DRIVER_BASE)
        self.assertAlmostEqual(self.package()["driver_base_from_color"][2][3], .01-.0701)
        self.family["capture"].pop("base_registration")
        self.assertTrue(any("firmware coordinate frame" in r for r in self.package()["execution_blockers"]))

    def test_missing_native_start_evidence_is_export_only(self):
        for invalid in (None, [0,0,0,0,0,20]):
            self.initial = invalid
            package = self.package()
            self.assertTrue(any("encoder start state" in reason for reason in package["execution_blockers"]))
            with self.assertRaises(ValueError):
                check_package(package)

    def test_driver_frame_is_the_vendor_mounting_joint(self):
        root = Path(__file__).resolve().parents[1]
        tree = ET.parse(root/"third_party/roarm_ws/src/roarm_main/roarm_description/urdf/roarm_m3/roarm_m3.xacro")
        joint = tree.find("joint[@name='world_to_base_link']")
        self.assertEqual(joint.attrib["type"], "fixed")
        self.assertEqual(joint.find("parent").get("link"), "world")
        self.assertEqual(joint.find("child").get("link"), "base_link")
        self.assertEqual([float(s) for s in joint.find("origin").get("rpy").split()], [0,0,0])
        self.assertEqual([float(s) for s in joint.find("origin").get("xyz").split()],
                         [row[3] for row in ROOT_FROM_DRIVER_BASE[:3]])
