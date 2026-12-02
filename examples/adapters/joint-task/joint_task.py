"""Two independent examples of the public vector adapter interface."""
import math

import numpy as np


def check(parameters, fields, inputs, outputs, expected_outputs):
    if inputs != 6 or outputs != expected_outputs or set(parameters) != set(fields):
        raise ValueError("Check joint-task parameter names and input/output widths.")
    if not all(type(v) in (int, float) and math.isfinite(v) and abs(v) <= np.finfo(np.float32).max
               for v in parameters.values()):
        raise ValueError("Supply finite float32 parameters.")


class JointServo:
    label = "Bounded base-joint servo"

    @staticmethod
    def validate(parameters, inputs, outputs, limits):
        check(parameters, ("goal_rad", "max_step_rad"), inputs, outputs, 6)
        if parameters["max_step_rad"] <= 0:
            raise ValueError("Specify a positive step in radians.")

    @staticmethod
    def predict(parameters, joints):
        target = joints.copy()
        limit = parameters["max_step_rad"]
        target[0] += np.clip(parameters["goal_rad"] - float(joints[0]), -limit, limit)
        return target


class JointAccuracy:
    label = "Terminal base-joint accuracy"

    @staticmethod
    def validate(parameters, inputs, outputs, limits):
        check(parameters, ("goal_rad", "scale_rad"), inputs, outputs, 1)
        if parameters["scale_rad"] <= 0:
            raise ValueError("Specify a positive error scale in radians.")

    @staticmethod
    def predict(parameters, joints):
        error = abs(float(joints[0]) - parameters["goal_rad"])
        return np.array([1 - error / parameters["scale_rad"]], np.float32)
