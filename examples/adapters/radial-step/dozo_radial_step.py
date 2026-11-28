"""Offline Cartesian step proposal in the robot base frame, in metres."""

from math import hypot

import numpy as np


class RadialStep:
    label = "Cartesian step with a spherical deadband"

    @staticmethod
    def validate_io(inputs, outputs):
        """Require metric XYZ coordinates in the same frame on both sides of inference."""
        for tensors, name, prefix in ((inputs, "state", "error"), (outputs, "action", "delta")):
            expected = {
                "dtype": "float32",
                "shape": [3],
                "features": [f"{prefix}_{axis}" for axis in "xyz"],
                "units": ["m", "m", "m"],
                "frame": "robot_base",
            }
            if tensors != {name: expected}:
                raise ValueError(f"{name} requires ordered {prefix} XYZ components in metres in robot_base.")

    @staticmethod
    def validate(parameters, input_width, output_width, limits):
        if input_width != 3 or output_width != 3:
            raise ValueError("Radial steps require three input and three output components.")
        if set(parameters) != {"deadband_m", "gain", "max_step_m"}:
            raise ValueError("Supply deadband_m, gain and max_step_m.")
        maximum = float(np.finfo(np.float32).max)
        for name, value in parameters.items():
            if type(value) not in (int, float) or not 0 <= value <= maximum:
                raise ValueError(f"{name} must be a finite, nonnegative float32-range number.")
        if parameters["max_step_m"] <= 0:
            raise ValueError("max_step_m must be positive.")

    @staticmethod
    def predict(parameters, state):
        """Map a float32 error vector [3] in metres to a float32 displacement vector [3]."""
        # Widen before normalization: a finite float32 XYZ vector can have a norm above float32 max.
        error = state.astype(np.float64)
        distance = hypot(*error)
        if distance <= parameters["deadband_m"]:
            return np.zeros(3, dtype=np.float32)

        # Subtract the deadband radius to make the proposal continuous at its boundary.
        length = min(parameters["max_step_m"], parameters["gain"] * (distance - parameters["deadband_m"]))
        return (error * (length / distance)).astype(np.float32)
