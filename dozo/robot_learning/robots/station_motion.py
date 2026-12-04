"""Pure validation and frame math for the supervised ROS workcell adapter."""
import math
import re

from dozo.hardware.deployment.transfer import check_package, vector


def _name(value, pattern):
    return isinstance(value, str) and re.fullmatch(pattern, value) is not None


def commissioned(cfg, package):
    from dozo.scenes.action_schema import POLICY_TCP
    check_package(package)
    if (cfg.get("schema") != "dozo.physical.ros_station.v1" or cfg.get("commissioned") is not True
            or package.get("driver") != "ros2_moveit" or package.get("device_model") != "roarm-m3"):
        raise ValueError("A locally commissioned physical RoArm MoveIt station is required.")
    for key, bound in (("device_id", package["device_id"]), ("camera_id", package["capture_device_id"]),
                       ("camera_serial", package["calibration"]["camera_serial"]), ("calibration_id", package["calibration"]["id"])):
        if not isinstance(bound, str) or not bound or cfg.get(key) != bound:
            raise ValueError("Commissioning and handover disagree on " + key)
    part = r"[a-zA-Z_][a-zA-Z_0-9]*"
    relative = part + r"(?:/" + part + ")*"
    if not _name(cfg.get("namespace"), "/" + relative) or not cfg["namespace"].strip("/"):
        raise ValueError("Specify a dedicated absolute arm namespace.")
    if (package.get("policy_tcp") != POLICY_TCP or not _name(cfg.get("policy_parent_frame"), relative)
            or cfg["policy_parent_frame"].split("/")[-1] != POLICY_TCP["parent_link"]
            or not vector(cfg.get("driver_tcp_xyz_m"), 3) or not vector(cfg.get("driver_tcp_rpy_rad"), 3)):
        raise ValueError("Commission the pinned policy grasp site and the driver's fixed tool transform.")
    if (package.get("driver_base_frame") != "base_link"
            or cfg.get("base_frame", "").split("/")[-1] != package["driver_base_frame"]
            or not package.get("driver_base_from_color")):
        raise ValueError("A measured registration into the commissioned MoveIt planning base is required.")
    for key in ("arm_group", "gripper_group", "arm_controller", "base_frame", "tcp_frame", "optical_frame",
                "cartesian_service", "validity_service", "trajectory_action", "gripper_action",
                "planning_scene_service", "measured_joints_topic", "deadman_topic"):
        if not _name(cfg.get(key), relative):
            raise ValueError(f"Use a valid relative name for {key}.")
    for key in ("camera_info_topic", "camera_info_service", "rgb_topic", "deadman_publisher", "measured_joints_publisher"):
        if not _name(cfg.get(key), "/" + relative):
            raise ValueError(f"Use the commissioned absolute ROS name for {key}.")
    if not all(cfg[k].startswith(cfg["namespace"] + "/") for k in ("deadman_publisher", "measured_joints_publisher")):
        raise ValueError("Physical feedback and deadman must come from this arm's namespace.")
    if cfg["measured_joints_topic"].split("/")[-1] == "joint_states":
        raise ValueError("Use the actual encoder feedback topic instead of the vendor command/visualization bus.")
    names = cfg.get("joint_names")
    if not isinstance(names, list) or len(names) != 6 or not all(_name(n, part) for n in names) or len(set(names)) != 6:
        raise ValueError("Specify five distinct positioning joints and a distinct jaw encoder.")
    if not cfg.get("collision_objects") or not all(isinstance(n, str) and n for n in cfg["collision_objects"]):
        raise ValueError("Specify the real obstacles preloaded into the named planning scene.")
    if names != package["policy_initial_state"]["joint_names"]:
        raise ValueError("The six measured encoders must follow the qualified native URDF joint identifiers.")
    limits = cfg.get("joint_limits_rad")
    if not isinstance(limits, list) or len(limits) != 6 or not all(vector(row, 2) and row[0] < row[1] for row in limits):
        raise ValueError("Set valid physical joint limits in radians.")
    if not vector([cfg.get("gripper_open_rad"), cfg.get("gripper_closed_rad")], 2) or not (
            limits[-1][0] <= cfg["gripper_closed_rad"] < cfg["gripper_open_rad"] <= limits[-1][1]):
        raise ValueError("Gripper endpoint angles exceed the qualified range.")
    for k in ("startup_timeout_s", "deadman_timeout_s", "feedback_max_age_s", "sync_tolerance_s", "joint_tolerance_rad",
              "camera_tf_tolerance_rad", "camera_tf_tolerance_m", "intrinsic_tolerance_px",
              "planning_step_m", "jaw_validation_step_rad", "gripper_max_effort", "max_joint_velocity_rad_s"):
        if not vector([cfg.get(k)], 1) or cfg[k] <= 0:
            raise ValueError("Set a positive finite station limit for " + k)
    if (cfg["planning_step_m"] > package["limits"]["max_translation_m"]
            or cfg["jaw_validation_step_rad"] > package["limits"]["max_joint_step_rad"]
            or cfg["joint_tolerance_rad"] >= package["limits"]["max_joint_step_rad"]
            or max(cfg["deadman_timeout_s"], cfg["feedback_max_age_s"]) > package["limits"]["max_observation_age_s"]):
        raise ValueError("Local tolerances exceed the handover limits.")

    from dozo.hardware.deployment import station_protocol
    local = station_protocol.report(cfg)
    pinned = package["station_protocol"]
    if any(local[k] != pinned[k] for k in local if k != "reported_at"):
        raise ValueError("The installed station receiver or local commissioning profile differs from the capability report.")


