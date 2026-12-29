"""Install, update and run DOZO for one person on this computer.

The same release that a research host serves runs here in the foreground, under the current
account and on loopback. The installation lives outside the checkout, in ~/.dozo by default.
"""
import argparse
from contextlib import contextmanager
import fcntl
import json
import os
from pathlib import Path
import shutil
import signal
import socket
import ssl
import subprocess
import sys
import tempfile
import time
import webbrowser

REPO = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(REPO / "scripts"), str(REPO / "web"), str(REPO)]
from dozo.assistant.node_version import minimum_node, node_supported
from listener_settings import configured_host
from research_deploy import pending
from research_release_health import probe_settings, verify_entry
from scripts.deploy_project import SITE_PROFILE, activate, content_identity, inventory, rebase_venv, uv_command
from site_config import read_site

RECEIPT = Path("var/dozo/releases/simulation.json")
MESHES = REPO / "third_party/roarm_ws/src/roarm_main/roarm_description"
READY_SECONDS = 90
RESTART_SECONDS = 3
# Environment, its lock file and a probe that must succeed before the environment is published.
ENVIRONMENTS = (
    (".mujoco-venv", "mujoco/requirements.lock.txt", "import mujoco.studio"),
    ("tools/scene-usd", "runtime/dozo/scenes/requirements.lock.txt", "from pxr import Usd; import cv2, numpy, PIL"),
)


class LocalError(RuntimeError):
    """A condition the operator can fix. The command prints it without a traceback."""


def say(message):
    print(message, flush=True)


def service_environment(root):
    """Keep the operator's settings and drop the Python paths of an active development shell."""
    env = {k: v for k, v in os.environ.items() if k not in ("PYTHONPATH", "PYTHONHOME", "VIRTUAL_ENV")}
    return {**env, "DOZO_ROOT": str(root), "PYTHONUNBUFFERED": "1", "PYTHONDONTWRITEBYTECODE": "1"}


@contextmanager
def exclusive(home):
    """Hold the installation for this command. Services inherit the lock and keep it if they outlive us."""
    home.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (home / ".local-app.lock").open("a+") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            lock.seek(0)
            owners = lock.read().strip()
            raise LocalError(f"DOZO is already running from {home}"
                             + (f" (process {owners})" if owners else "") + ". Stop it first.") from None
        lock.truncate(0)
        yield lock


# Installation

def environment_ready(python, lock, probe):
    """Compare the exact pins, then import what the services need from the environment."""
    check = ("import sys\nfrom importlib.metadata import version\n"
             "for line in open(sys.argv[1]).read().splitlines():\n"
             "    name, pin = line.split('==')\n"
             "    if version(name) != pin: sys.exit(1)\n" + probe)
    return python.exists() and subprocess.run([python, "-I", "-c", check, lock], stdout=subprocess.DEVNULL,
                                              stderr=subprocess.DEVNULL).returncode == 0


def create_environment(folder, lock):
    subprocess.run([sys.executable, "-I", "-m", "venv", folder], check=True)
    subprocess.run([folder / "bin/python", "-I", "-m", "pip", "install", "--disable-pip-version-check",
                    "--no-input", "-q", "-r", lock], check=True, stdout=sys.stderr)


def install_components(candidate, root):
    """Prepare the Python environments inside an unpublished candidate."""
    runtime, lock = candidate / "runtime/.venv", candidate / "deploy/research-requirements.txt"
    if not environment_ready(runtime / "bin/python", lock, "import h5py, numpy, PIL, scipy"):
        say("Installing the research environment...")
        shutil.rmtree(runtime, ignore_errors=True)
        create_environment(runtime, lock)
    for name, lock, probe in ENVIRONMENTS:
        folder = candidate / name
        if environment_ready(folder / "bin/python", candidate / lock, probe):
            continue
        say(f"Installing {name}...")
        # The candidate shares unchanged files with the live installation. Never write into them.
        shutil.rmtree(folder, ignore_errors=True)
        create_environment(folder, candidate / lock)
        if not environment_ready(folder / "bin/python", candidate / lock, probe):
            raise LocalError(f"The packages in {lock} do not work on this computer.")
        rebase_venv(folder, folder, root / name)


