"""Versioned robot-learning interfaces. Looking up a method never imports a model runtime."""

import argparse
from functools import lru_cache
from importlib import import_module, metadata
import json
from pathlib import Path
import re

from dozo.core.paths import CONFIG_DIR

ENTRY_GROUP = "dozo.robot_policy.v1"
RGB_POLICY = "rgb_action_policy_v1"
INTERFACES = {
    RGB_POLICY: {"finetune", "decide", "deploy", "multi_gpu"},
    "tool_policy_v1": {"decide"},
    "trajectory_policy_v1": {"fit", "decide"},
    "publisher_trainer_v1": {"pretrain", "finetune"},
    "state_dynamics_v1": {"fit", "predict_state"},
    "catalog_only": set(),
}


@lru_cache(maxsize=8)
def _read_registry(files):
    document = json.loads(files[0][0].read_bytes())
    if type(document.get("schema_version")) is not int or document["schema_version"] != 1:
        raise ValueError("Unsupported robot-learning registry version")
    methods = {}
    extensions = {}
    rows = list(document["methods"])
    for path, *_ in files[1:]:
        extension = json.loads(path.read_bytes())
        row = extension["method"]
        if path.name != row["id"] + ".local.json" or "distribution" not in row:
            raise ValueError(f"Invalid site policy extension: {path.name}")
        recipe = extension.get("recipe")
        if recipe is not None:
            if (recipe.keys() != {"id", "policy_id", "label", "description", "input"} or
                    recipe["policy_id"] != row["id"] or recipe["input"] != "scene_demonstrations" or
                    not re.fullmatch(r"[a-z][a-z0-9_-]{0,63}", recipe["id"]) or
                    not isinstance(extension.get("training"), dict) or "finetune" not in row["capabilities"]):
                raise ValueError(f"Invalid managed recipe for {row['id']}")
            if recipe["id"] in extensions:
                raise ValueError("Duplicate external policy recipe")
            extensions[recipe["id"]] = (recipe, extension["training"])
        rows.append(row)
    for row in rows:
        key, api = row["id"], row["interface"]
        caps = row["capabilities"]
        direction, kind = row["direction"], row["kind"]
        prefix = {"agentic_robotics": "policies.agentic_robotics.", "vla": "policies.vla.",
                  "world_action_model": "world_models."}.get(direction)
        if (not re.fullmatch(r"[a-z][a-z0-9_-]{0,47}", key) or key in methods or not prefix
                or kind != ("world_model" if direction == "world_action_model" else "policy")
                or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", row["version"])
                or api not in INTERFACES or not isinstance(caps, list)
                or len(set(caps)) != len(caps) or set(caps) - INTERFACES[api]
                or (api == "state_dynamics_v1") != (kind == "world_model")):
            raise ValueError(f"Invalid robot-learning method registration: {key}")
        module, distribution = row.get("module"), row.get("distribution")
        if api == "catalog_only":
            if module or distribution:
                raise ValueError(f"Catalog-only entry {key} cannot register a runtime")
        elif bool(module) == bool(distribution):
            raise ValueError(f"Choose one implementation source for {key}")
        elif module and not (module.startswith("dozo.robot_learning." + prefix)
                             and all(part.isidentifier() for part in module.split("."))):
            raise ValueError(f"Invalid module for the declared direction: {key}")
        elif distribution and (api != RGB_POLICY or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]*", distribution)):
            raise ValueError(f"Unsupported external policy distribution: {key}")
        if api == RGB_POLICY:
            if ("deploy" in caps and "decide" not in caps or "multi_gpu" in caps and "finetune" not in caps
                    or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", row.get("checkpoint_file", ""))
                    or row["checkpoint_file"] == "normalization.json"):
                raise ValueError(f"Invalid RGB action policy contract: {key}")
        methods[key] = row
    return methods, extensions


