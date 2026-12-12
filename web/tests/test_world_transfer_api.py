"""HTTP access and evidence binding in disposable workspace/registry fixtures."""
from base64 import b64encode
import fcntl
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
        from resource_catalog import ResourceCatalog
        with patch("dozo.scenes.library.publish", side_effect=OSError("No space")):
            self.assertEqual(self.call(self.alice, self.path+"/materialize", payload).status, 503)
        catalog = ResourceCatalog(self.root)
        [failed] = [r for r in catalog.entries("workcell", "scene").values() if r["id"] != self.scene]
        self.assertEqual(failed["publication"], "failed")
        first = self.call(self.alice,self.path+"/materialize",payload)
        self.assertEqual(first.status,200,first.body)
        self.assertEqual(first.body["id"], failed["id"])
        self.assertEqual(self.call(self.bob, "/api/scenes/"+failed["id"]).status, 404)
        self.assertEqual(first.body["copied_from"],self.scene)
        self.assertEqual(self.call(self.alice,self.path+"/materialize",payload).body["id"],first.body["id"])
        self.assertEqual(self.call(self.alice,self.path).body["revision"],2)

    def _scene_checkpoint(self, identity, training_scene):
        from resource_catalog import ResourceCatalog
        from dozo.scenes.tasks import GraspYellowCube
        from dozo.training import vla_runs
        ResourceCatalog(self.root).record("vla", identity, "workcell", "alice")
        folder = vla_runs.run_path(self.root, identity)
        (folder / "inputs").mkdir(parents=True)
        (folder / "checkpoint").mkdir()
        source = dict(scene_id=training_scene, scene_revision=training_scene[6:], task_id=GraspYellowCube.id)
        manifest = folder / "inputs/demonstrations.json"
        vla_runs.write(manifest, dict(source, schema_version=2, instruction=GraspYellowCube.instruction,
                                      action_schema=GraspYellowCube.action_schema))
        source["manifest_sha256"] = vla_runs.file_digest(manifest)
        config = dict(input="scene_demonstrations", base_revision="base", scene_input=source)
        vla_runs.write(folder / "config.json", config)
        vla_runs.write(folder / "checkpoint/normalization.json", {"action_schema": GraspYellowCube.action_schema})
        (folder / "checkpoint/adapter_model.safetensors").write_bytes(identity.encode())
        vla_runs.write(folder / "report.json", {"model": "fixture"})
        files = vla_runs.inventory(folder)
        vla_runs.write(folder / "artifacts.json", files)
        job = dict(id=identity, state="completed", kind="finetune", recipe="fixture", label="Fixture", has_checkpoint=True,
                   created_at=1, updated_at=2, scene_input=source, config_digest=vla_runs.digest(config),
                   artifact_digest=vla_runs.digest(files))
        vla_runs.write(folder / "job.json", job)
        return {"checkpoint_id": identity, "checkpoint_digest": job["artifact_digest"]}

    def test_matrix_http_pins_checks_denominator_and_access(self):
        from dozo.core.research_config import ConfigChanged, research_config
        from dozo.training import checkpoints, vla_runs
        model = {"checkpoint_id":"vla-"+"e"*32, "checkpoint_digest":"b"*64}
        body = {"revision":self.family["revision"],"worlds":["reference"],"checkpoints":[model],
                "engines":["isaac","mujoco"],"reset_seeds":[10,11],"station_budget":True}
        endpoint = self.path+"/matrix"
        self.assertEqual(self.call(self.viewer,endpoint,body).status,403)
        self.assertEqual(self.call(self.bob,endpoint,body).status,404)
        self.assertEqual(self.call(self.alice,endpoint,body).status,404)
        training_draft = dict(self.call(self.alice,"/api/scenes/"+self.scene).body)
        objects = [{"id":o["id"], "asset_id":o["asset_id"], "position_m":o["position_m"].copy(),
                    "rotation_deg":o["rotation_deg"], "scale":o["scale"]} for o in training_draft["objects"]]
        objects[-1]["position_m"][1] += .03
        other = self.call(self.alice,"/api/scenes",{"name":"Training", "objects":objects})
        self.assertEqual(other.status,201,other.body)
        body["checkpoints"] = [self._scene_checkpoint("vla-" + letter * 32, other.body["id"]) for letter in ("e", "a")]
        config = research_config()
        self.assertEqual(self.call(self.alice, endpoint, dict(body, revision=0)).status, 409)
        self.assertEqual(self.call(self.alice, endpoint, dict(body, checkpoints=[model])).status, 409)
        self.assertTrue(all(not row["purge_blocked"] for row in checkpoints.index(self.root, config)))
        locked = []
        bind = WorldStore.bind

        def observe_bind(store, *args):
            for item in body["checkpoints"]:
                folder = vla_runs.run_path(self.root, item["checkpoint_id"])
                with (folder / "checkpoint-card.lock").open("a") as contender:
                    try:
                        fcntl.flock(contender, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    except BlockingIOError:
                        locked.append(folder.name)
            return bind(store, *args)

        with patch.object(WorldStore, "bind", observe_bind):
            saved = self.call(self.alice, endpoint, body)
        self.assertEqual(saved.status, 200, saved.body)
        self.assertEqual(self.call(self.alice,endpoint,body).body,saved.body)
        artifact=saved.body["events"][-1]["receipt"]
        report=self.call(self.viewer,endpoint+"/"+artifact["matrix_id"])
        self.assertEqual(report.status,200,report.body)
        self.assertEqual([report.body[k] for k in ("planned","scored","attempted")],[8,0,0])
        self.assertTrue(all(row["success"] is None for row in report.body["rows"]))
        self.assertEqual(self.call(self.bob,endpoint+"/"+artifact["matrix_id"]).status,404)
        with self.subTest("checkpoint locks span publication"):
            self.assertCountEqual(locked, [item["checkpoint_id"] for item in body["checkpoints"]])
        for row in checkpoints.index(self.root, config):
            identity = row["id"]
            with self.subTest("planned matrix blocks purge", identity=identity):
                checkpoints.update(self.root, config, identity, dict(revision=0, digest=row["digest"], changes={"trashed": True}))
                with self.assertRaisesRegex(ConfigChanged, "matrix"):
                    checkpoints.update(self.root, config, identity, dict(action="purge", revision=1, digest=row["digest"],
                                                                        confirmation=identity, bytes=row["bytes"]))
                self.assertIn("matrix", row["purge_blocked"])
                self.assertNotIn(artifact["matrix_id"], row["purge_blocked"])
                checkpoints.update(self.root, config, identity, dict(revision=1, digest=row["digest"], changes={"trashed": False}))
                self.assertEqual(vla_runs.checkpoint(vla_runs.run_path(self.root, identity))["artifact_digest"], row["digest"])

    def test_visual_target_development_and_sealed_trials(self):
        import hashlib
        from dozo.scenes import runtime

        self.enterContext(patch.object(Request, "gpu_status", create=True, return_value={"ready": True}))
        endpoint = "/api/scenes/runs"
        capture = dict(self.body["capture"], robot_device_id="arm", calibration_id="simulation",
                       base_from_color=[[1,0,0,.26],[0,-1,0,0],[0,0,-1,.5],[0,0,0,1]])
        family = self.call(self.alice, self.base, dict(self.body, capture=capture)).body
        path = self.base + "/" + family["id"]
        request = dict(scene_id=self.scene, family_id=family["id"], world_id="reference", engine="mujoco",
                       mode="method", method="visual-target")
        self.assertEqual(self.call(self.viewer, endpoint, request).status, 403)
        self.assertEqual(self.call(self.bob, endpoint, request).status, 404)
        self.assertEqual(self.call(self.alice, endpoint, dict(request, family_id=self.family["id"])).status, 400)
        for sealed in (False, True):
            digest = ("a" if sealed else "b") * 64
            method = dict(id="visual-target", digest=digest, policy={"episode_wall_time_s": 30})
            submit = dict(request, sealed_evaluation=sealed, request_id=digest[:20])
            with (patch("dozo.scenes.method_target.identity", return_value=method),
                  patch("dozo.scenes.runtime.subprocess.Popen") as worker,
                  patch("dozo.training.gpu_devices.inventory", return_value=[])):
                launch = self.call(self.alice, endpoint, submit)
                self.assertEqual(launch.status, 202, launch.body)
                run = launch.body["id"]
                self.assertRegex(run, r"^scene-run-[a-f0-9]{32}$")
                self.assertEqual(self.call(self.alice, endpoint, submit).body["id"], run)
                self.assertEqual(self.call(self.alice, endpoint, dict(request, sealed_evaluation=True)).status, 409)
                if sealed:
                    self.assertEqual(self.call(self.alice, endpoint, request).status, 409)
                self.assertEqual(worker.call_count, 1)
            family = self.call(self.viewer, path).body
            event = family["events"][-1]
            self.assertEqual(event["event"], "evaluation_reserved" if sealed else "development_started")
            self.assertEqual(event["receipt"]["checkpoint_id"], "method:visual-target")
            self.assertEqual(event["receipt"]["run_id"], run)
            folder = runtime.run_folder(self.root, run)
            job = runtime.read(folder / "job.json")
            metrics = {"task_success": False}
            report = dict(metrics=metrics, scene_id=self.scene, mode="method", engine="mujoco",
                          task_id=family["task_id"], target_id="yellow", method=dict(id="visual-target", digest=digest))
            runtime.write(folder / "report.json", report)
            job.update(state="completed", metrics=metrics,
                       report_sha256=hashlib.sha256((folder / "report.json").read_bytes()).hexdigest())
            runtime.write(folder / "job.json", job)
            body = dict(revision=family["revision"], world_id="reference", run_id=run)
            saved = self.call(self.alice, path + "/evaluation", body)
            self.assertEqual(saved.status, 200, saved.body)
            result = saved.body["events"][-1]["receipt"]
            self.assertEqual(result["checkpoint_digest"], digest)
            self.assertIs(result["task_success"], False)
            self.assertEqual(result["evaluation_protocol"], "prospective-world-v1" if sealed else "development")
            self.assertEqual(self.call(self.viewer, path).status, 200)
            self.assertEqual(self.call(self.bob, path).status, 404)
            self.assertEqual(self.call(self.bob, endpoint + "/" + run).status, 404)
            self.assertEqual(self.call(self.alice, path + "/handover", dict(body, device_id="arm")).status, 400)
            runtime.write(folder / "job.json", dict(job, method_digest="e" * 64))
            self.assertEqual(self.call(self.alice, path + "/evaluation", body).status, 409)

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
