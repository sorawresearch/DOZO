"""Fit kinetic friction and normal restitution from metric slide and drop trajectories."""

import math

from .assets import digest


def fit_sliding(observations, settings):
    """Fit one Coulomb coefficient across releases; use holdout motion only for scoring.

    Fit releases use their full tracks to estimate position and speed with
    independent deceleration. Holdout releases use the frozen coefficient and
    only their initialization samples to predict the unobserved suffix.
    Each release gets equal weight regardless of its sampling rate.
    """
    import numpy as np
    from scipy.optimize import minimize_scalar

    if not isinstance(observations, dict) or set(observations) != {"origin", "source", "trajectories"}:
        raise ValueError("Supply origin, source and independent sliding trajectories.")
    if observations["origin"] not in ("measured", "simulated"):
        raise ValueError("Declare the motion origin as measured or simulated.")
    source, rows = observations["source"], observations["trajectories"]
    if not isinstance(source, str) or not 1 <= len(source.strip()) <= 512:
        raise ValueError("Identify the source and measurement method of the motion tracks.")
    if not isinstance(rows, list) or not 2 <= len(rows) <= settings["max_tracks"]:
        raise ValueError("Use at least two independent releases and include fit and holdout splits.")
    tracks, fingerprints, names = [], set(), set()
    prefix = settings["initialization_samples"]
    gravity, bounds = settings["gravity_m_s2"], settings["friction_range"]

    def residual(t, x, v0, a):
        effective_t = np.minimum(t, v0 / a)
        return x - (v0*effective_t - 0.5*a*effective_t**2)

    def fit_state(t, x, a=None):
        def best(a):
            # Beyond this speed every predicted step exceeds its sampled step, so a faster release only fits worse.
            fastest = float(np.max(np.diff(x)/np.diff(t) + 0.5*a*(t[1:] + t[:-1])))
            # The variance leaves the start position free, since the first sample is as noisy as the rest.
            return minimize_scalar(lambda v: float(np.var(residual(t, x, v, a))), bounds=(0.0, fastest),
                                   method="bounded", options={"xatol":1e-9})
        if a is None:
            own = minimize_scalar(lambda a: best(a).fun, bounds=[gravity*mu for mu in bounds], method="bounded",
                                  options={"xatol":1e-7})
            if not own.success:
                raise ValueError("The release fit did not converge.")
            a = own.x
        velocity = best(a)
        if not velocity.success:
            raise ValueError("The initial speed fit did not converge.")
        v0 = float(velocity.x)
        # Stopping distance alone cannot identify or validate deceleration.
        # A frozen coefficient can predict motion even when the observed prefix is flat after release.
        if v0 <= a * t[1] or (len(x) > 2 and np.ptp(x[1:]) == 0):
            raise ValueError("Sample the moving release more frequently to determine or validate deceleration.")
        return v0, float(np.mean(residual(t, x, v0, a)))

    for row in rows:
        if not isinstance(row, dict) or set(row) != {"id", "split", "time_s", "position_m"}:
            raise ValueError("Each release needs an ID, split, time_s and signed position_m.")
        name, split = row["id"], row["split"]
        if (not isinstance(name, str) or not 1 <= len(name.strip()) <= 128 or name in names
                or split not in ("fit", "holdout")):
            raise ValueError("Use distinct release IDs and a fit or holdout split.")
        ts, xs = row["time_s"], row["position_m"]
        if (not isinstance(ts, list) or not isinstance(xs, list) or len(ts) != len(xs)
                or not prefix + 3 <= len(ts) <= settings["max_samples_per_track"]
                or not all(type(v) in (int, float) and abs(v) < 1e6 for v in [*ts, *xs])):
            raise ValueError("Use equal-length finite one-dimensional time and position arrays.")
        t = np.asarray(ts, dtype=float)
        x = np.asarray(xs, dtype=float) - xs[0]
        if t[0] != 0 or np.any(np.diff(t) <= 0):
            raise ValueError("Times must start at zero and increase strictly in seconds.")
        if x[prefix - 1] < 0:
            x = -x
        if x[prefix - 1] <= 0 or np.max(x) < settings["min_travel_m"]:
            raise ValueError("The initial samples must show forward motion and observable travel.")
        fingerprint = digest([np.round(t, 9).tolist(), np.round(x, 9).tolist()])
        if fingerprint in fingerprints:
            raise ValueError("The same trajectory cannot serve as an independent release.")
        names.add(name)
        fingerprints.add(fingerprint)
        tracks.append((name, split, t, x))
    if {r[1] for r in tracks} != {"fit", "holdout"}:
        raise ValueError("Reserve independent releases for fitting and validation.")

    def score(track, mu):
        name, _, t, x = track
        v0, start = states[name]
        return float(np.mean((residual(t, x, v0, mu*gravity)[prefix:] - start)**2))

    fitting = [track for track in tracks if track[1] == "fit"]
    states = {name: fit_state(t, x) for name, _, t, x in fitting}
    solution = minimize_scalar(lambda mu: sum(score(q, mu) for q in fitting)/len(fitting),
                               bounds=bounds, method="bounded", options={"xatol":1e-7})
    if not solution.success:
        raise ValueError("The slide fit did not converge.")
    mu = float(solution.x)
    per_track = []
    for track in tracks:
        name, split, t, x = track
        if split == "holdout":
            states[name] = fit_state(t[:prefix], x[:prefix], mu*gravity)
        per_track.append(dict(id=name, split=split, samples=len(t), initial_speed_m_s=states[name][0],
                              scored_samples=len(t)-prefix, rmse_m=math.sqrt(score(track, mu))))
    by_split = {s: math.sqrt(np.mean([r["rmse_m"]**2 for r in per_track if r["split"] == s]))
                for s in ("fit", "holdout")}
    # A boundary optimum suggests a mismatch between the selected contact model and observations.
    accepted = (bounds[0]+1e-5 < mu < bounds[1]-1e-5
                and all(r["rmse_m"] <= settings["max_track_rmse_m"] for r in per_track))
    return dict(schema="dozo.physics.level_slide.v1", input_sha256=digest(observations), origin=observations["origin"],
                source=source, sliding_friction=mu, fit_rmse_m=float(by_split["fit"]),
                holdout_rmse_m=float(by_split["holdout"]), per_trajectory=per_track,
                accepted=bool(accepted), acceptance_rmse_m=settings["max_track_rmse_m"],
                initialization_samples=prefix, gravity_m_s2=gravity)


