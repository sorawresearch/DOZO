"""Research-only lifecycle around the DOZO release activator. Run via deploy_project.py."""
import argparse
from contextlib import closing
from functools import cache
import fcntl
import getpass
import http.client
import json
import os
from pathlib import Path
import platform
import re
import shlex
import shutil
import signal
import sqlite3
import subprocess
import sys
import tempfile
import time

# Remote preflight ships this stdlib module beside the script; installed releases also have it under runtime/.
try:
    import research_components
except ModuleNotFoundError:
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    from dozo.core import research_components

UNITS = ("dozo-sim-viewer.service", "dozo-training.service", "dozo-mujoco-studio.service")
LIVE_STATES = {"waiting", "queued", "starting", "running", "cancelling", "downloading", "reading"}


def command(*args, **kwargs):
    return subprocess.run(list(map(str, args)), check=True, **kwargs)


def unit_enabled(name):
    result = subprocess.run(["systemctl", "is-enabled", "--quiet", name])
    if result.returncode not in (0, 1, 4):
        result.check_returncode()
    return result.returncode == 0


def units(root):
    active = []
    for unit in UNITS:
        info = subprocess.run(["systemctl", "show", unit, "-p", "WorkingDirectory", "-p", "LoadState",
                               "-p", "ActiveState", "-p", "Id"], capture_output=True, text=True)
        if info.returncode not in (0, 4):
            info.check_returncode()
        props = dict(row.split("=", 1) for row in info.stdout.splitlines() if "=" in row)
        if props.get("LoadState") == "not-found" or (info.returncode == 4 and not props):
            continue
        if props.get("Id") != unit or not props.get("WorkingDirectory") or not Path(props["WorkingDirectory"]).resolve().is_relative_to(root):
            raise RuntimeError(f"{unit} belongs to another installation. Check its unit definition.")
        if props["ActiveState"] == "active":
            active.append(unit)
        elif props["ActiveState"] not in ("inactive", "failed"):
            raise RuntimeError(f"Wait for {unit} to finish its {props['ActiveState']} transition.")
    return active


def external_project(raw, root):
    """Only physical, disjoint project directories are eligible for GPU attribution."""
    if raw is None:
        return None
    path = Path(raw)
    if not path.is_absolute() or path.resolve(strict=True) != path or not path.is_dir():
        raise ValueError("The external GPU root must be an existing absolute physical directory.")
    protected = (root, root.parent / "dozo-backups")
    if any(path.is_relative_to(item) or item.is_relative_to(path) for item in protected):
        raise ValueError("The external GPU root overlaps the research installation, its aliases or backups.")
    return path


