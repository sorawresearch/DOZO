"""Exercise the same native manifest pinning and episode reader used by the GPU job."""
from base64 import b64encode
from copy import deepcopy
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

import numpy as np
from PIL import Image

from dozo.data.integrity import IntegrityError, digest_json
from dozo.scenes.store import SceneStore
from dozo.scenes.tasks import GraspYellowCube
from dozo.scenes.world_training import pin_recordings
from dozo.scenes.worlds import WorldStore, selected_scene
from dozo.training.vla_runs import file_digest, write
from dozo.robot_learning.policies.vla.openvla.openvla_scene import OpenVLASceneEpisodes


class MultiWorldTrainingTest(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.store = WorldStore(self.root, "lab")
        self.scenes = SceneStore(self.root)
        self.output = self.root / "inputs"
        self.output.mkdir()
        image = BytesIO()
        Image.new("RGB", (4, 4)).save(image, format="PNG")
        self.capture = dict(rgb_png=b64encode(image.getvalue()).decode(), intrinsics=[[4,0,2],[0,4,2],[0,0,1]],
                            origin="simulated", device_id="test-camera", captured_at="2026-11-26T10:00:00Z")

    def record(self, name, x, split, sample_id, *, repeated_id=None):
        objects = [dict(id=name+role, asset_id=asset, position_m=position, rotation_deg=[0,0,0], scale=[1,1,1])
                   for role, asset, position in (("arm","roarm-m3",[0,0,0]), ("target","cube",[x,0,0]))]
        scene = self.scenes.save(dict(name=name, objects=objects))
        family = self.store.create(scene, dict(name=name, robot_id=name+"arm", target_id=name+"target",
            support_id="@ground", task_id=GraspYellowCube.id, capture=self.capture, count=0))
        run = "scene-run-" + format(sample_id, "032x")
        directory = self.root / "var/dozo/scenes/runs" / run
        (directory / "episodes").mkdir(parents=True)
        binding = dict(family_id=family["id"], world_id="reference")
        plan = dict(scene=scene, world_binding=binding)
        write(directory / "plan.json", plan)
        manifest = dict(schema_version=2, scene_id=scene["id"], scene_revision=scene["id"][6:],
            action_schema=GraspYellowCube.action_schema, task_id=GraspYellowCube.id,
            instruction=GraspYellowCube.instruction, episodes=[])
        for i, partition in enumerate(("train","validation")):
            key = "episode_" + str(i)
            filename = f"episodes/{key}.npz"
            color = (sample_id if repeated_id is None else repeated_id) * 10 + i
            action = np.zeros((4,7), dtype="float32")
            action[:,6] = -1
            np.savez(directory / filename, rgb=np.full((4,4,4,3),color,dtype="uint8"), action=action)
            manifest["episodes"].append(dict(id=key, frames=4, split=partition, file=filename, sha256=file_digest(directory/filename)))
        write(directory/"demonstrations.json", manifest)
        write(directory/"job.json", dict(id=run, scene_id=scene["id"], scene_revision=scene["id"][6:],
            mode="demonstrate", state="completed", demonstrations_sha256=file_digest(directory/"demonstrations.json"),
            plan_digest=digest_json(plan)))
        return {**binding, "run_id":run, "split":split}

    def test_rejected_reference_is_ineligible_before_loading_a_recording(self):
        row = self.record("unreachable", 1.4, "train", 1)
        family = self.store.get(row["family_id"])
        self.assertFalse(family["worlds"][0]["accepted"])
        with self.assertRaisesRegex(ValueError, "preflight"):
            selected_scene(family, "reference")

    def test_native_bytes_keep_original_episode_world_and_split(self):
        rows = [self.record("left", .25, "validation", 1), self.record("right", .29, "train", 2)]
        pin = pin_recordings(self.root, "lab", rows, self.output)
        self.assertEqual(pin["split_scope"], "within_capture")
        ds = OpenVLASceneEpisodes(dict(scene_input=pin, train_frames_per_episode=3, validation_frames_per_episode=2,
                                  quantile_bounds=[.01,.99]), self.output)
        self.assertEqual(len(ds.samples("train")), 6)
        self.assertEqual(len(ds.samples("validation")), 4)
        by_run = {row["run_id"]: row for row in rows}
        for episode in ds.manifest:
            source = by_run[episode["run_id"]]
            self.assertEqual(episode["family_id"], source["family_id"])
            self.assertEqual(episode["split"], source["split"])
            self.assertIn(episode["native_split"], ("train","validation"))
        ds.verify_sources()

    def test_same_geometry_with_new_names_cannot_cross_partitions(self):
        rows = [self.record("one", .25, "train", 1), self.record("two", .25, "validation", 2)]
        with self.assertRaisesRegex(ValueError, "layout"):
            pin_recordings(self.root, "lab", rows, self.output)

    def test_duplicate_bytes_across_distinct_layouts_and_tampered_binding_fail(self):
        rows = [self.record("one", .25, "train", 1), self.record("two", .29, "validation", 2, repeated_id=1)]
        with self.assertRaisesRegex(ValueError, "more than once"):
            pin_recordings(self.root, "lab", rows, self.output)
        folder = self.root / "inputs2"
        folder.mkdir()
        write(self.root/"var/dozo/scenes/runs"/rows[0]["run_id"]/"plan.json", {"world_binding":deepcopy(rows[1])})
        with self.assertRaisesRegex(IntegrityError, "Re-record"):
            pin_recordings(self.root, "lab", rows, folder)
