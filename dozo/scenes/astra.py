"""Install and run the pinned World transfer tools.

The three packages are adapted from Real2Worlds2Real. DOZO calls the operator
workflow World transfer, and the checkout lives under ``tools/world_transfer``.
A host that already has ``tools/real2worlds2real`` keeps using that directory
until ``tools/world_transfer`` exists, so the pinned revision is not fetched
twice. Native factories resolve schemas, skills, USD examples and simulator
scripts relative to that tree. The ``astra-*`` and ``real2sim-harness``
commands are entry points of the borrowed packages. An operator owns this CLI.
The web gateway never accepts arbitrary shell commands.
"""
import argparse
from contextlib import contextmanager
import fcntl
import json
import os
import shutil
from pathlib import Path
import subprocess
import tempfile

from dozo.core.paths import CONFIG_DIR, PACKAGE_ROOT

# Profile for the World transfer checkout. The repository URL still names
# Real2Worlds2Real because that is the borrowed source.
PROFILE = "simulation/world_transfer.json"
LEGACY_TOOL_DIRECTORY = "tools/real2worlds2real"


def settings():
    """Load the World transfer profile and resolve its tool directory.

    Returns:
        dict: The profile object. ``tool_directory`` is an absolute path.
        ``repository`` is the Real2Worlds2Real git URL. ``packages`` are the
        directory names inside that checkout. ``revision`` is the 40-character
        commit. ``campaign_timeout_s`` is an int.

    A development checkout stores tools under ``$XDG_DATA_HOME/dozo`` (default
    ``~/.local/share/dozo``). An installed release stores them beside the
    release, so an atomic exchange of ``current`` leaves the checkout in place.
    When the profile asks for ``tools/world_transfer`` and only the previous
    directory exists, that previous directory is used.
    """
    config = json.loads((CONFIG_DIR / PROFILE).read_text())
    if PACKAGE_ROOT == CONFIG_DIR.parent / "runtime":
        base = CONFIG_DIR.parent.parent
    else:
        base = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share") / "dozo"
    relative = config["tool_directory"]
    if (relative == "tools/world_transfer" and (base / LEGACY_TOOL_DIRECTORY).is_dir()
            and not (base / relative).exists()):
        relative = LEGACY_TOOL_DIRECTORY
    config["tool_directory"] = str(base / relative)
    return config


def environment(source, config):
    return dict(os.environ, ASTRA_REPO=str(source), PYTHONDONTWRITEBYTECODE="1",
                PYTHONPATH=os.pathsep.join(str(source / name / "src") for name in config["packages"]))


@contextmanager
def setup_lock(home):
    home.mkdir(parents=True, exist_ok=True)
    with (home / ".install.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def installation_python(config):
    candidates = [config["python"], shutil.which("python3.11"), shutil.which("python3.12")]
    uv = shutil.which("uv")
    if uv:
        for version in ("3.11", "3.12"):
            found = subprocess.run([uv, "python", "find", version], capture_output=True, text=True)
            if found.returncode == 0:
                candidates.append(found.stdout.strip())
    for candidate in dict.fromkeys(filter(None, candidates)):
        try:
            probe = subprocess.run([candidate, "-c", "import ensurepip, venv, sys; "
                "print(f'{sys.version_info.major}.{sys.version_info.minor}')"], capture_output=True, text=True)
        except FileNotFoundError:
            continue
        if probe.returncode == 0 and probe.stdout.strip() in {"3.11", "3.12"}:
            return candidate, probe.stdout.strip()
    raise ValueError("Install Python 3.11 or 3.12 with venv and ensurepip, or supply --python.")


def check_interfaces(venv, source, config):
    for command, flag in (("astra-e2e", "schemas"), ("astra-station", "--help"),
                          ("real2sim-harness", "--help"), ("calibrated-scene-reconstruction", "--help")):
        subprocess.run([str(venv / "bin" / command), flag], cwd=source, env=environment(source, config),
                       stdout=subprocess.DEVNULL, check=True)


def run(config, home, action, arguments, source_url=None):
    release = home / config["revision"]
    source = release / "source"
    venv = release / "venv"
    if action == "install":
        with setup_lock(home):
            release.mkdir(exist_ok=True)
            if not source.exists():
                with tempfile.TemporaryDirectory(dir=release) as tmp:
                    checkout = Path(tmp) / "source"
                    subprocess.run(["git", "init", "-q", str(checkout)], check=True)
                    subprocess.run(["git", "-C", str(checkout), "fetch", "--depth=1",
                                    source_url or config["repository"], config["revision"]], check=True)
                    subprocess.run(["git", "-C", str(checkout), "checkout", "--detach", "-q", "FETCH_HEAD"], check=True)
                    checkout.rename(source)
            if subprocess.check_output(["git", "-C", str(source), "rev-parse", "HEAD"], text=True).strip() != config["revision"]:
                raise ValueError("Upstream checkout does not match the reviewed revision.")
            subprocess.run(["git", "-C", str(source), "diff", "--exit-code", "--quiet", "HEAD"], check=True)
            installed = release / "runtime"
            if installed.exists():
                try:
                    check_interfaces(release / installed.read_text().strip(), source, config)
                    print(json.dumps({"revision": config["revision"], "directory": str(release), "interfaces": 4}))
                    return
                except (FileNotFoundError, subprocess.CalledProcessError):
                    pass
            executable, version = installation_python(config)
            venv = release / ("venv-" + version)
            subprocess.run([executable, "-m", "venv", str(venv)], check=True)
            subprocess.run([str(venv / "bin/python"), "-m", "pip", "install", "--disable-pip-version-check",
                            *(str(source / p) for p in config["packages"])], check=True)
            check_interfaces(venv, source, config)
            marker = release / "runtime.tmp"
            marker.write_text(venv.name)
            marker.replace(release / "runtime")
            print(json.dumps({"revision": config["revision"], "directory": str(release), "interfaces": 4}))
        return
    if (release / "runtime").is_file():
        venv = release / (release / "runtime").read_text().strip()
    if not (venv / "bin" / action).is_file():
        raise SystemExit("Install the pinned world tools with the install command first.")
    os.execve(str(venv / "bin" / action), [action, *arguments], environment(source, config))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--home", type=Path, help="Directory for immutable upstream revisions.")
    parser.add_argument("--python", help="Python 3.11 or 3.12 with venv and ensurepip.")
    parser.add_argument("--source", help="Optional trusted Git mirror of the pinned upstream commit.")
    parser.add_argument("action", choices=("install", "astra-e2e", "astra-station", "real2sim-harness",
                                          "calibrated-scene-reconstruction"))
    parser.add_argument("arguments", nargs=argparse.REMAINDER)
    a = parser.parse_args()
    config = settings()
    if a.python:
        config["python"] = a.python
    run(config, (a.home or Path(config["tool_directory"])).resolve(), a.action, a.arguments, a.source)


if __name__ == "__main__":
    main()
