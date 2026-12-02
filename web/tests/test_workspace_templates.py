import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from test_workspace_scope import Request, actor
from workspace_scope import authorize
from scene_api import serve_scenes
from dozo.scenes import SceneStore, runtime
from dozo.scenes.templates import evaluate


class WorkspaceTemplates(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    def call(self, user, path, body=None):
        req = Request(self.root, path, "GET" if body is None else "POST", body if body is not None else b"")
        req.headers["X-Dozo-Config"] = SceneStore(self.root).revision()
        req.gpu_status = lambda **_: self.fail("CPU admission requested a GPU")
        if authorize(req, path, user, user["workspace"]):
            serve_scenes(req, path, writing=body is not None)
        return req

    def test_compose_update_launch_original_across_workspaces(self):
        alice, bob, viewer = actor(), actor("bob", "beta"), actor("v", role="viewer")
        path = "/api/scenes/templates"
        self.assertEqual(self.call(alice, path).body, {"templates": {}})
        obj = dict(id="parcel", asset_id="cube", position_m=[0,0,1], rotation_deg=[0,0,0], scale=[1,1,1])
        scene = self.call(alice, "/api/scenes", dict(name="Drop", objects=[obj])).body
        body = dict(name="Settle parcel", expected=None, inputs=dict(scene_id=scene["id"], engine="mujoco", mode="preview"),
                    goal=dict(object="parcel", axis="z", min_m=0, max_m=0.1))
        self.assertEqual(self.call(viewer, path, body).status, 403)
        self.assertEqual(self.call(bob, path, body).status, 404)
        original = self.call(alice, path, body).body["revision"]
        self.assertEqual(self.call(alice, path, body).status, 409)
        self.assertEqual(self.call(alice, path, dict(body, expected=original, goal=dict(body["goal"], object="ghost"))).status, 400)
        latest = self.call(alice, path, dict(body, expected=original, goal=None)).body["revision"]
        self.assertNotEqual(original, latest)
        self.assertEqual(self.call(bob, path).body, {"templates": {}})
        run = "/api/scenes/runs"
        self.assertEqual(self.call(bob, run, dict(template_revision=original)).status, 404)
        self.assertEqual(self.call(alice, run, dict(template_revision=original, engine="isaac")).status, 400)
        with patch.dict(os.environ, MUJOCO_GL="osmesa"), patch("dozo.scenes.runtime.subprocess.Popen"):
            job = self.call(alice, run, dict(template_revision=original))
        self.assertEqual(job.status, 202, job.body)
        plan = runtime.read(runtime.run_folder(self.root, job.body["id"]) / "plan.json")
        self.assertEqual(plan["template_revision"], original)
        self.assertEqual(plan["position_goal"], body["goal"])
        for height, expected in ((0.02, True), (0.6, False)):
            self.assertEqual(evaluate(plan["position_goal"], {"body_centers_m":{"parcel":[0,0,height]}})["passed"], expected)
