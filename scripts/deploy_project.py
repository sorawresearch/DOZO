"""Stage a verified role overlay, publish it over SSH, or verify the last installed release.

The research peer uses its system Python, tar and systemd. Manual staging uses rsync. Only files in the staged overlay
are managed. Models, operator overrides, captures and historical runs stay
outside the release file list.
"""
import argparse
from contextlib import ExitStack, contextmanager, nullcontext
import ctypes
import fcntl
import hashlib
import json
import os
import re
import sqlite3
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time


SITE_PROFILE = "configs/project/site.local.json"
POLICY_PROFILE = "configs/robot_learning/policies/agentic_robotics/agentic_policy_base/policy.local.json"
RETIRED_POLICY_PROFILE = "configs/algorithms/agentic_robotics/policy.local.json"
LOCAL_LISTENER = "configs/project/listener.local.json"
ADAPTER_PROFILE = "configs/project/adapter-registry.json"
ADAPTER_INSTALLER = "deploy/install_bundled_adapter.py"


def fingerprint(path):
    if path.is_symlink():
        return {"link": os.readlink(path)}
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return {"sha256": digest.hexdigest(), "executable": bool(path.stat().st_mode & 0o111)}


def inventory(folder):
    return {str(p.relative_to(folder)): fingerprint(p) for p in sorted(folder.rglob("*"))
            if p.is_symlink() or p.is_file()}


def check_files(folder, files, skip_entry=False):
    for name, expected in files.items():
        if skip_entry and name == "workbench/index.html":
            continue
        path = folder / name
        if (Path(name).is_absolute() or ".." in Path(name).parts
                or os.path.commonpath((path.parent.resolve(), folder.resolve())) != str(folder.resolve())):
            raise ValueError(f"Invalid managed path: {name}")
        if fingerprint(path) != expected:
            raise ValueError(f"Installed file differs from release: {name}")


def atomic_copy(source, target, mode=None):
    with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as tmp:
        name = Path(tmp.name)
    try:
        shutil.copy2(source, name)
        if mode is not None:
            name.chmod(mode)
        os.replace(name, target)
    finally:
        name.unlink(missing_ok=True)


def protect_local_adapter_pins(root, overlay, current_receipt):
    existing, incoming = root / ADAPTER_PROFILE, overlay / ADAPTER_PROFILE
    if not existing.is_file() or not incoming.is_file():
        return
    previous_files = json.loads(current_receipt.read_text())["files"] if current_receipt.exists() else {}
    if previous_files.get(ADAPTER_PROFILE) == fingerprint(existing):
        return
    # The live profile can contain new site-specific pins added since the last published receipt.
    local_pins = json.loads(existing.read_text())["enabled_plugins"]
    release_pins = json.loads(incoming.read_text())["enabled_plugins"]
    if any(pin not in release_pins for pin in local_pins):
        raise ValueError("The host has unpublished adapter pins. Include them in the release before deploying.")


