"""Map agent tool names onto the shared RoboDojo session."""

from dozo.core.geometry import locate
from dozo.simulation.robodojo import CAMERAS as CAMERAS, RoboDojoSession

from .agentic_policy_base import RejectedTool


class RoboDojoEnvironment(RoboDojoSession):
    def __init__(self, sim):
        super().__init__(sim)
        self.calibration_history = {}

    def observe(self):
        observation = super().observe()
        state = observation.state
        # A wrist camera moves with its arm. A historical pixel must use the
        # calibration from the native control step when that image was acquired.
        self.calibration_history[state["step_id"]] = {
            "camera_calibration": state["camera_calibration"]
        }
        return observation

    def execute(self, name, args):
        if args["observation_id"] != self.sim.observation["observation_id"]:
            raise RejectedTool("Scene advanced after the decision")
        try:
            if name == "locate_point":
                return locate(args, self.calibration_history)
            if name == "move_eef_chunk":
                return self.move(args)
        except ValueError as exc:
            raise RejectedTool(str(exc)) from exc
        if name in ("done", "give_up"):
            return {
                "reported": name,
                "instruction": "Continue until the native environment terminates.",
            }
        raise RejectedTool(f"Unhandled environment tool: {name}")