def verify_initial_joints(cfg, start, measured):
    # World-delta actions use vendor joint axis signs and zero points. The
    # jaw uses an open fraction since physical and native jaw endpoints differ.
    low, high = start["jaw_closed_rad"], start["jaw_open_rad"]
    opening = min(1.0, max(0.0, (start["joints_rad"][-1] - low) / (high - low)))
    actual_jaw = cfg["gripper_closed_rad"] + opening * (cfg["gripper_open_rad"] - cfg["gripper_closed_rad"])
    target = [*start["joints_rad"][:5], actual_jaw]
    for name, value, expected in zip(start["joint_names"], measured, target):
        if abs(value - expected) > cfg["joint_tolerance_rad"]:
            raise ValueError(f"Initial encoder pose differs at {name}: measured {value:.4f}, expected {expected:.4f} rad.")


def check_action(action, limits):
    if (not vector(action, 7) or action[-1] not in (-1, 1)
            or math.hypot(*action[:3]) > limits["max_translation_m"] * (1+1e-12)
            or math.hypot(*action[3:6]) > limits["max_rotation_rad"] * (1+1e-12)):
        raise ValueError("An approved action must respect the frozen physical translation and rotation bounds.")


def policy_tool_offset(policy, cfg, link_from_driver):
    """Map the simulated grasp site to a rigid driver TCP, checking the commissioned URDF mount."""
    import numpy as np
    from scipy.spatial.transform import Rotation
    expected = Rotation.from_euler("xyz", cfg["driver_tcp_rpy_rad"]).as_matrix()
    # These are static URDF transforms in the same frame, independent of live encoder noise.
    if (not np.allclose(link_from_driver[:3,:3], expected, rtol=0, atol=1e-5) or
            not np.allclose(link_from_driver[:3,3], cfg["driver_tcp_xyz_m"], rtol=0, atol=1e-5)):
        raise RuntimeError("Driver TCP mount differs from its commissioned fixed transform.")
    link_from_policy = np.eye(4)
    link_from_policy[:3,:3] = Rotation.from_quat(policy["rotation_xyzw"]).as_matrix()
    link_from_policy[:3,3] = policy["translation_m"]
    return np.linalg.solve(link_from_policy, link_from_driver)


def target_pose(tcp, action, world_from_base, policy_from_driver=None):
    import numpy as np
    from scipy.spatial.transform import Rotation
    # The policy's rotvec is a spatial/world delta, so pre-multiply the live orientation.
    base_from_world = np.asarray(world_from_base)[:3, :3].T
    before = np.asarray(tcp)
    orientation = Rotation.from_rotvec(base_from_world @ action[3:6]).as_matrix() @ before[:3, :3]
    position = before[:3, 3] + base_from_world @ action[:3]
    if policy_from_driver is not None:
        # Rotate around the policy site, then ask MoveIt to position its own attached link.
        fixed = np.asarray(policy_from_driver)
        position = position + orientation @ fixed[:3,3]
        orientation = orientation @ fixed[:3,:3]
    return position, Rotation.from_matrix(orientation).as_quat()


def jaw_target(cfg, limits, measured, label):
    endpoint = cfg["gripper_closed_rad"] if label == 1 else cfg["gripper_open_rad"]
    # One approved action moves the jaw by at most one step, including a change of label.
    return measured + math.copysign(min(abs(endpoint-measured), limits["max_joint_step_rad"]), endpoint-measured)


def trajectory_points(trajectory, before, cfg, limits):
    """Reject excessive deviation anywhere along the path; retime using the commissioned speed limit."""
    jt = trajectory.joint_trajectory
    if (set(jt.joint_names) != set(cfg["joint_names"][:5]) or len(jt.joint_names) != 5
            or not jt.points or trajectory.multi_dof_joint_trajectory.points):
        raise ValueError("Planner returned an empty or incompatible trajectory.")
    order = [jt.joint_names.index(name) for name in cfg["joint_names"][:5]]
    previous = list(before[:5])
    elapsed = 0.
    segments = []
    for point in jt.points:
        if not vector(list(point.positions), 5):
            raise ValueError("Planner returned invalid joint positions.")
        joints = [point.positions[j] for j in order]
        if any(abs(a-b) > limits["max_joint_step_rad"] or not lo <= a <= hi
               for a, b, (lo, hi) in zip(joints, before, cfg["joint_limits_rad"])):
            raise ValueError("Planned path leaves physical joint limits or the single-step envelope.")
        travel = max(abs(a-b) for a,b in zip(joints, previous))
        elapsed += max(travel / cfg["max_joint_velocity_rad_s"], 0.001)
        segments.append((point, elapsed))
        previous = joints
    if elapsed > limits["control_timeout_s"]:
        raise ValueError("Physical trajectory exceeds the control deadline.")
    scale = max(1., limits["min_motion_time_s"] / elapsed)
    for point, end in segments:
        ns = round(end * scale * 1e9)
        point.time_from_start.sec, point.time_from_start.nanosec = divmod(ns, 1_000_000_000)
        # Send a position trajectory with bounded segment speeds; do not reuse derivatives after retiming.
        point.velocities, point.accelerations, point.effort = [], [], []
    return previous
