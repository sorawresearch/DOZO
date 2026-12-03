"""Run independently registered numerical adapters against native MuJoCo measurements."""
from contextlib import ExitStack
import json
from pathlib import Path
import os

import numpy as np

from .adapter_binding import observation, prepare_pin, verdict
from .capture import camera_recording, camera_report, write_json


def record_adapters(folder, plan, backend):
    with ExitStack() as resources:
        root = Path(os.environ["DOZO_SCENE_ROOT"]) if "DOZO_SCENE_ROOT" in os.environ else None
        pair = plan["adapter_pair"]
        predict, score = (prepare_pin(pair[role],resources,root) for role in ("controller","scorer"))
        return _record(folder,plan,backend,predict,score)


def _record(folder,plan,backend,predict,score):
    pair, cfg, robot = plan["adapter_pair"], plan["settings"], plan["robot_id"]
    controller, scorer = pair["controller"], pair["scorer"]
    bounds = backend.control_bounds()
    backend.reset(np.array([*plan["grasp"]["scene"]["home_arm_rad"], plan["grasp"]["motion"]["open_jaw_rad"]]))

    def measured():
        return {**backend.state(), "tcp_world_m": backend.tcp()[:3, 3].tolist()}

    state = initial = measured()
    source = next(iter(controller["manifest"]["inputs"]))
    with camera_recording(folder, cfg) as publish, (folder / "trace.jsonl").open("x") as trace:
        for step in range(pair["steps"]):
            values = observation(controller, state, robot, pair.get("object_id"))
            requested = predict({source: values})["targets"]
            applied = np.clip(requested, bounds[:, 0], bounds[:, 1])
            backend.advance(applied)
            state = measured()
            publish(backend.frame())
            row = dict(frame=step, dt_s=1/cfg["fps"], observation=values, requested_joints_rad=requested,
                       target_joints_rad=applied.tolist(), state=state)
            trace.write(json.dumps(row, allow_nan=False, separators=(",", ":")) + "\n")
            write_json(folder / "progress.json", dict(stage="Running controller", progress=(step+1)/pair["steps"]))
    terminal = observation(scorer, state, robot, pair.get("object_id"))
    result = verdict(score({next(iter(scorer["manifest"]["inputs"])): terminal})["score"][0], pair["pass_at"])
    write_json(folder / "report.json", dict(schema_version=1, scene_id=plan["scene"]["id"], mode="adapter",
               engine=plan["engine"], engine_version=backend.version, physics_hz=cfg["physics_hz"], render_fps=cfg["fps"],
               frames=pair["steps"], physics_steps_in_intervals=pair["steps"]*(cfg["physics_hz"]//cfg["fps"]),
               joint_bounds_rad=bounds.tolist(), object_state_initial=initial, object_state_final=state,
               terminal_observation=terminal, result=result, objects=backend.summary, camera=camera_report(plan)))
