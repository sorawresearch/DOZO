"""Construct the RoArm-M3 tabletop scene from the pinned Waveshare description."""

from xml.etree import ElementTree as ET

from scipy.spatial.transform import Rotation


def make_scene(description, destination, settings):
    common, engine = settings["scene"], settings["mujoco"]
    def vector(values):
        return " ".join(str(n) for n in values)
    half_edge = common["cube_edge_m"] / 2
    size = vector([half_edge] * 3)
    z = half_edge + engine["spawn_clearance_m"]
    width, height = common["image_size_px"]
    scene = ET.fromstring(
        f"""<mujoco model="RoArm-M3 yellow block">
      <compiler angle="radian" balanceinertia="true"/>
      <option timestep="{1 / engine['physics_hz']}" integrator="implicitfast" cone="elliptic" iterations="{engine['solver_iterations']}"/>
      <visual><global offwidth="{width}" offheight="{height}"/><headlight ambient=".4 .4 .4"/></visual>
      <statistic center=".16 0 .11" extent=".55"/>
      <default><geom friction="{vector(engine['friction'])}" condim="4"/></default><asset/>
      <worldbody>
        <light pos=".1 -.25 .9" dir="0 .2 -1"/>
        <geom name="table" type="plane" size=".58 .45 .02" rgba=".43 .5 .53 1"/>
        <camera name="top" pos="{vector(common['overhead_position_m'])}" xyaxes="1 0 0 0 1 0" fovy="{engine['overhead_fovy_deg']}"/>
        <camera name="overview" pos="{vector(engine['overview_position_m'])}" xyaxes="{vector(engine['overview_xyaxes'])}" fovy="{engine['overview_fovy_deg']}"/>
        <body name="yellow_block" pos="{vector([*engine['model_target_xy_m'], z])}"><freejoint name="block_pose"/>
          <geom name="yellow" type="box" size="{size}" mass="{common['cube_mass_kg']}" rgba="1 .82 .02 1"/></body>
        <body name="blue_block" pos="{vector([*common['blue_xy_m'], z])}"><freejoint/>
          <geom name="blue" type="box" size="{size}" mass="{common['cube_mass_kg']}" rgba=".05 .22 .8 1"/></body>
      </worldbody><actuator/>
    </mujoco>"""
    )
    add_roarm(scene, scene.find("worldbody"), description, engine)
    ET.indent(scene)
    ET.ElementTree(scene).write(destination)


def add_roarm(scene, parent_body, description, engine, prefix=""):
    """All model names are scoped per instance in an authored multi-arm scene."""
    from dozo.scenes.action_schema import POLICY_TCP
    source = ET.parse(description / "urdf/roarm_m3/roarm_m3.xacro")
    def vector(values):
        return " ".join(str(n) for n in values)
    bodies = {"world": parent_body}
    arm_actuators = 0
    gains = engine["position_gains"]
    for joint in source.findall("joint"):
        name = joint.find("child").get("link")
        unique = prefix + name
        parent = bodies[joint.find("parent").get("link")]
        origin = joint.find("origin")
        rotation = Rotation.from_euler(
            "xyz", list(map(float, origin.get("rpy").split()))
        )
        body = ET.SubElement(
            parent,
            "body",
            name=unique,
            pos=origin.get("xyz"),
            gravcomp="1",
            quat=" ".join(map(str, rotation.as_quat(scalar_first=True))),
        )
        bodies[name] = body
        if name == "hand_tcp":
            continue
        inertial = source.find(f"link[@name='{name}']/inertial")
        inertia = inertial.find("inertia")
        ET.SubElement(
            body,
            "inertial",
            pos=inertial.find("origin").get("xyz"),
            mass=inertial.find("mass").get("value"),
            fullinertia=" ".join(
                inertia.get(key) for key in ("ixx", "iyy", "izz", "ixy", "ixz", "iyz")
            ),
        )
        if joint.get("type") == "revolute":
            limit = joint.find("limit")
            interval = limit.get("lower") + " " + limit.get("upper")
            idx = arm_actuators
            arm_actuators += 1
            ET.SubElement(
                body,
                "joint",
                name=unique,
                type="hinge",
                axis=joint.find("axis").get("xyz"),
                range=interval,
                damping=str(engine["joint_damping"]),
                armature=str(engine["joint_armature"]),
            )
            max_force = engine["jaw_max_force_nm"] if idx == 5 else engine["arm_max_force_nm"]
            ET.SubElement(
                scene.find("actuator"),
                "position",
                name=unique,
                joint=unique,
                kp=str(gains[idx]),
                dampratio="1",
                ctrlrange=interval,
                forcerange=vector([-max_force, max_force]),
            )
        ET.SubElement(
            scene.find("asset"),
            "mesh",
            name=unique,
            scale=".001 .001 .001",
            file=str((description / "meshes/roarm_m3" / (name + ".stl")).resolve()),
        )
        # Use the finger surfaces separately so the concave opening stays open.
        hand = name in ("link5", "gripper_link")
        ET.SubElement(
            body,
            "geom",
            type="mesh",
            mesh=unique,
            rgba=".23 .27 .30 1",
            contype="0" if hand else "2",
            conaffinity="0" if hand else "1",
        )

    def pad(body, name, pos, size):
        ET.SubElement(
            bodies[body],
            "geom",
            type="box",
            name=prefix + name,
            pos=pos,
            size=size,
            rgba=".12 .13 .14 1",
        )

    pad("link5", "palm", "0 0 .04", ".014 .016 .027")
    pad("link5", "fixed_pad", "-.011 0 .114", ".001 .0045 .005")
    pad("gripper_link", "moving_pad", ".062 -.005 -.0188", ".005 .001 .0045")
    ET.SubElement(
        bodies[POLICY_TCP["parent_link"]],
        "site",
        name=prefix + "grasp",
        pos=vector(POLICY_TCP["translation_m"]),
        size=".001",
        rgba="0 0 0 0",
    )
