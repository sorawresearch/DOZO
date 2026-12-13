"""Resolve published trainers and workspace-scoped, operator-registered native datasets."""
from contextlib import nullcontext
from dataclasses import dataclass, field
import hashlib
import json
import math
import os
from pathlib import Path
import re
import subprocess
from tempfile import NamedTemporaryFile

from dozo.core.paths import CONFIG_DIR
from dozo.core.records import sync_directory
from dozo.robot_learning import registry as learning
from dozo.robot_learning.training.publisher.assets import check_source, check_weight, content_id, source_path, weight_path
from dozo.data.integrity import file_hash

ID = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}")
STAGES = ("pretrain", "finetune")


def models(directory=CONFIG_DIR):
    catalog = {}
    for path in sorted((directory / "research/foundation").glob("*.json")):
        if path.name.startswith("."):
            continue
        item = json.loads(path.read_bytes())
        key = item["id"]
        if not ID.fullmatch(key) or key != path.stem or set(item["stages"]) - set(STAGES):
            raise ValueError(f"Invalid foundation model registration: {path.name}")
        weights = {w["id"]: w for w in item["weights"]}
        if len(weights) != len(item["weights"]) or any(not ID.fullmatch(w) for w in weights):
            raise ValueError(f"Invalid official weight identifiers: {key}")
        for weight in weights.values():
            if not re.fullmatch(r"[a-f0-9]{64}", weight.get("publisher_inventory_sha256", "")):
                raise ValueError(f"Missing publisher inventory identity: {key}/{weight['id']}")
        for stage in item["stages"].values():
            manifest = stage.get("required_dataset_manifest")
            if manifest:
                name = manifest["file"]
                if not ID.fullmatch(name) or not name.endswith(".json"):
                    raise ValueError(f"Invalid official dataset manifest: {key}")
                raw = (directory / "datasets" / name).read_bytes()
                if hashlib.sha256(raw).hexdigest() != manifest["sha256"]:
                    raise ValueError(f"The required dataset manifest differs from its pinned digest: {key}")
                repos = json.loads(raw)
                if (not isinstance(repos, list) or len(repos) != manifest["count"] or len(set(repos)) != len(repos)
                        or not all(isinstance(r, str) and re.fullmatch(r"[\w.-]+/[\w.-]+", r, re.ASCII)
                                   and all(s not in (".", "..") for s in r.split("/")) for r in repos)):
                    raise ValueError(f"Invalid required dataset inventory: {key}")
                stage["required_dataset_repos"] = repos
            editable = set(stage.get("job_parameters", []))
            if (not editable <= set(stage.get("sample_settings", {}))
                    or not editable <= set(stage.get("settings_help", {}))):
                raise ValueError(f"Every editable training parameter needs an example and an explanation: {key}")
            if (not re.fullmatch(r"[a-f0-9]{40}", item["source"]["revision"])
                    or any(w not in weights for w in [stage["weight"], *stage.get("required_weights", [])])
                    or not stage["checkpoint_globs"]):
                raise ValueError(f"Missing official source, initial weights or checkpoint format: {key}")
        catalog[key] = item
    return catalog


def public_model(model):
    stages = {}
    for key, recipe in model["stages"].items():
        stages[key] = {k: v for k, v in recipe.items() if k != "required_dataset_repos"}
        if recipe.get("required_dataset_repos"):
            stages[key]["required_dataset_count"] = len(recipe["required_dataset_repos"])
    return {**{k: model.get(k) for k in ("id", "label", "description", "availability_note", "source", "references", "related_releases")},
            "stages": stages,
            "weights": [{k: w[k] for k in ("id", "url", "revision", "description", "repo", "bytes","license") if k in w}
                        for w in model["weights"]]}


def options():
    runtime = json.loads((CONFIG_DIR / "research/foundation-runtime.json").read_bytes())
    home = Path(runtime["home"]).expanduser()
    workers = runtime["download_workers"]
    if not home.is_absolute() or type(workers) is not int or workers < 1:
        raise ValueError("Configure an absolute native model store and a positive download worker count")
    return {**runtime, "home": str(home.resolve())}


def binding_directory(root, workspace, model, stage):
    if any(not isinstance(k, str) or not ID.fullmatch(k) for k in (workspace, model)) or stage not in STAGES:
        raise ValueError("Invalid workspace or foundation training stage")
    return root / "var/dozo/foundation/bindings" / workspace / model / stage


