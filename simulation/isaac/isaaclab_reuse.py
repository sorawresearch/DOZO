"""Bind Isaac Lab to an archived authored scene in place, then replay one native motion."""

from importlib.metadata import version
import json
import os
from pathlib import Path
import sys
import traceback

ROOT = Path(os.environ.get("DOZO_ROOT", "/opt/dozo/current"))
sys.path.insert(0, str(ROOT / "runtime"))


def replay(folder, destination, job, plan, native_report):
    """The caller starts Isaac Lab AppLauncher before importing the simulator modules."""
    import numpy as np
    import torch
    from pxr import Usd, UsdGeom, UsdPhysics
    import isaaclab.sim as lab_sim
    from isaaclab.sim.utils.stage import get_current_stage, open_stage
    from isaaclab.actuators import ImplicitActuatorCfg
    from isaaclab.assets import Articulation, ArticulationCfg
    from dozo.training.vla_runs import file_digest, write

    usd = folder / "scene.usdc"
    if not open_stage(str(usd)):
        raise RuntimeError("Isaac Lab could not open the saved USD stage")
    stage = get_current_stage()
    physics = [
        str(prim.GetPath()) for prim in stage.Traverse() if prim.IsA(UsdPhysics.Scene)
    ]
    if len(physics) != 1:
        raise ValueError("Expected exactly one saved physics scene")
    cfg = plan["settings"]
    # Root stage can have more than one top-level prim and no defaultPrim.
    # Opening it preserves the existing physics scene, metres/up-axis and object placements.
    sim = lab_sim.SimulationContext(
        lab_sim.SimulationCfg(
            device="cpu",
            physics_prim_path=physics[0],
            dt=1 / cfg["physics_hz"],
            use_fabric=False,
        )
    )
    objects = {item["object_id"]: item for item in native_report["objects"]}
    for item in objects.values():
        if not stage.GetPrimAtPath(item["prim"]):
            raise ValueError("Object prim missing: " + item["prim"])
    selected = job["robot_id"]
    if selected not in objects or objects[selected]["kind"] != "robot":
        raise ValueError(
            "Select a completed Isaac demonstration with an articulated RoArm"
        )
    item = objects[selected]
    # spawn=None binds to the existing articulation. Leave stiffness and damping unset
    # so its native USD rotational drives supply those parameters.
    robot = Articulation(
        ArticulationCfg(
            prim_path=item["prim"],
            spawn=None,
            actuators={
                "native_drives": ImplicitActuatorCfg(
                    joint_names_expr=[".*"], stiffness=None, damping=None
                )
            },
        )
    )
    sim.reset()
    if robot.num_instances != 1:
        raise ValueError("Expected one articulated instance at the selected prim")
    indices = [robot.joint_names.index(name) for name in item["joints"]]
    initial = native_report["object_state_initial"]["joints_rad"][selected]
    q = torch.tensor(initial, dtype=torch.float32, device=sim.device).reshape(1, -1)
    robot.write_joint_state_to_sim(q, torch.zeros_like(q), joint_ids=indices)
    robot.set_joint_position_target(q, joint_ids=indices)
    robot.reset()
    robot.write_data_to_sim()
    for _ in range(cfg["settle_steps"]):
        sim.step(render=False)
        robot.update(sim.get_physics_dt())

    def measured():
        return robot.data.joint_pos[0, indices].detach().cpu().numpy().copy()

    root_before = robot.data.root_pos_w[0].detach().cpu().numpy().copy()
    usd_root = UsdGeom.Xformable(stage.GetPrimAtPath(item["prim"] + "/base_link"))
    source = Usd.Stage.Open(str(usd))
    original = UsdGeom.Xformable(
        source.GetPrimAtPath(str(usd_root.GetPath()))
    ).ComputeLocalToWorldTransform(Usd.TimeCode.Default())
    authored = np.array(original.ExtractTranslation())
    if np.linalg.norm(root_before - authored) > 0.001:
        raise RuntimeError("Isaac Lab changed the archived robot base position")
    episode = cfg["episodes"][0]["id"]
    rows = [
        json.loads(line) for line in (folder / "trace.jsonl").read_text().splitlines()
    ]
    rows = [row for row in rows if row["episode"] == episode]
    controls = [row["target_joints_rad"] for row in rows]
    if len(controls) != cfg["demo_frames"]:
        raise ValueError("Archived joint control count does not match this episode")
    readings = [measured()]
    for control in controls:
        target = torch.tensor(control, dtype=torch.float32, device=sim.device).reshape(
            1, -1
        )
        if list(target.shape) != [1, len(indices)] or not torch.isfinite(target).all():
            raise ValueError("Invalid recorded joint target")
        robot.set_joint_position_target(target, joint_ids=indices)
        robot.write_data_to_sim()
        for _ in range(cfg["physics_hz"] // cfg["fps"]):
            sim.step(render=False)
            robot.update(sim.get_physics_dt())
        readings.append(measured())
    measured_joints = np.stack(readings)
    base_range = float(np.ptp(measured_joints[:, 0]))
    # Both the native target and observed PhysX joint must change over the motion.
    target_range = float(np.ptp(np.array(controls)[:, 0]))
    if target_range <= 0 or base_range < 0.5 * target_range:
        raise RuntimeError("Isaac Lab did not reproduce the commanded base sweep")
    root_after = robot.data.root_pos_w[0].detach().cpu().numpy()
    if np.linalg.norm(root_after - authored) > 0.001:
        raise RuntimeError("The fixed robot base moved during the Lab rollout")
    native_q = np.array([row["state"]["joints_rad"][selected] for row in rows])
    # Both (T, J) arrays are ordered by the same post-step times and URDF joint names.
    errors = measured_joints[1:] - native_q
    write(
        destination,
        dict(
            schema_version=1,
            scene_id=job["scene_id"],
            scene_run_id=job["id"],
            native_stage_sha256=file_digest(usd),
            trace_sha256=file_digest(folder / "trace.jsonl"),
            isaaclab_version=version("isaaclab"),
            engine="Isaac Lab SimulationContext / PhysX",
            device=sim.device,
            physics_scene=physics[0],
            object_paths={k: v["prim"] for k, v in objects.items()},
            selected_robot=selected,
            joint_names=item["joints"],
            episode=episode,
            replayed_actions=len(controls),
            physics_steps=len(controls) * (cfg["physics_hz"] // cfg["fps"]),
            measured_joint_range_rad=np.ptp(measured_joints, axis=0).tolist(),
            initial_joints_rad=readings[0].tolist(),
            final_joints_rad=readings[-1].tolist(),
            native_joint_rmse_rad=np.sqrt(np.mean(errors**2, axis=0)).tolist(),
            max_native_joint_error_rad=float(np.max(np.abs(errors))),
            authored_base_m=authored.tolist(),
            base_before_m=root_before.tolist(),
            base_after_m=root_after.tolist(),
        ),
    )


if __name__ == "__main__":
    from dozo.scenes import SceneStore
    from dozo.scenes.runtime import run_folder, status, read, digest, file_digest

    folder = run_folder(ROOT, sys.argv[1])
    result = Path(sys.argv[2])
    if result.exists():
        raise FileExistsError("Choose a fresh result file")
    job = status(folder)
    if (
        job["state"] != "completed"
        or job["mode"] != "demonstrate"
        or job["engine"] != "isaac"
    ):
        raise ValueError(
            "Isaac Lab reuse requires a completed authored Isaac demonstrator run"
        )
    plan = read(folder / "plan.json")
    if (
        digest(plan) != job["plan_digest"]
        or file_digest(folder / "report.json") != job["report_sha256"]
    ):
        raise ValueError("The run plan or its native report has changed")
    store = SceneStore(ROOT)
    if store.get(job["scene_id"]) != plan["scene"]:
        raise ValueError("Saved scene differs from its admitted plan")
    for asset_id, where in plan["usd_files"].items():
        if (
            store.usd_path(plan["scene"]["assets"][asset_id]).resolve()
            != (ROOT / where).resolve()
        ):
            raise ValueError("Missing native USD dependency")
    from isaaclab.app import AppLauncher

    # Keep the application alive across the full replay. The wrapper owns a single
    # disposable container and locks the GPU until this process has exited.
    # The stage already contains the robot; use the bundled base Kit experience.
    # The default Lab experience requests a separately downloaded URDF importer.
    launcher = AppLauncher(
        headless=True, device="cpu", experience="isaacsim.exp.base.python.kit"
    )
    try:
        replay(folder, result, job, plan, read(folder / "report.json"))
        exit_code = 0
    except BaseException:
        traceback.print_exc()
        exit_code = 1
    # Kit 5.1 can deadlock in close_stage after the result has been fsynced.
    # This process has no pending render writers. Release tensors/contexts via
    # process exit and let docker --rm clean up its disposable container.
    sys.stderr.flush()
    sys.stdout.flush()
    os._exit(exit_code)
