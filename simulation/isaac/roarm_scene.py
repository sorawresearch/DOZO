"""Create the joint-driven RoArm and tabletop directly in Isaac's USD/PhysX scene."""

import numpy as np
import os
from pathlib import Path
from xml.etree import ElementTree as ET
from scipy.spatial.transform import Rotation
from scipy.optimize import least_squares
from dozo.scenes.action_schema import POLICY_TCP
from scene_materials import bind_physics
from pxr import Gf, PhysxSchema, UsdGeom, UsdLux, UsdPhysics, UsdShade, Vt

ROOT = Path(os.environ.get("DOZO_ROOT", "/opt/dozo/current"))
ARM = "/World/RoArm"
PAD_PATHS = [ARM + "/link5/fixed_pad", ARM + "/gripper_link/moving_pad", "/World/Table"]


def quat(rotation):
    x, y, z, w = rotation.as_quat()
    return Gf.Quatf(w, x, y, z)


def mesh_from_stl(stage, path, source):
    # The pinned Waveshare CAD package ships binary STL in millimetres.
    dtype = np.dtype(
        [("normal", "<f4", 3), ("vertices", "<f4", (3, 3)), ("attribute", "<u2")]
    )
    triangles = np.fromfile(source, dtype=dtype, offset=84)
    vertices, indices = np.unique(
        triangles["vertices"].reshape(-1, 3), axis=0, return_inverse=True
    )
    mesh = UsdGeom.Mesh.Define(stage, path)
    mesh.CreatePointsAttr(Vt.Vec3fArray.FromNumpy(vertices * 0.001))
    mesh.CreateFaceVertexCountsAttr(
        Vt.IntArray.FromNumpy(np.full(len(triangles), 3, np.int32))
    )
    mesh.CreateFaceVertexIndicesAttr(Vt.IntArray.FromNumpy(indices.astype(np.int32)))
    mesh.CreateSubdivisionSchemeAttr("none")
    mesh.CreateDisplayColorAttr([(0.17, 0.22, 0.25)])


def box(stage, path, pos, size, color, material, offset, mass=None):
    prim = UsdGeom.Cube.Define(stage, path)
    prim.CreateSizeAttr(1)
    prim.AddTranslateOp().Set(Gf.Vec3d(*pos))
    prim.AddScaleOp().Set(Gf.Vec3f(*size))
    prim.CreateDisplayColorAttr([color])
    body = prim.GetPrim()
    UsdPhysics.CollisionAPI.Apply(body)
    collision = PhysxSchema.PhysxCollisionAPI.Apply(body)
    collision.CreateContactOffsetAttr(offset)
    collision.CreateRestOffsetAttr(0)
    bind_physics(body, material)
    if mass:
        UsdPhysics.RigidBodyAPI.Apply(body)
        UsdPhysics.MassAPI.Apply(body).CreateMassAttr(mass)
    return prim


def setup(stage, settings):
    scene, engine = settings["scene"], settings["isaac"]
    edge, mass_kg = scene["cube_edge_m"], scene["cube_mass_kg"]
    center_z = edge / 2 + engine["spawn_clearance_m"]
    offset = engine["contact_offset_m"]
    width, height = scene["image_size_px"]
    top = np.asarray(scene["overhead_position_m"])
    UsdGeom.SetStageUpAxis(stage, UsdGeom.Tokens.z)
    material = UsdShade.Material.Define(stage, "/World/ContactMaterial")
    friction = UsdPhysics.MaterialAPI.Apply(material.GetPrim())
    friction.CreateDynamicFrictionAttr(engine["friction"][0])
    friction.CreateStaticFrictionAttr(engine["friction"][1])
    friction.CreateRestitutionAttr(0)
    box(
        stage,
        "/World/Table",
        (0.15, 0, -0.015),
        (0.85, 0.66, 0.03),
        (0.21, 0.27, 0.29),
        material, offset,
    )
    box(
        stage,
        "/World/Yellow",
        (*engine["target_xy_m"], center_z),
        (edge,) * 3,
        (0.95, 0.62, 0.003),
        material, offset,
        mass_kg,
    )
    box(
        stage,
        "/World/Blue",
        (*scene["blue_xy_m"], center_z),
        (edge,) * 3,
        (0.012, 0.09, 0.75),
        material, offset,
        mass_kg,
    )
    UsdLux.DomeLight.Define(stage, "/World/Light").CreateIntensityAttr(750)
    sun = UsdLux.DistantLight.Define(stage, "/World/Sun")
    sun.CreateIntensityAttr(1500)
    sun.AddRotateXYZOp().Set((30, -25, 0))

    transforms, limits, names = add_roarm(stage, ARM, ROOT / "mujoco/description", np.eye(4), engine, material)
    for name, eye, look, up in [
        ("Overhead", top, top - [0, 0, 1], (0, 1, 0)),
        ("Overview", engine["overview_position_m"], engine["overview_look_at_m"], (0, 0, 1)),
    ]:
        camera = UsdGeom.Camera.Define(stage, "/World/" + name)
        camera.AddTransformOp().Set(
            Gf.Matrix4d()
            .SetLookAt(Gf.Vec3d(*eye), Gf.Vec3d(*look), Gf.Vec3d(*up))
            .GetInverse()
        )
        camera.CreateClippingRangeAttr((0.01, 3.0))
        camera.CreateFocalLengthAttr(10)
        camera.CreateHorizontalApertureAttr(width * 10 / engine["overhead_focal_px"])
        camera.CreateVerticalApertureAttr(height * 10 / engine["overhead_focal_px"])
    return transforms, np.array(limits), names


