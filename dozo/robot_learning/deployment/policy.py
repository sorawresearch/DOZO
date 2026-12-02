"""Load a pinned RGB policy once and validate its proposals at the simulator or station boundary."""

import math

from dozo.robot_learning.registry import implementation, policy_spec


def load_policy(config, run, *, physical=False):
    spec = policy_spec(config, "deploy" if physical else "decide")
    source = config.get("scene_input") or {}
    if source.get("task_id"):
        from dozo.scenes.tasks import execution_contract
        contract = execution_contract(spec, source["task_id"])
        if source["task_id"] not in contract["tasks"] or (physical and not contract["station"]):
            raise ValueError("The checkpoint task is unavailable in the selected policy runtime.")
    decide = implementation(spec).load_policy(run)
    if not callable(decide):
        raise ValueError("The policy loader must return a callable decision function")

    def checked_decision(image, instruction):
        # The caller owns the timestamp and calibration. The policy sees upright RGB [H,W,3].
        if image.mode != "RGB" or not isinstance(instruction, str) or not instruction.strip():
            raise ValueError("Expected an RGB image and a nonempty task instruction")
        reply = decide(image, instruction)
        if not isinstance(reply, dict) or set(reply) - {"action", "normalized", "token_ids"}:
            raise ValueError("Invalid policy response fields")
        for field in ("action", "normalized"):
            value = reply.get(field)
            if field == "normalized" and field not in reply:
                continue
            if (not isinstance(value, list) or len(value) != 7
                    or any(type(x) not in (int, float) or not math.isfinite(x) for x in value)):
                raise ValueError(f"Policy {field} must be seven finite numeric values")
        if reply["action"][-1] not in (-1, 1):
            raise ValueError("Expected a binary native gripper command")
        if "token_ids" in reply and (not isinstance(reply["token_ids"], list) or len(reply["token_ids"]) != 7
                                    or any(type(x) is not int or x < 0 for x in reply["token_ids"])):
            raise ValueError("Expected seven nonnegative integer action token IDs")
        if spec["id"] == "openvla" and "token_ids" not in reply:
            raise ValueError("OpenVLA must provide the decoded token evidence")
        return reply

    return checked_decision
