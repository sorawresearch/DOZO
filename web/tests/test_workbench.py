import json
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from workbench_native import identify_cli
from workbench_runs import serve_run
from workbench_http import serve_build


class WorkbenchTests(unittest.TestCase):
    def test_cli_isaac_policy_requires_its_native_scene_and_manifest(self):
        identity = ("isaac-grasp", "yellow_cube_grasp", "Agentic Policy Base")
        with TemporaryDirectory() as tmp:
            folder = Path(tmp)
            (folder / "policy_manifest.json").write_text('{"implementation":"agentic_policy_base"}')
            self.assertIsNone(identify_cli(folder, {}))
            (folder / "scene.usdc").touch()
            self.assertEqual(identify_cli(folder, {"status": "budget_censored"}), identity)
            result = dict(engine="Isaac Sim", open_jaw_control=False, minimum_hold_lift_mm=65, model="fixture")
            self.assertEqual(identify_cli(folder, result), identity)
            (folder / "policy_manifest.json").unlink()
            self.assertEqual(identify_cli(folder, result)[2], "Model target + grasp controller")

    def test_cancelled_denial_keeps_its_status(self):
        from access_gateway import reply
        handler = Mock(command="GET", path="/api/tasks", headers={})
        handler.wfile.write.side_effect = BrokenPipeError()
        self.assertFalse(reply(handler, 403, "Access denied."))
        handler.send_response.assert_called_once_with(403)
        handler.end_headers.assert_called_once()

    def test_assets_and_traversal(self):
        handler = Mock()
        with patch("workbench_http.send_file") as send:
            self.assertTrue(
                serve_build(handler, "/workbench/assets/index-123.js", Path("/dist"))
            )
            self.assertEqual(send.call_args.args[1], Path("/dist/assets/index-123.js"))
            for url in (
                "/workbench/../private/key",
                "/workbench/model/../../src",
                "/api/tasks",
            ):
                self.assertFalse(serve_build(handler, url, Path("/dist")))

    def test_stale_live_frame_cannot_cross_runs(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            run = "web-isaac-grasp-123456abcdef"
            path = root / "var/runs" / run
            path.mkdir(parents=True)
            (root / "isaac-grasp-status.json").write_text(
                json.dumps({"run": "another-run", "jpeg": "unrelated"})
            )
            handler = Mock(directory=tmp, server=SimpleNamespace(launch_root=root))
            self.assertTrue(serve_run(handler, "/api/runs/" + run + "/status"))
            status, data = handler.json_reply.call_args.args
            self.assertEqual(
                (status, data["id"], data["event"], data["replay"]),
                (200, run, {}, False),
            )
            self.assertTrue(serve_run(handler, "/api/runs/../../etc/passwd"))
            handler.send_error.assert_called_with(404)
