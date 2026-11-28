"""The baseline needs only jsonschema. Backends own sensors, physics and scoring."""

from dozo.core import Frame as Frame, Observation
from typing import Protocol, Callable
import jsonschema


class RejectedTool(ValueError):
    """A known invalid proposal can be corrected on the next model turn."""


class Environment(Protocol):
    def observe(self) -> Observation: ...
    def check(self) -> None: ...
    def execute(self, name: str, arguments: dict) -> dict: ...


class DecisionModel(Protocol):
    def __call__(self, obs: Observation, feedback: dict | None, turn: int) -> dict: ...


def run_agentic_policy_episode(
    environment: Environment,
    decide: DecisionModel,
    schemas: dict,
    max_decisions: int | None,
    record: Callable,
):
    """Run an observe/decide/execute episode and return (terminal reason, decision count).

    Each observation pairs public state with named encoded RGB frames whose decoded
    shape is uint8[H,W,3]. The model proposes one schema-named tool, its arguments,
    and the current observation ID. The loop validates that ID and the tool
    schema before dispatch. The environment supplies execution feedback and
    the native terminal reason.

    Rejected proposals consume a decision and become feedback on the next turn.
    A tool proposal or an accepted command alone supplies no success label.
    """
    if max_decisions is not None and (
        type(max_decisions) is not int or max_decisions < 1
    ):
        raise ValueError("max_decisions must be null or a positive integer")
    validators = {
        name: jsonschema.Draft7Validator(schema) for name, schema in schemas.items()
    }
    feedback, turn = None, 0
    while True:
        obs = environment.observe()
        # Check native termination before the budget. If the final allowed move
        # solved the task, preserve its native result rather than censoring it.
        if obs.terminal_reason:
            return obs.terminal_reason, turn
        if max_decisions is not None and turn >= max_decisions:
            return "decision_budget", turn
        environment.check()
        current_id = obs.state["observation_id"]
        record(
            "observation",
            turn,
            {
                "public": {**obs.state, "previous_result": feedback},
                "rgb_shapes": {im.name: list(im.shape) for im in obs.images},
            },
        )
        selection = decide(obs, feedback, turn)
        record("decision", turn, selection)
        # No tool is sent while the VLM is thinking. A deadline or a changed
        # observation after inference invalidates the pending action.
        environment.check()
        try:
            if not isinstance(selection, dict) or set(selection) != {
                "name",
                "arguments",
            }:
                raise RejectedTool("Expected exactly name and arguments")
            name, args = selection["name"], selection["arguments"]
            if not isinstance(name, str) or name not in validators:
                raise RejectedTool("Unknown tool")
            validators[name].validate(args)
            if not isinstance(args, dict) or args.get("observation_id") != current_id:
                raise RejectedTool("Decision belongs to a different observation")
            feedback = environment.execute(name, args)
        except (RejectedTool, jsonschema.ValidationError) as exc:
            feedback = {"tool_rejected": str(exc), "observation_id": current_id}
        # Other exceptions propagate. In particular, loss of an ACK cannot
        # distinguish 'dropped command' from 'command applied, reply lost'.
        record("feedback", turn, feedback)
        turn += 1