def stage_release(folder):
    """Build the checkout into the layout that a research host installs."""
    uv_command()  # Publishing the release needs uv. Report a missing one before the build.
    if not MESHES.is_dir():
        subprocess.run(["git", "submodule", "update", "--init", "--", "third_party/roarm_ws"], cwd=REPO, check=True)
    overlay = folder / "overlay"
    tools = folder / "tools"
    tools.mkdir()
    # The overlay scripts call python3. macOS ships an older one than they support.
    launcher = tools / "python3"
    launcher.write_text(f'#!/bin/sh\nexec "{sys.executable}" "$@"\n')
    launcher.chmod(0o755)
    env = {k: v for k, v in service_environment(overlay).items() if not k.startswith("DOZO_")}
    env["PATH"] = str(tools) + os.pathsep + env.get("PATH", os.defpath)
    log = folder / "build.log"
    with log.open("wb") as output:
        built = subprocess.run(["bash", REPO / "scripts/install_overlay.sh", "simulation", overlay],
                               env=env, stdout=output, stderr=subprocess.STDOUT)
    if built.returncode:
        raise LocalError("The build failed.\n" + log.read_text(errors="replace")[-4000:])
    return {"schema_version": 1, "role": "simulation", "created_unix_s": int(time.time()),
            "bundle_input_sha256": json.loads((overlay / "workbench/bundle.json").read_bytes())["inputs_sha256"],
            "files": inventory(overlay)}


def installed_files(root):
    try:
        return json.loads((root / RECEIPT).read_bytes())["files"]
    except FileNotFoundError:
        return None


def unfinished_work(root):
    # A personal computer may run unrelated GPU programs. DOZO's own GPU leases are listed separately.
    return [item for item in pending(root) if not item.startswith("GPU compute PIDs")]


def write_site(output, port, studio_port, *, update):
    options = [flag for name, value in (("--research-port", port), ("--studio-port", studio_port))
               if value is not None for flag in (name, str(value))]
    if update and not options:
        return
    result = subprocess.run([sys.executable, REPO / "scripts/setup_site.py", *options, "--output", output,
                             *(["--update"] if update else [])], capture_output=True, text=True)
    if result.returncode:
        raise LocalError(result.stderr.strip())


def install(home, port, studio_port):
    """Publish the current checkout, unless it is already installed or accepted work is unfinished."""
    root = home / "current"
    installed = installed_files(root)
    # An interrupted publication can leave its unpublished copy. The held lock proves that it is unused.
    for abandoned in home.glob(".current.dozo-candidate-*"):
        shutil.rmtree(abandoned)
    with tempfile.TemporaryDirectory(prefix="dozo-local-") as scratch:
        folder = Path(scratch).resolve()
        say("Building DOZO..." if installed is None else "Checking for changes...")
        release = stage_release(folder)
        if release["files"] == installed:
            return
        if installed is not None:
            work = unfinished_work(root)
            if work:
                say("Update postponed until this work finishes: " + ", ".join(work))
                return
        else:
            write_site(folder / Path(SITE_PROFILE).name, port, studio_port, update=False)
            (home / ".password-pending").touch()
        (folder / "release.json").write_text(json.dumps(release, sort_keys=True, indent=2) + "\n")
        root.mkdir(mode=0o700, exist_ok=True)
        say("Installing..." if installed is None else "Updating...")
        activate("simulation", root, folder, prepare_components=install_components)


def set_password(home):
    root = home / "current"
    if installed_files(root) is None:
        raise LocalError("DOZO is not installed yet. Run the start command first.")
    minimum = json.loads((root / "configs/project/security.json").read_bytes())["password_min_chars"]
    say(f"Choose the password for the admin account. Use at least {minimum} characters.")
    changed = subprocess.run([root / "runtime/.venv/bin/python", root / "deploy/accounts.py", "--root", root,
                              "set-password", "admin"], env=service_environment(root)).returncode == 0
    if changed:
        (home / ".password-pending").unlink(missing_ok=True)
    return changed


# Services

