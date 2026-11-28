"""Bounded, read-only telemetry for the RTX host shared by all web clients."""

import math
import subprocess
import time
from pathlib import Path

def cpu_times(proc):
    try:
        with (proc / "stat").open() as stream:
            fields = stream.readline().split()
        if fields[0] != "cpu" or len(fields) < 5:
            return None
        # Guest time is already included in user/nice; idle includes I/O wait.
        counters = [int(n) for n in fields[1:9]]
        return sum(counters), sum(counters[3:5])
    except (OSError, ValueError, IndexError):
        return None


def used_percent(used, total):
    if used is None or total is None or total <= 0 or not 0 <= used <= total:
        return None
    return 100 * used / total


def gpu_memory_and_load():
    from simulation_catalog import EXECUTION
    try:
        result = subprocess.run(
            ["nvidia-smi", "-i", str(EXECUTION["gpu_index"]), "--query-gpu=utilization.gpu,memory.used,memory.total",
             "--format=csv,noheader,nounits"],
            capture_output=True, text=True, check=True, timeout=1.8,
        )
        fields = result.stdout.strip().split(",")
        if len(fields) == 3:
            def number(raw):
                try:
                    value = float(raw)
                    return value if math.isfinite(value) and value >= 0 else None
                except ValueError:
                    return None
            load, used, total = (number(field) for field in fields)
            return used_percent(load, 100), used, total
    except (OSError, subprocess.SubprocessError):
        pass
    return None, None, None


def sample(previous, proc=Path("/proc")):
    current = cpu_times(proc)
    cpu = None
    if previous and current:
        total = current[0] - previous[0]
        cpu = used_percent(total - (current[1] - previous[1]), total)
    ram = None
    try:
        memory = {}
        for line in (proc / "meminfo").read_text().splitlines():
            name, value = line.split(":", 1)
            if name in ("MemAvailable", "MemTotal"):
                memory[name] = int(value.split()[0])
        ram = used_percent(memory["MemTotal"] - memory["MemAvailable"], memory["MemTotal"])
    except (OSError, ValueError, KeyError, IndexError):
        pass
    gpu, used, total = gpu_memory_and_load()
    return {
        "time": time.time(), "cpu_percent": cpu, "ram_percent": ram, "gpu_percent": gpu,
        "vram_used_mib": used, "vram_total_mib": total, "vram_percent": used_percent(used, total),
    }, current


def research_sampler(root):
    from host_io import HostIO
    io = HostIO(root)
    previous = None
    def observe():
        nonlocal previous
        row, previous = sample(previous)
        counters = io.read()
        # Discrete NVIDIA GPU metrics come from nvidia-smi, not the Jetson sysfs driver.
        row.update({k:v for k,v in counters.items() if k not in ("gpu_percent", "gpu_mhz")})
        return row, {"research": ("online", row["time"])}
    return observe
