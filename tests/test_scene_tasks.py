"""Exercise the same task binding from native recording through rescoring and VLA training."""

from contextlib import contextmanager
import json
from pathlib import Path
from shutil import copyfile
import tempfile
import unittest
from unittest.mock import patch

import numpy as np

from dozo.scenes import SceneStore, runtime
from dozo.scenes.capture import record
from dozo.scenes.demo_artifacts import verify
from dozo.scenes.tasks import SweepLeftReturn, recorded_task
from dozo.training import vla_runs
from dozo.robot_learning.policies.vla.openvla.openvla_scene import OpenVLASceneEpisodes


class KinematicArm:
    version = "test-kinematics"
    summary = {}

    def __init__(self, response=1.0):
        self.response = response

    def reset(self, q):
        self.q = q.copy()
        self.start = q.copy()

    def advance(self, q):
        self.q = self.start + self.response * (q - self.start)

    def tcp(self):
        pose = np.eye(4)
        pose[:2, 3] = .3 * np.array([np.cos(self.q[0]), np.sin(self.q[0])])
        return pose

    def state(self):
        return {"joints_rad": {"arm": self.q.tolist()}}

    def frame(self):
        return np.arange(16 * 16 * 3, dtype=np.uint8).reshape(16, 16, 3)


@contextmanager
def raw_recording(folder, _settings):
    yield lambda frame: frame
    (folder / "frame.jpg").write_bytes(b"test-frame")
    (folder / "replay.mp4").write_bytes(b"test-replay")


class SceneTaskTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        scene = SceneStore(self.root).save({"name":"Task binding", "objects":[{
            "id":"arm", "asset_id":"roarm-m3", "position_m":[0,0,0], "rotation_deg":[0,0,0], "scale":[1,1,1],
        }]})
        self.body = {"mode":"demonstrate", "engine":"isaac", "scene_id":scene["id"]}
        self.plan = runtime.plan_run(self.root, self.body)
        self.plan["settings"]["image_size_px"] = [16,16]
        self.recording = runtime.run_folder(self.root, "scene-run-" + "a"*32)
        self.recording.mkdir(parents=True)

    def test_invalid_task_and_instruction_rejected_before_recording(self):
        config = self.root / "profile"
        config.mkdir()
        copyfile(runtime.CONFIG / "grasp.json", config / "grasp.json")
        for changed in ({"task_id":"pick-up-v1"}, {"instruction":"Pick up the yellow cube."},
                        {"policy":{**self.plan["settings"]["policy"], "scored_instruction":"Pick up the yellow cube."}}):
            settings = {**self.plan["settings"], **changed}
            runtime.write(config / "scene-runtime.json", settings)
            with self.subTest(changed=changed), self.assertRaises(ValueError):
                runtime.plan_run(self.root, self.body, config)
            with self.assertRaises(ValueError):
                record(self.recording, {**self.plan, "settings":settings}, None)
            self.assertEqual(list(self.recording.iterdir()), [])

    def test_record_rescore_pin_and_load(self):
        with patch("dozo.scenes.capture.camera_recording", raw_recording):
            record(self.recording, self.plan, KinematicArm())
        manifest = runtime.read(self.recording / "demonstrations.json")
        self.assertEqual(manifest["schema_version"], 2)
        wrong = {**manifest, "episodes": [{**e, "action_sha256": "0"*64} for e in manifest["episodes"]]}
        with self.assertRaisesRegex(ValueError, "native demonstration trace"):
            verify(self.recording, self.plan, wrong)
        self.assertIs(recorded_task(manifest), SweepLeftReturn)
        measured = verify(self.recording, self.plan, manifest)["episodes"]
        self.assertEqual([(r["frames"], r["task_success"]) for r in measured], [(16,True)]*3)
        digest = runtime.finish(self.recording, self.plan)
        damaged = {**manifest, "episodes":[{**manifest["episodes"][0], "left_excursion_m":2.0}, *manifest["episodes"][1:]]}
        with self.assertRaisesRegex(ValueError, "measurements differ"):
            verify(self.recording, self.plan, damaged)
        scene_id = self.body["scene_id"]
        runtime.write(self.recording / "job.json", {"id":self.recording.name, "state":"completed",
            "mode":"demonstrate", "scene_id":scene_id, "scene_revision":scene_id[6:], "demonstrations_sha256":digest})
        inputs = self.root / "inputs"
        inputs.mkdir()
        source = vla_runs.pin_scene_recording(self.root, self.recording.name, inputs)
        self.assertEqual(source["task_id"], SweepLeftReturn.id)
        config = {**vla_runs.catalog()[1]["openvla-scene-lora"], "scene_input":source}
        dataset = OpenVLASceneEpisodes(config, inputs)
        rgb, action, instruction = dataset.read(dataset.samples("train")[0])
        self.assertEqual((rgb.size, action.shape, instruction), ((16,16),(7,),SweepLeftReturn.instruction))
        self.assertEqual([len(dataset.samples(s)) for s in ("train","validation")], [12,3])
        wrong = {**manifest, "instruction":"Pick up the yellow cube."}
        for version in (1, 2):
            bad = {**wrong, "schema_version":version}
            if version == 1:
                del bad["task_id"]
            with self.assertRaisesRegex(ValueError, "task binding"):
                recorded_task(bad)
            runtime.write(inputs / "demonstrations.json", bad)
            source["manifest_sha256"] = vla_runs.file_digest(inputs / "demonstrations.json")
            with self.assertRaisesRegex(ValueError, "task binding"):
                OpenVLASceneEpisodes(config, inputs)

    def test_wrong_measured_direction_never_becomes_a_demonstration(self):
        with patch("dozo.scenes.capture.camera_recording", raw_recording), self.assertRaisesRegex(RuntimeError, "task criteria"):
            record(self.recording, self.plan, KinematicArm(response=-1.0))
        self.assertFalse((self.recording / "demonstrations.json").exists())
        rows = [json.loads(line) for line in (self.recording / "trace.jsonl").read_text().splitlines()]
        self.assertEqual(len(rows), 16)
