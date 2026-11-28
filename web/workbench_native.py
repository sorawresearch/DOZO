"""Find and identify native command-line outputs without walking frame or asset trees."""

import json
import re
import stat

# A web-facing ID uses one token per real directory. The separator is excluded
# from directory names. Two bounded components also fit one POSIX trash marker.
PART = r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,110}"
CLI_ID = rf"cli~{PART}(?:~{PART})?"


def read(path):
    try:
        value = json.loads(path.read_bytes())
    except (OSError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


def stat_as(path, kind):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return None
    return info if kind(info.st_mode) else None


def regular(path):
    return stat_as(path, stat.S_ISREG)


def directory(path):
    return stat_as(path, stat.S_ISDIR)


def campaign(path):
    return regular(path / "summary.json") or regular(path / "protocol.json")


def cli_ids(archives):
    for path in archives.glob("*"):
        if path.name.startswith("web-") or not re.fullmatch(PART, path.name) or not directory(path):
            continue
        if campaign(path):
            for child in path.iterdir():
                if re.fullmatch(PART, child.name) and directory(child):
                    yield "cli~" + path.name + "~" + child.name
        else:
            yield "cli~" + path.name


def cli_folder(archives, run_id):
    """Validate the entire ancestry even when serving an ID supplied directly."""
    if not re.fullmatch(CLI_ID, run_id):
        return None
    names = run_id.split("~")[1:]
    parent = archives / names[0]
    if names[0].startswith("web-") or not directory(parent):
        return None
    if len(names) == 1:
        return parent if not campaign(parent) else None
    child = parent / names[1]
    return child if campaign(parent) and directory(child) else None


def identify_cli(folder, result):
    """Only attribute a method where its artifacts identify the implementation."""
    # The local Isaac policy writes provenance before requesting its first action, so
    # even in-progress and budget-censored trials can retain the correct method.
    manifest = folder / "policy_manifest.json"
    if regular(folder / "scene.usdc") and regular(manifest):
        if read(manifest).get("implementation") == "agentic_policy_base":
            return "isaac-grasp", "yellow_cube_grasp", "Agentic Policy Base"

    # Both grasp writers finalize a named scene file and record measured lift.
    if "minimum_hold_lift_mm" in result and "open_jaw_control" in result:
        isaac = regular(folder / "scene.usdc") and "Isaac" in str(result.get("engine", ""))
        mujoco = regular(folder / "scene.xml")
        if isaac or mujoco:
            method = "Open-jaw control" if result["open_jaw_control"] else "Grasp controller"
            if result.get("model") and not result["open_jaw_control"]:
                method = "Model target + grasp controller"
            return ("isaac-grasp" if isaac else "mujoco", "yellow_cube_grasp", method)

    # Native RoboDojo outputs carry an episode identity (manifest/result) and
    # a simulator subdirectory. Replays may only have the final episode result.
    if not directory(folder / "sim"):
        return None
    task = result.get("task")
    manifest_path = folder / "manifest.json"
    if not task and regular(manifest_path):
        case = read(manifest_path).get("case", {})
        task = case.get("task") if isinstance(case, dict) else None
    if not isinstance(task, str) or not task:
        return None
    if not (regular(manifest_path) or "native_success" in result):
        return None
    if result.get("implementation") == "agentic_policy_base":
        return "agentic", task, "Agentic Policy Base"
    if result.get("implementation") == "dozo.agentic_robotics":
        return "agentic", task, "DOZO agentic loop"
    if result.get("implementation") in ("cyphai.agentic_robotics", "phai.agentic_robotics"):
        # Historical method families retain the name saved before the DOZO release.
        return "agentic", task, "CyPhAI agentic loop"
    if directory(folder / "policy") and regular(folder / "run_config.json"):
        return "policy", task, "Archived external policy"
    if result.get("reason") == "engineering_smoke" or regular(folder / "smoke.json"):
        return "preview", task, "Engineering smoke test"
    if result.get("reason") == "engineering_visualization":
        return "preview", task, "Camera preview"
    comparison = folder / "comparison.json"
    if regular(comparison):
        report = read(comparison)
        if report.get("model_calls") == 0 and "replay_controls_per_turn" in report:
            return "preview", task, "Fixed-action replay"
    # Startup failures can leave only a manifest. The simulator and case are
    # known, but a folder name alone cannot establish what method was running.
    return "preview", task, "RoboDojo run (method unrecorded)"


def unfinalized_update(folder):
    """Look at normal writer outputs without walking observations or trusting container PIDs."""
    stamps = [directory(folder), directory(folder / "sim"), regular(folder / "progress.json"),
              regular(folder / "turns.jsonl"), regular(folder / "manifest.json")]
    if directory(folder / "sim"):
        stamps.extend((regular(folder / "sim/server.log"), regular(folder / "sim/video-frames.jsonl"),
                       directory(folder / "sim/observations")))
    return max((item.st_mtime for item in stamps if item), default=0)