def external_gpu_process(proc, project, root):
    """Exempt an explicit Python script only when Linux identifies its project unambiguously."""
    def identity():
        # starttime is field 22; a process name can include spaces or right parentheses.
        return (proc / "stat").read_bytes().rsplit(b") ", 1)[1].split()[19]

    def link(name):
        destination = (proc / name).readlink()
        if not destination.is_absolute() or str(destination).endswith(" (deleted)"):
            raise ValueError("unresolved process path")
        return destination.resolve(strict=True)

    @cache
    def owned(value, cwd):
        candidate = cwd / value
        resolved = candidate.resolve()
        return any(candidate.is_relative_to(base) or resolved.is_relative_to(base)
                   for base in (root, root.parent / "dozo-backups"))

    try:
        started = identity()
        if not (proc / "root").samefile("/") or not (proc / "ns/mnt").samefile(proc.parent / "self/ns/mnt"):
            raise ValueError("different process filesystem")
        groups = (proc / "cgroup").read_text().splitlines()
        if not groups or any(len(group.split(":", 2)) != 3 for group in groups):
            raise ValueError("unreadable process service membership")
        if any("dozo" in part.lower() and part.endswith(".service")
               for group in groups for part in group.split(":", 2)[2].split("/")):
            raise ValueError("DOZO service process")
        cwd, exe = link("cwd"), link("exe")
        if not cwd.is_relative_to(project) or owned(exe, cwd):
            raise ValueError("process directory or executable outside the allowed scope")
        cmdline = (proc / "cmdline").read_bytes()
        args = [os.fsdecode(arg) for arg in cmdline.rstrip(b"\0").split(b"\0")]
        if len(args) < 2 or not re.fullmatch(r"python(?:3(?:\.\d+)?)?", exe.name):
            raise ValueError("unrecognized interpreter or missing script")
        if not Path(args[0]).is_absolute() or not Path(args[0]).samefile(exe):
            raise ValueError("ambiguous interpreter identity")
        script_args = iter(args[1:])
        script = next((arg for arg in script_args if arg not in ("-u", "-B", "-E", "-s", "-S", "-I", "-O", "-OO")), "")
        if not script or script.startswith("-"):
            raise ValueError("an explicit Python script is required")
        entry = (cwd / script).resolve(strict=True)
        if entry.suffix != ".py" or not entry.is_file() or not entry.is_relative_to(project):
            raise ValueError("entry script outside the external project")
        # Paths used as arguments, opened files and mapped libraries can reveal a
        # managed writer even when its interpreter was launched from another directory.
        for arg in args:
            for part in re.split(r"[=,:]", arg):
                if part and owned(part, cwd):
                    raise ValueError("uses a DOZO path")
        for descriptor in (proc / "fd").iterdir():
            dest = descriptor.readlink()
            if dest.is_absolute() and owned(dest, cwd):
                raise ValueError("uses an open DOZO file")
        maps = (proc / "maps").read_text().splitlines()
        if not maps:
            raise ValueError("unreadable process mappings")
        for row in maps:
            fields = row.split(None, 5)
            if len(fields) == 6 and fields[5].startswith("/") and owned(fields[5], cwd):
                raise ValueError("uses a mapped DOZO file")
        if started != identity() or (proc / "cmdline").read_bytes() != cmdline or cwd != link("cwd") or exe != link("exe"):
            raise ValueError("process changed during inspection")
        return {"pid": int(proc.name), "cwd": str(cwd), "entry": str(entry)}
    except (OSError, ValueError, IndexError, RuntimeError) as error:
        # Files and processes may disappear between nvidia-smi and /proc. An
        # unverified PID blocks this attempt; diagnostics never expose argv.
        reason = str(error) if type(error) is ValueError else "process details unavailable"
        return {"pid": int(proc.name), "reason": reason}


def _drain_marker(root):
    try:
        marker = (root / "var/dozo/rsi/drain.json").stat()
    except FileNotFoundError:
        return None
    return marker.st_dev, marker.st_ino, marker.st_ctime_ns


def rsi_drain(root, owners, *, drained_before_scan):
    """Ask for an RSI drain while a line can still admit a generation.

    A line that is running or awaiting approval admits its next generation after the current one, and a
    line named by a waiting or active owned run (``owners``) has one in flight. A ``line.json`` that cannot
    be read counts as active, since it may still admit one. Draining stops admissions; the runs already
    admitted are listed as live study runs and finish on their own.
    """
    base = root / "var/dozo/rsi"
    if not research_components.enabled(root, "rsi"):
        return []
    if _drain_marker(root) != drained_before_scan:
        return ["rsi: drain changed while checking live runs. Repeat preflight."]
    if drained_before_scan is not None:
        return []
    named = set(owners)
    for path in base.glob("*/rsi-line-*/line.json"):
        try:
            line = json.loads(path.read_bytes())
            state, identity = line.get("state"), line.get("id")
        except (OSError, ValueError, AttributeError):
            state, identity = None, path.parent.name
            named.add(identity)
        if state in ("running", "awaiting_approval"):
            named.add(identity)
    if not named:
        return []
    count = len(named)
    runtime = root / "runtime"
    command = shlex.join([str(runtime / ".venv/bin/python"), "-P", "-m", "dozo.robot_learning.rsi.cli",
                          "--root", str(root), "drain"])
    return [f"rsi: {count} line{'s' if count != 1 else ''} active; "
            f"run PYTHONPATH={shlex.quote(str(runtime))} {command}"]


