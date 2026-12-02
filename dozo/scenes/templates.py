"""Workspace compositions use the installed native scene executors and measured object positions."""
import math

from .runtime import plan_run


def compose(root, inputs, goal, *, workspace="legacy"):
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
            raise ValueError("Choose a dynamic box, axis and finite ordered bounds in metres for a physics preview.")
    return dict(inputs=inputs, settings=plan["settings"], grasp=plan["grasp"], goal=goal,
                **({"adapter_pair": plan["adapter_pair"]} if "adapter_pair" in plan else {}))


def evaluate(goal, state):
    value = state["body_centers_m"][goal["object"]]["xyz".index(goal["axis"])]
    if not math.isfinite(value):
        raise ValueError("The simulator reported a nonfinite body position.")
    return dict(position_m=value, passed=goal["min_m"] <= value <= goal["max_m"])
