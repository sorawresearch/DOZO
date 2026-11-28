"""World-family capture, geometry, evidence ordering, retry and workspace boundaries."""

import base64
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from pathlib import Path
import sqlite3
import struct
from tempfile import TemporaryDirectory
import unittest
import zlib

from dozo.scenes.store import SceneStore
from dozo.scenes.world_capture import _depth_count
from dozo.scenes.worlds import WorldConflict, WorldStore


def png(depth=False):
    width, height = 3, 2

    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data))

    pixel = struct.pack(">H", 250) if depth else bytes([12, 45, 67])
    data = b"\0" + pixel * width
    encoded = (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height,
                                                                  16 if depth else 8, 0 if depth else 2, 0, 0, 0))
               + chunk(b"IDAT", zlib.compress(data * height)) + chunk(b"IEND", b""))
    return base64.b64encode(encoded).decode()


def placement(key, asset, position):
    return dict(id=key, asset_id=asset, position_m=position, rotation_deg=[0, 0, 0], scale=[1, 1, 1])


def base_registration(robot_id, offset=(0, 0, 0)):
    """Synthetic surveyed cube corners, with separate holdout landmarks, for isolated tests."""
    def pair(point):
        return {"firmware_m": point, "root_m": [x+d for x,d in zip(point, offset)]}
    matrix = [[1,0,0,offset[0]], [0,1,0,offset[1]], [0,0,1,offset[2]], [0,0,0,1]]
    return dict(schema="dozo.roarm.base_registration.v1", robot_device_id=robot_id, asset_id="roarm-m3",
                from_frame="firmware_base", to_frame="urdf_world", root_from_firmware=matrix,
                fit=[pair(p) for p in ([0,0,0], [.14,0,0], [0,.13,0], [0,0,.11], [.14,.13,.11], [.14,0,.11])],
                holdout=[pair(p) for p in ([.14,.13,0], [0,.13,.11], [.07,.05,.04])])


class WorldFamiliesTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.scenes = SceneStore(self.root)
        self.store = WorldStore(self.root, "lab-a")
        self.scene, _ = self.scenes.library.save({"name": "Capture", "objects": [
            placement("right", "roarm-m3", [0, 0, 0]), placement("block", "cube", [0.26, 0, 0]),
        ]}, workspace="lab-a")
        self.capture = dict(device_id="rgbd-a", captured_at="2026-11-26T12:34:56Z", origin="simulated",
                            intrinsics=[[100, 0, 1], [0, 100, 1], [0, 0, 1]], rgb_png=png())
        self.body = dict(name="Tabletop", robot_id="right", target_id="block", support_id="@ground",
                         task_id="roarm.grasp-yellow-cube-hold.v1", seed=12,
                         count=4, offset_xy_m=0.02, capture=self.capture)

    def test_deterministic_atomic_creation_and_workspace_visibility(self):
        with ThreadPoolExecutor(max_workers=5) as pool:
            copies = list(pool.map(lambda _: WorldStore(self.root, "lab-a").create(self.scene, self.body), range(5)))
        first = copies[0]
        self.assertTrue(all(x == first for x in copies))
        self.assertEqual(first["grounding"]["status"], "linked_only")
        self.assertEqual(len(self.store.list()), 1)
        self.assertEqual(len(first["worlds"]), 5)
        self.assertTrue(all(w["accepted"] and w["native_physics"] == "pending" for w in first["worlds"]))
        self.assertEqual(self.store.capture_file(first["id"], "rgb")[1], first["capture"]["rgb"]["sha256"])
        other = WorldStore(self.root, "lab-b")
        self.assertEqual(other.list(), [])
        with self.assertRaises(FileNotFoundError):
            other.capture_file(first["id"], "rgb")
        second = self.store.create(self.scene, dict(self.body, count=2))
        self.assertEqual(first["worlds"][:3], second["worlds"])
        self.assertNotEqual(first["id"], second["id"])

    def test_validated_metric_surface_and_mismatched_observation(self):
        # Color axis z points along base x. Pixel [1,1] at 0.25 m is the cube's left face.
        capture = dict(self.capture, depth_png=png(True), depth_unit_m=0.001, target_pixel=[1, 1],
                       calibration_id="ca-1", robot_device_id="right", origin="measured",
                       base_from_color=[[0, 0, 1, 0], [1, 0, 0, 0], [0, 1, 0, 0.01], [0, 0, 0, 1]])
        unregistered = self.store.create(self.scene, dict(self.body, capture=capture))
        self.assertEqual(unregistered["grounding"]["status"], "unregistered_base")
        capture.update(base_registration=base_registration("right"))
        family = self.store.create(self.scene, dict(self.body, capture=capture))
        self.assertEqual(family["grounding"]["status"], "measured_surface_match")
        self.assertAlmostEqual(family["grounding"]["surface_error_m"], 0)
        self.assertEqual(family["capture"]["depth"]["dtype"], "uint16")
        simulated = self.store.create(self.scene, dict(self.body, capture=dict(
            (k, v) for k, v in dict(capture, origin="simulated").items() if k != "base_registration")))
        self.assertEqual(simulated["grounding"]["status"], "simulated_surface_match")
        mismatch = self.store.create(self.scene, dict(self.body, capture=dict(capture, depth_unit_m=0.002)))
        self.assertEqual(mismatch["grounding"]["status"], "surface_mismatch")
        reflected = deepcopy(capture)
        reflected["base_from_color"][0][2] = -1
        with self.assertRaises(ValueError):
            self.store.create(self.scene, dict(self.body, capture=reflected))
        with self.assertRaises(ValueError):
            self.store.create(self.scene, dict(self.body, capture=dict(capture, target_pixel=[3, 2])))
        with self.assertRaises(ValueError):
            self.store.create(self.scene, dict(self.body, capture=dict(self.capture, rgb_png=png(True))))

    def test_depth_annotation_undoes_all_png_filters(self):
        rows = [bytes.fromhex("03050107131f"), bytes.fromhex("01020203181c")]
        for method in range(5):
            up = bytes(6)
            encoded = bytearray()
            for row in rows:
                encoded.append(method)
                for i, byte in enumerate(row):
                    a, b, c = row[i-2] if i >= 2 else 0, up[i], up[i-2] if i >= 2 else 0
                    p = a+b-c
                    paeth = min((a, b, c), key=lambda x: abs(p-x))
                    encoded.append((byte - (0, a, b, (a+b)//2, paeth)[method]) % 256)
                up = row
            self.assertEqual(_depth_count(encoded, 3, 2, 1), int.from_bytes(rows[-1][-2:], "big"))

    def test_rejected_layouts_and_immutable_accepted_materialization(self):
        objects = deepcopy(self.scene["objects"])
        objects += [placement("tabletop", "table", [0, 0, 0])]
        table, _ = self.scenes.library.save(dict(name="Table", objects=objects), workspace="lab-a")
        penetrates = self.store.create(table, dict(self.body, support_id="tabletop"))
        self.assertIn("supported_height", penetrates["worlds"][0]["reasons"])
        with self.assertRaises(ValueError):
            self.store.candidate_scene(penetrates["id"], "reference")
        objects[1]["position_m"] = [0.26, 0, 0.04]
        objects.append(placement("blocking", "cube", [0.26, 0, 0.04]))
        changed, _ = self.scenes.library.save(dict(name="Blocked", objects=objects), workspace="lab-a")
        blocked = self.store.create(changed, dict(self.body, support_id="tabletop"))
        self.assertEqual(blocked["worlds"][0]["obstructing_objects"], ["blocking"])
        family = self.store.create(self.scene, self.body)
        variant = "variant-001"
        draft = self.store.candidate_scene(family["id"], variant)
        draft["copy_from"] = draft.pop("base_scene")
        native, _ = self.scenes.library.save(draft, workspace="lab-a")
        receipt = {"world_id": variant, "scene_id": native["id"]}
        with self.assertRaises(ValueError):
            self.store.bind(family["id"], "materialized", dict(receipt, scene_id=self.scene["id"]), 1)
        attached = self.store.bind(family["id"], "materialized", receipt, 1)
        self.assertEqual(attached["revision"], 2)
        self.assertEqual(self.store.bind(family["id"], "materialized", receipt, 1), attached)
        self.assertEqual(self.scenes.get(self.scene["id"]), self.scene)

    def test_evidence_dependencies_concurrent_retries_and_physical_trace_origin(self):
        family = self.store.create(self.scene, self.body)
        key = family["id"]
        common = dict(world_id="reference", scene_id=self.scene["id"], run_id="scene-run-1",
                      checkpoint_id="vla-1", checkpoint_digest="a"*64)
        evaluation = dict(common, engine="isaac", task_id=self.body["task_id"], task_success=False,
                          plan_digest="c"*64, report_sha256="d"*64, metrics={"task_success": False})
        handover = dict(common, package_sha256="b"*64, device_id="right", real_validation="pending")
        with self.assertRaisesRegex(ValueError, "matching native evaluation"):
            self.store.bind(key, "handover", handover, 1)
        with ThreadPoolExecutor(max_workers=4) as pool:
            evidence = list(pool.map(lambda _: self.store.bind(key, "evaluation", evaluation, 1), range(4)))
        self.assertTrue(all(row["revision"] == 2 for row in evidence))
        with self.assertRaises(WorldConflict):
            self.store.bind(key, "evaluation", dict(evaluation, task_success=True), 2)
        with self.assertRaises(WorldConflict):
            self.store.bind(key, "handover", handover, 1)
        self.assertEqual(self.store.bind(key, "handover", handover, 2)["real_validation"], "pending")
        trial = dict(common, trial_id="trial-1", device_id="right", package_sha256="b"*64, trace_sha256="e"*64,
                     source="operator_import", outcome="unknown", steps_completed=1)
        with self.assertRaisesRegex(ValueError, "matching handover"):
            self.store.bind(key, "physical_trial", dict(trial, device_id="other"), 3)
        self.assertEqual(self.store.bind(key, "physical_trial", trial, 3)["real_validation"], "physical_trace_recorded")
        self.assertEqual(self.store.list()[0]["revision"], 4)
        with sqlite3.connect(self.store.db_path) as db:
            db.execute("UPDATE images SET data=?", (b"changed",))
        with self.assertRaisesRegex(ValueError, "integrity"):
            self.store.capture_file(key, "rgb")


if __name__ == "__main__":
    unittest.main()