def pending(root, external_gpu_root=None, gpu_report=None):
    base = root / "var/dozo"
    work = []
    for name, table in (("training/queue.sqlite3", "jobs"), ("hub/imports.sqlite3", "imports"),
                        ("arena/leaderboards.sqlite3", "import_jobs")):
        path = base / name
        if path.is_file():
            with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
                if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table,)).fetchone():
                    for state, count in db.execute(f"SELECT state,count(*) FROM {table} GROUP BY state"):
                        if state in LIVE_STATES:
                            work.append(f"{table}: {count} {state}")
    # Only a marker observed before the scan fences every admission included in this check.
    drained_before_scan = _drain_marker(root)
    rsi_lines = set()
    for pattern in ("vla/runs/*/job.json", "scenes/runs/*/job.json", "world-study-jobs/campaign-*/job.json",
                    "studies/runs/study-run-*/job.json"):
        for path in base.glob(pattern):
            job = json.loads(path.read_bytes())
            if job.get("state") in LIVE_STATES:
                work.append(path.parent.name)
                if (job.get("owner") or {}).get("kind") == "rsi":
                    rsi_lines.add(job["owner"].get("line"))
    work.extend(rsi_drain(root, rsi_lines, drained_before_scan=drained_before_scan))
    # A camera preview or CPU-only simulation may not hold a GPU lease.
    launch_lock = root / "logs/web-simulation.lock"
    checks = [(launch_lock, "simulation publisher", fcntl.LOCK_SH)]
    checks.extend((path, "DOZO GPU lease " + path.name, fcntl.LOCK_EX)
                  for path in (root / "logs").glob("*gpu*.lock") if path.is_file() and not path.is_symlink())
    for path, label, mode in checks:
        try:
            with path.open("rb") as handle:
                try:
                    fcntl.flock(handle, mode | fcntl.LOCK_NB)
                except BlockingIOError:
                    work.append(label)
        except FileNotFoundError:
            continue
    project = external_project(external_gpu_root, root)
    processes = {"external_root": str(project) if project else None, "exempt": [], "blocking": []}
    has_gpu_query = shutil.which("nvidia-smi")
    if project and not has_gpu_query:
        raise RuntimeError("The external GPU project requires an available nvidia-smi process inventory.")
    if has_gpu_query:
        pids = command("nvidia-smi", "--query-compute-apps=pid", "--format=csv,noheader",
                       capture_output=True, text=True).stdout.splitlines()
        for pid in dict.fromkeys(row.strip() for row in pids if row.strip()):
            if not re.fullmatch(r"[1-9]\d*", pid):
                record = {"pid": pid, "reason": "unidentified GPU process"}
            elif project:
                record = external_gpu_process(Path("/proc") / pid, project, root)
            else:
                record = {"pid": int(pid), "reason": "exclusive GPU admission"}
            processes["blocking" if "reason" in record else "exempt"].append(record)
        if processes["blocking"]:
            work.append("GPU compute PIDs: " + ", ".join(str(r["pid"]) for r in processes["blocking"]))
    if gpu_report is not None:
        gpu_report.update(processes)
    # Assistant turns exist in memory. Its Node process exits at the end of the turn.
    for proc in Path("/proc").glob("[0-9]*/cmdline"):
        try:
            args = proc.read_bytes().split(b"\0")
        except (PermissionError, FileNotFoundError, ProcessLookupError):
            continue
        if any(a.endswith(b"/ra-worker.mjs") and Path(os.fsdecode(a)).resolve().is_relative_to(root) for a in args):
            work.append("assistant worker PID " + proc.parent.name)
    return work


def target(raw):
    path = Path(raw)
    if not path.is_absolute() or path == Path("/") or path.resolve() != path:
        raise ValueError("Use an absolute physical installation directory without symlinks.")
    return path


