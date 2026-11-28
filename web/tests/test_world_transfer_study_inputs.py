"""Connect real HTTP-created reconstruction and calibration artifacts to the sealed transfer partition."""
import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from test_workspace_scope import Request, actor
from scene_api import serve_scenes
from workspace_scope import authorize
from dozo.robot_learning.policies.agentic_robotics.world_learning.world_learning_protocol import commit
from dozo.core.paths import CONFIG_DIR
from dozo.scenes import SceneStore
from dozo.scenes.world_study_transfer import options, prepare, write_plans


class TransferInputs(unittest.TestCase):
    def test_scoped_sources_and_frozen_native_plans(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            scene_store = SceneStore(root)
            user = actor()
            def call(path, body):
                request = Request(root, path, "POST", body)
                request.headers["X-Dozo-Config"] = scene_store.revision()
                self.assertTrue(authorize(request, path, user, user["workspace"]))
                serve_scenes(request,path,writing=True)
                self.assertIn(request.status, (200,201), request.body)
                return request
            result = call("/api/scenes/reconstructions", {"example":True})
            identity = result.body["scene"]["id"]
            tracks = json.loads((Path(__file__).resolve().parents[2] / "workbench/handbook/examples/world-transfer/sliding-tracks.json").read_bytes())
            fit = call("/api/scenes/worlds/physics-fit",tracks)
            scope = fit.resource_scope
            refs = options(root,scope)
            self.assertEqual([s["id"] for s in refs["scenes"]], [identity])
            calibration_id = fit.body["calibration_id"]
            self.assertEqual(refs["calibrations"][0]["calibration_id"],calibration_id)
            source = prepare(root,scope,identity,calibration_id)
            self.assertIn("yellow", source["reconstructed_meshes"])
            another = Request(root, "/api/scenes/worlds", "GET")
            self.assertTrue(authorize(another, another.path, actor(workspace="other"), "other"))
            self.assertEqual(options(root, another.resource_scope), {"scenes":[],"calibrations":[]})
            profile = json.loads((CONFIG_DIR/"robot_learning/policies/agentic_robotics/world_learning/world-learning.json").read_bytes())
            plan = {"scene":source["scene"],"target_id":"yellow","robot_id":"arm","settings":{}}
            (root/"reference-plan.json").write_text(json.dumps(plan))
            transfer = root/"transfer-input.json"
            transfer.write_text(json.dumps(source))
            commitment = commit(profile,plan,root)
            materialized = json.loads(write_plans(root).read_bytes())
            self.assertEqual(set(materialized["plans"]), {p["id"] for p in commitment["splits"]["integrated"]})
            for cousin in materialized["plans"].values():
                self.assertEqual(cousin["reconstructed_meshes"]["yellow"],source["reconstructed_meshes"]["yellow"])
            source["contact"]["fit"]["sliding_friction"] = 0
            transfer.write_text(json.dumps(source))
            with self.assertRaisesRegex(ValueError,"changed"):
                write_plans(root)