class Service:
    def __init__(self, name, command, cwd, stop_signal=signal.SIGTERM):
        self.name, self.command, self.cwd, self.stop_signal = name, command, cwd, stop_signal
        self.process, self.started_at, self.restart_at, self.delay = None, 0, 0, RESTART_SECONDS

    def start(self, logs, env, lock):
        self.started_at = time.monotonic()
        with (logs / f"{self.name}.log").open("ab") as log:
            # A separate session leaves Ctrl+C to this command, which stops each service once.
            self.process = subprocess.Popen(list(map(str, self.command)), cwd=self.cwd, env=env, stdout=log, stderr=log,
                                            stdin=subprocess.DEVNULL, start_new_session=True, pass_fds=(lock.fileno(),))


def services(root):
    python = root / "runtime/.venv/bin/python"
    return [
        # The gateway closes its stores on an interrupt.
        Service("gateway", [python, root / "deploy/preview_server.py", "--site-service", "research",
                            "--root", root / "var/visualization/live", "--launch-root", root], root, signal.SIGINT),
        Service("training", [python, "-m", "dozo.training.worker", "--root", root], root / "runtime"),
        # The listener holds the port and starts the viewer for the first browser.
        Service("studio", [root / ".mujoco-venv/bin/python", "-u", root / "mujoco/studio_listener.py"], root / "mujoco"),
    ]


def record_owners(lock, running):
    lock.truncate(0)
    lock.write(" ".join(str(pid) for pid in [os.getpid(), *(s.process.pid for s in running if s.process)]))
    lock.flush()


def stop(running):
    for service in running:
        if service.process and service.process.poll() is None:
            service.process.send_signal(service.stop_signal)
    deadline = time.monotonic() + 12
    for service in running:
        if service.process:
            try:
                service.process.wait(timeout=max(0, deadline - time.monotonic()))
            except subprocess.TimeoutExpired:
                service.process.kill()
                service.process.wait()


def tail(path):
    return path.read_text(errors="replace")[-3000:]


def check_ports(network):
    for name, port, flag in (("DOZO", network["research"]["port"], "--port"),
                             ("MuJoCo Studio", network["studio_port"], "--studio-port")):
        with socket.socket() as probe:
            probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                probe.bind(("127.0.0.1", port))
            except OSError as error:
                raise LocalError(f"{name} cannot use port {port}: {error.strerror}. "
                                 f"Choose another with {flag}.") from None


def wait_until_ready(root, gateway, log):
    """Return the browser address once the gateway serves this release over its own certificate."""
    node = read_site(root / "configs/project/site.json")["network"]["research"]
    origin, context = probe_settings(root, node)
    listen = configured_host(root)
    host = {"*": "127.0.0.1", "0.0.0.0": "127.0.0.1", "::": "::1"}.get(listen, listen)
    entry = installed_files(root)["workbench/index.html"]["sha256"]
    deadline = time.monotonic() + READY_SECONDS
    while gateway.process.poll() is None and time.monotonic() < deadline:
        try:
            verify_entry((host, node["port"]), origin, context, entry)
            return origin.geturl() + "/workbench/"
        except ssl.SSLCertVerificationError:
            raise LocalError(f"Another program answered on port {node['port']}.") from None
        except OSError:
            time.sleep(0.2)
    raise LocalError("The gateway did not start.\n" + tail(log))


def supervise(running, logs, env, lock):
    """Restart a service that exits, with a growing delay, until this command is interrupted."""
    while True:
        now = time.monotonic()
        for service in running:
            if service.process is not None and service.process.poll() is not None:
                if now - service.started_at > 60:
                    service.delay = RESTART_SECONDS
                say(f"{service.name} stopped (exit {service.process.returncode}). Restarting in {service.delay} s. "
                    f"Log: {logs / (service.name + '.log')}")
                service.process, service.restart_at = None, now + service.delay
                service.delay = min(60, service.delay * 2)
            elif service.process is None and now >= service.restart_at:
                service.start(logs, env, lock)
                record_owners(lock, running)
        time.sleep(0.25)


