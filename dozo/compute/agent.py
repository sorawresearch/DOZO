#!/usr/bin/env python3
"""DOZO compute agent: report this machine's GPUs, processes, CPU, memory and disk to the research gateway.

Standard library only, so it runs on a fresh GPU server, a cloud pod or a Jetson:

    python3 dozo-agent.py --server https://lab.example --join <code>   # first run, prints nothing secret
    python3 dozo-agent.py --server https://lab.example                 # later runs reuse the saved key

The agent only opens outgoing requests and never listens on the network. It runs no command it receives:
a study phase placed on this machine runs as `python -m <registered recipe module>` from a code bundle whose
SHA-256 the gateway names, with parent files checked against their pinned digests. Every file the recipe writes
is uploaded with its digest. Start with --no-jobs to report measurements only.
Process reports carry a short label (a module or script name), never full command lines or environments.
The gateway imports `sample` and `hardware` to measure its own host.
"""
import argparse
import csv
import json
import os
import platform
import re
import hashlib
import shutil
import signal
import socket
import ssl
import subprocess
import sys
import tarfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

VERSION = "0.2.0"
KEY_FILE = Path.home() / ".config/dozo-agent/key.json"
WORK_DIR = Path.home() / ".cache/dozo-agent"
MODULE = re.compile(r"[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*")
FILE_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]*(?:/[A-Za-z0-9][A-Za-z0-9._-]*)*")
RUN_ID = re.compile(r"study-run-[0-9a-f]{32}")
CODE_NAME = re.compile(r"[A-Za-z0-9_][A-Za-z0-9._-]*(?:/[A-Za-z0-9_][A-Za-z0-9._-]*)*")


def _run(args, timeout=3):
    try:
        return subprocess.run(args, text=True, capture_output=True, timeout=timeout, check=True).stdout
    except (OSError, subprocess.SubprocessError):
        return None


def _num(value, cast=float):
    try:
        return cast(value)
    except (TypeError, ValueError):
        return None


def _smi(query):
    out = _run(["nvidia-smi", query, "--format=csv,noheader,nounits"])
    return list(csv.reader(out.splitlines(), skipinitialspace=True)) if out else None


def _cpu_times():
    try:
        fields = Path("/proc/stat").read_text().split("\n", 1)[0].split()[1:]
        values = [int(v) for v in fields]
        return sum(values), values[3] + (values[4] if len(values) > 4 else 0)
    except (OSError, ValueError, IndexError):
        return None


def _meminfo():
    try:
        rows = dict(line.split(":", 1) for line in Path("/proc/meminfo").read_text().splitlines() if ":" in line)
        total = int(rows["MemTotal"].split()[0]) * 1024
        free = int(rows.get("MemAvailable", rows["MemFree"]).split()[0]) * 1024
        return total - free, total
    except (OSError, KeyError, ValueError):
        return None, None


def label(pid):
    """A short, non-secret name for a process: the Python module or script, else the executable."""
    try:
        parts = [p for p in Path(f"/proc/{pid}/cmdline").read_bytes().split(b"\0") if p]
        args = [p.decode(errors="replace") for p in parts]
    except OSError:
        return None
    if not args:
        return None
    if "-m" in args[:-1]:
        return args[args.index("-m") + 1][:80]
    script = next((a for a in args[1:] if a.endswith(".py")), None)
    return os.path.basename(script or args[0])[:80]