def inspect_host(raw, external_gpu_root=None):
    if platform.system() != "Linux" or platform.machine() not in ("x86_64", "amd64") or not Path("/run/systemd/system").is_dir():
        raise RuntimeError("The complete research service requires an x86-64 Linux systemd host.")
    if sys.version_info < (3, 11) or os.getuid() == 0:
        raise RuntimeError("Use your non-root Linux service account and system Python 3.11+ (Ubuntu 24.04 recommended).")
    root = target(raw)
    fresh = not root.exists() or (root.is_dir() and not any(root.iterdir()))
    if not fresh and not (root / "var/dozo/auth/accounts.sqlite3").is_file():
        raise RuntimeError("The nonempty install root has no account database. Check the target or restore the existing state first.")
    from deploy_project import check_runtime_layout
    check_runtime_layout(root)
    from deploy_project import uv_command
    uv_command()  # uv provides Python 3.12 and every environment; it must exist before maintenance starts.
    if root.parent.is_dir() and not os.access(root.parent, os.W_OK):
        raise RuntimeError(f"The service account needs a dedicated writable parent for atomic release exchange: {root.parent}")
    active = units(root)
    if fresh and active:
        raise RuntimeError("Research services are active against an empty installation. Inspect the volume before deploying.")
    disk = next(p for p in (root, *root.parents) if p.exists())
    # Optional installations use the paths selected by the operator's active profiles.
    vendor = {}
    for key, profile, field, tail in (
        ("openvla", "research/vla-monitor.json", "python", ""),
        ("openvla_weights", "robot_learning/policies/vla/openvla/openvla.json", "checkpoint", "config.json"),
    ):
        file = root / "configs" / profile
        selected = json.loads(file.read_text()).get(field) if file.is_file() else None
        vendor[key] = isinstance(selected, str) and bool(selected) and (root / selected / tail).is_file()
    image = os.environ.get("DOZO_ISAAC_IMAGE") or "dozo-isaac:local"
    vendor["isaac_image"] = bool(shutil.which("docker") and subprocess.run(
        ["docker", "image", "inspect", image], stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL).returncode == 0)
    gpu_report = {}
    work = pending(root, external_gpu_root, gpu_report)
    return {"root": str(root), "new_install": fresh, "active_services": active,
            "pending_work": work, "gpu_processes": gpu_report, "free_bytes": shutil.disk_usage(disk).free,
            "required_commands_missing": [c for c in ("git", "rsync", "ffmpeg", "ffprobe", "curl", "xz") if not shutil.which(c)],
            "runtime_paths_present": {name: (root / name).exists() for name in
                ("runtime/.venv/bin/python", ".mujoco-venv/bin/python", "tools/scene-usd/bin/python", "bin/node")},
            "optional_components_present": vendor}


def write_report(path, record):
    with tempfile.NamedTemporaryFile(dir=path.parent, mode="w", delete=False) as tmp:
        json.dump(record, tmp, indent=2)
        tmp.write("\n")
        tmp.flush()
        os.fsync(tmp.fileno())
    os.replace(tmp.name, path)


def components_ready(root):
    script = root / "deploy/install_research_components.sh"
    return subprocess.run(["bash", script, root, root, "check"], stdout=sys.stderr).returncode == 0


def tls_ready(root, managed):
    from deploy_project import content_identity
    script = "deploy/provision_gateway_tls.py"
    if script not in managed:
        return True
    python = root / "runtime/.venv/bin/python"
    return subprocess.run([python, "-B", root / script, "--root", root, "--release", content_identity(managed),
                           "--check-only"], stdout=sys.stderr).returncode == 0


def check_units(root, overlay, selected=research_components.NAMES):
    # A local customization must be reviewed before replacing the unit. systemd drop-ins remain independent.
    changed = []
    for name in UNITS:
        unit = Path("/etc/systemd/system") / name
        if name == UNITS[2] and "studio" not in selected and not unit.exists() and not unit.is_symlink():
            continue
        want = (overlay / "environment" / name).read_bytes()
        if unit.is_symlink():
            raise ValueError(f"Inspect existing unit link before deployment: {unit}")
        if unit.exists():
            current = unit.read_bytes()
            if current == want:
                continue
            old = root / "environment" / name
            if not old.is_file() or old.read_bytes() != current:
                raise ValueError(f"Local systemd definition differs from the previous release: {unit}. Preserve overrides in a drop-in.")
        changed.append(name)
    return changed


