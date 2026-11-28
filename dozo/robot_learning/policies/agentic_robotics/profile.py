"""Resolve provider settings for local operators and immutable experiment snapshots."""

import json
import math
import os
from pathlib import Path

from dozo.core.paths import CONFIG_DIR


def site_policy(config_dir=CONFIG_DIR):
    """Overlay this installation's private choices on the portable profile defaults."""
    root = Path(config_dir)
    policy = json.loads((root / "robot_learning/policies/agentic_robotics/agentic_policy_base/policy.json").read_bytes())
    local = root / "robot_learning/policies/agentic_robotics/agentic_policy_base/policy.local.json"
    if local.exists():
        overrides = json.loads(local.read_bytes())
        if not isinstance(overrides, dict) or overrides.keys() - policy.keys():
            raise ValueError("Unknown policy override. Store provider credentials in the worker environment.")
        policy.update(overrides)
    if policy["provider"] not in ("codex", "openai", "anthropic"):
        raise ValueError("Choose codex, openai or anthropic as the agentic policy provider.")
    model = policy["model"]
    if model is not None and (not isinstance(model, str) or not model or model.strip() != model):
        raise ValueError("The configured model must be null or a nonempty identifier without surrounding spaces.")
    allowed = policy.get("models", [])
    if (not isinstance(allowed, list)
            or any(not isinstance(name, str) or not name or name != name.strip() for name in allowed)
            or len(set(allowed)) != len(allowed)):
        raise ValueError("models must list distinct nonempty model identifiers for the configured provider.")
    timeout = policy["episode_wall_time_s"]
    if type(timeout) not in (int, float) or not math.isfinite(timeout) or timeout <= 0:
        raise ValueError("episode_wall_time_s must be a positive finite duration.")
    budget = policy["max_decisions"]
    if budget is not None and (type(budget) is not int or budget < 1):
        raise ValueError("max_decisions must be null or a positive integer.")
    if policy["provider"] == "codex":
        if not isinstance(policy["codex_bin"], str) or not policy["codex_bin"].strip():
            raise ValueError("Set codex_bin to the name or path of the CLI executable.")
        if policy["effort"] is not None and (not isinstance(policy["effort"], str) or not policy["effort"].strip()):
            raise ValueError("Set effort to null or a reasoning effort supported by the model.")
    return policy


def load_policy(config_dir=CONFIG_DIR, *, snapshot=None):
    """Use a complete pinned run profile when supplied, even if local settings changed."""
    pinned = snapshot or os.environ.get("DOZO_SIM_CONFIG")
    return json.loads(Path(pinned).read_bytes()) if pinned else site_policy(config_dir)
