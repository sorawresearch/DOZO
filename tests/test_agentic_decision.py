"""Exercise first-party image decision adapters without contacting a model provider."""

from contextlib import redirect_stdout
from io import BytesIO, StringIO
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from PIL import Image

from dozo.robot_learning.policies.agentic_robotics.agentic_policy_base.agentic_policy_transport import make_decider
from dozo.robot_learning.policies.agentic_robotics.grasp_target import main as select_target, object_schema
from dozo.core import Frame, Observation


class DecisionAdapterTests(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.root = Path(root.name)
        stream = BytesIO()
        Image.new("RGB", (8, 6), "yellow").save(stream, format="PNG")
        self.image = stream.getvalue()
        self.args = object_schema({"value": {"type": "integer"}})
        self.tools = {"select": self.args}
        self.wire = object_schema({"name": {"type": "string", "enum": ["select"]}, "arguments": self.args})
        self.obs = Observation({"observation_id": "frame-1"}, (Frame("camera-a", self.image, "image/png", (6, 8, 3)),))
        self.config = {"provider": "codex", "model": "fixture-model", "episode_wall_time_s": 10}

    def test_cli_receives_only_named_frames_and_successful_turn_history(self):
        commands = []

        def run(command, *, input, cwd, **kwargs):
            commands.append((Path(cwd), json.loads(input)))
            self.assertEqual(kwargs["timeout"], 10)
            self.assertEqual(Path(command[command.index("--image") + 1]).read_bytes(), self.image)
            self.assertEqual(json.loads(Path(command[command.index("--output-schema") + 1]).read_text()), self.wire)
            self.assertIn("--ignore-user-config", command)
            self.assertIn("read-only", command)
            Path(command[command.index("--output-last-message") + 1]).write_text('{"name":"select","arguments":{"value":2}}')

        with patch("subprocess.run", side_effect=run):
            decide = make_decider(self.config, "test", self.tools, self.wire)
            decision = decide(self.obs, None, 0)
            self.assertEqual(decide(self.obs, {"accepted": True}, 1), decision)
        first, second = commands
        self.assertNotEqual(first[0], second[0])
        self.assertFalse(first[0].exists())
        self.assertEqual(first[1]["attached_images_in_order"], [{"name": "camera-a", "shape": [6, 8, 3]}])
        self.assertEqual(second[1]["prior_proposals"][0]["proposal"], decision)
        self.assertEqual(second[1]["previous_result"], {"accepted": True})

    def test_native_cli_parses_real_subprocess_output(self):
        executable = self.root / "fixture-cli"
        executable.write_text(
            "#!/usr/bin/env python3\nimport json, pathlib, sys\n"
            "p = json.load(sys.stdin)\n"
            "assert p['state']['image_size_px'] == [8, 6] and p['attached_images_in_order'][0]['name'] == 'cam-east'\n"
            "out = pathlib.Path(sys.argv[sys.argv.index('--output-last-message') + 1])\n"
            "out.write_text(json.dumps({'name':'select_grasp_target','arguments':{'found':True,'u':4,'v':2}}))\n"
        )
        executable.chmod(0o755)
        image = self.root / "input.png"
        image.write_bytes(self.image)
        config = self.root / "config.json"
        config.write_text(json.dumps({**self.config, "codex_bin": str(executable)}))
        buf = StringIO()
        with redirect_stdout(buf):
            select_target([str(image), "cam-east", "--config", str(config), "--target", "orange peg"])
        self.assertEqual(json.loads(buf.getvalue())["decision"]["arguments"], {"found": True, "u": 4, "v": 2})

    def test_api_providers_use_the_same_observation_contract(self):
        for provider, response in (
            ("openai", {"output": [{"type": "function_call", "name": "select", "arguments": '{"value":2}'}]}),
            ("anthropic", {"content": [{"type": "tool_use", "name": "select", "input": {"value": 2}}]}),
        ):
            with self.subTest(provider=provider), patch.dict("os.environ", {"OPENAI_API_KEY": "test", "ANTHROPIC_API_KEY": "test"}), patch(
                "dozo.robot_learning.policies.agentic_robotics.agentic_policy_base.agentic_policy_providers.ToolAPI.post", return_value=response
            ) as post:
                decide = make_decider({**self.config, "provider": provider}, "Select one", self.tools, self.wire)
                self.assertEqual(decide(self.obs, None, 0), {"name": "select", "arguments": {"value": 2}})
                self.assertIn("select", json.dumps(post.call_args.args[2]["tools"]))


if __name__ == "__main__":
    unittest.main()
