"""Load, validate and record the exact protocol for the simulated yellow-cube benchmark."""
import hashlib
import json
import math
import os
from pathlib import Path

from dozo.core.paths import CONFIG_DIR

CONFIG_PATH = CONFIG_DIR / "simulation/grasp.json"

# The schema describes units by field name and constrains dimensions at both engines' boundary.
# n = finite scalar, p = positive scalar, z = nonnegative scalar, i = positive integer.
_COMMON = {"physics_hz": "i", "render_fps": "i", "settle_steps": "i", "closed_jaw_rad": "n",
           "phase_seconds": "4p", "spawn_clearance_m": "z", "overview_position_m": "3n",
           "jpeg_quality": "i"}
_MASK = {"min_red": "z", "min_green_red_ratio": "p", "max_blue_green_ratio": "p", "area_px": "2i"}
_SCHEMA = {
    "schema_version": "i", "localizer_timeout_s": "p",
    "scene": {"image_size_px": "2i", "overhead_position_m": "3n", "cube_edge_m": "p", "cube_mass_kg": "p",
              "blue_xy_m": "2n", "home_arm_rad": "5n"},
    "motion": {"open_jaw_rad": "n", "approach_z_m": "p", "grasp_z_m": "p", "lift_z_m": "p", "hold_seconds": "p",
               "ik_axis_weights": "2p", "ik_position_tolerance_m": "p", "ik_axis_tolerance": "p"},
    "evaluation": {"min_lift_mm": "z", "min_bilateral_fraction": "z", "max_table_contact_steps": "u"},
    "isaac": {**_COMMON, "warmup_renders": "i", "approach_offset_xy_m": "2n", "target_xy_m": "2n",
              "initial_cube_z_range_m": "2p", "contact_threshold_n": "z", "overhead_focal_px": "p",
              "overview_look_at_m": "3n", "yellow_mask": _MASK, "solver_iterations": "2i",
              "friction": "2z", "contact_offset_m": "p", "arm_drive": "3z", "jaw_drive": "3z"},
    "mujoco": {**_COMMON, "target_xy_min_m": "2n", "target_xy_max_m": "2n", "model_target_xy_m": "2n",
               "overhead_fovy_deg": "p", "overview_fovy_deg": "p", "overview_xyaxes": "6n",
               "yellow_mask": {**_MASK, "min_green": "z"}, "solver_iterations": "i", "friction": "3z",
               "position_gains": "6p", "arm_max_force_nm": "p", "jaw_max_force_nm": "p",
               "joint_damping": "z", "joint_armature": "z"},
}


def _check(value, spec, key):
    if isinstance(spec, dict):
        if not isinstance(value, dict) or value.keys() != spec.keys():
            raise ValueError(f"{key} must contain exactly {', '.join(spec)}")
        for name, field in spec.items():
            _check(value[name], field, f"{key}.{name}")
        return
    if len(spec) == 2:
        if not isinstance(value, list) or len(value) != int(spec[0]):
            raise ValueError(f"{key} must contain {spec[0]} numbers")
        for item in value:
            _check(item, spec[1], key)
        return
    try:
        finite = type(value) in (float, int) and math.isfinite(value)
    except OverflowError:
        finite = False
    if (not finite
            or (spec in ("u", "i") and type(value) is not int)
            or (spec in ("i", "p") and value <= 0) or (spec in ("u", "z") and value < 0)):
        raise ValueError(f"Invalid numeric value for {key}")


def validate_grasp_settings(settings):
    """Reject partial snapshots, impossible camera/timebase relationships and invalid grading limits."""
    _check(settings, _SCHEMA, "grasp")
    s, m, e, isaac, mj = (settings[k] for k in ("scene", "motion", "evaluation", "isaac", "mujoco"))
    if (settings["schema_version"] != 1 or any(v % 2 for v in s["image_size_px"])
            or s["overhead_position_m"][2] <= s["cube_edge_m"] or e["min_bilateral_fraction"] > 1
            or min(m["approach_z_m"], m["lift_z_m"]) <= m["grasp_z_m"]
            or isaac["initial_cube_z_range_m"][0] >= isaac["initial_cube_z_range_m"][1]
            or max(mj["overhead_fovy_deg"], mj["overview_fovy_deg"]) >= 180
            or any(a > b for a, b in zip(mj["target_xy_min_m"], mj["target_xy_max_m"]))):
        raise ValueError("Invalid grasp schema, camera, motion, target bounds or evaluator settings")
    view = [target - eye for target, eye in zip(isaac["overview_look_at_m"], isaac["overview_position_m"])]
    x, y = mj["overview_xyaxes"][:3], mj["overview_xyaxes"][3:]
    if (math.hypot(*view[:2]) == 0 or
            all(x[i] * y[(i + 1) % 3] == x[(i + 1) % 3] * y[i] for i in range(3))):
        raise ValueError("Overview camera requires distinct, nonparallel view axes")
    for engine in (isaac, mj):
        mask = engine["yellow_mask"]
        durations = [*engine["phase_seconds"], m["hold_seconds"]]
        if (engine["physics_hz"] % engine["render_fps"] or engine["jpeg_quality"] > 100
                or engine["closed_jaw_rad"] >= m["open_jaw_rad"] or min(durations) * engine["physics_hz"] < 1
                or max(mask["min_red"], mask.get("min_green", 0)) > 255
                or mask["area_px"][0] > mask["area_px"][1]):
            raise ValueError("Invalid grasp camera cadence, mask, gripper or stage duration")
    return settings


def load_grasp_settings(path=None):
    """Direct CLI reads the canonical file. A web process supplies its saved launch plan."""
    filename = Path(path or os.environ.get("DOZO_GRASP_CONFIG") or CONFIG_PATH)
    with filename.open() as f:
        settings = json.load(f)
    if isinstance(settings, dict) and "grasp" in settings:
        settings = settings["grasp"]
    return validate_grasp_settings(settings)


def grasp_revision(settings):
    return hashlib.sha256(json.dumps(settings, separators=(",", ":"), sort_keys=True, allow_nan=False).encode()).hexdigest()


def archive_grasp_settings(directory, settings):
    """Publish the effective plan before initializing physics, also for failed runs."""
    revision = grasp_revision(settings)
    pending = directory / "grasp-config.tmp"
    pending.write_text(json.dumps(settings, indent=2, sort_keys=True) + "\n")
    pending.replace(directory / "grasp-config.json")
    return revision


def passed_grasp(evaluation, minimum_mm, bilateral_fraction, table_steps):
    return (minimum_mm >= evaluation["min_lift_mm"] and bilateral_fraction >= evaluation["min_bilateral_fraction"]
            and table_steps <= evaluation["max_table_contact_steps"])
