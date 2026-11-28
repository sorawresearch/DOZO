"""HTTP access and evidence binding in disposable workspace/registry fixtures."""
from base64 import b64encode
from io import BytesIO
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

from PIL import Image
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from test_workspace_scope import Request, actor
from dozo.data.integrity import digest_json
from dozo.hardware.deployment.transfer import profile
from dozo.scenes import SceneStore
from dozo.scenes.store import publish
from dozo.scenes.worlds import WorldStore
from scene_api import serve_scenes
from workspace_scope import authorize


class WorldTransferHTTP(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.alice = actor(workspace="workcell")
        self.bob = actor("b", "other")
        self.viewer = actor("v", "workcell", "viewer")
        self.base = "/api/scenes/worlds"
        self.scene = self.call(self.alice, "/api/scenes", {"name":"Desk", "objects":[
            {"id": oid,"asset_id": aid,"position_m":xyz,"rotation_deg":[0,0,0],"scale":[1,1,1]}
            for oid,aid,xyz in (("arm","roarm-m3",[0,0,0]),("yellow","cube",[0.26,0,0]))]}).body["id"]
        buffer = BytesIO()
        Image.new("RGB",(4,4)).save(buffer, format="PNG")
        self.img = buffer.getvalue()
        self.body = {"scene_id":self.scene, "name":"Measured test", "robot_id":"arm", "target_id":"yellow",
                     "support_id":"@ground", "task_id":"roarm.grasp-yellow-cube-hold.v1",
                     "capture":{"device_id":"workcell-d455","origin":"simulated","captured_at":"2026-11-26T10:00:00Z",
                                "intrinsics":[[4,0,2],[0,4,2],[0,0,1]],"rgb_png":b64encode(self.img).decode()}}
        created = self.call(self.alice,self.base,self.body)
        self.assertEqual(created.status,201,created.body)
        self.family = created.body
        self.path = self.base + "/" + self.family["id"]

    def call(self, actor_, path, body=None):
        req = Request(self.root,path,"GET" if body is None else "POST",b"" if body is None else body)
        req.headers["X-Dozo-Config"] = SceneStore(self.root).revision()
        if authorize(req,path,actor_,actor_["workspace"]):
            serve_scenes(req,path,writing=body is not None)
        return req

    def test_physics_fit_requires_editor_and_persists_raw_source_on_the_family(self):
        source = Path(__file__).resolve().parents[2] / "workbench/handbook/examples/world-transfer/sliding-tracks.json"
        data = json.loads(source.read_text())
        endpoint = self.base + "/physics-fit"
        self.assertEqual(self.call(self.viewer, endpoint, data).status, 403)
        result = self.call(self.alice, endpoint, data)
        self.assertEqual(result.status, 200, result.body)
        self.assertTrue(result.body["accepted"])
        family = self.call(self.alice,self.base,dict(self.body,variation_profile="tabletop-cousins-v1",physics_observations=data))
        self.assertEqual(family.status,201,family.body)
        stored = self.call(self.alice,self.base+"/"+family.body["id"])
        receipt = result.body["calibration_id"]
        self.assertEqual(stored.body["physics_calibration"], {k: v for k, v in result.body.items() if k != "calibration_id"})
        index = self.base + "/physics-fits"
        self.assertEqual(self.call(self.viewer, index).body["calibrations"][0]["calibration_id"], receipt)
        self.assertEqual(self.call(self.viewer, index + "/" + receipt).body["observations"], data)
        self.assertEqual(self.call(self.bob, index).body["calibrations"], [])
        self.assertEqual(self.call(self.bob, index + "/" + receipt).status, 404)
        self.assertEqual(self.call(self.alice, endpoint, data).body["calibration_id"], receipt)
        self.assertEqual(stored.body["physics_observations"],data)
        self.assertNotEqual(self.call(self.bob,self.base+"/"+family.body["id"]).status,200)

    def test_measured_pendulum_diagnostic_keeps_its_own_workspace_receipt(self):
        sample = Path(__file__).resolve().parents[2] / "workbench/handbook/examples/world-transfer/pendulum-tracks.json"
        observations = json.loads(sample.read_text())
        endpoint = self.base + "/pendulum-fit"
        self.assertEqual(self.call(self.viewer, endpoint, observations).status, 403)
        result = self.call(self.alice, endpoint, observations)
        self.assertEqual(result.status, 200, result.body)
        self.assertEqual(result.body["origin"], "measured")
        path = self.base + "/physics-fits/" + result.body["calibration_id"]
        self.assertEqual(self.call(self.viewer, path).body["observations"], observations)
        self.assertEqual(self.call(self.bob, path).status, 404)

    def test_scope_image_and_idempotent_materialization(self):
        self.assertEqual(self.call(self.bob,self.path).status,404)
        self.assertEqual(self.call(self.bob,self.path+"/capture/rgb.png").status,404)
        self.assertEqual(self.call(self.bob,self.base).body["experiments"],[])
        self.assertEqual(self.call(self.viewer,self.base,self.body).status,403)
        self.assertEqual(self.call(self.bob,self.base,self.body).status,404)
        rgb = self.call(self.viewer,self.path+"/capture/rgb.png")
        self.assertEqual((rgb.status,rgb.wfile.getvalue()),(200,self.img))
        payload = dict(world_id="variant-001",revision=self.family["revision"])
        first = self.call(self.alice,self.path+"/materialize",payload)
        self.assertEqual(first.status,200,first.body)
        self.assertEqual(first.body["copied_from"],self.scene)
        self.assertEqual(self.call(self.alice,self.path+"/materialize",payload).body["id"],first.body["id"])
        self.assertEqual(self.call(self.alice,self.path).body["revision"],2)

    def test_transfer_cannot_import_an_unrelated_native_report(self):
        run = "scene-run-"+"1"*32
        model = "vla-"+"2"*32
        folder=self.root/"var/dozo/scenes/runs"/run
        folder.mkdir(parents=True)
        frozen={"id":model,"digest":"3"*64,"task_id":self.family["task_id"]}
        plan = {"scene":{"id":self.scene}, "robot_id":"arm","target_id":"yellow","checkpoint":frozen,
                "settings":{"task_id":self.family["task_id"]},
                "world_binding":{"family_id":self.family["id"], "world_id":"reference"}}
        metrics = {"task_success":False}
        report = {"metrics":metrics,"scene_id":self.scene,"checkpoint":frozen}
        publish(folder/"report.json",report)
        publish(folder/"plan.json",plan)
        import hashlib
        job={"id":run,"state":"completed","mode":"policy","scene_id":self.scene,"checkpoint_id":model,
             "checkpoint_digest":frozen["digest"],"engine":"mujoco","metrics":metrics,"plan_digest":digest_json(plan),
             "report_sha256": hashlib.sha256((folder/"report.json").read_bytes()).hexdigest()}
        # Use the same ownership catalog as the real launch callbacks.
        from resource_catalog import ResourceCatalog
        catalog=ResourceCatalog(self.root)
        for kind,key in (("scene-run",run),("vla",model)):
            catalog.record(kind,key,"workcell","alice")
        body={"revision":1,"world_id":"reference","run_id":run}
        with patch("world_transfer_api.runtime.status",return_value=job):
            response=self.call(self.alice,self.path+"/evaluation",body)
            self.assertEqual(response.status,200,response.body)
            self.assertIs(response.body["events"][-1]["receipt"]["task_success"],False)
            (folder/"report.json").write_text("{}")
            self.assertEqual(self.call(self.alice,self.path+"/evaluation",body).status,409)

    def test_review_is_attributed_and_original_evidence_is_persistent(self):
        store=WorldStore(self.root,"workcell")
        key=self.family["id"]
        common=dict(world_id="reference",scene_id=self.scene,run_id="scene-run-"+"1"*32,
                    checkpoint_id="vla-"+"2"*32,checkpoint_digest="a"*64)
        score={**common,"plan_digest":"a"*64,"report_sha256":"b"*64,"task_id":self.family["task_id"],
               "task_success":True,"engine":"isaac"}
        pkg={**common,"schema":"dozo.physical.handover.v1","real_validation":"pending","execution_blockers":[],
             "limits":profile(),"device_id":"arm-a-right"}
        from dozo.scenes.action_schema import POLICY_TCP, POLICY_JOINT_NAMES
        identity=[[1,0,0,0],[0,1,0,0],[0,0,1,0],[0,0,0,1]]
        pkg.update(reference_scene_id=pkg["scene_id"], policy_tcp=POLICY_TCP, driver_base_frame="base_link",
                   driver_base_from_color=identity, world_from_base=identity, base_registration_sha256="d"*64,
                            policy_initial_state=dict(joint_names=list(POLICY_JOINT_NAMES), joints_rad=[0.0]*6,
                                                      jaw_open_rad=.75, jaw_closed_rad=0.0))
        pkg["package_sha256"]=digest_json(pkg)
        store.bind(key,"evaluation",score,1)
        store.bind(key,"handover",pkg,2)
        from resource_catalog import ResourceCatalog
        for kind,k in (("scene-run",common["run_id"]),("vla",common["checkpoint_id"])):
            ResourceCatalog(self.root).record(kind,k,"workcell","alice")
        trial=dict(schema="dozo.physical.trial.v1",trial_id="5"*32,package_sha256=pkg["package_sha256"],
                   checkpoint_digest=pkg["checkpoint_digest"],device_id=pkg["device_id"],steps=[],
                   trace_sha256=digest_json([]),outcome="interrupted",reason="Stopped before the first exposure.")
        ret=self.call(self.alice,self.path+"/physical-trial",dict(revision=3,trial=trial))
        self.assertEqual(ret.status,200,ret.body)
        self.assertIsNone(ret.body["events"][-1]["receipt"]["task_success"])
        assessment=dict(revision=4,trial_id=trial["trial_id"],verdict="inconclusive",note="Interrupted trial in this fixture.",
                        evidence_png=self.body["capture"]["rgb_png"])
        result=self.call(self.alice,self.path+"/physical-assessment",assessment)
        self.assertEqual(result.status,200,result.body)
        self.assertEqual(result.body["events"][-1]["receipt"]["reviewer"],"alice")
        asset=self.path+"/trials/"+trial["trial_id"]+"/evidence.png"
        self.assertEqual(self.call(self.viewer,asset).wfile.getvalue(),self.img)
        self.assertEqual(self.call(self.bob,asset).status,404)
