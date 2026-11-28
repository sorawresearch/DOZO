"""Fit a MuJoCo contact damping ratio using sealed drop heights, without a renderer."""

import json
import math
import sys


def native_response(releases, profile):
    import mujoco
    import numpy as np
    from scipy.optimize import minimize_scalar

    dt = profile["timestep_s"]
    reference = profile["time_constant_s"]
    half = profile["box_edge_m"] / 2
    xml = f"""<mujoco><option timestep="{dt}" gravity="0 0 -{profile['gravity_m_s2']}" integrator="implicitfast" cone="elliptic"/>
      <worldbody><geom name="support" type="plane" size="1 1 .01"/>
        <body><freejoint/><geom name="box" type="box" size="{half} {half} {half}" mass="{profile['box_mass_kg']}"/></body>
      </worldbody><contact><pair name="contact" geom1="support" geom2="box" condim="4" solref="{reference} 1"/></contact></mujoco>"""
    model = mujoco.MjModel.from_xml_string(xml)

    def apex(row, ratio):
        data = mujoco.MjData(model)
        data.qpos[2] = row["release_height_m"] + half
        model.pair_solref[0] = [reference, ratio]
        previous, observed, touched, rising = 0., 0., False, False
        for _ in range(math.ceil((3*math.sqrt(2*row["release_height_m"]/profile["gravity_m_s2"])+.5)/dt)):
            mujoco.mj_step(model, data)
            height = float(data.qpos[2] - half)
            if data.ncon:
                touched = True
            if touched:
                if height > 0 and height > previous:
                    rising = True
                if rising and height < previous:
                    break
                observed = max(observed, height)
            previous = height
        return observed

    fits = [row for row in releases if row["split"] == "fit"]
    def loss(ratio):
        return np.mean([(apex(row, ratio)-row["observed_apex_m"])**2 for row in fits])
    bounds = profile["damping_ratio_range"]
    grid = np.linspace(*bounds, num=profile["coarse_steps"])
    best = int(np.argmin([loss(r) for r in grid]))
    interval = (grid[max(0,best-1)],grid[min(len(grid)-1,best+1)])
    optimum = minimize_scalar(loss, bounds=interval, method="bounded", options={"xatol": 1e-5})
    ratio = float(min((optimum.x, grid[best]), key=loss))
    trials = [dict(id=row["id"],split=row["split"],observed_apex_m=row["observed_apex_m"],
                   predicted_apex_m=apex(row,ratio),baseline_apex_m=apex(row,1.)) for row in releases]
    def rmse(key, split):
        return math.sqrt(np.mean([(r[key]-r["observed_apex_m"])**2 for r in trials if r["split"] == split]))
    model.pair_solref[0] = [reference,ratio]
    return dict(engine="mujoco", version=mujoco.__version__, pair_solref=[reference,ratio],
                readback_solref=[float(x) for x in model.pair_solref[0]], fit_apex_rmse_m=rmse("predicted_apex_m","fit"),
                holdout_apex_rmse_m=rmse("predicted_apex_m","holdout"),
                baseline_holdout_apex_rmse_m=rmse("baseline_apex_m","holdout"), trials=trials)


if __name__ == "__main__":
    packet = json.load(sys.stdin)
    print(json.dumps(native_response(packet["releases"], packet["profile"]), allow_nan=False))
