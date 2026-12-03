"""Stage a workcell batch through the real HTTP handlers using inert camera and motion doubles."""
from base64 import b64encode
import json
import sys
from pathlib import Path
import unittest
from unittest.mock import patch
from itertools import count
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "tests"))
import test_physical_transfer as station_fixture
import test_world_transfer_api as api_fixture
from fixture_qualified_handover import qualify
from dozo.data.integrity import digest_json
from dozo.hardware.deployment.physical_trial import run_trial
from dozo.scenes.worlds import WorldStore
from test_world_families import png, base_registration
from dozo.scenes.world_reference import measured_reference
from dozo.scenes.store import SceneStore
from dozo.scenes.action_schema import ACTION_SCHEMA
from resource_catalog import ResourceCatalog


class PhysicalDeliveryTest(unittest.TestCase):
    setUp = api_fixture.WorldTransferHTTP.setUp
    call = api_fixture.WorldTransferHTTP.call

    def prepared(self):
        store = WorldStore(self.root, "workcell")
        mock = station_fixture.TransferTests()
        mock.setUp()
        self.addCleanup(mock.doCleanups)
        common = dict(world_id="reference", scene_id=self.scene, run_id="scene-run-"+"1"*32,
                      checkpoint_id="vla-"+"2"*32, checkpoint_digest="a"*64)
        mock.package.update(**common, reference_scene_id=self.scene, camera_shape=[3,4,3], action_schema=ACTION_SCHEMA)
        pkg = qualify(mock.package)
        protocol = pkg["station_protocol"]
        capture = dict(self.body["capture"], origin="measured", device_id=protocol["camera_id"],
                       camera_serial=protocol["camera_serial"], robot_device_id=protocol["device_id"],
                       calibration_id=protocol["calibration_id"], base_from_color=pkg["driver_base_from_color"])
        self.family = store.create(SceneStore(self.root).get(self.scene), dict(self.body,capture=capture))
        self.path = self.base + "/" + self.family["id"]
        pkg["capture_digest"] = self.family["capture_digest"]
        position = {**pkg["position_check"], "world_id":"reference", "scene_id":self.scene, "observation_scene_id":self.scene, "capture_digest":pkg["capture_digest"]}
        pkg["position_check"] = position
        del pkg["package_sha256"]
        pkg["package_sha256"] = digest_json(pkg)
        score = {**common, "task_id":self.family["task_id"], "engine":"mujoco",
                 "task_success":True, "plan_digest":"a"*64, "report_sha256":"b"*64}
        family = store.bind(self.family["id"], "evaluation", score, 1)
        family = store.bind(family["id"], "position_check", position, family["revision"])
        family = store.bind(family["id"], "station_protocol", dict(protocol=protocol, report_sha256=digest_json(protocol),
                            world_id="reference", scene_id=self.scene, operator="alice"), family["revision"])
        family = store.bind(family["id"], "handover", pkg, family["revision"])
        for kind, key in (("vla",common["checkpoint_id"]), ("scene-run",common["run_id"])):
            ResourceCatalog(self.root).record(kind,key,"workcell","alice")

        return store, family, mock, pkg

    def post(self, action, body, expect=200, actor=None):
        result = self.call(actor or self.alice,self.path+"/"+action,body)
        self.assertEqual(result.status, expect, result.body)
        return result.body

    def test_preregister_run_recover_and_review_batch(self):
        store, family, mock, pkg = self.prepared()
        post = self.post

        plans = []
        for n in range(7):
            identity = f"{n+1:032x}"
            body = dict(package_sha256=pkg["package_sha256"], batch="Recorded batch", trial_id=identity,
                        purpose="independent_evaluation" if n==2 else "development", criterion="Independent lift review",
                        steps=1, revision=family["revision"])
            family = post("trial-plan",body)
            self.assertEqual(post("trial-plan",body)["revision"],family["revision"])
            plans.append(self.call(self.viewer,self.path+"/trials/"+identity+"/plan").body)

        observe = mock.station.observe.side_effect
        first_sha = None
        for n, plan in enumerate(plans[:6]):
            directory = self.root / "outbox" / plan["trial_id"]
            mock.station.reset_mock()
            mock.station.observe.side_effect = RuntimeError("Camera unavailable") if n==3 else observe
            mock.station.execute.side_effect = TimeoutError("Lost execution acknowledgement") if n==4 else None
            if n == 1:
                step_index = 0
                def measured_observation():
                    nonlocal step_index
                    obs = observe()
                    tf = [[1,0,0,.001*step_index],[0,1,0,0],[0,0,1,0],[0,0,0,1]]
                    step_index += 1
                    return {**obs, "deadman_epoch":1, "tcp_base": tf, "tcp_unix_s": obs["sample_unix_s"], "sync_tolerance_s": .1}
                mock.station.observe.side_effect = measured_observation
                mock.station.acknowledged_target_rad = [.123]*6
            else:
                mock.station.acknowledged_target_rad = None
            if n in (3,4):
                with self.assertRaises((TimeoutError,RuntimeError)):
                    run_trial(pkg,mock.station,mock.infer,directory,1,plan=plan)
            else:
                run_trial(pkg,mock.station,mock.infer,directory,1,plan=plan)
            executions = mock.station.execute.call_count
            self.assertEqual(executions, 0 if n==3 else 1)
            trace = json.loads((directory/"trial.json").read_text())
            endpoint = "trials/"+plan["trial_id"]
            if n==0:
                wrong = dict(trace,plan_digest="0"*64)
                post("physical-trial",dict(revision=family["revision"],trial=wrong),400)
            family = post("physical-trial",dict(revision=family["revision"],trial=trace))
            status = self.call(self.viewer,self.path+"/"+endpoint+"/delivery").body
            if n == 0:
                post(endpoint+"/finalize",dict(revision=family["revision"]),400)
            for sha in status["missing"]:
                name = next(k for k,v in status["files"].items() if v==sha)
                raw = (directory/name).read_bytes()
                body = dict(sha256=sha,png=b64encode(raw).decode())
                if n==0:
                    post(endpoint+"/frame",dict(body,sha256="0"*64),404)
                    post(endpoint+"/frame",body,403,self.viewer)
                post(endpoint+"/frame",body)
                post(endpoint+"/frame",body)
                self.assertEqual(self.call(self.viewer,self.path+"/"+endpoint+"/frames/"+sha+".png").wfile.getvalue(),raw)
                if first_sha is None:
                    first_sha=sha
            confirm = dict(revision=family["revision"])
            family = post(endpoint+"/finalize",confirm)
            if n==5:
                self.assertEqual(post(endpoint+"/finalize",confirm)["revision"],family["revision"])
            self.assertEqual(mock.station.execute.call_count,executions)
            verdict = ("success","failure","inconclusive","inconclusive","inconclusive","success")[n]
            family = post("physical-assessment",dict(revision=family["revision"],trial_id=plan["trial_id"],
                          verdict=verdict,note="Reviewed fixture",evidence_png=self.body["capture"]["rgb_png"]))
            if n==1:
                family = post(endpoint+"/release",dict(revision=family["revision"],reason="Inspect missed grasp"))
                exported = self.call(self.viewer,self.path+"/"+endpoint+"/development").body
                self.assertEqual(exported["trial"],trace)
                views = self.call(self.viewer,self.path+"/"+endpoint+"/views").body
                self.assertEqual(views["unavailable"],[])
                self.assertAlmostEqual(views["views"]["vla"][0]["measured_action"][0],.001)
                self.assertEqual(views["views"]["world_model"][0]["acknowledged_target_rad"],[.123]*6)
                self.assertEqual(views["views"]["trajectory"][0]["step"],0)
                wrong_revision = dict(revision=family["revision"],revised_family_id=family["id"],hypothesis="Remeasure target.")
                post(endpoint+"/revision",wrong_revision,400)
                transform = [[1,0,0,.27],[0,-1,0,.03],[0,0,-1,.27],[0,0,0,1]]
                calib = dict(id="a"*24, revision=2, arm_binding="arm_A", camera_serial="123",
                             validation_sha256="b"*64, base_from_color=transform)
                captured = {**self.body, "capture":dict(device_id="rgbd",camera_serial="123",robot_device_id=pkg["device_id"],
                    calibration_id=calib["id"],origin="measured",captured_at="2026-11-27T12:34:56Z",
                    intrinsics=[[100,0,1],[0,100,1],[0,0,1]],base_from_color=transform,target_pixel=[1,1],
                    rgb_png=png(),depth_png=png(True),depth_unit_m=.001,base_registration=base_registration(pkg["device_id"]))}
                reobserved = store.create(SceneStore(self.root).get(self.scene),captured)
                revised, scene = measured_reference(store,reobserved,"cube_top_face_center",1,calib)
                ResourceCatalog(self.root).record("scene",scene["id"],"workcell","alice")
                family = post(endpoint+"/revision",dict(wrong_revision,revised_family_id=revised["id"]))
                lineage = self.call(self.viewer,self.path+"/"+endpoint+"/development").body["revision"]
                self.assertEqual(lineage["revised_scene_id"],scene["id"])
                self.assertEqual(lineage["episode_sha256"],exported["release"]["episode_sha256"])
            if n==2:
                post(endpoint+"/release",dict(revision=family["revision"],reason="Test separation"),400)
                self.assertEqual(self.call(self.viewer,self.path+"/"+endpoint+"/development").status,404)
                self.assertEqual(self.call(self.viewer,self.path+"/"+endpoint+"/views").status,404)
            if n==3:
                family = post(endpoint+"/release",dict(revision=family["revision"],reason="Diagnose missing first exposure"))
                self.assertEqual(set(self.call(self.viewer,self.path+"/"+endpoint+"/views").body["unavailable"]),
                                 {"trajectory","vla","world_model"})
        ledger = self.call(self.viewer,self.path+"/trials").body["trials"]
        self.assertEqual((len(ledger),sum(r["planned"] for r in ledger),sum(r["outcome"]=="interrupted" for r in ledger)),(7,7,2))
        self.assertEqual(sum(r["delivery"]=="confirmed" for r in ledger),6)
        self.assertEqual(ledger[-1]["delivery"],"awaiting_return")
        self.assertEqual(self.call(self.bob,self.path+"/trials/"+plans[0]["trial_id"]+"/frames/"+first_sha+".png").status,404)
        releases = self.call(self.viewer,self.base+"/development-episodes").body["episodes"]
        self.assertEqual([r["trial_id"] for r in releases],[plans[1]["trial_id"],plans[3]["trial_id"]])
        self.assertEqual(self.call(self.bob,self.base+"/development-episodes").body["episodes"],[])


    def test_only_disjoint_successful_human_demos_reach_normal_training_and_cpu_optimizer(self):
        from dozo.core.research_config import research_config
        from dozo.training import vla_runs
        from dozo.robot_learning.policies.vla.openvla.openvla_finetune import openvla_dataset, optimize_adapter
        from research_api import serve_research
        from workspace_scope import authorize
        from test_workspace_scope import Request
        store, family, mock, pkg = self.prepared()
        from PIL import Image
        sources = []
        for i,(source,batch,day) in enumerate((("human_demonstration","A",0),("human_demonstration","B",1),
                                               ("human_demonstration","C",1),("autonomous_policy","D",2),
                                               ("human_demonstration","A",2),("human_demonstration","F",3),
                                               ("human_demonstration","G",4))):
            identity = f"{i+12:032x}"
            family = self.post("trial-plan",dict(revision=family["revision"],trial_id=identity,package_sha256=pkg["package_sha256"],
                    batch=batch,purpose="development",criterion="Lift",steps=2,recording_source=source))
            plan = self.call(self.viewer,self.path+"/trials/"+identity+"/plan").body
            folder = self.root/"outbox"/identity
            clock = count(8640000+day*86400)
            index = count()
            tcp_clock = []
            def obs():
                n = next(index)
                t = time.time()
                tcp_clock.append(t)
                return dict(rgb=Image.new("RGB",(4,3),(11+i,22+n,33)),joints_rad=[.01]*6,sample_unix_s=t,
                            tcp_base=[[1,0,0,n*.001],[0,1,0,0],[0,0,1,0],[0,0,0,1]],
                            tcp_unix_s=tcp_clock[0] if i==5 else t,sync_tolerance_s=.1,deadman_epoch=2 if i==6 and n else 1)
            mock.station.observe.side_effect = obs
            with patch("time.time",side_effect=lambda:next(clock)*.001+day*86400), patch("time.sleep"):
                trace = run_trial(pkg,mock.station,None if source!="autonomous_policy" else mock.infer,folder,2,
                                  plan=plan,recording_source=source)
            family = self.post("physical-trial",dict(revision=family["revision"],trial=trace))
            ep = "trials/"+identity
            status = self.call(self.viewer, self.path+"/"+ep+"/delivery").body
            for name,sha in status["files"].items():
                self.post(ep+"/frame",dict(sha256=sha,png=b64encode((folder/name).read_bytes()).decode()))
            family = self.post(ep+"/finalize",dict(revision=family["revision"]))
            family = self.post("physical-assessment",dict(revision=family["revision"],trial_id=identity,verdict="success",
                              note="Reviewed bench record",evidence_png=self.body["capture"]["rgb_png"]))
            family = self.post(ep+"/release",dict(revision=family["revision"],reason="Reviewed successful pass"))
            release = family["events"][-1]["receipt"]
            self.assertEqual(release["imitation_eligible"],source=="human_demonstration" and i not in (5,6))
            if i==6:
                views = self.call(self.viewer,self.path+"/"+ep+"/views").body
                self.assertEqual([sample["step"] for sample in views["views"]["vla"]], [1])
                self.assertIn("vla", views["missing_by_step"][0]["missing_views"])
                self.assertNotIn("vla", views["missing_by_step"][1]["missing_views"])
            sources.append(dict(family_id=family["id"],trial_id=identity,episode_sha256=release["episode_sha256"],
                                split="train" if i==0 else "validation"))

        cfg = research_config()
        path = "/api/training/vla/runs"
        cards = [{"index":0, "uuid":"GPU-physical-fixture", "ready":True, "name":"CPU test double","memory_mib":60000}]
        def launch(rows, actor=None):
            caller = actor or self.alice
            req = Request(self.root,path,"POST",{"kind":"finetune","recipe":"openvla-world-lora","physical_sources":rows,"gpu_indices":[0]})
            req.headers.update({"X-Dozo-Config":cfg.revision,"X-Dozo-VLA-Config":vla_runs.catalog()[2]})
            req.gpu_status = lambda **kwargs: {"ready":True}
            if authorize(req,path,caller,caller["workspace"]):
                serve_research(req,path,writing=True)
            return req
        with patch.object(vla_runs,"readiness",return_value={"ready":True}), patch.object(vla_runs.gpu_devices,"inventory",return_value=cards), patch.object(vla_runs.subprocess,"Popen") as worker:
            self.assertEqual(launch([dict(sources[1],split="train"),sources[2]]).status,400)
            self.assertEqual(launch([sources[0],sources[3]]).status,400)
            self.assertEqual(launch([sources[0],sources[4]]).status,400)
            self.assertEqual(launch([sources[0],sources[5]]).status,400)
            self.assertEqual(launch([sources[0],sources[6]]).status,400)
            self.assertEqual(launch([sources[0],dict(sources[1],episode_sha256="0"*64)]).status,400)
            self.assertIn(launch(sources[:2],self.bob).status,(403,404))
            self.assertEqual(launch(sources[:2],self.viewer).status,403)
            worker.assert_not_called()
            job = launch(sources[:2])
            self.assertEqual(job.status,202,job.body)
            worker.assert_called_once()
        job_dir = vla_runs.run_path(self.root,job.body["id"])
        config = json.loads((job_dir/"config.json").read_bytes())
        reader = openvla_dataset(config,job_dir)
        self.assertEqual(reader.manifest[0]["split_scope"],"disjoint_workcell_days_and_batches")
        self.assertEqual({r["source_key"] for r in reader.manifest},{row["trial_id"] for row in sources[:2]})
        for split in ("train","validation"):
            image,action,_ = reader.read(reader.samples(split)[0])
            self.assertEqual(image.getpixel((0,0)),(11 if split=="train" else 12,22,33))
            self.assertAlmostEqual(action[0],.001)
        reader.verify_sources()
        try:
            import torch
        except ImportError:
            self.skipTest("PyTorch is optional for the one-step CPU optimizer rehearsal.")
        class CPU:
            def __init__(self):
                self.model = torch.nn.Linear(1,7)
            def train_sample(self,image,instruction,raw):
                pred=self.model(torch.tensor([[image.getpixel((0,0))[0]/255]]))
                return (pred-torch.tensor(raw,dtype=pred.dtype)).square().mean(), 0, [1.]*7
        cpu=CPU()
        before=cpu.model.weight.detach().clone()
        optimize_adapter({**config,"steps":1,"accumulation_steps":1},job_dir,reader,cpu,0,1,torch.device("cpu"),time.monotonic())
        self.assertFalse(torch.equal(before,cpu.model.weight))
        self.assertEqual(json.loads((job_dir/"metrics.jsonl").read_text())["step"],1)
