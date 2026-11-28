"""Validate menu choices and pin the complete effective simulation configuration."""
import json

from workbench_project import load_project
load_project()
from dozo.data.integrity import digest_json as digest
from dozo.robot_learning.policies.agentic_robotics.profile import site_policy
from dozo.core.paths import CONFIG_DIR
from dozo.simulation.grasp_settings import load_grasp_settings


SOURCE = CONFIG_DIR
SUPPORTED = {
    "isaac-grasp": ("isaac", {"agentic_policy_base", "open-jaw"}),
    "workcell": ("isaac", {"visual-target"}),
    "mujoco": ("mujoco", {"visual-target", "open-jaw"}),
}
ARCHIVED_SIMULATORS = [{"id": "robodojo", "label": "RoboDojo (archive)", "tasks": []}]


class ModelConfigurationError(ValueError):
    """A launch requires an operator-configured vision model."""


def load_catalog(source):
    cfg = json.loads((source / "simulation/workbench.json").read_text())
    policy = site_policy(source)
    grasp = load_grasp_settings(source / "simulation/grasp.json")
    execution = cfg["execution"]
    numeric = {"gpu_index": 0, "seed": 0, "isaac_timeout_s": 1}
    if (set(execution) != set(numeric)
            or any(type(execution[k]) is not int or execution[k] < minimum for k, minimum in numeric.items())):
        raise ValueError("Invalid simulation execution settings")
    models = cfg["model_sets"]
    if any(not isinstance(v, list) or any(not isinstance(m, str) or not m.strip() or m != m.strip() for m in v)
           or len(v) != len(set(v)) for v in models.values()):
        raise ValueError("Invalid model set")
    sims, lookup, sim_ids = [], {}, set()
    for sim in cfg["simulators"]:
        if sim["id"] in sim_ids:
            raise ValueError("Duplicate simulator ID")
        sim_ids.add(sim["id"])
        task_ids = [t["id"] for t in sim["tasks"]]
        if not task_ids or len(set(task_ids)) != len(task_ids):
            raise ValueError("Empty or ambiguous task list")
        tasks = [{**t, "methods": []} for t in sim["tasks"]]
        for method in sim["methods"]:
            preset, mid = method["preset"], method.get("id", method["preset"])
            allowed = method.get("tasks", task_ids)
            if (preset not in SUPPORTED or sim["id"] != SUPPORTED[preset][0] or mid not in SUPPORTED[preset][1]
                    or not allowed or not set(allowed) <= set(task_ids)):
                raise ValueError("Invalid simulation preset or task scope")
            # All available routes use an image-conditioned model, including the
            # open-jaw control that isolates the effect of gripper closure.
            if method.get("models") not in models:
                raise ValueError("Every simulation method needs a configured model set")
            options = list(dict.fromkeys([*models[method["models"]], *policy.get("models", [])]))
            default = policy.get("model")
            if default is not None and default not in options:
                options.append(default)
            for task in tasks:
                if task["id"] not in allowed:
                    continue
                branch = lookup.setdefault(preset, {}).setdefault(task["id"], {})
                if mid in branch or any(m["id"] == mid for m in task["methods"]):
                    raise ValueError("Ambiguous simulator, task or method ID")
                public = dict(preset=preset, id=mid, label=method["label"], models=options,
                              default_model=default)
                branch[mid] = public
                task["methods"].append(public)
        if any(not t["methods"] for t in tasks):
            raise ValueError("Every experimental task needs a method")
        sims.append(dict(id=sim["id"], label=sim["label"], tasks=tasks))
    return dict(simulators=sims, archive_simulators=ARCHIVED_SIMULATORS, revision=digest([cfg, policy, grasp])), lookup, policy, execution, grasp


CATALOG, PRESETS, POLICY, EXECUTION, GRASP = load_catalog(SOURCE)


def get_catalog():
    return CATALOG


def resolve_task(preset, requested=None):
    allowed = PRESETS[preset]
    if requested is None:
        return next(iter(allowed))
    if requested not in allowed:
        raise ValueError("Task is unavailable for this method")
    return requested


def resolve_method(preset, task, method_id=None, model=None):
    methods = PRESETS[preset][task]
    method = methods[next(iter(methods)) if method_id is None else method_id]
    if model is not None and model not in method["models"]:
        raise ValueError("Model is unavailable for this method")
    return method


def launch_plan(preset, task, method_id, model):
    method = resolve_method(preset, task, method_id, model)
    protocol = dict(POLICY)
    protocol["model"] = model or method["default_model"]
    if not protocol["model"]:
        raise ModelConfigurationError("Configure a vision model in the agentic policy profile or select a model before launching.")
    plan = dict(catalog_revision=CATALOG["revision"], preset=preset, task=task, method=method,
                requested_model=model, execution=EXECUTION, protocol=protocol)
    if preset in ("isaac-grasp", "mujoco"):
        plan["grasp"] = GRASP
    return plan
