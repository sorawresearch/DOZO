"""Stage first-party Python modules and profiles in the addressed host layout."""

import json
import os
import re
from pathlib import Path
from shutil import copy2
import sys


ROOT = Path(__file__).resolve().parents[1]
OPERATOR_PROFILES = {"configs/research/workbench.overrides.json", "configs/project/listener.local.json", "configs/project/site.local.json"}
# The only local policy entry point is hardware.deployment.physical_trial. Its SSH peer owns model
# inference. Keep the execution contracts with the station and the training stack with that peer.
STATION_MODULES = {
    "dozo": ("__init__",),
    "dozo/robot_learning": ("__init__",),
    "dozo/robot_learning/robots": ("__init__", "ros_station", "station_motion"),
    "dozo/core": ("__init__", "observation", "paths", "records", "service_logging"),
    "dozo/data": ("__init__", "integrity", "native"),
    "dozo/hardware": ("__init__",),
    "dozo/hardware/deployment": ("__init__", "physical_trial", "transfer", "station_protocol"),
    "dozo/scenes": ("__init__", "action_schema", "base_registration", "world_camera", "world_geometry"),
}


def operator_profile(relative):
    return (relative.as_posix() in OPERATOR_PROFILES or relative.name.endswith(".local.json")
            or relative.is_relative_to("configs/robot_learning/extensions"))


def check_research_catalogs(root):
    """Stop workspace registrations from becoming defaults for every installation."""
    folder = root / "configs/robot_learning"
    studies = json.loads((folder / "studies.json").read_bytes())["studies"]
    if [(s["id"], s.get("managed_by"), s["module"]) for s in studies] != [
            ("rsi-generation", "rsi", "dozo.robot_learning.rsi.recipe")]:
        raise ValueError("Register experiments in a workspace. Only the managed RSI study ships with DOZO.")
    plugins = json.loads((folder / "rsi.json").read_bytes())["plugins"]
    if [(p["id"], p["module"]) for p in plugins] != [("example", "dozo.robot_learning.rsi.example.improver")]:
        raise ValueError("Configure site plug-ins in rsi.local.json. Only the RSI example ships with DOZO.")


def stage(root, target, station=False):
    """Copy the runtime for one host role, including its referenced profiles and example data."""
    def copy(source, output):
        output.parent.mkdir(parents=True, exist_ok=True)
        if source.is_symlink():
            link = source.readlink()
            if link.is_absolute() or not source.resolve(strict=True).is_relative_to(root.resolve()):
                raise ValueError(f"Package link must resolve inside the checkout: {source}")
            if output.is_symlink() and output.readlink() == link:
                return
            output.unlink(missing_ok=True)
            output.symlink_to(link)
        else:
            if output.is_symlink():
                output.unlink()
            copy2(source, output)

    if station:
        for package, names in STATION_MODULES.items():
            for name in names:
                module = Path(package) / f"{name}.py"
                copy(root / module, target / "workcell-policy" / module)
        for name in ("physical-transfer.json", "physical-station.example.json"):
            copy(root / "configs/project" / name, target / "configs/project" / name)
        return

    check_research_catalogs(root)
    python_root = target / "runtime"
    for directory, children, files in os.walk(root / "dozo"):
        # The assistant worker is built and shipped independently of Python modules.
        children[:] = [name for name in children if name not in {"node_modules", "dist", "__pycache__"}
                       and Path(directory, name) != root / "dozo/assistant/runtime"]
        for name in files:
            source = Path(directory) / name
            if source.suffix == ".py" or source == root / "dozo/integrations/WheelRuntime.Dockerfile":
                copy(source, python_root / source.relative_to(root))

    learning = root / "dozo/robot_learning"
    for folder, patterns in (
        (learning / "policies/vla/openvla", ("openvla-*.md", "openvla-requirements.txt")),
        (learning / "training/publisher/setup", ("*.sh", "*.txt")),
    ):
        for pattern in patterns:
            for source in folder.glob(pattern):
                copy(source, python_root / source.relative_to(root))

    for source in (root / "configs").rglob("*.json"):
        relative = source.relative_to(root)
        if not operator_profile(relative):
            # Preserve links to curated sample inputs without bundling unrelated recordings.
            if source.is_symlink():
                canonical = source.resolve(strict=True)
                destination = canonical.relative_to(root.resolve())
                if destination.parts[0] == "examples" and canonical.suffix == ".json":
                    copy(canonical, target / destination)
                elif destination.parts[0] != "configs" or canonical.suffix != ".json" or operator_profile(destination):
                    raise ValueError(f"Profile points outside the shipped configuration and examples: {source}")
            copy(source, target / relative)


if __name__ == "__main__":
    target = Path(sys.argv[1])
    if "--units" in sys.argv:
        role = sys.argv[-1]
        root = os.environ.get("DOZO_INSTALL_ROOT", "/opt/dozo/current")
        user = os.environ.get("DOZO_SERVICE_USER", "dozo")
        if (not re.fullmatch(r"/[a-zA-Z0-9._/-]+", root) or ".." in Path(root).parts
                or not re.fullmatch(r"[a-z_][a-z0-9_-]{0,31}", user) or role not in ("jetson", "simulation")):
            raise ValueError("Expected an absolute installation path and a Linux service account.")
        units = list((ROOT / role / "systemd").glob("*.service"))
        if role == "jetson":
            units.append(ROOT / "jetson/environment/dozo-workcell-review.desktop")
        for unit in units:
            text = unit.read_text().replace("/opt/dozo/current", root).replace("User=dozo", f"User={user}")
            (target / "environment" / unit.name).write_text(text)
    else:
        stage(ROOT, target, station="--station" in sys.argv[2:])