def https_entry(root, managed, acceptance=None):
    import ssl
    from listener_settings import configured_host
    from research_release_health import probe_settings, verify_entry
    from site_config import read_site

    node = read_site(root / "configs/project/site.json")["network"]["research"]
    origin, context = probe_settings(root, node)
    listen = configured_host(root)
    host = {"*": "127.0.0.1", "0.0.0.0": "127.0.0.1", "::": "::1"}.get(listen, listen)
    for attempt in range(25):
        try:
            verify_entry((host, node["port"]), origin, context, managed["workbench/index.html"]["sha256"], acceptance)
            return origin.geturl() + "/workbench/"
        except ssl.SSLCertVerificationError:
            raise
        except OSError:
            if attempt == 24:
                raise
            time.sleep(0.5)


def verify_studio(root):
    """systemd may report active before the dynamic user has read its profile and bound the port."""
    from site_config import read_site

    port = read_site(root / "configs/project/site.json")["network"]["studio_port"]
    deadline = time.monotonic() + 60
    while True:
        try:
            with closing(http.client.HTTPConnection("127.0.0.1", port, timeout=3)) as conn:
                conn.request("GET", "/")
                with conn.getresponse() as response:
                    if (response.status == 200 and response.headers.get_content_type() == "text/html"
                            and b"<!doctype html>" in response.read(128).lower()):
                        return
                    raise ValueError(f"Unexpected MuJoCo Studio response on port {port}: HTTP {response.status}.")
        except (OSError, http.client.HTTPException) as exc:
            if time.monotonic() >= deadline:
                raise RuntimeError(f"MuJoCo Studio did not serve its page on loopback port {port}. Check its journal.") from exc
            time.sleep(0.5)


def backup_directory(root, stage, location):
    backups = Path(location) if location is not None else root.parent / "dozo-backups"
    if backups != backups.resolve() or any(backups.is_relative_to(p) or p.is_relative_to(backups) for p in (root, stage)):
        raise ValueError("Select an absolute physical backup directory outside the installation and staging trees.")
    backups.mkdir(mode=0o700, exist_ok=True)
    if not backups.is_dir() or backups.stat().st_uid != os.geteuid() or backups.stat().st_mode & 0o777 != 0o700:
        raise ValueError("Use a backup directory owned by the service account with permissions 0700.")
    return backups


