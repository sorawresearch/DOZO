"""Bind a configured vision model to the single-proposal policy interface."""

import json
import math
import os
from pathlib import Path
import subprocess
import tempfile

from .agentic_policy_providers import ToolAPI


def make_decider(config, instructions, schemas, wire_schema):
    """Create a per-episode callable accepting (Observation, previous receipt, turn).

    Frames are named RGB exposures with encoded image bytes and shape [H,W,3].
    The model returns {"name": ..., "arguments": ...}. The episode runner checks
    the observation ID and environment state before it can dispatch a proposal.
    """
    provider = config["provider"]
    model = config.get("model")
    if not isinstance(model, str) or not model.strip():
        raise ValueError("Select a model in the agentic policy profile before starting a model run.")
    timeout = config["episode_wall_time_s"]
    if type(timeout) not in (float, int) or not math.isfinite(timeout) or timeout <= 0:
        raise ValueError("episode_wall_time_s must be a positive finite duration.")
    if provider in ("openai", "anthropic"):
        tools = [{"name": name, "description": schema.get("description", name), "parameters": schema}
                 for name, schema in schemas.items()]
        transport = ToolAPI(provider, model, instructions, tools, timeout_s=timeout)
    elif provider == "codex":
        transport = CodexDecision(config.get("codex_bin", "codex"), model, config.get("effort"),
                                  instructions, schemas, wire_schema, timeout)
    else:
        raise ValueError("Select codex, openai or anthropic as the agentic policy provider.")

    return transport


class CodexDecision:
    """One ephemeral, read-only image request per turn using the operator's CLI session."""

    def __init__(self, executable, model, effort, instructions, schemas, wire_schema, timeout_s):
        # A relative executable with an explicit directory belongs to the caller's
        # cwd. Bare names still use PATH. The subprocess runs inside an empty directory.
        executable = os.fspath(executable)
        self.executable = os.path.abspath(executable) if os.sep in executable else executable
        self.model = model
        self.effort = effort
        self.instructions = instructions
        self.schemas = schemas
        self.wire_schema = wire_schema
        self.timeout_s = timeout_s
        self.history = []

    def __call__(self, observation, feedback, turn):
        state = observation.state
        remaining = state.get("remaining_wall_time_s")
        timeout = self.timeout_s if remaining is None else min(self.timeout_s, remaining)
        if timeout <= 0:
            raise TimeoutError("The model request exhausted its episode budget.")
        with tempfile.TemporaryDirectory(prefix="dozo-policy-") as folder:
            root = Path(folder)
            schema_file, answer_file = root / "schema.json", root / "answer.json"
            schema_file.write_text(json.dumps(self.wire_schema), encoding="utf-8")
            command = [
                self.executable, "exec", "--skip-git-repo-check", "--ephemeral",
                "--ignore-user-config", "--sandbox", "read-only",
                "--disable", "shell_tool", "--disable", "unified_exec", "--disable", "multi_agent",
                "--disable", "apps", "-c", 'web_search="disabled"',
                "--model", self.model, "--output-schema", str(schema_file),
                "--output-last-message", str(answer_file),
            ]
            if self.effort:
                command.extend(["-c", "model_reasoning_effort=" + json.dumps(self.effort)])
            frames = []
            for index, frame in enumerate(observation.images):
                suffix = {"image/png": ".png", "image/jpeg": ".jpg"}.get(frame.mime)
                if not suffix:
                    raise ValueError(f"Unsupported observation image type: {frame.mime}")
                image_path = root / f"image-{index}{suffix}"
                image_path.write_bytes(frame.data)
                command.extend(["--image", str(image_path)])
                frames.append({"name": frame.name, "shape": list(frame.shape)})
            prompt = json.dumps({
                "instructions": self.instructions, "tools": self.schemas, "turn": turn,
                "prior_proposals": self.history, "state": state, "previous_result": feedback,
                "attached_images_in_order": frames,
            }, allow_nan=False)
            # There is no host command or robot tool in the supplied model contract.
            # Only the caller validates and executes the selected domain action.
            subprocess.run([*command, "-"], input=prompt, text=True, cwd=root, timeout=timeout,
                           stdout=subprocess.DEVNULL, check=True)
            proposal = json.loads(answer_file.read_text(encoding="utf-8"))
        self.history.append({"turn": turn, "observation_id": state.get("observation_id"),
                             "previous_result": feedback, "proposal": proposal})
        return proposal
