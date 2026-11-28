"""Exercise the HTTP ownership boundary, frozen trial evidence and process admission."""
import fcntl
import hashlib
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from io import BytesIO

import numpy as np
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from test_workspace_scope import Request, actor
from dozo.core.records import write_json
from dozo.scenes import SceneStore, world_study_jobs as jobs
from dozo.scenes.world_studies import publish, studies
from dozo.robot_learning.policies.agentic_robotics.world_learning.world_learning_protocol import commit, digest
from resource_catalog import ResourceCatalog
from scene_api import serve_scenes
from workspace_scope import authorize
from world_study_api import BASE


def put(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return hashlib.sha256(data).hexdigest()


def fixture(folder):
    folder.mkdir()
    cfg = dict(seed=3, base_examples=1, development_layouts=1, corrective_examples=1,
               heldout_layouts=1, integrated_layouts=1, repetitions=1)
    plan = {"scene":{"id":"native-reference"}, "settings":{"physics_hz":100, "fps":10},
            "grasp":{"motion":{"hold_seconds":1.0},
                     "evaluation":{"min_lift_mm":50., "max_table_contact_steps":0, "min_bilateral_fraction":.95}}}
    write_json(folder / "reference-plan.json", plan)
    write_json(folder / "world-learning.json", cfg)
    split = commit(cfg, plan, folder)
    models = {}
    for model in ("baseline", "improved", "random_control"):
        h = put(folder / (model + ".npz"), model.encode())
        dataset = put(folder / (model + "-demonstrations.npz"), (model+" dataset").encode())
        models[model] = dict(file=model+".npz", sha256=h, dataset_sha256=dataset)
    skill = dict(description="Acquire a corrective observation of the miss.", applicability="Stationary cube.",
                 development_passed=1, development_total=1, qualified=True, checkpoint_sha256=models["improved"]["sha256"])
    fields = dict(models=models, commitment_sha256=split["sha256"], skill=skill, agent={"diagnosis":"Missed cuboid."})
    write_json(folder / "freeze.json", fields)
    fingerprint = hashlib.sha256((folder / "freeze.json").read_bytes()).hexdigest()
    write_json(folder / "heldout-reserved.json", dict(freeze_sha256=fingerprint, layouts=split["splits"]["heldout"]))
    trials = []
    for part in ("development", "heldout"):
        for model in (models if part == "heldout" else ("baseline","improved")):
            case = f"{part}-000"
            rel = f"trials/{part}/{model}/{case}-0"
            trial = dict(folder=rel, partition=part, world=case, repetition=0, model=model,
                         checkpoint_sha256=models[model]["sha256"], replay=rel+"/replay.mp4")
            for field,ext in (("replay","mp4"), ("trace","npz"), ("native_scene","xml")):
                path = ("scene" if field == "native_scene" else field) + "." + ext
                trial[field+"_sha256"] = put(folder/rel/path, (field+case+model).encode())
            success = model != "baseline"
            rows = np.empty((10,10,3))
            rows[:] = [0.125,2,0] if success else [0,0,1]
            stream = BytesIO()
            np.savez(stream,native_hold_samples=rows,initial_grasp_sample=np.array([0.,0,1.]))
            trial["trace_sha256"] = put(folder/rel/"trace.npz",stream.getvalue())
            trial["metrics"] = dict(task_success=success,minimum_hold_lift_mm=125. if success else 0.,
                                    hold_seconds=1.,hold_steps=100,bilateral_hold_fraction=float(success),
                                    table_contact_steps=0 if success else 100)
            write_json(folder / rel / "result.json", trial)
            trials.append(trial)
    receipt = dict(schema="dozo.world-learning.study.v1", trials=trials, freeze_sha256=fingerprint,
                   partitions_completed=["heldout"], **fields)
    write_json(folder / "results.json", receipt)
    return receipt


class WorldStudyTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.alice = actor()
        self.viewer = actor("v", "alpha", "viewer")
        self.bob = actor("bob","beta")
        self.catalog = ResourceCatalog(self.root)
        self.run = "scene-run-" + "1"*32
        self.scene = "scene-" + "2"*64
        for kind, key in (("scene",self.scene),("scene-run",self.run)):
            self.catalog.record(kind,key,"alpha","alice")

    def request(self, principal, url, body=None):
        request = Request(self.root,url,"GET" if body is None else "POST",b"" if body is None else body)
        request.headers["X-Dozo-Config"] = SceneStore(self.root).revision()
        if authorize(request,url,principal,principal["workspace"]):
            serve_scenes(request,url,writing=body is not None)
        return request

    def test_registry_idempotency_private_assets_and_grants(self):
        source = self.root/"native"
        fixture(source)
        key = publish(self.root,"alpha",source,"Frozen",scene_id=self.scene,source_run=self.run)
        self.assertEqual(key,publish(self.root,"alpha",source,"Same",scene_id=self.scene,source_run=self.run))
        self.assertEqual(len(self.request(self.viewer,BASE).body["studies"]),1)
        self.assertEqual(self.request(self.bob,BASE).body["studies"],[])
        detail = self.request(self.alice,BASE+"/"+key).body
        self.assertEqual(detail["scores"]["heldout"]["baseline"],dict(passed=0,total=1))
        self.assertEqual(detail["card"]["status"],"verified")
        asset = detail["trials"][-1]["native_scene"]
        self.assertEqual(self.request(self.bob,BASE+"/"+key+"/"+asset).status,404)
        result = self.request(self.viewer,BASE+"/"+key+"/"+asset)
        self.assertEqual(result.status,200)
        self.assertEqual(hashlib.sha256(result.wfile.getvalue()).hexdigest(),asset.split(".")[0])
        alternate = publish(self.root,"alpha",source,"Different grant",scene_id=self.scene,
                            source_run=self.run,transfer_scene_id="scene-"+"f"*64)
        self.assertNotEqual(alternate,key)
        self.assertEqual(self.request(self.viewer,BASE+"/"+alternate).status,404)
        self.assertEqual(self.request(self.viewer,BASE+"/jobs",{"run_id":self.run}).status,403)

    def test_publisher_rejects_partial_duplicate_changed_or_unbound_trial(self):
        folder = self.root/"evidence"
        r = fixture(folder)
        for trial_rows in (r["trials"][:-1], r["trials"]+[r["trials"][0]]):
            write_json(folder/"results.json",dict(r,trials=trial_rows))
            with self.assertRaisesRegex(ValueError,"every precommitted trial"):
                publish(self.root,"alpha",folder,"Incomplete")
        write_json(folder/"results.json",r)
        trial = r["trials"][-1]
        trial["metrics"]["minimum_hold_lift_mm"] += 1
        write_json(folder/trial["folder"]/"result.json",trial)
        write_json(folder/"results.json",r)
        with self.assertRaisesRegex(ValueError,"native contact trace"):
            publish(self.root,"alpha",folder,"Changed measurement")
        (folder/trial["replay"]).write_bytes(b"changed")
        with self.assertRaisesRegex(ValueError,"differs from the frozen study"):
            publish(self.root,"alpha",folder,"Changed bytes")
        self.assertEqual(studies(self.root,"alpha"),[])

    def test_lease_busy_missing_auth_and_worker_receives_same_locked_descriptor(self):
        native = self.root / "var/dozo/scenes/runs" / self.run
        native.mkdir(parents=True)
        task = jobs.GraspYellowCube.id
        plan = dict(engine="mujoco",mode="demonstrate",scene={"id":self.scene},settings={"task_id":task})
        write_json(native/"plan.json",plan)
        write_json(native/"job.json",dict(id=self.run,state="completed",mode="demonstrate",engine="mujoco",
                                         task_id=task,scene_id=self.scene,plan_digest=digest(plan)))
        (self.root/"logs").mkdir(exist_ok=True)
        for path in ("bin/codex",".mujoco-venv/bin/python",".openvla-venv/bin/python"):
            put(self.root/path,b"placeholder")
        gpu = dict(index=0,uuid="GPU-123",ready=True)
        self.assertEqual(self.request(self.alice,BASE+"/jobs",{"run_id":self.run,"transfer":{}}).status,400)
        with (self.root/"logs/simulation-gpu.lock").open("a") as occupied:
            fcntl.flock(occupied, fcntl.LOCK_EX)
            self.assertEqual(self.request(self.alice,BASE+"/jobs",{"run_id":self.run}).status,409)
        real_popen = subprocess.Popen
        def fake_popen(args, **kwargs):
            owner, lease = kwargs["pass_fds"]
            self.assertEqual([str(owner),str(lease)],args[-2:])
            self.assertEqual(kwargs["env"]["CUDA_VISIBLE_DEVICES"],gpu["uuid"])
            with (self.root/"logs/simulation-gpu.lock").open("a") as other:
                with self.assertRaises(BlockingIOError):
                    fcntl.flock(other,fcntl.LOCK_EX | fcntl.LOCK_NB)
            return real_popen([sys.executable,"-c","pass"], **kwargs)
        with patch.object(jobs.gpu_devices,"inventory",return_value=[gpu]), patch.object(
                jobs.subprocess,"run",return_value=subprocess.CompletedProcess([],1)):
            denied = self.request(self.alice,BASE+"/jobs",{"run_id":self.run})
            self.assertEqual(denied.status,400)
            self.assertIn("Sign in",denied.body["error"])
        with patch.object(jobs.gpu_devices,"inventory",return_value=[gpu]), patch.object(
                jobs.subprocess,"run",return_value=subprocess.CompletedProcess([],0)), patch.object(
                jobs.subprocess,"Popen",side_effect=fake_popen):
            launched = self.request(self.alice,BASE+"/jobs",{"run_id":self.run})
        self.assertEqual(launched.status,202,launched.body)
        folder = jobs.directory(self.root)/launched.body["id"]
        for _ in range(100):
            if jobs.status(folder)["state"] == "interrupted":
                break
            time.sleep(.01)
        self.assertEqual(jobs.status(folder)["state"],"interrupted")
        self.assertEqual(self.request(self.bob,BASE+"/jobs/"+folder.name+"/cancel",{}).status,404)

    def test_cancelled_stage_releases_lease_and_preserves_job(self):
        key = "campaign-"+"a"*32
        folder = jobs.directory(self.root)/key
        folder.mkdir(parents=True)
        worker = self.root/".mujoco-venv/bin/python"
        put(worker,b"#!/bin/sh\nexec sleep 60\n")
        worker.chmod(0o700)
        job = dict(id=key,state="starting",deadline=time.time()+20,workspace="alpha",scene_id=self.scene,
                   recording=self.run,created=time.time())
        write_json(folder/"job.json",job)
        (self.root/"logs").mkdir(exist_ok=True)
        lease_path = self.root/"logs/simulation-gpu.lock"
        with (folder/"worker.lock").open("a") as lock, lease_path.open("a") as lease:
            for handle in (lock,lease):
                fcntl.flock(handle,fcntl.LOCK_EX)
            thread = threading.Thread(target=jobs.supervise,args=(self.root,key,os.dup(lock.fileno()),os.dup(lease.fileno())))
            thread.start()
            time.sleep(.15)
            self.assertEqual(self.request(self.bob,BASE+"/jobs/"+key+"/cancel",{}).status,404)
            self.assertEqual(self.request(self.alice,BASE+"/jobs/"+key+"/cancel",{}).status,200)
            thread.join(8)
            self.assertFalse(thread.is_alive())
        self.assertEqual(jobs.status(folder)["state"],"cancelled")
        with lease_path.open("a") as available:
            fcntl.flock(available,fcntl.LOCK_EX | fcntl.LOCK_NB)
