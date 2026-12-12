"""Photographic geometry persists, respects workspace ownership, and reaches native plans."""
import base64
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from test_workspace_scope import Request, actor
from dozo.scenes import SceneStore
from dozo.scenes.runtime import plan_run
from scene_api import serve_scenes
from resource_catalog import ResourceCatalog
from workspace_scope import authorize


class ReconstructionHTTP(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.alice = actor(workspace='workcell')
        self.bob = actor('b','other')
        self.viewer = actor('v','workcell','viewer')
        self.path = '/api/scenes/reconstructions'

    def call(self, user, path, body=None):
        method = 'GET' if body is None else 'POST'
        req = Request(self.root,path,method,b'' if body is None else body)
        req.headers['X-Dozo-Config'] = SceneStore(self.root).revision()
        if authorize(req,path,user,user['workspace']):
            serve_scenes(req,path,writing=body is not None)
        return req

    def test_owner_retry_review_and_private_artifacts(self):
        self.assertEqual(self.call(self.viewer,self.path,{'example':True}).status,403)
        SceneStore(self.root).library.read()
        with patch("dozo.scenes.library.publish", side_effect=OSError("Cannot write scene")):
            self.assertEqual(self.call(self.alice, self.path, {"example": True}).status, 503)
        catalog = ResourceCatalog(self.root)
        self.assertFalse(catalog.has_resources("workcell"))
        [failed] = catalog.entries("workcell", "scene").values()
        self.assertEqual(failed["publication"], "failed")
        created = self.call(self.alice,self.path,{'example':True})
        self.assertEqual(created.status,201,created.body)
        scene = created.body['scene']
        self.assertEqual(scene["id"], failed["id"])
        self.assertTrue(catalog.has_resources("workcell"))
        self.assertTrue(created.body['reconstruction']['heldout_pass'])
        self.assertEqual(self.call(self.alice,self.path,{'example':True}).body['scene']['id'],scene['id'])
        read = self.call(self.alice,self.path+'/'+scene['id'])
        self.assertEqual(read.body['reconstruction'],created.body['reconstruction'])
        shape_url = scene['reconstructed_meshes']['yellow']['url']
        for url, prefix in [(shape_url,b'# DOZO'),(created.body['obj_url'],b'# DOZO'),
                            (created.body['mesh_url'],b'#usda'),(created.body['bundle_url'],b'{')]:
            self.assertEqual(self.call(self.bob,url).status,404)
            result = self.call(self.alice,url)
            self.assertEqual(result.status,200,result.body)
            self.assertTrue(result.wfile.getvalue().startswith(prefix))
        copy = self.call(self.alice,'/api/scenes',dict(name='Moved reference',copy_from=scene['id'],
                             objects=[dict(o,position_m=[.25,.08,0]) if o['id']=='yellow' else o for o in scene['objects']]))
        self.assertEqual(copy.status,201,copy.body)
        self.assertEqual(copy.body['reconstructed_meshes']['yellow']['sha256'],scene['reconstructed_meshes']['yellow']['sha256'])
        for engine in ('mujoco','isaac'):
            plan = plan_run(self.root,dict(scene_id=copy.body['id'],engine=engine,mode='preview'))
            self.assertGreater(len(plan['reconstructed_meshes']['yellow']['vertices']),100)
        copy_url = copy.body['reconstructed_meshes']['yellow']['url']
        self.assertEqual(self.call(self.alice,copy_url).wfile.getvalue(),self.call(self.alice,shape_url).wfile.getvalue())
        self.assertEqual(self.call(self.bob,self.path+'/'+scene['id']).status,404)

    def test_raw_video_uses_managed_camera_worker_and_archives_exact_bytes(self):
        try:
            import cv2
            compatible = hasattr(cv2.aruco, 'CharucoDetector')
        except (ImportError,AttributeError):
            compatible = False
        interpreter = os.environ.get('DOZO_TEST_CAMERA_PYTHON') or (sys.executable if compatible else None)
        if not interpreter:
            self.skipTest('Optional OpenCV ChArUco camera environment unavailable.')
        worker = self.root / SceneStore(self.root).config['inspector_python']
        worker.parent.mkdir(parents=True)
        # A shell-free trampoline preserves the selected interpreter's managed environment.
        worker.write_text('#!'+interpreter+'\nimport os,sys\nos.execv(sys.executable, [sys.executable,*sys.argv[1:]])\n')
        worker.chmod(0o755)
        examples = Path(__file__).resolve().parents[2]/'workbench/handbook/examples/world-transfer'
        data = (examples/'charuco-demo.avi').read_bytes()
        settings = json.loads((examples/'charuco-demo-settings.json').read_text())
        response = self.call(self.alice,self.path,{'camera_capture':{'settings':settings,'video_stride':1,
            'files':[{'name':'charuco-demo.avi','data_base64':base64.b64encode(data).decode()}]}})
        self.assertEqual(response.status,201,response.body)
        self.assertTrue(response.body['reconstruction']['heldout_pass'])
        scene_id = response.body['scene']['id']
        source = self.path+'/'+scene_id+'/source/'+hashlib.sha256(data).hexdigest()
        self.assertEqual(self.call(self.alice,source).wfile.getvalue(),data)
        self.assertEqual(self.call(self.bob,source).status,404)
        archived = json.loads(self.call(self.alice,response.body['bundle_url']).wfile.getvalue())
        estimation = archived['camera_estimation']
        self.assertEqual(estimation['fit_views'],6)
        self.assertLess(max(x['reprojection_rmse_px'] for x in estimation['independent_corner_checks']),1.0)
        self.assertEqual(estimation['raw_sources'][0]['bytes'],len(data))

    def test_get_template_and_reject_unknown_anchor(self):
        example = self.call(self.alice,self.path+'/example')
        self.assertEqual(example.status,200)
        example.body['anchors'][0]['asset_id']='not-a-registered-asset'
        self.assertEqual(self.call(self.alice,self.path,example.body).status,400)
