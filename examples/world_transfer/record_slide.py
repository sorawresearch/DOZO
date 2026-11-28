"""Record separate unforced, level native MuJoCo box slides for calibration and validation."""

import argparse
import json
from pathlib import Path

import mujoco


def record(mu):
    xml = f"""<mujoco><option timestep="0.0005" gravity="0 0 -9.81" integrator="implicitfast" cone="elliptic"/>
      <worldbody><geom name="floor" type="plane" size="1 1 .01"/>
        <body pos="0 0 .01"><freejoint/><geom name="box" type="box" size=".012 .012 .01" mass=".009"/></body>
      </worldbody><contact><pair geom1="floor" geom2="box" condim="4" friction="{mu} {mu} .005 .0001 .0001"/></contact>
      </mujoco>"""
    model = mujoco.MjModel.from_xml_string(xml)
    records = []
    for name, split, speed in (("release-a", "fit", .72), ("release-b", "fit", .94),
                               ("release-c", "holdout", -.87), ("release-d", "holdout", 1.08)):
        data = mujoco.MjData(model)
        mujoco.mj_step(model, data, nstep=200)
        data.qvel[0] = speed
        times, positions = [], []
        for frame in range(37):
            times.append(frame*.01)
            positions.append(round(float(data.qpos[0]), 9))
            mujoco.mj_step(model, data, nstep=20)
        records.append(dict(id=name, split=split, time_s=times, position_m=positions))
    return dict(origin="simulated", source=f"MuJoCo {mujoco.__version__}; native unforced box slide; 2 kHz physics, 100 Hz x position",
                trajectories=records)


def drops(ratio):
    xml = f"""<mujoco><option timestep=".002" gravity="0 0 -9.81" integrator="implicitfast" cone="elliptic"/>
      <worldbody><geom name="support" type="plane" size="1 1 .01"/>
        <body><freejoint/><geom name="box" type="box" size=".01 .01 .01" mass=".009"/></body>
      </worldbody><contact><pair geom1="support" geom2="box" condim="4" solref=".018 {ratio}"/></contact>
      </mujoco>"""
    model = mujoco.MjModel.from_xml_string(xml)
    rows = []
    for index, height in enumerate([.08,.12,.09,.145]):
        data = mujoco.MjData(model)
        data.qpos[2] = height+.01
        ts, hs = [], []
        for frame in range(190):
            ts.append(round(frame*.002,6))
            hs.append(round(float(data.qpos[2]-.01),8))
            mujoco.mj_step(model,data)
        rows.append(dict(id=f"drop-{index+1}",split="fit" if index<2 else "holdout",time_s=ts,height_m=hs))
    return dict(origin="simulated",source=f"MuJoCo {mujoco.__version__}; independent vertical box drops, 500 Hz height",
                trajectories=rows)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--friction", type=float, default=.48)
    parser.add_argument("--with-bounce", action="store_true", help="Include the independent native drop captures.")
    parser.add_argument("--damping-ratio", type=float, default=.32)
    args = parser.parse_args()
    if not 0.01 < args.friction < 2:
        parser.error("Use a positive coefficient inside the registered fitting range.")
    observations = record(args.friction)
    if args.with_bounce:
        observations["bounce"] = drops(args.damping_ratio)
    args.output.write_text(json.dumps(observations, separators=(",", ":"), allow_nan=False) + "\n")