def start(home, options):
    root = home / "current"

    def interrupt(*_):
        raise KeyboardInterrupt

    for number in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(number, interrupt)
    with exclusive(home) as lock:
        if options.no_update and installed_files(root) is None:
            raise LocalError("DOZO is not installed yet. Run start without --no-update first.")
        if not options.no_update:
            install(home, options.port, options.studio_port)
        write_site(root / SITE_PROFILE, options.port, options.studio_port, update=True)
        env = service_environment(root)
        if "DOZO_RA_NODE" not in env:
            node = shutil.which("node")
            version = subprocess.run([node, "--version"], capture_output=True, text=True).stdout.strip() if node else None
            worker = json.loads((root / "configs/assistant/assistant.json").read_bytes())["worker"]
            if node_supported(version, minimum_node(worker)):
                env["DOZO_RA_NODE"] = node
            else:
                say("The research assistant needs Node.js "
                    + ".".join(map(str, minimum_node(worker))) + " or newer. Everything else works without it.")
        # A reused certificate is renewed here before it expires.
        subprocess.run([root / "runtime/.venv/bin/python", root / "deploy/provision_gateway_tls.py", "--root", root,
                        "--release", content_identity(installed_files(root))], env=env, check=True)
        if (home / ".password-pending").exists():
            if not sys.stdin.isatty():
                say("The admin account has no password yet. Run: bin/dozo set-password")
            elif not any(set_password(home) for _ in range(3)):
                raise LocalError("The admin password was not set. Run the start command to try again.")
        check_ports(read_site(root / "configs/project/site.json")["network"])
        logs = home / "logs"
        # The gateway keeps its launch locks and run logs in the second directory.
        for folder in (logs, root / "logs"):
            folder.mkdir(mode=0o700, exist_ok=True)
        running = services(root)
        try:
            for service in running:
                service.start(logs, env, lock)
            record_owners(lock, running)
            say("Starting DOZO...")
            address = wait_until_ready(root, running[0], logs / "gateway.log")
            say(f"\nDOZO is running at {address}\nSign in as admin. Press Ctrl+C to stop.\n"
                "Your browser warns about the certificate the first time, because DOZO issued it on this computer.")
            if not options.no_browser:
                webbrowser.open(address)
            supervise(running, logs, env, lock)
        except KeyboardInterrupt:
            say("\nStopping DOZO...")
        finally:
            # A second Ctrl+C must not leave half of the services behind.
            for number in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
                signal.signal(number, signal.SIG_IGN)
            stop(running)


def main(arguments=None):
    cli = argparse.ArgumentParser(prog="dozo", description="Run DOZO on this computer.")
    cli.add_argument("--home", type=Path, default=Path(os.environ.get("DOZO_HOME") or Path.home() / ".dozo"),
                     help="Installation and data directory. Defaults to DOZO_HOME or ~/.dozo.")
    commands = cli.add_subparsers(dest="command", required=True)
    run = commands.add_parser("start", help="Install or update DOZO from this checkout, then run it until Ctrl+C.")
    run.add_argument("--port", type=int, help="HTTPS port. Saved for later starts. Initially 8765.")
    run.add_argument("--studio-port", type=int, help="MuJoCo Studio port. Saved for later starts. Initially 8769.")
    run.add_argument("--no-browser", action="store_true", help="Print the address without opening a browser.")
    run.add_argument("--no-update", action="store_true", help="Run the installed version without building the checkout.")
    commands.add_parser("set-password", help="Set the admin password.")
    options = cli.parse_args(arguments)
    if sys.version_info < (3, 12):
        cli.error("DOZO needs Python 3.12 or newer. Install uv, or set DOZO_PYTHON to a newer interpreter.")
    home = options.home.expanduser().resolve()
    if home == REPO or home.is_relative_to(REPO):
        cli.error("Choose a home directory outside the source checkout.")
    try:
        if options.command == "set-password":
            return 0 if set_password(home) else 1
        start(home, options)
    except KeyboardInterrupt:
        return 130
    except (RuntimeError, ValueError) as error:  # The shared release steps raise both.
        say(f"dozo: {error}")
        return 1
    except subprocess.CalledProcessError as error:
        if isinstance(error.__context__, KeyboardInterrupt):
            return 130  # Cleanup failed after Ctrl+C. The next start finishes it.
        say(f"dozo: a setup step failed: {' '.join(map(str, error.cmd))}")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