def read_binding(root, workspace, model, stage, identity):
    if not isinstance(identity, str) or not ID.fullmatch(identity):
        raise ValueError("Choose a registered dataset")
    folder = binding_directory(root, workspace, model, stage)
    path = folder / (identity + ".json")
    if not path.is_file() or path.is_symlink():
        raise KeyError("Dataset unavailable in this workspace")
    item = json.loads(path.read_bytes())
    if item["id"] != identity or item["workspace"] != workspace or item["model"] != model or item["stage"] != stage:
        raise ValueError("Dataset registration does not match its owner")
    return item


class BindingConflict(ValueError):
    """A dataset ID that is already registered with different data or settings."""


def register(root, workspace, model, stage, identity, label, folder, settings, *,
             home=None, verify_files=None, publication=nullcontext()):
    """Seal a dataset folder as a workspace binding for one model stage. An ID never changes meaning."""
    if not isinstance(identity, str) or not ID.fullmatch(identity) or stage not in model["stages"] \
            or not isinstance(label, str) or not label.strip():
        raise ValueError("Choose a stable dataset ID, label and supported stage")
    if not isinstance(settings, dict):
        raise ValueError("Native settings must be a JSON object")
    home = Path(home or options()["home"])
    dest = binding_directory(root, workspace, model["id"], stage)
    dest.mkdir(parents=True, exist_ok=True)
    folder = Path(folder).resolve(strict=True)
    document = dict(id=identity, label=label, model=model["id"], stage=stage, workspace=workspace,
                    path=str(folder), settings=settings, digest=dataset_identity(folder, verify_files=verify_files))
    adapter(model).validate(context(home, model, stage, document, dest, model["stages"][stage].get("min_gpus", 1)))
    path = dest / (identity + ".json")
    with NamedTemporaryFile(dir=dest, mode="w") as staged:
        json.dump(document, staged, indent=2)
        staged.flush()
        os.fsync(staged.fileno())
        with publication:
            try:
                os.link(staged.name, path)
            except FileExistsError:
                if json.loads(path.read_bytes()) != document:
                    raise BindingConflict("This dataset ID is already registered with different data or settings. Choose a new ID.") from None
            sync_directory(dest)
    return document


def dataset_identity(folder, *, verify_files=None):
    """Hash relative names and raw content; the same dataset copied to another mount keeps its identity."""
    if not folder.is_dir():
        raise ValueError("Dataset directory is unavailable")
    rows = []
    for path in sorted(folder.rglob("*")):
        if path.is_symlink():
            raise ValueError("Register a materialized dataset without symbolic links")
        if path.is_file():
            rows.append([path.relative_to(folder).as_posix(), path.stat().st_size, file_hash(path)])
    if verify_files is not None:
        verify_files(rows)
    if not rows:
        raise ValueError("Register a nonempty dataset")
    return content_id(rows)


@dataclass(frozen=True)
class Context:
    stage: str
    source: Path
    python: Path
    weights: Path
    assets: dict
    dataset: Path
    settings: dict
    output: Path
    gpus: int
    required_dataset_repos: tuple[str, ...] = ()
    dataset_features: dict = field(default_factory=dict)


def adapter(model):
    spec = learning.methods().get(model["id"])
    if not spec or spec["interface"] != "publisher_trainer_v1":
        raise ValueError("No publisher training adapter registered for " + model["id"])
    return learning.implementation(spec)


def context(home, model, stage, binding, output, gpus):
    recipe = model["stages"][stage]
    include = {recipe["weight"], *recipe.get("required_weights", [])}
    assets = {w["id"]: weight_path(home, model, w) for w in model["weights"] if w["id"] in include}
    interpreter = home / "environments" / model["id"] / model["source"]["revision"] / "bin/python"
    return Context(stage, source_path(home, model), interpreter, assets[recipe["weight"]], assets,
                   Path(binding["path"]), binding["settings"], output, gpus, tuple(recipe.get("required_dataset_repos", ())),
                   recipe.get("dataset_features", {}))


def with_parameters(recipe, binding, changes):
    """Apply permitted job overrides to a copy of the workspace's registered data contract."""
    editable = recipe.get("job_parameters", ())
    if not isinstance(changes, dict) or set(changes) - set(editable):
        raise ValueError("Choose only the training parameters published for this recipe")
    for key, value in changes.items():
        example = recipe["sample_settings"][key]
        if type(example) is str:
            choices = recipe["memory_by_setting"]["min_total_memory_gib"]
            if not isinstance(value, str) or value not in choices:
                raise ValueError(f"Choose a published tuning mode for {key}")
        elif type(value) not in (int, float) or abs(value) > 2**53 - 1 or not math.isfinite(value) or (type(example) is int and type(value) is not int):
            raise ValueError(f"Enter a valid number for {key}")
    return {**binding, "settings": {**binding["settings"], **changes}}


