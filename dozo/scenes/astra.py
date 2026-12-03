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


def uv_command():
    """uv manages the tools' interpreter and environment. A service PATH often lacks ~/.local/bin."""
    for candidate in (os.environ.get("DOZO_UV"), shutil.which("uv"), str(Path.home() / ".local/bin/uv")):
        if candidate and os.access(candidate, os.X_OK):
            return candidate
    raise ValueError("Install uv (https://docs.astral.sh/uv/) or set DOZO_UV.")


def installation_python(config):
    """The profile names a uv Python request such as 3.12; uv installs it when it is missing."""
    uv, request = uv_command(), str(config["python"])
    env = dict(os.environ, UV_NO_CONFIG="1")
    subprocess.run([uv, "python", "install", "--quiet", request], check=True, env=env)
    executable = subprocess.run([uv, "python", "find", "--managed-python", request], check=True, env=env,
                                capture_output=True, text=True).stdout.strip()
    version = subprocess.run([executable, "-c", "import sys; print(f'{sys.version_info.major}.{sys.version_info.minor}')"],
                             check=True, capture_output=True, text=True).stdout.strip()
    if version not in {"3.11", "3.12"}:
        raise ValueError(f"The world tools need Python 3.11 or 3.12; uv resolved {request} to {version}.")
    return executable, version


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
            # A failed candidate repair must leave the environment selected by the previous release intact.
            venv = Path(tempfile.mkdtemp(dir=release, prefix="venv-" + version + "-"))
            uv, env = uv_command(), dict(os.environ, UV_NO_CONFIG="1")
            try:
                subprocess.run([uv, "venv", "--quiet", "--python", executable, str(venv)], check=True, env=env)
                subprocess.run([uv, "pip", "install", "--quiet", "--python", str(venv / "bin/python"),
                                *(str(source / p) for p in config["packages"])], check=True, env=env)
                check_interfaces(venv, source, config)
            except BaseException:
                shutil.rmtree(venv)
                raise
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
    parser.add_argument("--python", help="uv Python request for the tools, 3.11 or 3.12 (default from the profile).")
    parser.add_argument("--source", help="Optional trusted Git mirror of the pinned upstream commit.")
    parser.add_argument("action", choices=("install", "astra-e2e", "astra-station", "real2sim-harness",
                                          "calibrated-scene-reconstruction"))
    parser.add_argument("arguments", nargs=argparse.REMAINDER)
    a = parser.parse_args()
    from dozo.core.research_components import installed
    if "astra" not in installed(CONFIG_DIR.parent):
        parser.exit(1, "The Astra world tools are disabled on this research host.\n")
    config = settings()
    if a.python:
        config["python"] = a.python
    run(config, (a.home or Path(config["tool_directory"])).resolve(), a.action, a.arguments, a.source)


if __name__ == "__main__":
    main()