def add_roarm(stage, arm_path, desc, world_from_root, engine, material):
    """Build one independently driven, world-anchored URDF articulation."""
    offset = engine["contact_offset_m"]
    source = ET.parse(desc / "urdf/roarm_m3/roarm_m3.xacro")
    UsdGeom.Xform.Define(stage, arm_path)
    UsdPhysics.ArticulationRootAPI.Apply(stage.GetPrimAtPath(arm_path))
    phys = PhysxSchema.PhysxArticulationAPI.Apply(stage.GetPrimAtPath(arm_path))
    phys.CreateSolverPositionIterationCountAttr(engine["solver_iterations"][0])
    phys.CreateSolverVelocityIterationCountAttr(engine["solver_iterations"][1])
    transforms, limits, names = [], [], []
    base = world_from_root.copy()
    for spec in source.findall("joint"):
        name = spec.find("child").get("link")
        if name == "hand_tcp":
            continue
        origin = spec.find("origin")
        pos = np.fromstring(origin.get("xyz"), sep=" ")
        rot = Rotation.from_euler("xyz", np.fromstring(origin.get("rpy"), sep=" "))
        local = np.eye(4)
        local[:3, 3], local[:3, :3] = pos, rot.as_matrix()
        base = base @ local
        path = arm_path + "/" + name
        link = UsdGeom.Xform.Define(stage, path)
        link.AddTranslateOp().Set(Gf.Vec3d(*base[:3, 3]))
        link.AddOrientOp(UsdGeom.XformOp.PrecisionFloat).Set(
            quat(Rotation.from_matrix(base[:3, :3]))
        )
        UsdPhysics.RigidBodyAPI.Apply(link.GetPrim())
        inertial = source.find(f"link[@name='{name}']/inertial")
        mass = UsdPhysics.MassAPI.Apply(link.GetPrim())
        mass.CreateMassAttr(float(inertial.find("mass").get("value")))
        mass.CreateCenterOfMassAttr(
            Gf.Vec3f(*np.fromstring(inertial.find("origin").get("xyz"), sep=" "))
        )
        inertia = inertial.find("inertia")
        mass.CreateDiagonalInertiaAttr(
            Gf.Vec3f(*(float(inertia.get(k)) for k in ("ixx", "iyy", "izz")))
        )
        mesh_from_stl(stage, path + "/CAD", desc / "meshes/roarm_m3" / (name + ".stl"))
        revolute = spec.get("type") == "revolute"
        joint_type = UsdPhysics.RevoluteJoint if revolute else UsdPhysics.FixedJoint
        joint = joint_type.Define(stage, arm_path + "/j_" + name)
        if revolute:
            joint.CreateBody0Rel().SetTargets(
                [arm_path + "/" + spec.find("parent").get("link")]
            )
            if not np.allclose(
                np.fromstring(spec.find("axis").get("xyz"), sep=" "), [0, 0, 1]
            ):
                raise ValueError("Unexpected RoArm joint axis")
            joint.CreateAxisAttr("Z")
            bounds = [float(spec.find("limit").get(k)) for k in ("lower", "upper")]
            joint.CreateLowerLimitAttr(np.degrees(bounds[0]))
            joint.CreateUpperLimitAttr(np.degrees(bounds[1]))
            drive = UsdPhysics.DriveAPI.Apply(joint.GetPrim(), "angular")
            finger = name == "gripper_link"
            stiffness, damping, force = engine["jaw_drive"] if finger else engine["arm_drive"]
            drive.CreateStiffnessAttr(np.deg2rad(stiffness))
            drive.CreateDampingAttr(np.deg2rad(damping))
            drive.CreateMaxForceAttr(force)
            limits.append(bounds)
            names.append("j_" + name)
        joint.CreateBody1Rel().SetTargets([path])
        # A fixed root joint connects to the world, so its parent anchor must
        # follow the authored base placement. Other joint anchors are link-local.
        anchor = local if revolute else world_from_root @ local
        joint.CreateLocalPos0Attr(Gf.Vec3f(*anchor[:3, 3]))
        joint.CreateLocalRot0Attr(quat(Rotation.from_matrix(anchor[:3, :3])))
        transforms.append(local)
    box(
        stage,
        arm_path + "/link5/fixed_pad",
        (-0.011, 0, 0.114),
        (0.002, 0.009, 0.010),
        (0.09,) * 3,
        material, offset,
    )
    box(
        stage,
        arm_path + "/gripper_link/moving_pad",
        (0.062, -0.005, -0.0188),
        (0.010, 0.002, 0.009),
        (0.09,) * 3,
        material, offset,
    )

    return transforms, np.array(limits), names


def inverse(transforms, limits, xy, z, seed, motion):
    def error(q):
        pose = transforms[0]
        for origin, angle in zip(transforms[1:], q):
            turn = np.eye(4)
            turn[:3, :3] = Rotation.from_euler("z", angle).as_matrix()
            pose = pose @ origin @ turn
        tcp = pose[:3, 3] + pose[:3, :3] @ POLICY_TCP["translation_m"]
        return np.r_[
            tcp - [*xy, z],
            motion["ik_axis_weights"][0] * (pose[:3, 2] - [0, 0, -1]),
            motion["ik_axis_weights"][1] * (pose[:3, 0] - [1, 0, 0]),
        ]

    fit = least_squares(error, seed, bounds=limits[:5].T)
    if (
        np.linalg.norm(error(fit.x)[:3]) > motion["ik_position_tolerance_m"]
        or np.max(np.abs(error(fit.x)[3:])) > motion["ik_axis_tolerance"]
    ):
        raise ValueError("Target outside reachable simulated workspace")
    return fit.x