def deploy(raw, stage, external_gpu_root=None, backup_dir=None, requested=None):
    from deploy_project import activate, check_files, check_single_filesystem, release_lock, validate_managed_paths
    from research_backup import backup, check_continuity, restore

    stage = stage.resolve(strict=True)
    record = json.loads((stage / "release.json").read_bytes())
    if record["role"] != "simulation":
        raise ValueError("Expected the research release.")
    overlay, managed = stage / "overlay", record["files"]
    validate_managed_paths(managed)
    check_files(overlay, managed)
    base = inspect_host(raw, external_gpu_root)
    root = Path(base["root"])
    if base["pending_work"]:
        raise RuntimeError("Drain accepted work before deployment: " + ", ".join(base["pending_work"]))
    sudo = ["sudo", "-n"]
    command(*sudo, "true")
    if not root.parent.exists():
        command(*sudo, "install", "-d", "-o", getpass.getuser(), "-g", str(os.getgid()), root.parent)
    if not os.access(root.parent, os.W_OK):
        raise RuntimeError(f"The service account needs write access to {root.parent} for atomic release exchange.")
    with release_lock(root, exclusive=True):
        base = inspect_host(raw, external_gpu_root)
        if base["pending_work"]:
            raise RuntimeError("Drain pending work: " + ", ".join(base["pending_work"]))
        previous = research_components.installed(root)
        selected = previous if requested is None else research_components.selection(requested)
        check_single_filesystem(root)
        fresh = base["new_install"]
        marker = root.parent / ".dozo-research-maintenance.json"
        resume = json.loads(marker.read_bytes()) if marker.exists() else None
        if resume and requested is None and "selected_components" in resume:
            selected = research_components.selection(resume["selected_components"])
        changed = check_units(root, overlay, selected)
        if base["required_commands_missing"] or fresh or (set(selected) - set(previous)) & {"studio", "usd"}:
            command(*sudo, "apt-get", "update")
            command(*sudo, "env", "DEBIAN_FRONTEND=noninteractive", "apt-get", "install", "-y", "--no-install-recommends", "ca-certificates", "git", "rsync", "ffmpeg", "curl", "xz-utils",
                    *(("libgl1", "libegl1") if set(selected) & {"studio", "usd"} else ()))
        if fresh:
            root.mkdir(mode=0o755, exist_ok=True)
        # This marker is independent of directory exchange and records exactly which stopped units to recover on retry.
        current = root / "var/dozo/releases/simulation.json"
        active = base["active_services"]
        saved_services = (resume or {}).get("restart_services", [])
        before = list(dict.fromkeys([*active, *(resume or {}).get("previous_services", saved_services)]))
        if any(name not in UNITS for name in before):
            raise ValueError("Unexpected unit in pending research maintenance.")
        studio = UNITS[2]
        first_install = fresh or bool(resume and resume.get("new_install"))
        desired = list(UNITS) if first_install else list(dict.fromkeys([*before, *saved_services]))
        if any(name not in UNITS for name in desired):
            raise ValueError("Unexpected unit in pending research maintenance.")
        if "studio" not in selected:
            desired = [name for name in desired if name != studio]
        elif "studio" not in previous and studio not in desired:
            desired.append(studio)
        toggle_studio = not first_install and ("studio" in previous) != ("studio" in selected)
        old_enabled = (resume or {}).get("studio_was_enabled")
        if toggle_studio and old_enabled is None:
            old_enabled = unit_enabled(studio)
        if not fresh and not resume and previous == selected and not changed and not base["required_commands_missing"] and current.is_file():
            if json.loads(current.read_bytes())["files"] == managed:
                try:
                    installed = activate("simulation", root, locked=True)
                except (ValueError, OSError, subprocess.CalledProcessError):
                    installed = None  # Repair a missing managed file or runtime from the verified stage.
                if installed and components_ready(root) and tls_ready(root, managed):
                    if UNITS[0] in active:
                        https_entry(root, managed)
                    if "dozo-mujoco-studio.service" in active:
                        verify_studio(root)
                    return {**base, "research_components": research_components.flags(selected),
                            "result": "already_installed", "installed": installed}
        backups = backup_directory(root, stage, backup_dir)
        if not fresh:
            from research_backup import STATE
            members = [root / part for part in STATE if (root / part).exists() or (root / part).is_symlink()]
            size = command("du", "-s", "-B1", "--", *members, capture_output=True, text=True)
            copy_bytes = 2 * sum(int(row.split()[0]) for row in size.stdout.splitlines())
            if copy_bytes > shutil.disk_usage(backups).free:
                raise RuntimeError(f"The backup and restored copy need approximately {copy_bytes} bytes. Free space on {backups} before deploying.")
        journal = Path(tempfile.mkdtemp(prefix="release-", dir=backups))
        report = {"root": str(root), "restart_services": desired, "previous_services": before,
                  "studio_was_enabled": old_enabled, "selected_components": list(selected),
                  "research_components": research_components.flags(selected), "journal": str(journal),
                  "new_install": fresh, "optional_components_present": base["optional_components_present"]}
        print(f"Protected release record: {journal}", file=sys.stderr, flush=True)
        write_report(marker, report)
        write_report(journal / "maintenance.json", report)
        published = False
        unit_dir = Path("/etc/systemd/system")
        for name in changed:
            if (unit_dir / name).is_file():
                command("cp", "--preserve=mode,timestamps", unit_dir / name, journal / name)
        try:
            if active:
                command(*sudo, "systemctl", "stop", *active)
            gpu_report = {}
            busy = pending(root, external_gpu_root, gpu_report)
            report["gpu_processes"] = gpu_report
            write_report(journal / "maintenance.json", report)
            if busy:
                raise RuntimeError("Work appeared during maintenance: " + ", ".join(busy))
            archive = journal / "state"
            if not fresh:
                report["backup"] = backup(root, archive, locked=True)
                report["restore"] = restore(archive, journal / "restore", report["backup"]["manifest_sha256"])
            def components(candidate, physical):
                receipt = candidate / research_components.RECEIPT
                if receipt.parent.resolve() != receipt.parent:
                    raise ValueError("Research component receipts must remain in the candidate.")
                receipt.parent.mkdir(parents=True, exist_ok=True)
                write_report(receipt, {"schema_version": 1, "enabled": list(selected)})
                command("bash", candidate / "deploy/install_research_components.sh", candidate, physical, stdout=sys.stderr)
            gate = Path("var/dozo/releases/.https-acceptance")
            acceptance = journal.name
            def continuity(candidate, files):
                if not fresh:
                    report["continuity"] = check_continuity(candidate, archive, files, restored=journal / "restore")
                # Atomic replacement also isolates an acceptance marker retained after a host crash.
                write_report(candidate / gate, acceptance)

            def accept_live():
                # activate() retains the prior root until this returns. Opening the write gate
                # is the last operation, after the actual gateway, units and receipt all pass.
                start_attempted = False
                enable_attempted = False
                try:
                    for name in changed:
                        command(*sudo, "install", "-m", "644", root / "environment" / name, unit_dir)
                    if changed:
                        command(*sudo, "systemctl", "daemon-reload")
                    if first_install:
                        enable_attempted = True
                        command(*sudo, "systemctl", "enable", *desired)
                    elif toggle_studio and old_enabled != ("studio" in selected):
                        enable_attempted = True
                        command(*sudo, "systemctl", "enable" if "studio" in selected else "disable", studio)
                    if desired:
                        start_attempted = True
                        command(*sudo, "systemctl", "start", *desired)
                    if UNITS[0] in desired:
                        report["https"] = https_entry(root, managed, acceptance)
                    if "dozo-mujoco-studio.service" in desired:
                        verify_studio(root)
                    report["installed"] = activate("simulation", root, locked=True)
                    report["active_services"] = units(root)
                    if not set(desired).issubset(report["active_services"]):
                        raise RuntimeError("Research units did not recover.")
                    (root / gate).unlink()
                except BaseException:
                    if start_attempted:
                        command(*sudo, "systemctl", "stop", *desired)
                    if enable_attempted:
                        if first_install:
                            command(*sudo, "systemctl", "disable", *desired)
                        else:
                            command(*sudo, "systemctl", "enable" if old_enabled else "disable", studio)
                    for name in changed:
                        saved = journal / name
                        if saved.is_file():
                            command(*sudo, "install", "-m", "644", saved, unit_dir)
                        else:
                            command(*sudo, "rm", "-f", "--", unit_dir / name)
                    if changed:
                        command(*sudo, "systemctl", "daemon-reload")
                    report["result"] = "acceptance_failed"
                    raise

            os.environ["DOZO_RELEASE_PRESERVE_OWNERS"] = "1"
            activate("simulation", root, stage, locked=True, prepare_components=components,
                     verify_state=continuity, after_exchange=accept_live)
            published = True
        finally:
            try:
                write_report(journal / "maintenance.json", report)
            finally:
                if not published and not first_install and before:
                    command(*sudo, "systemctl", "start", *before)
        report["result"] = "deployed"
        write_report(journal / "maintenance.json", report)
        marker.unlink()
        return report


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("action", choices=("preflight", "deploy"))
    cli.add_argument("root")
    cli.add_argument("stage", nargs="?", type=Path)
    cli.add_argument("--research-components", metavar="SELECTION", help="core, full, or comma-separated studio,usd,assistant,astra,rsi (rsi is never part of full)")
    cli.add_argument("--external-gpu-root", metavar="PROJECT", help="Allow positively attributed independent Python GPU scripts in this physical project")
    cli.add_argument("--backup-dir", type=Path, help="Private backup destination on this host")
    options = cli.parse_args()
    if options.backup_dir and options.action != "deploy":
        cli.error("--backup-dir requires deploy")
    if options.action == "deploy" and not options.stage:
        cli.error("deploy requires a verified stage")
    for sig in (signal.SIGHUP, signal.SIGTERM):
        signal.signal(sig, lambda signum, frame: sys.exit(128 + signum))
    if options.action == "preflight":
        report = inspect_host(options.root, options.external_gpu_root)
        installed = research_components.installed(options.root)
        selected = installed if options.research_components is None else research_components.selection(options.research_components)
        report.update(configured_components=None if report["new_install"] else research_components.flags(installed),
                      selected_components=research_components.flags(selected))
    else:
        report = deploy(options.root, options.stage, options.external_gpu_root, options.backup_dir, options.research_components)
    print(json.dumps(report))