def content_identity(files):
    return hashlib.sha256(json.dumps(files, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def check_bundled_adapter(root, release_tree, verify_only):
    python = root / "runtime/.venv/bin/python"
    if not python.is_file():
        raise RuntimeError(f"Install the simulation Python environment at {python.parent.parent} first.")
    args = [python, release_tree / ADAPTER_INSTALLER, release_tree / "deploy/plugins/radial-step",
            release_tree / ADAPTER_PROFILE]
    if verify_only:
        args.append("--verify-only")
    subprocess.run(args, check=True, stdout=sys.stderr)


def exchange_directories(left, right):
    """One filesystem namespace operation publishes the complete installation and its receipt."""
    libc = ctypes.CDLL(None, use_errno=True)
    if sys.platform == "linux":
        operation = libc.renameat2
        args = (-100, os.fsencode(left), -100, os.fsencode(right), 2)
    elif sys.platform == "darwin":
        operation = libc.renamex_np
        args = (os.fsencode(left), os.fsencode(right), 2)
    else:
        raise RuntimeError("Atomic release activation requires Linux renameat2 or macOS renamex_np.")
    if operation(*args) != 0:
        code = ctypes.get_errno()
        raise OSError(code, f"Atomic release exchange failed: {os.strerror(code)}")


def filesystem_command(*args):
    """Retain ownership of service files when the legacy installation has multiple owners."""
    cmd = list(map(str, args))
    if os.environ.get("DOZO_RELEASE_PRESERVE_OWNERS") == "1" and os.geteuid() != 0:
        cmd = ["sudo", "-n", *cmd]
    subprocess.run(cmd, check=True)


def copy_installation(root, candidate):
    # Shared data may span many GB. Hard-link unchanged regular files. Only the candidate
    # venv, auth and secrets can be mutated by dependency installation and provisioning.
    if sys.platform == "linux":
        filesystem_command("cp", "-al", "--one-file-system", "--", str(root) + "/.", candidate)
        candidate.chmod(0o700)
    else:
        shutil.copytree(root, candidate, symlinks=True, copy_function=os.link, dirs_exist_ok=True)
    for rel in ("runtime/.venv", "var/dozo/auth", "var/dozo/private"):
        live, staged = root / rel, candidate / rel
        if not live.exists():
            continue
        if live.resolve() != live or not live.is_dir():
            raise RuntimeError(f"Expected a local directory for transactional publication: {rel}")
        remove_candidate(staged)
        if sys.platform == "linux":
            filesystem_command("cp", "-a", "--reflink=auto", live, staged)
        else:
            shutil.copytree(live, staged, symlinks=True)


def remove_candidate(path):
    if sys.platform == "linux":
        filesystem_command("rm", "-rf", "--one-file-system", "--", path)
    else:
        shutil.rmtree(path)


def check_service_writers(root):
    if not Path("/run/systemd/system").is_dir():
        return
    units = ("dozo-sim-viewer.service", "dozo-training.service", "dozo-mujoco-studio.service",
             "dozo-camera.service", "dozo-monitor.service", "dozo-task-feed.service", "dozo-camera-preview.service")
    for unit in units:
        result = subprocess.run(["systemctl", "show", unit, "-p", "WorkingDirectory", "-p", "ActiveState"],
                                text=True, capture_output=True)
        props = dict(line.split("=", 1) for line in result.stdout.splitlines() if "=" in line)
        working = props.get("WorkingDirectory", "")
        if working and Path(working).resolve().is_relative_to(root) and props.get("ActiveState") not in ("inactive", "failed"):
            raise RuntimeError(f"Drain research jobs and stop {unit} before snapshotting this installation.")


@contextmanager
def maintenance(root):
    check_service_writers(root)
    with ExitStack() as stack:
        for lock in sorted((root / "logs").glob("*gpu*.lock")):
            if not lock.is_file() or lock.is_symlink():
                continue
            stream = stack.enter_context(lock.open("rb"))
            try:
                fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError as exc:
                raise RuntimeError("A research process still owns a GPU lease. Wait for it to finish.") from exc
        yield


def move_private_policy(candidate):
    """Move the site-owned provider choices once, inside the unpublished release candidate."""
    previous = candidate / RETIRED_POLICY_PROFILE
    if not previous.exists() and not previous.is_symlink():
        return
    current = candidate / POLICY_PROFILE
    for path in (previous, current):
        if path.parent.resolve() != path.parent or path.is_symlink() or (path.exists() and not path.is_file()):
            raise ValueError("Private policy settings must be local regular files.")
    if current.exists() and current.read_bytes() != previous.read_bytes():
        raise ValueError("Resolve the two different private policy profiles before deploying.")
    current.parent.mkdir(parents=True, exist_ok=True)
    atomic_copy(previous, current, 0o600)
    previous.unlink()


def publish_files(candidate, overlay, record, previous):
    studio_directories = set()
    obsolete_packages = set()
    for rel in previous.keys() - record.keys():
        if rel.startswith("workbench/assets/"):
            continue  # Old tabs may still load content-addressed JS and CSS.
        path = candidate / rel
        if path.parent.resolve() != path.parent or not path.parent.is_relative_to(candidate):
            raise ValueError(f"Removed release path has a redirected parent: {rel}")
        if path.is_symlink() or path.is_file():
            if fingerprint(path) != previous[rel]:
                raise ValueError(f"Removed release path has local changes: {rel}")
            path.unlink()
        if path.suffix == ".py" and Path(rel).parts[0] in ("runtime", "workcell-policy"):
            # Empty directories are importable Python namespace packages. Retire the
            # source and its interpreter-generated bytecode together on an upgrade.
            cache = path.parent / "__pycache__"
            if cache.is_dir() and not cache.is_symlink():
                for compiled in cache.glob(path.stem + ".*.pyc"):
                    if re.fullmatch(re.escape(path.stem) + r"\.[A-Za-z0-9_-]+(?:\.opt-[0-9]+)?\.pyc", compiled.name):
                        compiled.unlink()
                obsolete_packages.add(cache)
            for parent in path.parents:
                if parent == candidate / Path(rel).parts[0]:
                    break
                obsolete_packages.add(parent)
    for directory in sorted(obsolete_packages, key=lambda entry: len(entry.parts), reverse=True):
        if directory.is_dir() and not directory.is_symlink() and not any(directory.iterdir()):
            directory.rmdir()
    for rel, expected in record.items():
        target = candidate / rel
        if not target.parent.resolve().is_relative_to(candidate):
            raise ValueError(f"Managed destination escapes the installation: {rel}")
        # Git records the executable bit, not the build user's umask. Studio runs
        # as a dynamic identity and must read its shipped code and model assets.
        studio_asset = rel.startswith("mujoco/") and "link" not in expected
        public_mode = None
        if studio_asset:
            if target.parent.resolve() != target.parent:
                raise ValueError(f"Public Studio asset has a redirected parent: {rel}")
            public_mode = 0o755 if expected["executable"] else 0o644
            parent = target.parent
            while parent != candidate and parent not in studio_directories:
                studio_directories.add(parent)
                parent = parent.parent
        if target.is_file() or target.is_symlink():
            current = fingerprint(target)
            if current == expected:
                if public_mode is not None and target.stat().st_mode & 0o777 != public_mode:
                    # The candidate may share an inode with the live tree until promotion.
                    atomic_copy(overlay / rel, target, public_mode)
                continue
            # A moved profile may predate receipts or contain an operator's unpublished values.
            # Hosts without a receipt may safely migrate a byte-identical incoming default.
            profile = target.suffix == ".json" and "configs" in Path(rel).parts[:2]
            moved_profile = "link" in expected or rel.startswith("configs/robot_learning/")
            if rel == "configs/simulation/scene-studio.json" and current != previous.get(rel):
                raise ValueError(f"Profile contains unpublished settings: {rel}. Move local preview limits to "
                                 "scene-studio.local.json and restore the installed profile before deploying.")
            if profile and (rel not in previous or moved_profile) and current != previous.get(rel):
                default = (overlay / rel).resolve(strict=True)
                if not default.is_relative_to(overlay.resolve()) or current != fingerprint(default):
                    raise ValueError(f"Profile contains unpublished settings: {rel}. "
                                     "Merge them into the incoming profile before deploying.")
        target.parent.mkdir(parents=True, exist_ok=True)
        # Never overwrite the inode of a file still hard-linked to the active installation.
        if "link" in expected:
            target.unlink(missing_ok=True)
            target.symlink_to(os.readlink(overlay / rel))
        else:
            atomic_copy(overlay / rel, target, public_mode)

    # Only the viewer's managed directories are public. Local additions retain their modes.
    for directory in studio_directories:
        directory.chmod(0o755)


def uv_command():
    """uv manages every Python environment of the release. A non-interactive SSH PATH often lacks ~/.local/bin."""
    for candidate in (os.environ.get("DOZO_UV"), shutil.which("uv"), str(Path.home() / ".local/bin/uv")):
        if candidate and os.access(candidate, os.X_OK):
            return candidate
    raise RuntimeError("Install uv for the service account (https://docs.astral.sh/uv/) or set DOZO_UV.")


def prepare_research(candidate, release_id, record):
    python = candidate / "runtime/.venv/bin/python"
    if not python.is_file():
        raise RuntimeError(f"Install the simulation Python environment at {python.parent.parent} first.")
    private = candidate / "var/dozo/private"
    private.mkdir(mode=0o700, parents=True, exist_ok=True)
    private.chmod(0o700)
    env = {**os.environ, "PYTHONDONTWRITEBYTECODE": "1", "PIP_DISABLE_PIP_VERSION_CHECK": "1"}
    if ADAPTER_INSTALLER in record:
        check_bundled_adapter(candidate, candidate, verify_only=False)
    subprocess.run([uv_command(), "pip", "install", "--quiet", "--python", python,
                    "-r", candidate / "deploy/access-requirements.txt"], check=True, stdout=sys.stderr,
                   env={**env, "UV_NO_CONFIG": "1"})
    subprocess.run([python, candidate / "deploy/accounts.py", "--root", candidate, "provision-admin", "admin"],
                   check=True, stdout=sys.stderr, env=env)
    tls = "deploy/provision_gateway_tls.py"
    if tls in record:
        subprocess.run([python, candidate / tls, "--root", candidate, "--release", release_id],
                       check=True, stdout=sys.stderr, env=env)
    if ADAPTER_INSTALLER in record:
        check_bundled_adapter(candidate, candidate, verify_only=True)


@contextmanager
def release_lock(root, exclusive):
    # A lock inside the installation would change inodes as the directory is exchanged.
    with (root.parent / ("." + root.name + ".dozo-activation.lock")).open("a") as guard:
        fcntl.flock(guard, fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH)
        yield


def check_single_filesystem(root):
    if sys.platform != "linux":
        return
    for row in Path("/proc/self/mountinfo").read_text().splitlines():
        mount = Path(re.sub(r"\\([0-7]{3})", lambda match: chr(int(match[1], 8)), row.split()[4]))
        if mount == root or mount.is_relative_to(root):
            raise RuntimeError(f"An atomic directory exchange cannot publish an installation with a mount at {mount}.")


def validate_managed_paths(files):
    for rel in files:
        name = Path(rel)
        if not name.parts or name.is_absolute() or ".." in name.parts or name.as_posix() != rel:
            raise ValueError(f"Invalid managed path: {rel}")
        if name.parts[0] in ("private", "logs", "cache", "datasets", "verification") or name.parts[:2] == ("runtime", ".venv"):
            raise ValueError(f"Runtime state cannot be managed by a release: {rel}")
        if name.parts[0] == "var" and rel not in (
                "var/visualization/live/index.html", "var/visualization/live/mujoco.html"):
            raise ValueError(f"Experiment data cannot be managed by a release: {rel}")
        if rel == "configs/research/workbench.overrides.json" or (name.parts[0] == "configs" and name.name.endswith(".local.json")):
            raise ValueError(f"An operator profile cannot be managed by a release: {rel}")


def account_credentials(root):
    database = root / "var/dozo/auth/accounts.sqlite3"
    if not database.is_file():
        return {}
    db = sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)
    try:
        return {row[0]: row[1:] for row in db.execute("SELECT user,salt,hash,iterations FROM accounts")}
    finally:
        db.close()


def rebase_venv(venv, original, final):
    """Keep pip console scripts and shell activation files usable at the published absolute path."""
    for entry in (venv / "bin").iterdir():
        if entry.is_symlink() or not entry.is_file() or entry.stat().st_size > 1 << 20:
            continue
        content = entry.read_bytes()
        if (content.startswith(b"#!") or entry.name.lower().startswith("activate")) and os.fsencode(original) in content:
            entry.write_bytes(content.replace(os.fsencode(original), os.fsencode(final)))


def check_runtime_layout(root):
    """Look one level into source roots, without traversing datasets or experiment stores."""
    if not root.is_dir():
        return
    message = ("This installation uses a previous source or run layout. Make and verify a backup "
               "using the tools from its installed release, then migrate a separate copy. "
               "See the migration section in project operations.")
    receipt = root / "var/dozo/releases/simulation.json"
    if receipt.is_file():
        for rel in json.loads(receipt.read_text())["files"]:
            # The isolated Studio interpreter ships two policy modules without a package root.
            if rel in ("mujoco/dozo/core/node_policy.py", "mujoco/dozo/core/records.py"):
                continue
            parts = Path(rel).parts
            if len(parts) >= 3 and parts[1] == "dozo" and parts[0] not in ("runtime", "var") and rel.endswith(".py"):
                raise ValueError(message)
    # Before the separated release layout, the source directory also owned the
    # episode store. Removing its Python package or receipt leaves that store behind.
    data_roots = {"var", "datasets", "models", "cache", "logs", "configs", "verification", "third_party"}
    for candidate in root.iterdir():
        if candidate.name in data_roots or candidate.name.startswith(".") or not candidate.is_dir():
            continue
        if candidate.name != "runtime" and (candidate / "dozo/__init__.py").is_file():
            raise ValueError(message)
        archive = candidate / "var/robodojo"
        if archive.exists() or archive.is_symlink():
            raise ValueError(message + f" Previous run store: {archive.relative_to(root)}")


def activate(role, destination, staging=None, *, locked=False, prepare_components=None, verify_state=None, after_exchange=None):
    root = destination.resolve(strict=True)
    receipt_rel = Path("var/dozo/releases") / (role + ".json")
    current = root / receipt_rel
    # The lock lives outside the two roots being exchanged. A concurrent verifier
    # sees one complete generation, including when waiting across the rename.
    if not staging and not current.is_file():
        raise FileNotFoundError(str(current))
    with (nullcontext() if locked else release_lock(root, exclusive=bool(staging))):
        if role == "simulation" and staging:
            check_runtime_layout(root)
        receipt = staging / "release.json" if staging else current
        record = json.loads(receipt.read_text())
        if record["role"] != role:
            raise ValueError("Release role mismatch.")
        managed = record["files"]
        validate_managed_paths(managed)
        if staging:
            overlay = staging / "overlay"
            check_files(overlay, managed)
            if role == "simulation":
                protect_local_adapter_pins(root, overlay, current)
            release_id = hashlib.sha256(receipt.read_bytes()).hexdigest()
            previous = json.loads(current.read_bytes())["files"] if current.is_file() else {}
            validate_managed_paths(previous)
            check_single_filesystem(root)
            with maintenance(root):
                candidate = Path(tempfile.mkdtemp(prefix="." + root.name + ".dozo-candidate-", dir=root.parent))
                try:
                    credentials = account_credentials(root) if role == "simulation" else {}
                    copy_installation(root, candidate)
                    publish_files(candidate, overlay, managed, previous)
                    if role == "simulation":
                        move_private_policy(candidate)
                    profiles = (SITE_PROFILE, POLICY_PROFILE) if role == "simulation" else (SITE_PROFILE,)
                    for relative in profiles:
                        destination_profile = candidate / relative
                        initial_profile = staging / Path(relative).name
                        if destination_profile.is_symlink() or destination_profile.parent.resolve() != destination_profile.parent:
                            raise ValueError("Private configuration must remain inside the installation.")
                        if not destination_profile.exists() and initial_profile.is_file():
                            destination_profile.parent.mkdir(parents=True, exist_ok=True)
                            atomic_copy(initial_profile, destination_profile)
                            destination_profile.chmod(0o600)
                    if role == "jetson" and "bin/build-camera-probe" in managed:
                        capture_inputs = ("src/camera_probe.cpp", "src/camera_products.h", "bin/build-camera-probe")
                        if (not (candidate / "bin/camera-probe").is_file() or
                                any(previous.get(key) != managed.get(key) for key in capture_inputs)):
                            subprocess.run([sys.executable, candidate / "bin/build-camera-probe"], check=True)
                    if role == "simulation":
                        if prepare_components:
                            prepare_components(candidate, root)
                        prepare_research(candidate, content_identity(managed), managed)
                        staged_credentials = account_credentials(candidate)
                        if any(staged_credentials.get(user) != saved for user, saved in credentials.items()):
                            raise ValueError("Candidate provisioning changed an existing credential. The running release is intact.")
                    # A wheel installed into the shadow venv may generate executable scripts
                    # with its temporary absolute path. Rebase these launchers before switching.
                    if role == "simulation":
                        staged_venv = candidate / "runtime/.venv"
                        rebase_venv(staged_venv, staged_venv, root / "runtime/.venv")
                    check_files(candidate, managed)
                    if role == "simulation" and "deploy/research_release_health.py" in managed:
                        subprocess.run([candidate / "runtime/.venv/bin/python", "-B",
                                        candidate / "deploy/research_release_health.py", candidate, receipt],
                                       check=True, stdout=sys.stderr, timeout=90)
                    receipts = (candidate / receipt_rel).parent
                    if receipts.resolve() != receipts:
                        raise ValueError("Release receipt storage must be inside the installation.")
                    receipts.mkdir(parents=True, exist_ok=True)
                    immutable = receipts / (release_id + ".json")
                    if not immutable.exists():
                        atomic_copy(receipt, immutable)
                    atomic_copy(receipt, candidate / receipt_rel)
                    if verify_state:
                        verify_state(candidate, managed)
                    shutil.copystat(root, candidate)
                    # Flush candidate files before changing the sole visible directory entry.
                    if sys.platform == "linux":
                        subprocess.run(["sync", "-f", str(candidate)], check=True)
                    exchange_directories(root, candidate)
                    try:
                        if after_exchange:
                            after_exchange()
                    except BaseException:
                        # The new gateway is still write-gated. Restoring the old namespace
                        # here preserves the exact previous release and its credential store.
                        try:
                            exchange_directories(root, candidate)
                        except BaseException:
                            # Preserve the old generation for a manual filesystem recovery.
                            print(f"Previous installation retained at {candidate}", file=sys.stderr)
                            candidate = None
                            raise
                        raise
                    finally:
                        directory_fd = os.open(root.parent, os.O_RDONLY)
                        try:
                            os.fsync(directory_fd)
                        finally:
                            os.close(directory_fd)
                finally:
                    # A hard interruption leaves the old root or a private candidate. Never
                    # switch back to a leftover tree after users may have written new records.
                    if candidate is not None:
                        remove_candidate(candidate)
        else:
            check_files(root, managed)
            if role == "simulation" and ADAPTER_INSTALLER in managed:
                check_bundled_adapter(root, root, verify_only=True)
        return {"role": role, "files": len(managed), "root": str(root),
                "receipt": str(current), "bundle_input_sha256": record["bundle_input_sha256"]}

def main():
    args = argparse.ArgumentParser(description=__doc__)
    args.add_argument("role", choices=("simulation", "jetson"))
    args.add_argument("--site-profile", type=Path, help="Private site profile from setup_site.py")
    args.add_argument("--user", default=os.environ.get("DOZO_SSH_USER") or os.environ.get("USER", "dozo"))
    args.add_argument("--root", default="/opt/dozo/current", help="Physical release directory under a dedicated writable parent")
    args.add_argument("--preserve-owners", action="store_true",
                      help="Use noninteractive sudo only for copying/removing a mixed-owner installation tree")
    args.add_argument("--ssh-host", metavar="ALIAS", help="SSH host or configuration alias when different from the advertised address.")
    args.add_argument("--ssh-control", help="Optional existing OpenSSH control socket")
    action = args.add_mutually_exclusive_group()
    action.add_argument("--verify-only", action="store_true", help="Recheck the current installed receipt")
    action.add_argument("--stage-only", action="store_true", help="Upload and verify the overlay before the maintenance window")
    action.add_argument("--deploy", action="store_true", help="Install or update the complete research platform with protected maintenance")
    action.add_argument("--preflight", action="store_true", help="Inspect research host, dependencies, pending jobs and service state")
    args.add_argument("--sudo-interactive", action="store_true", help="Open a remote terminal for sudo authentication during --deploy")
    args.add_argument("--research-components", metavar="SELECTION", help="core, full or comma-separated studio,usd,assistant,astra,rsi (rsi is never part of full) for research preflight/deploy")
    args.add_argument("--external-gpu-root", metavar="PROJECT", help="Allow verified independent Python GPU scripts during research maintenance")
    args.add_argument("--backup-dir", metavar="DIRECTORY", help="Private directory on the research host for this deployment backup and verified restore")
    options = args.parse_args()
    if not re.fullmatch(r"[a-z_][a-z0-9_-]{0,31}", options.user):
        args.error("Specify the target Linux service account using --user.")
    if not re.fullmatch(r"/[a-zA-Z0-9._/-]+", options.root) or ".." in Path(options.root).parts or Path(options.root) == Path("/"):
        args.error("Specify a physical absolute --root without spaces, symlinks or parent traversal.")
    if options.ssh_host is not None and not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._-]*", options.ssh_host):
        args.error("Use an SSH hostname or alias. Configure ports, jump hosts and keys in OpenSSH.")
    if options.backup_dir and not options.deploy:
        args.error("--backup-dir requires --deploy")
    if options.external_gpu_root is not None and not (options.preflight or options.deploy):
        args.error("--external-gpu-root requires --preflight or --deploy")
    gpu_args = ["--external-gpu-root", options.external_gpu_root] if options.external_gpu_root is not None else []
    if options.research_components is not None:
        if not (options.preflight or options.deploy):
            args.error("--research-components applies to --preflight or --deploy")
        gpu_args.extend(["--research-components", options.research_components])
    if (options.deploy or options.preflight or options.sudo_interactive) and options.role != "simulation":
        args.error("Research maintenance applies only to the simulation role.")
    if options.sudo_interactive and not options.deploy:
        args.error("--sudo-interactive requires --deploy")
    repo = Path(__file__).resolve().parents[1]
    sys.path.insert(0, str(repo / "web"))
    from site_config import check_site_profile_path, profile_path, read_site, require_workcell
    private_site = profile_path(options.site_profile or repo / SITE_PROFILE)
    try:
        check_site_profile_path(private_site, allow_template=True)
    except (OSError, ValueError) as error:
        args.error(str(error))
    if not private_site.is_file():
        args.error("Run python3 scripts/setup_site.py before selecting a remote installation.")
    profile = read_site(private_site)
    if options.role == "jetson":
        try:
            require_workcell(profile)
        except ValueError as error:
            args.error(str(error))
    host = profile["network"][{"simulation": "research", "jetson": "workcell"}[options.role]]["host"]
    target = options.user + "@" + (options.ssh_host or host)
    ssh = ["ssh"] + (["-S", options.ssh_control] if options.ssh_control else [])
    def remote(*command, **kwargs):
        return subprocess.run([*ssh, target, shlex.join(map(str, command))], check=True, **kwargs)
    def temporary_remote(purpose):
        prefix = "/tmp/dozo-" + purpose + "."
        path = remote("mktemp", "-d", prefix + "XXXXXXXX", capture_output=True, text=True).stdout.strip()
        if not re.fullmatch(re.escape(prefix) + "[A-Za-z0-9]{8}", path):
            raise RuntimeError("Unexpected temporary directory returned by remote mktemp.")
        return path
    def apply(staging=None):
        arguments = [options.role, options.root] + ([staging] if staging else [])
        with Path(__file__).open("rb") as program:
            remote("env", "DOZO_RELEASE_PRESERVE_OWNERS=" + str(int(options.preserve_owners)),
                   "python3", "-", "_activate", *arguments, stdin=program)
    if options.preflight:
        # Check the same source and archive rules on a new host before a release exists there.
        scratch = temporary_remote("preflight")
        try:
            with tempfile.TemporaryFile() as stream:
                with tarfile.open(fileobj=stream, mode="w") as archive:
                    archive.add(repo / "dozo/core/research_components.py", arcname="research_components.py")
                    for name in ("deploy_project.py", "research_deploy.py"):
                        archive.add(repo / "scripts" / name, arcname=name)
                stream.seek(0)
                remote("tar", "-xf", "-", "-C", scratch, stdin=stream)
            remote("python3", str(Path(scratch) / "research_deploy.py"), "preflight", options.root, *gpu_args)
        finally:
            remote("rm", "-rf", "--", scratch)
        return
    if options.verify_only:
        apply()
        return
    if options.deploy and not (repo / "third_party/roarm_ws/src/roarm_main/roarm_description").is_dir():
        subprocess.run(["git", "submodule", "update", "--init", "--", "third_party/roarm_ws"], cwd=repo, check=True)
    with tempfile.TemporaryDirectory(prefix="dozo-release-") as tmp:
        folder = Path(tmp)
        overlay = folder / "overlay"
        build_env = {**os.environ, "DOZO_INSTALL_ROOT": options.root, "DOZO_SERVICE_USER": options.user}
        if options.role == "simulation":
            build_env["DOZO_RELEASE_LOCKED_NPM"] = "1"
        subprocess.run(["bash", str(repo / "scripts/install_overlay.sh"), options.role, str(overlay)], check=True, env=build_env)
        record = {"schema_version": 1, "role": options.role, "created_unix_s": int(time.time()),
                  "bundle_input_sha256": (json.loads((overlay / "workbench/bundle.json").read_text())["inputs_sha256"]
                                          if options.role == "simulation" else None),
                  "files": inventory(overlay)}
        # Transport the initial site identity privately, outside the publicly verifiable manifest.
        private_profiles = [(private_site, Path(SITE_PROFILE).name)]
        if options.role == "simulation" and (repo / POLICY_PROFILE).is_file():
            private_profiles.append((repo / POLICY_PROFILE, Path(POLICY_PROFILE).name))
        for source, basename in private_profiles:
            shutil.copyfile(source, folder / basename)
            (folder / basename).chmod(0o600)
        shutil.copy2(Path(__file__), folder / "deploy_project.py")
        (folder / "release.json").write_text(json.dumps(record, sort_keys=True, indent=2) + "\n")
        scratch = temporary_remote("release")
        retain = False
        try:
            if options.deploy:
                # Stock Linux ships tar. First installation can also provision rsync for the advanced staging tools.
                with tempfile.TemporaryFile() as stream:
                    with tarfile.open(fileobj=stream, mode="w") as archive:
                        for entry in sorted(folder.iterdir()):
                            archive.add(entry, arcname=entry.name)
                    stream.seek(0)
                    remote("tar", "-xf", "-", "-C", scratch, stdin=stream)
            else:
                subprocess.run(["rsync", "-rlp", "-e", shlex.join(ssh), str(folder) + "/", target + ":" + scratch + "/"], check=True)
            if options.deploy:
                program = str(Path(scratch) / "overlay/deploy/research_deploy.py")
                command = ["python3", program, "deploy", options.root, scratch, *gpu_args]
                if options.backup_dir:
                    command.extend(["--backup-dir", options.backup_dir])
                if options.sudo_interactive:
                    subprocess.run([*ssh, "-t", target, "sudo -v && exec " + shlex.join(command)], check=True)
                else:
                    remote(*command)
            elif options.stage_only:
                remote("python3", str(Path(scratch) / "deploy_project.py"), "_verify-stage", scratch)
                activate_cmd = ["env", "DOZO_RELEASE_PRESERVE_OWNERS=" + str(int(options.preserve_owners)),
                                "python3", str(Path(scratch) / "deploy_project.py"), "_activate",
                                options.role, options.root, scratch]
                retain = True
                print(json.dumps({"host": target, "stage": scratch, "activate_on_host": shlex.join(activate_cmd)}))
            else:
                apply(scratch)
        finally:
            if not retain:
                remote("rm", "-rf", "--", scratch)


if __name__ == "__main__":
    if sys.argv[1:2] == ["_rebase-venv"]:
        rebase_venv(*map(Path, sys.argv[2:]))
    elif sys.argv[1:2] == ["_verify-stage"]:
        path = Path(sys.argv[2])
        files = json.loads((path / "release.json").read_text())["files"]
        validate_managed_paths(files)
        check_files(path / "overlay", files)
    elif sys.argv[1:2] == ["_activate"]:
        stage = Path(sys.argv[4]) if len(sys.argv) == 5 else None
        print(json.dumps(activate(sys.argv[2], Path(sys.argv[3]), stage)))
    else:
        main()
