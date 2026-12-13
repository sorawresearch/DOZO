"""Workspace compositions use the installed native scene executors and measured object positions.

A workspace task template, saved from the Scene editor's runs panel, is a set of scene run inputs
plus an optional position goal. ``web/scene_api.py`` calls ``compose`` when saving one
(``POST /api/scenes/templates``), and ``dozo.scenes.runtime`` calls ``evaluate`` on a finished
run's final object state. Positions are in meters in the scene's world frame.
"""
import math

from .runtime import plan_run


def compose(root, inputs, goal, *, workspace="legacy"):
    """Plan ``inputs`` for ``workspace`` and return the template that pins the planned run.

    Outside preview and adapter modes, the inputs are pinned to the planned robot, task and target.
    The result also carries the plan's settings and grasp recipe, the goal, and the adapter pair
    when the plan has one. ``goal`` is None or ``{"object", "axis", "min_m", "max_m"}``: a box in the
    scene, a world axis ``x``, ``y`` or ``z``, and an inclusive range in meters; it is only accepted
    for a physics preview. Raises ValueError for invalid inputs or goals and for station budgets,
    which belong to the World transfer workflow.
    """
    if "station_budget" in inputs:
        raise ValueError("Use the world transfer workflow for station budgets.")
    plan = plan_run(root, inputs, workspace=workspace)
    inputs = dict(inputs)
    if inputs["mode"] not in ("preview", "adapter"):
        inputs.update(robot_id=plan["robot_id"], task_id=plan["settings"]["task_id"])
        if plan.get("target_id") is not None:
            inputs["target_id"] = plan["target_id"]
    if goal is not None:
        boxes = {o["id"] for o in plan["scene"]["objects"] if plan["scene"]["assets"][o["asset_id"]]["kind"] == "box"}
        if (plan["mode"] != "preview" or not isinstance(goal, dict)
                or set(goal) != {"object", "axis", "min_m", "max_m"}
                or goal["object"] not in boxes or goal["axis"] not in ("x", "y", "z")
                or not all(type(goal[k]) in (float, int) and math.isfinite(goal[k]) for k in ("min_m", "max_m"))
                or goal["min_m"] > goal["max_m"]):
            raise ValueError("Choose a dynamic box, axis and finite ordered bounds in meters for a physics preview.")
    return dict(inputs=inputs, settings=plan["settings"], grasp=plan["grasp"], goal=goal,
                **({"adapter_pair": plan["adapter_pair"]} if "adapter_pair" in plan else {}))


def evaluate(goal, state):
    """Check a preview's position goal against the simulator's final object state.

    ``state["body_centers_m"]`` maps object IDs to body centers in meters. Returns the measured
    ``position_m`` on the goal axis and whether it lies in the inclusive range. Raises ValueError
    for a nonfinite position.
    """
    value = state["body_centers_m"][goal["object"]]["xyz".index(goal["axis"])]
    if not math.isfinite(value):
        raise ValueError("The simulator reported a nonfinite body position.")
    return dict(position_m=value, passed=goal["min_m"] <= value <= goal["max_m"])