def fit_bounce(observations, settings, root=None):
    """Estimate normal restitution from metric drop/rebound video tracks.

    Input height is the bottom-to-support clearance, not the tracked centre's
    absolute world Z. The object must start at rest and the track must extend
    beyond the first rebound apex. Use the release height to predict a held-out
    apex before comparing it with the observed rebound.
    """
    import importlib.util
    import json
    from pathlib import Path
    import subprocess
    import numpy as np

    if not isinstance(observations, dict) or set(observations) != {"origin","source","trajectories"}:
        raise ValueError("A drop dataset needs origin, source, and independent trajectories.")
    source, origin, rows = (observations[k] for k in ("source", "origin", "trajectories"))
    if (origin not in ("measured", "simulated") or not isinstance(source,str) or not 1 <= len(source.strip()) <= 512
            or not isinstance(rows,list) or not 2 <= len(rows) <= settings["max_tracks"]):
        raise ValueError("Identify the drop data source and provide fit and holdout releases.")
    names, hashes, releases = set(), set(), []
    gravity = settings["mujoco"]["gravity_m_s2"]
    for row in rows:
        if not isinstance(row,dict) or set(row) != {"id","split","time_s","height_m"}:
            raise ValueError("Each drop needs an ID, split, time_s and height_m above the support.")
        name, split, ts, hs = (row[k] for k in ("id","split","time_s","height_m"))
        if (not isinstance(name,str) or not 1 <= len(name.strip()) <= 128 or name in names or split not in ("fit","holdout")
                or not isinstance(ts,list) or not isinstance(hs,list) or len(ts)!=len(hs)
                or not 9 <= len(ts) <= settings["max_samples_per_track"]
                or not all(type(v) in (int,float) and abs(v)<1e6 for v in [*ts,*hs])):
            raise ValueError("Use distinct release IDs and aligned, finite one-dimensional drop samples.")
        t, h = np.asarray(ts,dtype=float), np.asarray(hs,dtype=float)
        if t[0]!=0 or np.any(np.diff(t)<=0) or not settings["min_release_height_m"] <= h[0] <= settings["max_release_height_m"]:
            raise ValueError("Start each drop at time zero from a known, bounded clearance above the support.")
        fingerprint = digest([np.round(t,9).tolist(),np.round(h,9).tolist()])
        if fingerprint in hashes:
            raise ValueError("A repeated drop trajectory cannot validate the fit.")
        names.add(name)
        hashes.add(fingerprint)
        hits = np.flatnonzero((h[1:-1] <= h[:-2]) & (h[1:-1] < h[2:]) &
                              (np.abs(h[1:-1]) <= settings["contact_tolerance_m"])) + 1
        if not len(hits):
            raise ValueError("The observed drop must contain a resolved support impact and rebound.")
        hit = int(hits[0])
        if hit < 3 or t[hit] > 1.35*math.sqrt(2*h[0]/gravity) or t[hit] < .75*math.sqrt(2*h[0]/gravity):
            raise ValueError("The time to first contact is inconsistent with a metric drop released from rest.")
        maxima = np.flatnonzero((h[1:-1]>h[:-2]) & (h[1:-1]>=h[2:]))+1
        peak = next((int(i) for i in maxima if i > hit and h[i] > settings["contact_tolerance_m"]), None)
        if peak is None:
            raise ValueError("Include the first complete, measurable rebound apex.")
        # Interpolate the apex with a local gravity parabola. Reject a peak
        # outside its two bracketing frames (a cusp or a mislabeled event).
        times = t[peak-1:peak+2]-t[peak]
        v, z = np.polyfit(times,h[peak-1:peak+2]+.5*gravity*times**2,1)
        apex = float(z+v*v/(2*gravity)) if times[0] <= v/gravity <= times[2] else float(h[peak])
        if not 0 < apex <= h[0]*1.01:
            raise ValueError("Rebound energy exceeds the passive drop model.")
        releases.append(dict(id=name,split=split,release_height_m=float(h[0]),observed_apex_m=apex))
    fits = [row for row in releases if row["split"]=="fit"]
    if not fits or not any(row["split"]=="holdout" for row in releases):
        raise ValueError("Reserve independent drops for fitting and validation.")
    energy = sum(r["release_height_m"]*r["observed_apex_m"] for r in fits)/sum(r["release_height_m"]**2 for r in fits)
    coefficient = min(1.,math.sqrt(energy))
    def rmse(split):
        return math.sqrt(np.mean([(coefficient**2*r["release_height_m"]-r["observed_apex_m"])**2
                                  for r in releases if r["split"]==split]))
    native_profile = settings["mujoco"]
    runner = Path(root) / ".mujoco-venv/bin/python" if root else None
    if runner and runner.is_file():
        # The research gateway keeps its native physics environment separate. Execute
        # only the installed CPU solver script with bounded validated observations.
        try:
            output = subprocess.run([str(runner),"-I",str(Path(__file__).with_name("native_restitution.py"))],
                input=json.dumps(dict(releases=releases,profile=native_profile)),text=True,
                capture_output=True,timeout=native_profile["timeout_s"],check=True)
        except (subprocess.SubprocessError,OSError) as exc:
            raise ValueError("The native drop solver could not complete the configured fit.") from exc
        native = json.loads(output.stdout)
    elif importlib.util.find_spec("mujoco"):
        from .native_restitution import native_response
        native = native_response(releases,native_profile)
    else:
        raise ValueError("Install the scene editor's MuJoCo runtime before fitting rebound material.")
    tolerance = settings["max_apex_error_m"]
    accepted = (all(abs(r["predicted_apex_m"]-r["observed_apex_m"]) <= tolerance for r in native["trials"])
                and all(abs(coefficient**2*r["release_height_m"]-r["observed_apex_m"]) <= tolerance for r in releases))
    return dict(schema="dozo.physics.passive_drop.v1",origin=origin,source=source,input_sha256=digest(observations),
                restitution=coefficient,fit_apex_rmse_m=rmse("fit"),holdout_apex_rmse_m=rmse("holdout"),
                accepted=bool(accepted),max_apex_error_m=tolerance,native=native)


def fit_contact(observations, profile, root=None):
    """Fit sliding friction and, when bounce tracks are supplied, require both fits to pass."""
    if not isinstance(observations, dict):
        raise ValueError("Supply a contact calibration observation object.")
    slide = {k:v for k,v in observations.items() if k != "bounce"}
    result = fit_sliding(slide, profile["slide_fit"])
    if "bounce" in observations:
        bounce = fit_bounce(observations["bounce"],profile["bounce_fit"],root)
        result.update(schema="dozo.physics.surface_contact.v1", input_sha256=digest(observations), bounce=bounce,
                      restitution=bounce["restitution"], accepted=result["accepted"] and bounce["accepted"])
    return result
