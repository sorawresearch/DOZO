"""Install one reviewed inference distribution using the research workbench interpreter."""
import argparse
import hashlib
from importlib import invalidate_caches, metadata
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import tomllib

from deploy_project import uv_command  # Installed beside this script in deploy/.


def reviewed_entry(dist, group, runtime_id, target, source):
    """Check the entry point and executable bytes before allowing a metadata-only reinstall."""
    entries = [entry for entry in dist.entry_points if entry.group == group and entry.name == runtime_id]
    if len(entries) != 1 or entries[0].value != target:
        raise RuntimeError(f"Installed adapter metadata differs from {dist.name}=={dist.version}.")
    installed = Path(dist.locate_file(source.name))
    if hashlib.sha256(installed.read_bytes()).digest() != hashlib.sha256(source.read_bytes()).digest():
        raise RuntimeError(f"Installed {dist.name}=={dist.version} differs from the reviewed source. Check its version.")
    return entries[0]


def missing_license(dist, project, source):
    """Recognize the original unlicensed build. A conflicting notice needs manual review."""
    if "license" not in project:
        return False  # Verification and rollback can still use the original two-file overlay.
    expression = dist.metadata.get("License-Expression")
    notice = dist.read_text("licenses/LICENSE")
    if (expression is None and notice is None and not dist.metadata.get("License")
            and not dist.metadata.get("License-File") and "Build:" not in (dist.read_text("WHEEL") or "")):
        return True
    if expression != project["license"] or notice != (source / "LICENSE").read_text():
        raise RuntimeError(f"Installed license differs from the reviewed {dist.name} notice.")
    return False


def install(source, profile, *, verify_only):
    package = tomllib.loads((source / "pyproject.toml").read_text())["project"]
    group = "dozo.inference.v1"
    [(runtime_id, target)] = package["entry-points"][group].items()
    name, version = package["name"], package["version"]
    pins = json.loads(profile.read_text())["enabled_plugins"]
    matching = [pin for pin in pins if pin["id"] == runtime_id]
    if not matching:
        return
    if (matching != [{"id": runtime_id, "distribution": name, "version": version}]
            or any(pin["distribution"] == name and pin["version"] != version for pin in pins)):
        raise ValueError(f"Bundled adapter {runtime_id} requires the reviewed {name}=={version} release.")

    module = target.split(":")[0] + ".py"
    try:
        dist = metadata.distribution(name)
    except metadata.PackageNotFoundError:
        dist = None
    repair_license = False
    if dist is not None and dist.version == version:
        entry = reviewed_entry(dist, group, runtime_id, target, source / module)
        repair_license = missing_license(dist, package, source)
    if dist is None or dist.version != version or repair_license:
        if verify_only:
            if repair_license:
                raise RuntimeError(f"Installed {name}=={version} predates the reviewed license. Run installation to upgrade it.")
            raise RuntimeError(f"The research interpreter is missing {name}=={version}.")
        # Materialize only the reviewed package inputs. Build metadata belongs to the temporary tree.
        with tempfile.TemporaryDirectory(prefix="dozo-adapter-build-") as work:
            build = Path(work) / "source"
            build.mkdir()
            inputs = ["pyproject.toml", module]
            if "license" in package:
                inputs.extend(["setup.cfg", "LICENSE"])
            for path in inputs:
                shutil.copyfile(source / path, build / path)
            uv, env = uv_command(), {**os.environ, "UV_NO_CONFIG": "1", "SOURCE_DATE_EPOCH": "315532800"}
            subprocess.run([uv, "build", "--quiet", "--wheel", "--no-build-isolation", "--no-index", "--python", sys.executable,
                            "--out-dir", work, str(build)], check=True, env=env)
            [wheel] = Path(work).glob("*.whl")
            reinstall = ["--reinstall"] if repair_license else []
            subprocess.run([uv, "pip", "install", "--quiet", "--python", sys.executable, "--no-index", "--no-deps",
                            *reinstall, str(wheel)], check=True, env=env)
        invalidate_caches()
        dist = metadata.distribution(name)
        if dist.version != version:
            raise RuntimeError(f"Installed adapter metadata differs from {name}=={version}.")
        if missing_license(dist, package, source):
            raise RuntimeError(f"The {name} wheel is missing its reviewed license.")
        entry = reviewed_entry(dist, group, runtime_id, target, source / module)
    impl = entry.load()
    if not (callable(getattr(impl, "validate", None)) and callable(getattr(impl, "predict", None))):
        raise RuntimeError(f"The installed {runtime_id} does not implement the inference interface.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("profile", type=Path)
    parser.add_argument("--verify-only", action="store_true")
    options = parser.parse_args()
    install(options.source, options.profile, verify_only=options.verify_only)
