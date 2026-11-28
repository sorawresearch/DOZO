"""Prospective trials persist even if the admitted worker cannot start."""

import base64
import hashlib
import json
from copy import deepcopy
from io import BytesIO
from pathlib import Path
import sys
from types import SimpleNamespace
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from PIL import Image

from dozo.data.integrity import digest_json
from dozo.scenes import SceneStore, runtime
from dozo.scenes.sealed_evaluation import validate
from dozo.scenes.tasks import GraspYellowCube, SweepLeftReturn
from dozo.scenes.worlds import WorldConflict, WorldStore
from dozo.training import vla_runs


class SealedWorldTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        scenes = SceneStore(self.root)
        objects = [dict(id="arm", asset_id="roarm-m3", position_m=[0, 0, 0],
                        rotation_deg=[0, 0, 0], scale=[1, 1, 1]),
                   dict(id="cube", asset_id="cube", position_m=[.255, 0, 0],
                        rotation_deg=[0, 0, 0], scale=[1, 1, 1])]
        self.unseen = scenes.save(dict(name="Held layout", objects=objects))
        equivalent = [{**o, "id": o["id"]+"2", "rotation_deg": [0, 0, 360]} for o in objects]
        equivalent[0]["position_m"] = [-0.0, 0, 0]
        self.renamed = scenes.save(dict(name="Same layout", objects=equivalent))
        different = deepcopy(objects)
        different[1]["position_m"][1] = .04
        self.training = scenes.save(dict(name="Source layout", objects=different))
        png = BytesIO()
        Image.new("RGB", (3, 3), "red").save(png, format="PNG")
        self.store = WorldStore(self.root, "legacy")
        self.family = self.store.create(self.unseen, dict(name="Experiment", robot_id="arm", target_id="cube",
            support_id="@ground", task_id=GraspYellowCube.id, count=0, capture=dict(device_id="camera",
                captured_at="2026-11-26T00:00:00Z", origin="simulated", intrinsics=[[2,0,1],[0,2,1],[0,0,1]],
                rgb_png=base64.b64encode(png.getvalue()).decode())))
        self.model = {"id": "vla-" + "2"*32, "digest": "b"*64, "source": {"scene_id": self.training["id"]},
                      "task_id": GraspYellowCube.id, "instruction": GraspYellowCube.instruction}
        folder = vla_runs.run_path(self.root, self.model["id"])
        folder.mkdir(parents=True)
        runtime.write(folder / "job.json", {})
        self.body = dict(scene_id=self.unseen["id"], engine="mujoco", mode="policy", robot_id="arm",
                         task_id=GraspYellowCube.id, checkpoint_id=self.model["id"], checkpoint_digest=self.model["digest"])
        self.binding = {"family_id": self.family["id"], "world_id": "reference"}

    def test_source_geometry_including_validation_is_rejected(self):
        plan = runtime.plan_run(self.root,self.body)
        plan.update(world_binding=self.binding, checkpoint=self.model)
        self.assertEqual(len(validate(self.root, self.family, plan)), 64)
        self.model["source"]["sources"] = [self.model["source"].copy(), {"scene_id":self.renamed["id"]}]
        with self.assertRaisesRegex(ValueError, "training or validation"):
            validate(self.root, self.family, plan)

    def test_family_sweep_uses_the_registered_task_without_a_grasp_target(self):
        sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "web"))
        self.addCleanup(sys.path.pop, 0)
        from scene_run_api import serve_scene_runs

        rgb = self.store.capture_file(self.family["id"], "rgb")[0]
        family = self.store.create(self.unseen, dict(name="Motion", task_id=SweepLeftReturn.id, count=0,
            robot_id="arm", target_id="cube", support_id="@ground", capture=dict(device_id="camera",
                origin="simulated", captured_at="2026-11-26T00:00:00Z", intrinsics=[[2,0,1],[0,2,1],[0,0,1]],
                rgb_png=base64.b64encode(rgb).decode())))
        request = dict(mode="demonstrate", scene_id=self.unseen["id"], engine="mujoco",
                       family_id=family["id"], world_id="reference")
        scope = SimpleNamespace(workspace="legacy", require=lambda *args: None)
        handler = SimpleNamespace(server=SimpleNamespace(launch_root=self.root), command="POST",
                                  resource_scope=scope, gpu_status=None, json_reply=lambda code, value: (code, value))
        with patch.object(runtime, "launch", side_effect=lambda root, body, *args, **kwargs: runtime.plan_run(root, body)):
            status, plan = serve_scene_runs(handler, "/api/scenes/runs", True, request)
        self.assertEqual(status, 202, plan)
        self.assertEqual(plan["settings"]["task_id"], SweepLeftReturn.id)
        self.assertNotIn("target_id", plan)

        from world_transfer_api import _native_evaluation
        # The result collector must accept the same target-free bound sweep admitted above.
        run_id = "scene-run-" + "a"*32
        folder = runtime.run_folder(self.root, run_id)
        folder.mkdir(parents=True)
        model = dict(id="vla-"+"a"*32, digest="3"*64, task_id=SweepLeftReturn.id)
        plan.update(mode="policy", checkpoint=model, world_binding={"family_id": family["id"], "world_id": "reference"})
        runtime.write(folder / "plan.json", plan)
        report = dict(scene_id=self.unseen["id"], checkpoint=model, metrics={"task_success": True},
                      object_state_initial={"joints_rad": {"arm": [0, .1, .2, .3, .4, .75]}})
        raw = json.dumps(report).encode()
        (folder / "report.json").write_bytes(raw)
        job = dict(id=run_id, state="completed", mode="policy", engine="mujoco", scene_id=self.unseen["id"],
                   checkpoint_id=model["id"], checkpoint_digest=model["digest"], metrics=report["metrics"],
                   plan_digest=digest_json(plan), report_sha256=hashlib.sha256(raw).hexdigest())
        with patch.object(runtime, "status", return_value=job):
            receipt, _, initial = _native_evaluation(self.root, scope, family, "reference", run_id)
        self.assertEqual(initial, report["object_state_initial"]["joints_rad"]["arm"])
        self.assertIs(receipt["task_success"], True)

    def test_failed_worker_consumes_immutable_slot_for_only_that_checkpoint(self):
        def launch():
            return runtime.launch(self.root, self.body, lambda refresh: {"ready":True},
                                  sealed_store=self.store, world_binding=self.binding)

        with (patch("dozo.scenes.policy_registry.pin",return_value=self.model),
              patch("dozo.scenes.runtime.subprocess.Popen",side_effect=OSError("Worker not installed")) as worker):
            with self.assertRaises(OSError):
                launch()
            event = self.store.get(self.family["id"])["events"][0]
            self.assertEqual(event["event"], "evaluation_reserved")
            run = runtime.status(runtime.run_folder(self.root,event["receipt"]["run_id"]))
            self.assertEqual((run["state"],run["plan_digest"]),("failed",event["receipt"]["plan_digest"]))
            with self.assertRaises(WorldConflict):
                launch()
            self.assertEqual(worker.call_count,1)
            self.body["checkpoint_digest"] = self.model["digest"] = "d"*64
            with self.assertRaises(OSError):
                launch()
            self.assertEqual(worker.call_count,2)
            self.assertEqual(len(self.store.get(self.family["id"])["events"]),2)
