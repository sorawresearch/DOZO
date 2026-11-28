"""Use Agentic Policy Base to select and sequence simulated RoArm grasp skills."""

from contextlib import ExitStack
import hashlib
import json
from pathlib import Path
import time

from .agentic_policy_base import Observation, RejectedTool, run_agentic_policy_episode


INSTRUCTIONS = (
    "Grasp the yellow cube on the tabletop and lift it for a one-second hold. "
    "Use the current overhead RGB to select a pixel inside the center of its top face "
    "(u from left, v from top). The overview RGB shows the arm from the side. "
    "Choose one listed skill at each observation and copy its observation_id exactly. "
    "Inspect fresh images, measured finger contacts and the previous skill receipt before acting. "
    "Use approach_target to align and descend, close_gripper to pinch, then lift_and_hold "
    "to test the grasp. Set u and v to null for close_gripper and lift_and_hold. "
    "Only the simulator grades success."
)
SKILLS = ("approach_target", "close_gripper", "lift_and_hold")


def obj(properties):
    return dict(type="object", properties=properties, required=list(properties), additionalProperties=False)


def skill_schemas(width, height):
    current = {"observation_id": {"type": "string"}}
    no_pixel = obj({**current, "u": {"type": "null"}, "v": {"type": "null"}})
    return {
        SKILLS[0]: obj({**current, "u": {"type": "integer", "minimum": 0, "maximum": width - 1},
                                "v": {"type": "integer", "minimum": 0, "maximum": height - 1}}),
        SKILLS[1]: no_pixel, SKILLS[2]: no_pixel,
    }


class GraspEnvironment:
    """Isaac owns images, contact reads and motion. The policy sees two RGB frames and receipts."""

    def __init__(self, run_id, capture, dispatch, deadline):
        self.run_id, self.capture, self.dispatch = run_id, capture, dispatch
        self.deadline = deadline
        self.completed = 0
        self.turn = 0

    def check(self):
        if time.monotonic() >= self.deadline:
            raise TimeoutError("Isaac grasp policy exceeded its wall-time budget")

    def observe(self):
        if self.completed == len(SKILLS):
            return Observation({}, (), "hold_measured")
        self.check()
        # An exposure is immutable throughout a model call; Isaac's step clock pauses for inference.
        step, meters, images = self.capture(self.turn)
        self.turn += 1
        return Observation({
            "observation_id": f"{self.run_id}:{step}", "step_id": step,
            "completed_skills": list(SKILLS[:self.completed]),
            "remaining_wall_time_s": max(0.0, self.deadline - time.monotonic()),
            **meters,
        }, tuple(images))

    def execute(self, name, arguments):
        if name != SKILLS[self.completed]:
            raise RejectedTool(f"{name} requires completion of {list(SKILLS[:SKILLS.index(name)])}")
        receipt = self.dispatch(name, arguments)
        self.completed += 1
        return receipt


def run_policy(folder, config, width, height, capture, dispatch):
    """Run the configured vision provider and archive model turns and native skill feedback."""
    from .agentic_policy_base import agentic_policy_loop, agentic_policy_transport

    schemas = skill_schemas(width, height)
    # Wire-level schema permits the two argument shapes; run_agentic_policy_episode then applies the
    # chosen skill's exact local schema and checks that its observation ID is still current.
    wire = obj({"name": {"type": "string", "enum": list(SKILLS)},
                "arguments": obj({"observation_id": {"type": "string"},
                                  "u": {"type": ["integer", "null"]}, "v": {"type": ["integer", "null"]}})})
    runtime_sources = [Path(__file__), Path(agentic_policy_loop.__file__), Path(agentic_policy_transport.__file__)]
    manifest = dict(implementation="agentic_policy_base", provider=config["provider"], model=config["model"],
                    effort=config.get("effort"), max_decisions=config["max_decisions"],
                    episode_wall_time_s=config["episode_wall_time_s"], instructions=INSTRUCTIONS,
                    tools=schemas, source_sha256={src.name: hashlib.sha256(src.read_bytes()).hexdigest()
                                                 for src in runtime_sources})
    (folder / "policy_manifest.json").write_text(json.dumps(manifest, indent=2))
    env = GraspEnvironment(folder.name, capture, dispatch, time.monotonic() + manifest["episode_wall_time_s"])
    with ExitStack() as stack:
        log = stack.enter_context((folder / "turns.jsonl").open("x", buffering=1))

        def record(event, turn, data):
            log.write(json.dumps(dict(event=event, turn=turn, data=data, time=time.time()), allow_nan=False) + "\n")

        decide = agentic_policy_transport.make_decider(config, INSTRUCTIONS, schemas, wire)
        reason, turns = run_agentic_policy_episode(env, decide, schemas, manifest["max_decisions"], record)
    return dict(implementation="agentic_policy_base", provider=config["provider"], model=config["model"],
                decisions=turns, policy_stop_reason=reason, skills_executed=env.completed)
