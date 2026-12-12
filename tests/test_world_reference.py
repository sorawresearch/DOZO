"""Measured target placement from archived observations, tested without a workcell connection."""
import io
import json
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from pathlib import Path
import sqlite3
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from dozo.scenes.store import SceneStore
from dozo.scenes.world_reference import measured_reference
from dozo.scenes.worlds import WorldConflict, WorldStore
from test_world_families import base_registration, png, placement


class MeasuredReferenceTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.store, self.scenes = WorldStore(self.root, "lab-a"), SceneStore(self.root)
        self.objects = [placement("right", "roarm-m3", [0,0,0]), placement("block", "cube", [.24,0,0])]
        self.transform = [[1,0,0,.27],[0,-1,0,.03],[0,0,-1,.27],[0,0,0,1]]
        self.calib = dict(id="a"*24, revision=2, arm_binding="arm_A", camera_serial="123",
                          validation_sha256="b"*64, base_from_color=self.transform)

    def family(self, *, objects=None, support="@ground", transform=None, **capture_overrides):
        scene, _ = self.scenes.library.save(dict(name="Source scene", objects=objects or self.objects), workspace="lab-a")
        capture = dict(device_id="rgbd", camera_serial=self.calib["camera_serial"], robot_device_id="right", calibration_id=self.calib["id"], origin="measured",
                       captured_at="2026-11-26T12:34:56Z", intrinsics=[[100,0,1],[0,100,1],[0,0,1]],
                       base_from_color=transform or self.transform, target_pixel=[1,1], rgb_png=png(),
                       depth_png=png(True), depth_unit_m=.001)
        capture.update(capture_overrides)
        if capture["origin"] == "measured":
            capture.setdefault("base_registration", base_registration("right"))
        return self.store.create(scene, dict(name="Captured", robot_id="right", target_id="block", support_id=support,
                                 task_id="roarm.grasp-yellow-cube-hold.v1", seed=10, count=3, capture=capture))

    def derive(self, parent, annotation="cube_top_face_center", *, calibration=None, revision=1):
        return measured_reference(self.store, parent, annotation, revision, calibration or self.calib)

    def test_independent_observation_checks_xy_without_refitting(self):
        import base64
        from io import BytesIO
        from PIL import Image
        from dozo.scenes.world_reference import check_position
        parent = self.family()
        child, _ = self.derive(parent)
        with self.assertRaisesRegex(ValueError, "separately captured"):
            check_position(self.store, child, parent)
        raw = BytesIO()
        Image.new("RGB", (3, 2), "blue").save(raw, format="PNG")
        held = self.family(rgb_png=base64.b64encode(raw.getvalue()).decode(), captured_at="2026-11-27T12:34:56Z")
        good = check_position(self.store, child, held)
        self.assertTrue(good["passed"])
        self.assertAlmostEqual(good["xy_error_m"], 0)
        self.assertFalse(check_position(self.store, parent, held)["passed"])
        self.store.bind(child["id"], "position_check", good, child["revision"])

    def test_depth_changes_xy_only_supported_height_and_original_pins_survive_retry(self):
        parent = self.family()
        self.assertEqual(parent["grounding"]["status"], "surface_mismatch")
        child, scene = self.derive(parent)
        lineage = child["measured_parent"]
        self.assertEqual(scene["objects"][1]["position_m"], [.27,.03,0])
        self.assertEqual(scene["copied_from"], parent["scene_id"])
        self.assertAlmostEqual(lineage["world_surface_xyz_m"][2], .02)
        self.assertEqual(lineage["annotation_source"], "operator_confirmed")
        self.assertEqual(lineage["registered_calibration"], self.calib)
        self.assertTrue(all(lineage["placement_checks"].values()))
        self.assertEqual(child["grounding"]["status"], "measured_surface_match")
        self.assertEqual(child["capture_digest"], parent["capture_digest"])
        for channel in ("rgb", "depth"):
            self.assertEqual(self.store.capture_file(child["id"], channel), self.store.capture_file(parent["id"], channel))
        self.assertEqual(self.store.get(parent["id"]), parent)
        self.assertEqual(self.derive(parent), (child, scene))
        self.assertEqual(len(self.scenes.library.list()), 2)
        with self.assertRaisesRegex(ValueError, "already uses"):
            self.derive(child)
        with self.assertRaises(FileNotFoundError):
            WorldStore(self.root, "other").get(child["id"])

    def test_measured_camera_and_cube_use_surveyed_firmware_to_model_base(self):
        from dozo.scenes.world_camera import camera_spec
        parent = self.family(base_registration=base_registration("right", offset=(.03,-.02,.001)))
        child, scene = self.derive(parent)
        point = scene["objects"][1]["position_m"]
        self.assertAlmostEqual(point[0], .30)
        self.assertAlmostEqual(point[1], .01)
        self.assertEqual(point[2], 0)
        self.assertAlmostEqual(child["measured_parent"]["height_residual_m"], .001)
        self.assertEqual(child["capture"]["base_registration"], parent["capture"]["base_registration"])
        camera = camera_spec(child, scene)
        for axis, expected in enumerate((.30,.01,.271)):
            self.assertAlmostEqual(camera["world_from_color"][axis][3], expected)
        legacy = deepcopy(parent)
        del legacy["capture"]["base_registration"]
        self.assertIsNone(camera_spec(legacy, scene))
        with self.assertRaisesRegex(ValueError, "registered base"):
            self.derive(legacy)

    def test_staged_scene_recovery_concurrent_repeats_and_stale_parent(self):
        parent = self.family()
        with patch.object(self.store, "create", side_effect=OSError("disk unavailable")):
            with self.assertRaises(OSError):
                self.derive(parent)
        self.assertEqual(len(self.store.list()), 1)
        self.assertEqual(len(self.scenes.library.list()), 2)
        with ThreadPoolExecutor(max_workers=3) as pool:
            results = list(pool.map(lambda _: self.derive(parent), range(3)))
        self.assertTrue(all(result == results[0] for result in results))
        receipt = dict(world_id="reference", scene_id=parent["scene_id"])
        updated = self.store.bind(parent["id"], "materialized", receipt, 1)
        self.assertEqual(self.derive(updated, revision=1), results[0])
        self.assertEqual(len(self.scenes.library.list()), 2)
        other = self.family(captured_at="2026-11-26T12:34:57Z")
        updated = self.store.bind(other["id"], "materialized", receipt, 1)
        with self.assertRaises(WorldConflict):
            self.derive(updated, revision=1)
        self.assertEqual(len(self.scenes.library.list()), 2)

    def test_height_preflight_and_bad_annotations_rejected_before_saving_child(self):
        for condition in ("simulated", "tilted", "scaled", "blocked", "height", "reach", "footprint", "camera_below"):
            with self.subTest(condition):
                objects, t = deepcopy(self.objects), deepcopy(self.transform)
                support = "@ground"
                origin = "simulated" if condition == "simulated" else "measured"
                if condition == "tilted": objects[1]["rotation_deg"][0] = 5
                if condition == "scaled": objects[1]["scale"][1] = 2
                if condition == "blocked": objects.append(placement("obstacle", "cube", [.27,.03,0]))
                if condition == "height": t[2][3] += .01
                if condition == "reach": t[0][3] = .7
                if condition == "footprint":
                    support = "tiny-table"
                    objects.append(placement(support, "table", [0,0,0]))
                    t[2][3] += .04
                    t[0][3] = .31
                if condition == "camera_below":
                    t = [[1,0,0,.27],[0,1,0,.03],[0,0,1,-.23],[0,0,0,1]]
                parent = self.family(objects=objects, transform=t, support=support, origin=origin)
                records = self.store.list()
                with self.assertRaises(ValueError):
                    self.derive(parent, calibration=dict(self.calib, base_from_color=t))
                self.assertEqual(self.store.list(), records)
        parent = self.family()
        with self.assertRaisesRegex(ValueError, "Confirm"):
            self.derive(parent, "arbitrary_point")
        with self.assertRaises(WorldConflict):
            self.derive(parent, revision=999)
        with self.assertRaisesRegex(ValueError, "accepted calibration"):
            self.derive(parent, calibration=dict(self.calib, id="other"))
        with self.assertRaisesRegex(ValueError, "accepted calibration"):
            self.derive(parent, calibration=dict(self.calib, camera_serial="000"))

    def test_http_scope_accepted_calibration_and_persisted_result(self):
        sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "web"))
        self.addCleanup(sys.path.pop, 0)
        from scene_api import serve_scenes
        serial = "100000000003"
        self.enterContext(patch("site_config.site", return_value={"camera": {"serial": serial}}))
        from contextlib import nullcontext
        from workspace_scope import Scope
        parent = self.family(camera_serial=serial)
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        db.row_factory = sqlite3.Row
        db.execute("CREATE TABLE hardware_devices(id,model_id,observation)")
        db.executemany("INSERT INTO hardware_devices VALUES (?,?,?)", [("right","roarm-m3","arm_A"),
                       ("rgbd","realsense-d455","camera")])
        rec = dict(id=self.calib["id"], revision=2, status="draft", arm="arm_A", camera_serial=serial,
                   validation={"T_arm_A_base_color_optical":self.transform})
        path = self.root / "var/dozo/calibrations" / rec["id"] / "record.json"
        path.parent.mkdir(parents=True)
        path.write_text(json.dumps(rec))
        accounts = SimpleNamespace(transaction=lambda **_: db, ownership_write=lambda *a, **kw: nullcontext())
        handler = SimpleNamespace(server=SimpleNamespace(launch_root=self.root, accounts=accounts),
                                  command="POST", operator_request=lambda _: True,
                                  json_reply=lambda status, value:(status,value))
        principal = dict(user="tester", workspaces=[dict(id="lab-a", role="editor")])
        handler.resource_scope = scope = Scope(handler, principal, "lab-a")
        catalog = scope.catalog
        catalog.record("scene", parent["scene_id"], "lab-a", "tester")
        def post(body=None, action="measured-reference"):
            raw = json.dumps(body or dict(annotation="cube_top_face_center", expected_revision=1)).encode()
            handler.rfile = io.BytesIO(raw)
            handler.headers = {"Content-Length":str(len(raw)), "X-Dozo-Config":self.scenes.revision()}
            return serve_scenes(handler, "/api/scenes/worlds/"+parent["id"]+"/"+action, writing=True)
        self.assertEqual(post()[0], 400)
        self.assertEqual(post({"target_xyz":[.3,0,0]})[0], 400)
        rec["status"] = "accepted"
        path.write_text(json.dumps(rec))
        scope.editor = False
        self.assertEqual(post()[0], 403)
        scope.editor = True
        catalog.change("scene", parent["scene_id"], "archive", workspace="lab-a", user="tester")
        self.assertEqual(post()[0], 404)
        catalog.change("scene", parent["scene_id"], "restore", workspace="lab-a", user="tester")
        with patch("dozo.scenes.library.publish", side_effect=OSError("Cannot write scene")):
            self.assertEqual(post()[0], 503)
        [failed] = [r for r in catalog.entries("lab-a", "scene").values() if r["id"] != parent["scene_id"]]
        self.assertEqual(failed["publication"], "failed")
        with patch.object(catalog, "record", wraps=catalog.record) as register:
            code, result = post()
            self.assertEqual(code, 200, result)
            self.assertEqual(post(), (code, result))
            self.assertEqual(register.call_count, 1)
        self.assertTrue(result["ok"])
        self.assertEqual(result["family"]["scene_id"], result["scene"]["id"])
        self.assertEqual(result["scene"]["id"], failed["id"])
        self.assertTrue(scope.allowed("scene", result["scene"]["id"]))
        self.assertEqual(WorldStore(self.root, "lab-a").get(result["family"]["id"]), result["family"])

        from dozo.hardware.deployment.station_protocol import report, latest
        cfg = dict(schema="dozo.physical.ros_station.v1", commissioned=True, device_id="right",
                   camera_id="rgbd", camera_serial=serial, calibration_id=self.calib["id"])
        legacy = dict(report(cfg, 1), max_handover_version=1, supported_handover_versions=[1])
        def upload(protocol, revision):
            return post({"protocol": protocol, "revision": revision}, "station-protocol")
        scope.admin = False
        self.assertEqual(upload(legacy, 1)[0], 403)
        scope.admin = True
        self.assertEqual(upload(dict(legacy, camera_serial="wrong"), 1)[0], 400)
        self.assertIsNone(latest(self.store.get(parent["id"]), "right"))
        code, row = upload(legacy, 1)
        self.assertEqual(code, 200, row)
        self.assertEqual(latest(row, "right")["max_handover_version"], 1)
        self.assertEqual(upload(legacy, 1), (200, row))
        modern = report(cfg, 3)
        code, row = upload(modern, row["revision"])
        self.assertEqual(code, 200, row)
        self.assertEqual(latest(row, "right"), modern)
        self.assertEqual(row["events"][-1]["receipt"]["operator"], "tester")
        self.assertEqual(upload(dict(legacy, reported_at=2), row["revision"])[0], 409)


if __name__ == "__main__":
    unittest.main()
