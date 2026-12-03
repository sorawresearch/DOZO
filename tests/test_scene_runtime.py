"""Scene admission, owner leases and the simulation-to-demonstration artifact boundary."""
import os
import fcntl
import hashlib
from io import BytesIO
import sys
from pathlib import Path
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from dozo.data.integrity import IntegrityError
from dozo.core.research_config import ConfigChanged
from dozo.scenes import SceneStore, runtime


def placement(id,asset):
    return dict(id=id,asset_id=asset,position_m=[0,0,0],rotation_deg=[0,0,0],scale=[1,1,1])


class SceneRunTests(unittest.TestCase):
    def setUp(self):
        temp=tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root=Path(temp.name)
        self.store=SceneStore(self.root)
        self.scene=self.store.save(dict(name='Single arm',objects=[placement('right','roarm-m3')]))
        self.body=dict(scene_id=self.scene['id'],engine='isaac',mode='demonstrate')

    def test_isaac_uses_addressed_installation_paths(self):
        with patch.object(runtime.subprocess,"Popen"), patch.object(runtime.gpu_devices,"inventory",return_value=[]):
            job=runtime.launch(self.root,{**self.body,"mode":"preview"},lambda **kw: {"ready":True})
        folder=runtime.run_folder(self.root,job["id"])
        with patch.object(runtime.subprocess,"run") as process, patch.object(runtime,"finish",return_value=None), \
             patch.object(runtime,"sealed_outputs",return_value={"report":"a"*64}):
            runtime.worker(self.root,job["id"],())
        cmd=process.call_args.args[0]
        self.assertEqual(cmd,[self.root/"bin/dozo-container",self.root.resolve()/"deploy/isaac/authored_scene.py",folder.resolve()])

    def test_empty_and_robot_admission(self):
        empty=self.store.save(dict(name='Blank',objects=[]))
        plan=runtime.plan_run(self.root,{**self.body,'scene_id':empty['id'],'mode':'preview'})
        self.assertEqual(plan['scene']['objects'],[])
        with self.assertRaisesRegex(ValueError,'Add a robot'):
            runtime.plan_run(self.root,{**self.body,'scene_id':empty['id']})
        with self.assertRaisesRegex(ValueError,'Select an articulated'):
            runtime.plan_run(self.root,{**self.body,'robot_id':'absent'})
        self.assertEqual(runtime.plan_run(self.root,self.body)['robot_id'],'right')

    def test_explicit_software_rendering_needs_no_gpu_and_egl_remains_exclusive(self):
        from dozo.training import gpu_devices
        body = {**self.body, "engine": "mujoco", "mode": "preview"}
        with gpu_devices.reservation(self.root, ["GPU-other"]), patch.dict(os.environ, {"MUJOCO_GL": "osmesa"}), \
             patch("dozo.scenes.runtime.subprocess.Popen") as popen:
            job = runtime.launch(self.root, body, lambda **_: self.fail("CPU renderer requested a GPU"))
            plan = runtime.read(runtime.run_folder(self.root, job["id"]) / "plan.json")
            self.assertEqual(plan["resources"]["gpu_uuids"], [])
            self.assertFalse(plan["resources"]["exclusive_host_gpu"])
            popen.assert_called_once()
            with patch.dict(os.environ, {"MUJOCO_GL": "egl"}), self.assertRaises(ConfigChanged):
                runtime.launch(self.root, body, lambda **_: {"ready": True})

    def test_gpu_lease_excludes_simulation_and_training(self):
        (self.root/'logs').mkdir()
        with (self.root/'logs/simulation-gpu.lock').open('a') as occupied:
            fcntl.flock(occupied,fcntl.LOCK_EX)
            with self.assertRaisesRegex(ConfigChanged,'reserved'):
                runtime.launch(self.root,self.body,lambda **_:dict(ready=True))
        with self.assertRaisesRegex(ConfigChanged,'external job'):
            runtime.launch(self.root,self.body,lambda **_:dict(ready=False,message='external job'))
        self.assertEqual(runtime.list_runs(self.root),[])

    def test_missing_worker_cannot_publish_training_artifacts(self):
        with patch.object(runtime.subprocess,'Popen'):
            job=runtime.launch(self.root,self.body,lambda **_:dict(ready=True))
        self.assertEqual(job['state'],'interrupted')
        self.assertIsNone(job['demonstrations'])
        self.assertIsNone(job['replay'])
        self.assertEqual(len(runtime.list_runs(self.root)),1)
        with self.assertRaises(KeyError):
            runtime.run_folder(self.root,'../elsewhere')

    def test_grasp_episode_measurements_are_projected_only_for_the_recorded_task(self):
        from dozo.scenes.tasks import GraspYellowCube, SweepLeftReturn
        manifest = self.root / 'demonstrations.json'
        metrics = dict(task_success=False, minimum_hold_lift_mm=0.0, bilateral_hold_fraction=0.1,
                       table_contact_steps=12, hold_seconds=1.0)
        episode = dict(id='episode_000', file='episodes/episode_000.npz', frames=2,
                       sha256='a'*64, split='train', **metrics)
        scene_id = self.scene['id']
        runtime.write(manifest, dict(scene_id=scene_id, scene_revision=scene_id[6:],
                                     task_id=GraspYellowCube.id, episodes=[episode]))
        job = dict(id='scene-run-' + '1'*32, scene_id=scene_id, scene_revision=scene_id[6:],
                   mode='demonstrate', state='completed', task_id=GraspYellowCube.id,
                   demonstrations_sha256=runtime.file_digest(manifest))
        self.assertEqual(runtime.episode_links(self.root, job)[0]['grasp'], metrics)
        for override in ({'task_id': SweepLeftReturn.id}, {'task_id': None}, {'mode': 'policy'}):
            self.assertNotIn('grasp', runtime.episode_links(self.root, {**job, **override})[0])

    def test_verified_episode_range_and_corruption(self):
        sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'web'))
        self.addCleanup(sys.path.pop,0)
        from scene_run_api import serve_scene_runs
        job_id='scene-run-'+'a'*32
        folder=runtime.run_folder(self.root,job_id)
        episodes=folder/'episodes'
        episodes.mkdir(parents=True)
        expected=b'archived-episode-bytes'
        episode=episodes/'episode_000.npz'
        episode.write_bytes(expected)
        row=dict(id='episode_000',file='episodes/episode_000.npz',frames=3,
                 sha256=hashlib.sha256(expected).hexdigest(),split='train')
        manifest=folder/'demonstrations.json'
        runtime.write(manifest,dict(scene_id=self.scene['id'],scene_revision=self.scene['id'][6:],episodes=[row]))
        job=dict(id=job_id,scene_id=self.scene['id'],scene_revision=self.scene['id'][6:],
                 state='completed',engine='isaac',demonstrations_sha256=runtime.file_digest(manifest))
        runtime.write(folder/'job.json',job)
        statuses,headers=[],{}
        handler=SimpleNamespace(server=SimpleNamespace(launch_root=self.root), command='GET',
                                headers={'Range':'bytes=3-8'},wfile=BytesIO(),
                                send_header=lambda k,v:headers.update({k:v}),end_headers=lambda:None,
                                json_reply=lambda code,_:statuses.append(code),send_response=statuses.append)
        url=runtime.episode_links(folder,job)[0]['url']
        serve_scene_runs(handler,url)
        self.assertEqual(statuses[-1],206)
        self.assertEqual(headers['Content-Range'],f'bytes 3-8/{len(expected)}')
        self.assertEqual(handler.wfile.getvalue(),expected[3:9])
        serve_scene_runs(handler,url.replace('000','999'))
        self.assertEqual(statuses[-1],404)
        def consume_after_edit(_handler, _path, *, verified_stream, **_options):
            episode.write_bytes(b'overwritten while downloading')
            self.assertEqual(verified_stream.read(), expected)

        with patch('scene_run_api.send_file', side_effect=consume_after_edit):
            serve_scene_runs(handler, url)
        episode.write_bytes(b'wrong')
        serve_scene_runs(handler,url)
        self.assertEqual(statuses[-1],409)
        manifest.write_bytes(b'{}')
        serve_scene_runs(handler,url)
        self.assertEqual(statuses[-1],409)

    def test_partial_or_modified_native_results(self):
        plan=runtime.plan_run(self.root,self.body)
        folder=self.root/'artifacts'
        folder.mkdir()
        runtime.write(folder/'report.json',dict(scene_id=self.scene['id'],engine='isaac',mode='demonstrate',frames=48))
        with self.assertRaisesRegex(IntegrityError,'frame'):
            runtime.finish(folder,plan)
        for name in ('frame.jpg','replay.mp4','trace.jsonl'):
            (folder/name).write_bytes(b'fixture')
        runtime.write(folder/'demonstrations.json',{'episodes':[],'scene_id':'wrong'})
        with self.assertRaisesRegex(IntegrityError,'demonstrations'):
            runtime.finish(folder,plan)


if __name__=='__main__':
    unittest.main()
