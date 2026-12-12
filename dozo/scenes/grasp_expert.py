"""Privileged demonstration generator. Only the expert uses the settled cube pose."""

import numpy as np
from scipy.optimize import least_squares
from scipy.spatial.transform import Rotation

from .grasp_evidence import phase_frames


def commands(plan, backend, center=None):
    """The expert reads the settled cube pose. A method supplies its own estimate of the centre."""
    grasp = plan["grasp"]
    engine = plan["engine"]
    motion = grasp["motion"]
    active = backend.control_joints()
    bounds = backend.control_bounds()[:5]
    opened = motion["open_jaw_rad"]
    closed = grasp[engine]["closed_jaw_rad"]
    robot = next(obj for obj in plan["scene"]["objects"] if obj["id"] == plan["robot_id"])
    forward = Rotation.from_euler("xyz", robot["rotation_deg"], degrees=True).apply([1, 0, 0])
    center = np.asarray(backend.state()["body_centers_m"][plan["target_id"]] if center is None else center, dtype=float)
    # Transport the reference TCP offsets to the observed cube centre. Z stays vertical in gravity.
    offset = grasp[engine].get("approach_offset_xy_m", [0.0, 0.0])
    yaw = np.arctan2(forward[1], forward[0])
    xy = center[:2] + Rotation.from_euler("z", yaw).apply([*offset, 0.0])[:2]
    reference_center_z = grasp["scene"]["cube_edge_m"] / 2

    def solve(height, seed):
        goal = [*xy, center[2] - reference_center_z + height]

        def residual(q):
            pose = backend.tcp_for(np.r_[q, opened])
            return np.r_[pose[:3, 3] - goal,
                         motion["ik_axis_weights"][0] * (pose[:3, 2] - [0, 0, -1]),
                         motion["ik_axis_weights"][1] * (pose[:3, 0] - forward)]

        result = least_squares(residual, np.clip(seed, *bounds.T), bounds=bounds.T)
        error = residual(result.x)
        if (np.linalg.norm(error[:3]) > motion["ik_position_tolerance_m"] or
                np.max(np.abs(error[3:])) > motion["ik_axis_tolerance"]):
            raise ValueError("Selected cube is outside the expert's reachable grasp workspace.")
        return result.x

    above = solve(motion["approach_z_m"], active[:5])
    down = solve(motion["grasp_z_m"], above)
    lift = solve(motion["lift_z_m"], down)
    goals = [np.r_[above, opened], np.r_[down, opened], np.r_[down, closed], np.r_[lift, closed], np.r_[lift, closed]]
    start = active.copy()
    for goal, count in zip(goals, phase_frames(plan["settings"], grasp, engine), strict=True):
        for step in range(1, count + 1):
            fraction = step / count
            yield start + (goal - start) * (fraction ** 2 * (3 - 2 * fraction))
        start = goal
