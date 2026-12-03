"""Versioned authored-scene tasks. An ID binds the generator, model prompt and scoring semantics."""

import math

from .action_schema import ACTION_SCHEMA


class SweepLeftReturn:
    id = "roarm.sweep-left-return.v1"
    instruction = "Sweep the gripper to the left and return to the starting direction"
    action_schema = ACTION_SCHEMA

    @staticmethod
    def base_offset(step, count, amplitude):
        return amplitude * (1 - math.cos(2 * math.pi * (step + 1) / count)) / 2

    @staticmethod
    def score(left_excursion, return_error, tangent_valid, thresholds):
        if not tangent_valid:
            return None
        return bool(left_excursion >= thresholds["left_excursion_min_m"]
                    and return_error <= thresholds["return_error_max_m"])


class GraspYellowCube:
    id = "roarm.grasp-yellow-cube-hold.v1"
    instruction = "Grasp the yellow cube, lift it off the support and hold it steady"
    action_schema = ACTION_SCHEMA


TASKS = {task.id: task for task in (SweepLeftReturn, GraspYellowCube)}


def configured_task(settings):
    key = settings.get("task_id")
    if not isinstance(key, str) or key not in TASKS:
        raise ValueError("Select a supported versioned Scene Studio task.")
    task = TASKS[key]
    for field in ("left_excursion_min_m", "return_error_max_m"):
        value = settings["policy"].get(field)
        if type(value) not in (int, float) or not math.isfinite(value) or value <= 0:
            raise ValueError("Scene task scoring thresholds must be positive finite distances in metres.")
    # Older profiles carried independent labels. Even a direct worker call must reject a mismatch.
    if (settings.get("instruction", task.instruction) != task.instruction or
            settings["policy"].get("scored_instruction", task.instruction) != task.instruction):
        raise ValueError("The configured instruction conflicts with the selected task generator and scorer.")
    return task


def recorded_task(manifest):
    version = manifest.get("schema_version")
    if type(version) is not int:
        raise ValueError("Recording has no recognized task manifest version.")
    if version == 1 and "task_id" not in manifest:
        # The original recorder had exactly one generator. Arbitrary legacy text has no verified binding.
        task = SweepLeftReturn
    elif version == 2 and isinstance(manifest.get("task_id"), str):
        task = TASKS.get(manifest.get("task_id"))
    else:
        task = None
    if (task is None or manifest.get("instruction") != task.instruction
            or manifest.get("action_schema") != task.action_schema):
        raise ValueError("Recording has no verified task binding for its instruction and action schema.")
    return task


def execution_contract(spec, task_id=None):
    """Describe the actual registered executor, observation, clock and task scorer."""
    api = spec.get("interface")
    caps = spec.get("capabilities", [])
    task = TASKS.get(task_id)
    if api == "rgb_action_policy_v1" and "decide" in caps:
        return {"observer": "upright RGB uint8[H,W,3] and task instruction", "clock": "one observation per control interval",
                "action_schema": ACTION_SCHEMA, "tasks": list(TASKS), "engines": ["isaac", "mujoco"],
                "executor": "scene_policy_rollout", "station": "deploy" in caps and task is GraspYellowCube,
                "scorer": task.id if task else None}
    if api == "trajectory_policy_v1" and spec.get("id") == "world_learning":
        return {"observer":"initial RGB and six measured joint angles in rad", "clock":"one decision per trajectory",
                "action_schema":"roarm_absolute_joint_targets_rad", "tasks":[GraspYellowCube.id], "engines":["mujoco"],
                "executor":"world_learning_campaign", "station":False, "scorer":GraspYellowCube.id}
    return {"observer":api, "clock":None, "action_schema":None, "tasks":[], "engines":[], "station":False,
            "executor":"offline_prediction" if api == "state_dynamics_v1" else None, "scorer":None}