def _tegrastats():
    """One reading on a Jetson. tegrastats streams; read its first line."""
    try:
        proc = subprocess.Popen(["tegrastats", "--interval", "500"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
        line = proc.stdout.readline()
        proc.kill()
        proc.wait(timeout=2)
    except (OSError, subprocess.SubprocessError):
        return None
    return parse_tegrastats(line)


def parse_tegrastats(line):
    util = re.search(r"GR3D_FREQ (\d+)%", line)
    ram = re.search(r"RAM (\d+)/(\d+)MB", line)
    temp = re.search(r"(?:GPU|gpu)@([\d.]+)C", line)
    power = re.search(r"VDD_GPU_SOC (\d+)mW", line) or re.search(r"POM_5V_GPU (\d+)/", line)
    if not util:
        return None
    return {"index": 0, "util": int(util.group(1)), "memory_used": int(ram.group(1)) * 2**20 if ram else None,
            "memory_total": int(ram.group(2)) * 2**20 if ram else None, "temperature": _num(temp.group(1)) if temp else None,
            "power": int(power.group(1)) / 1000 if power else None, "power_limit": None, "shared_memory": True}


def hardware():
    cards = _smi("--query-gpu=index,uuid,name,memory.total,driver_version") or []
    cuda = None
    head = _run(["nvidia-smi"]) or ""
    match = re.search(r"CUDA Version: ([\d.]+)", head)
    if match:
        cuda = match.group(1)
    jetson = Path("/etc/nv_tegra_release").exists()
    model = None
    try:
        model = next((line.split(":", 1)[1].strip() for line in Path("/proc/cpuinfo").read_text().splitlines() if line.lower().startswith("model name")), None)
    except OSError:
        pass
    if jetson and model is None:
        try:
            model = Path("/proc/device-tree/model").read_text().strip("\0 \n")
        except OSError:
            pass
    return {
        "agent": VERSION, "python": platform.python_version(), "hostname": socket.gethostname()[:64], "os": f"{platform.system()} {platform.release()}"[:80],
        "cpu_model": (model or platform.processor() or "")[:120], "cpu_count": os.cpu_count(), "memory_total": _meminfo()[1],
        "driver": cards[0][4] if cards else None, "cuda": cuda, "jetson": jetson,
        "gpus": [{"index": _num(c[0], int), "uuid": c[1][:64], "name": c[2][:64], "memory_total": (_num(c[3], int) or 0) * 2**20} for c in cards],
    }


class Sampler:
    """Measures this machine. CPU use is the difference between two readings, so keep one Sampler."""

    def __init__(self, disks=("/",)):
        self.previous = _cpu_times()
        self.disks = disks

    def sample(self):
        now = _cpu_times()
        cpu = None
        if now and self.previous and now[0] > self.previous[0]:
            cpu = round(100 * (1 - (now[1] - self.previous[1]) / (now[0] - self.previous[0])), 1)
        self.previous = now
        used, total = _meminfo()
        gpus, processes = [], []
        rows = _smi("--query-gpu=index,uuid,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,power.limit")
        if rows:
            uuids = {}
            for r in rows:
                uuids[r[1]] = _num(r[0], int)
                gpus.append({"index": _num(r[0], int), "util": _num(r[2], int), "memory_used": (_num(r[3], int) or 0) * 2**20,
                             "memory_total": (_num(r[4], int) or 0) * 2**20, "temperature": _num(r[5]), "power": _num(r[6]),
                             "power_limit": _num(r[7])})
            for r in _smi("--query-compute-apps=gpu_uuid,pid,used_memory,process_name") or []:
                pid = _num(r[1], int)
                if pid is None:
                    continue
                processes.append({"pid": pid, "gpu_index": uuids.get(r[0]), "memory_used": (_num(r[2], int) or 0) * 2**20,
                                  "name": os.path.basename(r[3])[:64], "label": label(pid)})
        else:
            jetson = _tegrastats() if Path("/etc/nv_tegra_release").exists() else None
            if jetson:
                gpus.append(jetson)
        disks = []
        for path in self.disks:
            try:
                usage = shutil.disk_usage(path)
                disks.append({"path": path, "used": usage.used, "total": usage.total})
            except OSError:
                pass
        return {"time": time.time(), "cpu_percent": cpu, "memory_used": used, "memory_total": total,
                "load1": round(os.getloadavg()[0], 2) if hasattr(os, "getloadavg") else None,
                "disks": disks, "gpus": gpus, "processes": processes[:64]}


def _open(server, path, key=None, ca=None, method="GET", data=None, headers=None, timeout=10):
    request = urllib.request.Request(server.rstrip("/") + path, data=data, method=method,
                                     headers={"User-Agent": f"dozo-agent/{VERSION}", **(headers or {}),
                                              **({"Authorization": "Bearer " + key} if key else {})})
    context = ssl.create_default_context(cafile=ca) if ca else None
    return urllib.request.urlopen(request, timeout=timeout, context=context)


def _post(server, path, body, key=None, ca=None):
    with _open(server, path, key, ca, "POST", json.dumps(body).encode(), {"Content-Type": "application/json"}) as response:
        return json.loads(response.read() or b"{}")


def _download(server, path, key, ca, target, expected):
    """Stream a file to `target`, accepting it only if its SHA-256 is the expected one."""
    target.parent.mkdir(parents=True, exist_ok=True)
    partial, digest = target.with_name(target.name + ".part"), hashlib.sha256()
    with _open(server, path, key, ca, timeout=60) as response, partial.open("wb") as out:
        for block in iter(lambda: response.read(1 << 20), b""):
            digest.update(block)
            out.write(block)
    if digest.hexdigest() != expected:
        partial.unlink()
        raise ValueError(f"{target.name} did not match its pinned digest.")
    os.replace(partial, target)


def _code(server, key, ca, work, code):
    """Unpack the named code bundle once; later runs of the same code reuse it."""
    sha = code["sha256"]
    if not re.fullmatch(r"[0-9a-f]{64}", sha):
        raise ValueError("The gateway named an invalid code bundle.")
    folder = work / "code" / sha
    if (folder / ".complete").is_file():
        return folder
    archive = work / "code" / f"{sha}.tar.gz"
    _download(server, f"/api/compute/agent/code/{sha}.tar.gz", key, ca, archive, sha)
    shutil.rmtree(folder, ignore_errors=True)
    with tarfile.open(archive, "r:gz") as tar:
        for member in tar:
            if not member.isfile() or not CODE_NAME.fullmatch(member.name) or ".." in member.name.split("/"):
                raise ValueError(f"The code bundle holds an unexpected entry: {member.name}")
            target = folder / member.name
            target.parent.mkdir(parents=True, exist_ok=True)
            with tar.extractfile(member) as source, target.open("wb") as out:
                shutil.copyfileobj(source, out)
    (folder / ".complete").touch()
    archive.unlink()
    return folder


def _free_gpu():
    """The GPU with the most free memory, as CUDA_VISIBLE_DEVICES expects it."""
    rows = _smi("--query-gpu=index,memory.used,memory.total")
    if rows:
        return str(max(rows, key=lambda r: (_num(r[2], int) or 0) - (_num(r[1], int) or 0))[0])
    return "0" if Path("/etc/nv_tegra_release").exists() else None


class Runner(threading.Thread):
    """Runs one study phase placed on this machine and reports it until the gateway has closed it."""

    def __init__(self, server, key, ca, run_id, work, python, interval=2.0):
        super().__init__(daemon=True, name=run_id)
        self.server, self.key, self.ca, self.id, self.work, self.python, self.interval = server, key, ca, run_id, work, python, interval
        self.base = work / "runs" / run_id
        self.result = None

    def _call(self, action, body):
        return _post(self.server, f"/api/compute/agent/jobs/{self.id}/{action}", body, self.key, self.ca)

    def run(self):
        try:
            self.result = self._run()
        except urllib.error.HTTPError as error:
            print(f"{self.id}: gateway answered HTTP {error.code}.", file=sys.stderr)
        except Exception as error:  # Close the run with a reason rather than leave it running.
            print(f"{self.id}: {error}", file=sys.stderr)
            try:
                self._call("report", {"log": f"\n[dozo-agent] {error}\n"})
                self.result = self._call("finish", {"exit_code": None, "problem": f"The agent could not run the phase: {error}"[:300]})
            except (OSError, ValueError):
                pass
        finally:
            shutil.rmtree(self.base, ignore_errors=True)

    def _run(self):
        spec = self._call("start", {})
        if not MODULE.fullmatch(spec.get("module") or ""):
            raise ValueError("The gateway named an invalid recipe module.")
        code = _code(self.server, self.key, self.ca, self.work, spec["code"])
        out, parents = self.base / "out", {}
        out.mkdir(parents=True, exist_ok=True)
        for phase, parent in spec["parents"].items():
            folder = self.base / "parents" / phase
            for name, sha in parent["files"].items():
                if not FILE_NAME.fullmatch(name):
                    raise ValueError(f"Unexpected parent file name {name}.")
                _download(self.server, f"/api/compute/agent/jobs/{self.id}/parents/{phase}/{name}", self.key, self.ca, folder / name, sha)
            folder.mkdir(parents=True, exist_ok=True)
            parents[phase] = str(folder)
        (out / "request.json").write_text(json.dumps({"study_id": spec["study_id"], "phase": spec["phase"], "params": spec["params"],
                                                      "parents": parents, "seed_note": spec["seed_note"]}))
        gpu = _free_gpu() if spec["needs_gpu"] else ""
        if gpu is None:
            raise ValueError("This study needs a GPU and none is visible.")
        env = {**os.environ, "PYTHONPATH": str(code), "PYTHONUNBUFFERED": "1", "CUDA_VISIBLE_DEVICES": gpu}
        log, sent, stopped = self.base / "log.txt", 0, None
        with log.open("wb") as stream:
            child = subprocess.Popen([self.python, "-m", spec["module"], "--phase", spec["phase"], "--out", str(out),
                                      "--request", str(out / "request.json")], cwd=code, env=env, stdin=subprocess.DEVNULL,
                                     stdout=stream, stderr=subprocess.STDOUT, start_new_session=True)
            while True:
                exited = child.poll() is not None
                with log.open("rb") as reader:
                    reader.seek(sent)
                    chunk = reader.read(1 << 20)
                sent += len(chunk)
                body = {"log": chunk.decode("utf-8", "replace")}
                try:
                    body["progress"] = json.loads((out / "progress.json").read_text())
                except (OSError, ValueError):
                    pass
                try:
                    reply = self._call("report", body)
                except urllib.error.HTTPError as error:
                    if error.code in (401, 403, 404):  # The machine or the run is gone: stop without closing it.
                        self._stop(child)
                        return None
                    reply = {}
                except (OSError, ValueError):
                    reply = {}  # The gateway is unreachable; keep running and report later.
                if reply.get("stop") and stopped is None:
                    stopped = reply.get("reason") if reply.get("reason") in ("cancelled", "timeout") else "cancelled"
                    self._stop(child)
                    continue
                if exited and len(chunk) < 1 << 20:
                    break
                if not exited:
                    time.sleep(self.interval)
        if stopped is None:
            for path in sorted(out.rglob("*")):
                name = path.relative_to(out).as_posix()
                if path.is_dir() or name in ("request.json", "progress.json"):
                    continue
                if path.is_symlink() or not path.is_file():
                    raise ValueError(f"The recipe left a symbolic link or special file: {name}.")
                sha = hashlib.sha256()
                with path.open("rb") as stream:
                    for block in iter(lambda: stream.read(1 << 20), b""):
                        sha.update(block)
                with path.open("rb") as stream:
                    _open(self.server, f"/api/compute/agent/jobs/{self.id}/files/{name}", self.key, self.ca, "PUT", stream,
                          {"Content-Length": str(path.stat().st_size), "X-Content-SHA256": sha.hexdigest(),
                           "Content-Type": "application/octet-stream"}, timeout=120).close()
        return self._call("finish", {"exit_code": child.returncode, "stopped": stopped})

    @staticmethod
    def _stop(child):
        for sig, wait in ((signal.SIGTERM, 10), (signal.SIGKILL, 5)):
            try:
                os.killpg(child.pid, sig)
                child.wait(timeout=wait)
                return
            except ProcessLookupError:
                return
            except subprocess.TimeoutExpired:
                continue


def main(argv=None):
    parser = argparse.ArgumentParser(description="Report this machine to a DOZO research gateway.")
    parser.add_argument("--server", required=True, help="Gateway origin, e.g. https://lab.example or http://127.0.0.1:9101 through a tunnel")
    parser.add_argument("--join", help="One-time join code from Compute → Add a machine")
    parser.add_argument("--key-file", type=Path, default=KEY_FILE)
    parser.add_argument("--ca", help="CA certificate for a gateway with a lab certificate")
    parser.add_argument("--disk", action="append", default=None, help="A path whose disk use is reported; repeatable. Default /")
    parser.add_argument("--once", action="store_true", help="Send one report and exit")
    parser.add_argument("--no-jobs", action="store_true", help="Report measurements only; never run placed study phases")
    parser.add_argument("--python", default=sys.executable, help="Interpreter for study recipes (needs their packages, e.g. NumPy)")
    parser.add_argument("--work", type=Path, default=WORK_DIR, help="Folder for code bundles and running phases")
    args = parser.parse_args(argv)
    # Recipes run with the code bundle as their working directory, so every path they receive is absolute.
    args.work = args.work.expanduser().resolve()
    args.python = shutil.which(args.python) or args.python
    args.python = str(Path(args.python).expanduser().absolute())
    if args.join:
        reply = _post(args.server, "/api/compute/agent/join", {"code": args.join, "hardware": hardware()}, ca=args.ca)
        args.key_file.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        fd = os.open(args.key_file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as stream:
            json.dump({"server": args.server, "machine": reply["machine"], "key": reply["key"]}, stream)
        print(f"Joined as {reply['machine']}. The key is saved in {args.key_file}.")
    try:
        saved = json.loads(args.key_file.read_text())
    except (OSError, ValueError):
        sys.exit("No saved key. Run once with --join <code> from Compute → Add a machine.")
    sampler, interval, sent_hardware, runners = Sampler(tuple(args.disk or ["/"])), 2.0, False, {}
    while True:
        body = {"sample": sampler.sample()}
        if not sent_hardware:
            body["hardware"] = hardware()
        try:
            reply = _post(args.server, "/api/compute/agent/heartbeat", body, saved["key"], args.ca)
            interval, sent_hardware = float(reply.get("interval_s", interval)), True
            for run_id in [] if args.no_jobs or args.once else reply.get("jobs", []):
                if RUN_ID.fullmatch(run_id) and not (run_id in runners and runners[run_id].is_alive()):
                    runners[run_id] = Runner(args.server, saved["key"], args.ca, run_id, args.work, args.python)
                    runners[run_id].start()
        except urllib.error.HTTPError as error:
            if error.code in (401, 403):
                sys.exit("The gateway no longer accepts this machine's key. It was removed from Compute; join again.")
            print(f"Gateway answered HTTP {error.code}; retrying.", file=sys.stderr)
        except (OSError, ValueError) as error:
            print(f"Gateway unreachable ({error}); retrying.", file=sys.stderr)
        if args.once:
            return
        time.sleep(max(1.0, interval))


if __name__ == "__main__":
    main()