def catalog(config_dir=CONFIG_DIR):
    from copy import deepcopy

    root = Path(config_dir) / "robot_learning"
    paths = [root / "methods.json", *sorted((root / "extensions").glob("*.local.json"))]
    files = []
    for path in paths:
        stat = path.stat()
        files.append((path, stat.st_ino, stat.st_size, stat.st_mtime_ns))
    return deepcopy(_read_registry(tuple(files)))


def methods(config_dir=CONFIG_DIR):
    return catalog(config_dir)[0]


def policy_spec(config, capability, config_dir=CONFIG_DIR):
    """Resolve a sealed policy identity. Jobs written before the registry used OpenVLA."""
    catalog = methods(config_dir)
    pinned = config.get("robot_policy")
    key = pinned["id"] if pinned is not None else "openvla"
    spec = catalog.get(key)
    if not spec or (pinned is not None and pinned != spec):
        raise ValueError(f"Registered policy differs from the saved release: {key}")
    if spec["interface"] != RGB_POLICY or capability not in spec["capabilities"]:
        raise ValueError(f"{key} does not support {capability} with the RGB action interface")
    return spec


def external_entry(spec):
    """Verify the installed distribution and exact named entry before loading trusted operator code."""
    try:
        dist = metadata.distribution(spec["distribution"])
    except metadata.PackageNotFoundError as exc:
        raise ValueError(f"Install {spec['distribution']}=={spec['version']} in the policy environment") from exc
    entries = [entry for entry in dist.entry_points if entry.group == ENTRY_GROUP and entry.name == spec["id"]]
    if dist.version != spec["version"] or len(entries) != 1:
        raise ValueError(f"The installed release or entry point differs for {spec['id']}")
    return entries[0]


def implementation(spec):
    if "distribution" in spec:
        return external_entry(spec).load()
    if "module" not in spec:
        raise ValueError(f"{spec['id']} has no installed implementation")
    return import_module(spec["module"])


def register(extension, config_dir=CONFIG_DIR):
    """Publish one complete site-owned registration. A reader sees the entire method and recipe together."""
    import os
    from tempfile import TemporaryDirectory

    root = Path(config_dir) / "robot_learning"
    key = extension["method"]["id"]
    if not isinstance(key, str) or not re.fullmatch(r"[a-z][a-z0-9_-]{0,47}", key):
        raise ValueError("Invalid policy ID")
    folder = root / "extensions"
    folder.mkdir(exist_ok=True)
    target = folder / (key + ".local.json")
    # Serialize writers, validate the whole candidate catalog and publish by atomic rename.
    import fcntl
    with (folder / ".register.lock").open("a") as lock, TemporaryDirectory(dir=folder) as temp:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if target.exists():
            if json.loads(target.read_bytes()) == extension:
                return target
            raise ValueError("This policy ID already has a different site registration")
        candidate = Path(temp) / target.name
        candidate.write_text(json.dumps(extension, allow_nan=False, indent=2) + "\n")
        files = (root / "methods.json", *folder.glob("*.local.json"), candidate)
        _read_registry(tuple((path, path.stat().st_ino, path.stat().st_size, path.stat().st_mtime_ns) for path in files))
        record = extension.get("training", {})
        if "recipe" in extension and (record.get("input") != "scene_demonstrations" or not record.get("base_revision")):
            raise ValueError("Training needs a scene input contract and a pinned base revision")
        if "recipe" in extension:
            shipped = json.loads((Path(config_dir) / "research/vla-monitor.json").read_bytes())["recipes"]
            if extension["recipe"]["id"] in {r["id"] for r in shipped}:
                raise ValueError("Recipe ID conflicts with a shipped recipe")
        os.replace(candidate, target)
    return target


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--register", type=Path, help="Register a local, operator-reviewed policy bundle")
    options = parser.parse_args()
    if options.register:
        print(register(json.loads(options.register.read_bytes())))
    else:
        print(json.dumps(list(methods().values()), indent=2))
