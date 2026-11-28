"""Example of a reviewed, site-installed vector inference adapter."""

from math import isfinite

import numpy as np


class BandController:
    label = "Proportional controller with a dead band"

    @staticmethod
    def validate(parameters, input_width, output_width, limits):
        if input_width != output_width:
            raise ValueError("The band controller produces one offset per input error.")
        if set(parameters) != {"deadband", "gain", "max_step"}:
            raise ValueError("Supply deadband, gain and max_step.")
        for value in parameters.values():
            if (
                type(value) not in (int, float)
                or not 0 <= value <= float(np.finfo(np.float32).max)
                or not isfinite(value)
            ):
                raise ValueError("Controller parameters must be finite, nonnegative float32 numbers.")
        if parameters["max_step"] == 0:
            raise ValueError("max_step must be positive.")

    @staticmethod
    def predict(parameters, state):
        # state[N] holds signed position errors. Each component is handled independently.
        threshold, gain, limit = (np.float32(parameters[k]) for k in ("deadband", "gain", "max_step"))
        step = np.clip(gain * state, -limit, limit)
        return np.where(np.abs(state) <= threshold, np.float32(0), step)
