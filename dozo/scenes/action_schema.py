"""Public identity of recorded and deployed RoArm actions (metres, radians, and a binary jaw)."""

ACTION_SCHEMA = "world_delta_xyz_rotvec_m_rad_gripper_v1"

# This is the grasp site used by both native policies. The vendor hand_tcp has
# a different fixed pose on link5, so a physical planner must convert targets.
POLICY_TCP = {
    "parent_link": "link5",
    "translation_m": [0.0, 0.0, 0.113],
    "rotation_xyzw": [0.0, 0.0, 0.0, 1.0],
}

POLICY_JOINT_NAMES = (
    "base_link_to_link1", "link1_to_link2", "link2_to_link3",
    "link3_to_link4", "link4_to_link5", "link5_to_gripper_link",
)