def preflight(root, workspace, model, stage, identity=None, *, devices, home=None, parameters=None):
    if stage not in model["stages"]:
        raise ValueError("This training stage has no published trainer for the selected release")
    home = Path(home or options()["home"])
    recipe = model["stages"][stage]
    low, high = recipe.get("min_gpus", 1), recipe.get("max_gpus")
    checks = []
    def test(name, call, success):
        try:
            call()
            checks.append(dict(name=name, ready=True, message=success))
        except (KeyError, OSError, ValueError, subprocess.SubprocessError, ImportError) as exc:
            checks.append(dict(name=name, ready=False, message=str(exc) or name))
    folder = binding_directory(root, workspace, model["id"], stage)
    datasets = []
    for path in sorted(folder.glob("*.json")):
        item = read_binding(root, workspace, model["id"], stage, path.stem)
        datasets.append({"id": item["id"], "label": item["label"]})
    binding = read_binding(root, workspace, model["id"], stage, identity) if identity is not None else None
    base_settings = {key: binding["settings"][key] for key in recipe.get("job_parameters", ())
                     if binding and key in binding["settings"]}
    if parameters is not None:
        if not binding:
            raise ValueError("Choose a dataset before editing training parameters")
        binding = with_parameters(recipe, binding, parameters)
    ctx = context(home, model, stage, binding or {"path": ".", "settings": {}}, root, max(1,low))
    test("Official source", lambda: check_source(ctx.source, model["source"]["revision"]), "Pinned source revision installed")
    def runtime():
        if not os.access(ctx.python, os.X_OK):
            raise ValueError("Install the model-specific training environment")
        marker = ctx.python.parents[1] / ".dozo-runtime.json"
        receipt = json.loads(marker.read_bytes()) if marker.is_file() else {}
        if (receipt.get("revision") != model["source"]["revision"]
                or model.get("runtime_imports") and receipt.get("modules") != model["runtime_imports"]
                or getattr(adapter(model), "verify_runtime", None) and receipt.get("adapter_probe") is not True):
            raise ValueError("Verify the isolated runtime with the foundation runtime command")
    test("Training runtime", runtime, "Isolated runtime verified")
    def weights():
        for w in model["weights"]:
            if w["id"] in ctx.assets:
                check_weight(ctx.assets[w["id"]], w)
    test("Official weights", weights, "Pinned weight inventories are installed")
    def data():
        if not binding:
            raise ValueError("Choose a registered native dataset" if datasets else "Register a native dataset in this workspace")
        if not ctx.dataset.is_dir():
            raise ValueError("Registered dataset directory is unavailable")
        adapter(model).validate(ctx)
    test("Dataset contract", data, "Workspace dataset and native settings match the training stage")
    minimum = recipe.get("min_memory_gib", 0)
    total = recipe.get("min_total_memory_gib", 0)
    variant = recipe.get("memory_by_setting")
    if variant and binding:
        value = binding["settings"].get(variant["key"], variant["default"])
        total = variant["min_total_memory_gib"].get(value, total)
    available = sorted((d["memory_mib"] for d in devices if d["ready"] and d["memory_mib"] >= minimum * 1024), reverse=True)
    enough = len(available) >= low and sum(available[:high]) >= total * 1024
    # The recipe's hardware note already describes the memory budget. Name only what this host lacks.
    need = f"{low} GPU{'s' if low > 1 else ''}" + (f" with at least {minimum:.4g} GiB each" if minimum else "")
    need += f" and {total:.4g} GiB together" if total and total > minimum else ""
    checks.append(dict(name="Compute", ready=enough,
                       message="Compatible GPU allocation available" if enough else f"Needs {need}. No free allocation matches."))
    failed = next((c for c in checks if not c["ready"]), None)
    return dict(ready=failed is None, message=failed["message"] if failed else "Ready for training",
                checks=checks, datasets=datasets, registered_parameters=base_settings, min_gpus=low, max_gpus=high, min_memory_gib=minimum, min_total_memory_gib=total)


def verify_inputs(model, binding, ctx):
    """Recheck publisher bytes and the admitted dataset before the native trainer consumes them."""
    check_source(ctx.source, model["source"]["revision"])
    for weight in model["weights"]:
        if weight["id"] in ctx.assets:
            check_weight(ctx.assets[weight["id"]], weight, full=True)
    if dataset_identity(ctx.dataset) != binding["digest"]:
        raise ValueError("Dataset contents changed after registration; register a new version")
    adapter(model).validate(ctx)
