"""Research Assistant world revisions use scoped development receipts and the original captured bytes."""
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from dozo.assistant.tools import Caller, TOOLS, ToolError, call
from dozo.scenes.store import SceneStore
from dozo.scenes.worlds import WorldStore
from test_world_families import placement, png

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "web"))
from ra_resources import workspace_operation


class WorldAssistantTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.store = WorldStore(self.root, "one")
        scene, _ = SceneStore(self.root).library.save(dict(name="Bench", objects=[
            placement("arm", "roarm-m3", [0,0,0]), placement("yellow", "cube", [0.26,0,0])]), workspace="one")
        self.family = self.store.create(scene, dict(name="Bench", robot_id="arm", target_id="yellow", support_id="@ground",
            task_id="roarm.grasp-yellow-cube-hold.v1", capture=dict(device_id="camera", origin="simulated",
            captured_at="2026-11-26T00:00:00Z", intrinsics=[[100,0,1],[0,100,1],[0,0,1]], rgb_png=png())))
        self.result = dict(world_id="reference", scene_id=scene["id"], run_id="run_dev", engine="isaac",
                           evaluation_protocol="development", task_id=self.family["task_id"], task_success=False,
                           plan_digest="1"*64, report_sha256="2"*64, checkpoint_id="checkpoint",
                           checkpoint_digest="3"*64, metrics={"task_success": False})
        self.store.bind(self.family["id"], "evaluation", self.result, 1)
        self.args = dict(family_id=self.family["id"], run_id="run_dev", name="Less distant layouts",
                         count=2, seed=41, offset_xy_m=0.012, hypothesis="Larger yaw may break the initial approach.",
                         applicability="Tabletop development only with the registered arm and cube.")

    def caller(self, editor=True, workspace="one", hidden=()):
        scope = SimpleNamespace(catalog=SimpleNamespace(root=self.root), workspace=workspace, editor=editor,
                                visible=lambda kind, key: key not in hidden)
        def require(kind, key):
            if not scope.visible(kind, key):
                raise PermissionError("Unavailable.")
        scope.require = require
        return Caller(self.root, "researcher", workspace, editor, resource=lambda op, **kw: workspace_operation(scope, op, **kw))

    def test_skill_recall_uses_requested_tags_and_visible_verified_cards(self):
        rows = [{"id": "one", "scene_id": "allow"}, {"id": "two", "scene_id": "private"}]
        def studies(root, workspace, identity=None):
            return rows if identity is None else {"card": {"id": identity, "status": "verified"}}
        with patch("dozo.scenes.world_studies.studies", side_effect=studies), patch("dozo.scenes.world_skills.recall", return_value=[]) as recall:
            call(self.caller(hidden={"private"}), "world_skill_recall", {"robot": "arm-b", "scene": "shelf"})
            recall.assert_called_once_with([{"id": "one", "status": "verified"}],
                                           {"robot": "arm-b", "scene": "shelf", "phases": [], "objects": []})
            with self.assertRaises(ToolError):
                call(self.caller(), "world_skill_recall", {"objects": "cup"})

    def test_create_bounded_revision_is_repeatable_with_unchanged_parent(self):
        self.assertEqual(TOOLS["world_revision_candidate"].kind, "act")
        with patch("world_transfer_api.evaluation", return_value=(self.result, {})):
            first = json.loads(call(self.caller(), "world_revision_candidate", self.args)["text"])
            second = json.loads(call(self.caller(), "world_revision_candidate", self.args)["text"])
        self.assertEqual(first, second)
        derived = self.store.get(first["family_id"])
        self.assertEqual(derived["scene_id"], self.family["scene_id"])
        self.assertEqual(derived["capture_digest"], self.family["capture_digest"])
        self.assertEqual(derived["development_parent"]["report_sha256"], self.result["report_sha256"])
        self.assertEqual(derived["development_parent"]["status"], "candidate")
        self.assertEqual(derived["events"], [])
        self.assertEqual(self.store.get(self.family["id"])["revision"], 2)
        detail = json.loads(call(self.caller(), "world_development_evidence", {"family_id": derived["id"]})["text"])
        self.assertEqual(detail["experience"]["source_run_id"], self.result["run_id"])

    def test_viewer_scope_sealed_and_unverified_sources(self):
        read = lambda caller: json.loads(call(caller, "world_development_evidence",
                                              {"family_id": self.family["id"]})["text"])["development_results"]
        self.assertEqual(read(self.caller(False)), [self.result])
        self.assertEqual(read(self.caller(hidden={"checkpoint"})), [])
        with self.assertRaises(ToolError):
            read(self.caller(workspace="two"))
        with self.assertRaises(ToolError):
            call(self.caller(False), "world_revision_candidate", self.args)
        forged = dict(self.result, metrics={"unverified": True})
        with patch("world_transfer_api.evaluation", return_value=(forged, {})):
            with self.assertRaisesRegex(ToolError, "evidence changed"):
                call(self.caller(), "world_revision_candidate", self.args)
        # A prospective/held-out evaluation is invisible even if its source and checkpoint are readable.
        sealed = dict(self.result, run_id="sealed_run", evaluation_protocol="prospective-world-v1")
        self.store.bind(self.family["id"], "evaluation", sealed, 2)
        self.assertEqual(read(self.caller()), [self.result])
        with self.assertRaisesRegex(ToolError, "unsealed"):
            call(self.caller(), "world_revision_candidate", dict(self.args, run_id="sealed_run"))


if __name__ == "__main__":
    unittest.main()
