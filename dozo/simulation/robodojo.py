"""RoboDojo transport, camera decoding and native episode lifecycle for all tracks."""

from io import BytesIO
import json
from time import monotonic

import numpy as np
from PIL import Image

from dozo.core import Frame, Observation

CAMERAS = ("cam_high", "cam_left_wrist", "cam_right_wrist")
PUBLIC_FIELDS = (
    "instruction",
    "observation_id",
    "step_id",
    "arms",
    "initial_robot_state",
    "camera_calibration",
    "frame",
    "site",
    "quaternion",
    "tool_geometry",
    "remaining_controls",
    "remaining_wall_time_s",
)


def public_state(raw):
    # Simulator truth, completion audits and object layout are evaluator inputs.
    # Expose the same measured state to every research track.
    return {key: raw[key] for key in PUBLIC_FIELDS if key in raw}


def validate_rgb(name, rgb, calibration):
    width, height = calibration[name]["resolution"]
    if rgb.dtype != np.uint8 or rgb.shape != (height, width, 3):
        raise ValueError(
            f"{name}: expected uint8[{height},{width},3], got {rgb.dtype}{rgb.shape}"
        )
    return rgb


def read_camera(directory, name, state):
    """Read one archived control step, preserving optical frame and pixel coordinates."""
    if name not in CAMERAS:
        raise ValueError(f"Unknown RoboDojo camera: {name}")
    with Image.open(directory / (name + ".png")) as image:
        if image.mode != "RGB":
            raise ValueError(f"{name}: expected RGB PNG")
        return validate_rgb(name, np.array(image), state["camera_calibration"])


def read_state(directory):
    """Load one native state.json. Call public_state before giving state to a policy."""
    return json.loads((directory / "state.json").read_text())


class RoboDojoSession:
    """Decode observations and validate receipts from a supplied RoboDojo archive transport."""

    def __init__(self, sim):
        self.sim = sim

    def check(self):
        self.sim.check_alive()
        deadline = self.sim.observation.get("episode_deadline_monotonic")
        if deadline is not None and monotonic() >= deadline:
            raise TimeoutError("Native episode deadline reached")

    def rgb(self, name):
        """Current uint8[H,W,3] in native RGB order. Treat the array as read-only."""
        raw = self.sim.observation
        if name not in CAMERAS:
            raise ValueError(f"Unknown RoboDojo camera: {name}")
        return validate_rgb(name, raw["images"][name], raw["camera_calibration"])

    def observe(self):
        raw = self.sim.observation
        reason = raw.get("native_stop_reason") or (
            "native_terminal" if raw["native_terminal"] else None
        )
        if set(raw["images"]) != set(CAMERAS):
            raise ValueError("Expected overhead and two wrist cameras")
        frames = []
        for name in CAMERAS:
            rgb = self.rgb(name)
            # Lossless encoding preserves calibrated pixel coordinates. Byte
            # length varies while decoded shape stays [height,width,3].
            data = BytesIO()
            Image.fromarray(rgb).save(data, format="PNG")
            frames.append(Frame(name, data.getvalue(), "image/png", rgb.shape))
        return Observation(public_state(raw), tuple(frames), reason)

    def move(self, arguments):
        """Submit native two-arm waypoints once; return the ACK without its RGB arrays."""
        if arguments["observation_id"] != self.sim.observation["observation_id"]:
            raise ValueError("Scene advanced after the decision")
        receipt = self.sim.move(arguments)
        return {key: value for key, value in receipt.items() if key != "observation"}

    def finish(self, reason):
        return self.sim.finish(reason)
