#!/usr/bin/env python3
"""DOZO compute agent: report this machine's GPUs, processes, CPU, memory and disk to the research gateway.

Standard library only, so it runs on a fresh GPU server, a cloud pod or a Jetson:

    python3 dozo-agent.py --server https://lab.example --join <code>   # first run, prints nothing secret
    python3 dozo-agent.py --server https://lab.example                 # later runs reuse the saved key

The agent only opens outgoing requests. It never listens on the network and never runs commands it receives.
Process reports carry a short label (a module or script name), never full command lines or environments.
The gateway imports `sample` and `hardware` to measure its own host.
"""
import argparse
import csv
import json
import os
import platform
import re
import shutil
import socket
import ssl
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

VERSION = "0.1.0"
KEY_FILE = Path.home() / ".config/dozo-agent/key.json"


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
        model = next((l.split(":", 1)[1].strip() for l in Path("/proc/cpuinfo").read_text().splitlines() if l.lower().startswith("model name")), None)
    except OSError:
        pass
    if jetson and model is None:
        try:
            model = Path("/proc/device-tree/model").read_text().strip("\0 \n")
        except OSError:
            pass
    return {
        "agent": VERSION, "hostname": socket.gethostname()[:64], "os": f"{platform.system()} {platform.release()}"[:80],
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


def _post(server, path, body, key=None, ca=None):
    request = urllib.request.Request(server.rstrip("/") + path, data=json.dumps(body).encode(), method="POST",
                                     headers={"Content-Type": "application/json", "User-Agent": f"dozo-agent/{VERSION}",
                                              **({"Authorization": "Bearer " + key} if key else {})})
    context = ssl.create_default_context(cafile=ca) if ca else None
    with urllib.request.urlopen(request, timeout=10, context=context) as response:
        return json.loads(response.read() or b"{}")


def main(argv=None):
    parser = argparse.ArgumentParser(description="Report this machine to a DOZO research gateway.")
    parser.add_argument("--server", required=True, help="Gateway origin, e.g. https://lab.example or http://127.0.0.1:9101 through a tunnel")
    parser.add_argument("--join", help="One-time join code from Compute → Add a machine")
    parser.add_argument("--key-file", type=Path, default=KEY_FILE)
    parser.add_argument("--ca", help="CA certificate for a gateway with a lab certificate")
    parser.add_argument("--disk", action="append", default=None, help="A path whose disk use is reported; repeatable. Default /")
    parser.add_argument("--once", action="store_true", help="Send one report and exit")
    args = parser.parse_args(argv)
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
    sampler, interval, sent_hardware = Sampler(tuple(args.disk or ["/"])), 2.0, False
    while True:
        body = {"sample": sampler.sample()}
        if not sent_hardware:
            body["hardware"] = hardware()
        try:
            reply = _post(args.server, "/api/compute/agent/heartbeat", body, saved["key"], args.ca)
            interval, sent_hardware = float(reply.get("interval_s", interval)), True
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
