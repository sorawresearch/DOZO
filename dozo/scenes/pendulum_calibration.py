"""Estimate effective length from independent, unforced, vertical pendulum releases."""

import math

from .assets import digest


def fit_pendulum(observations, settings):
    """Crossings delimit whole periods; correct each period for its measured amplitude.

    Each release has equal weight in fitting the single effective length. The API
    accepts a separately measured geometric length for comparison after fitting.
    A distributed bob or arm can have an effective length different from that distance.
    """
    import numpy as np
    from scipy.special import ellipk

    required = {"origin", "source", "trajectories"}
    if not isinstance(observations, dict) or not required <= observations.keys() <= required | {"gravity_m_s2", "reference_length_m"}:
        raise ValueError("Supply the pendulum data source, origin and independent releases.")
    source, origin, tracks = (observations[k] for k in ("source", "origin", "trajectories"))
    if (origin not in ("measured", "simulated") or not isinstance(source, str) or not 1 <= len(source.strip()) <= 512
            or not isinstance(tracks, list) or not 2 <= len(tracks) <= settings["max_tracks"]):
        raise ValueError("Identify the source of separate fitting and held-out pendulum releases.")
    gravity = observations.get("gravity_m_s2", settings["gravity_m_s2"])
    reference = observations.get("reference_length_m")
    if type(gravity) not in (int, float) or not 9 <= gravity <= 10.5:
        raise ValueError("Supply a terrestrial gravitational acceleration in metres/second squared.")
    if reference is not None and (type(reference) not in (int, float) or not 0 < reference <= 100):
        raise ValueError("Supply a positive reference length in metres.")
    fingerprints, ids, trials = set(), set(), []
    for row in tracks:
        if not isinstance(row, dict) or set(row) != {"id", "split", "time_s", "angle_rad"}:
            raise ValueError("A pendulum release needs an ID, split, time_s and angle_rad.")
        name, split, ts, angles = (row[k] for k in ("id", "split", "time_s", "angle_rad"))
        if (not isinstance(name, str) or not 1 <= len(name.strip()) <= 128 or name in ids
                or split not in ("fit", "holdout") or not isinstance(ts, list) or not isinstance(angles, list)
                or len(ts) != len(angles) or not 32 <= len(ts) <= settings["max_samples_per_track"]
                or not all(type(v) in (int, float) and abs(v) < 1e6 for v in [*ts,*angles])):
            raise ValueError("Use distinct releases and aligned finite time and angle vectors.")
        t = np.asarray(ts, dtype=float)
        a = np.asarray(angles, dtype=float)
        if t[0] != 0 or np.any(np.diff(t) <= 0):
            raise ValueError("Sampling times must start at zero and increase strictly.")
        a -= (np.quantile(a, .99) + np.quantile(a, .01)) / 2  # Sensor-origin offset cancels across full periods.
        if np.max(np.abs(a)) >= settings["max_excursion_rad"]:
            raise ValueError("Use an oscillating pendulum within the configured excursion limit.")
        fingerprint = digest([np.round(t, 8).tolist(), np.round(a, 8).tolist()])
        if fingerprint in fingerprints:
            raise ValueError("A repeated pendulum trajectory cannot validate a fit.")
        fingerprints.add(fingerprint)
        ids.add(name)
        crossing = np.flatnonzero((a[:-1] <= 0) & (a[1:] > 0))
        times = t[crossing] - a[crossing] * (t[crossing+1]-t[crossing]) / (a[crossing+1]-a[crossing])
        period, factors = [], []
        for i, j, duration in zip(crossing[:-1], crossing[1:], np.diff(times)):
            if j-i < settings["min_samples_per_period"]:
                raise ValueError("Resolve more samples per oscillation, or remove spurious crossings.")
            amplitude = float(np.ptp(a[i:j+1])) / 2
            if amplitude < settings["min_excursion_rad"]:
                continue
            period.append(float(duration))
            factors.append(float(4 * ellipk(math.sin(amplitude/2)**2)))
        if len(period) < settings["min_complete_periods"]:
            raise ValueError("Each release must resolve several complete periods above the sensor noise floor.")
        trials.append((name, split, np.asarray(period), np.asarray(factors)))
    if {r[1] for r in trials} != {"fit", "holdout"}:
        raise ValueError("Reserve independent releases for both fitting and validation.")
    # T = 4 K(sin²(A/2)) sqrt(L/g). Medians resist timing jitter in the rotary sensor.
    timescale = float(np.mean([np.median(period / factor) for _, split, period, factor in trials if split == "fit"]))
    length = gravity * timescale**2
    metrics = [dict(id=name, split=split, complete_periods=len(period), observed_period_s=float(np.mean(period)),
                    predicted_period_s=float(np.mean(factor * timescale)),
                    period_rmse_s=float(np.sqrt(np.mean((period-factor*timescale)**2))))
               for name, split, period, factor in trials]
    def rmse(split):
        return math.sqrt(np.mean([r["period_rmse_s"]**2 for r in metrics if r["split"] == split]))
    result = dict(schema="dozo.physics.pendulum_length.v1", origin=origin, source=source, input_sha256=digest(observations),
                  gravity_m_s2=gravity, effective_length_m=length, fit_period_rmse_s=rmse("fit"),
                  holdout_period_rmse_s=rmse("holdout"), per_trajectory=metrics,
                  accepted=all(r["period_rmse_s"] <= settings["max_period_rmse_s"] for r in metrics))
    if reference is not None:
        result.update(reference_length_m=reference, reference_difference_m=length-reference)
    return result
