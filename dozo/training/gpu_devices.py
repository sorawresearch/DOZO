"""Discover physical CUDA cards and pin selections to UUIDs before starting a job."""
import csv
import json
from functools import lru_cache
import subprocess
from pathlib import Path
import threading
import time

from dozo.core.research_config import ConfigChanged
from dozo.core.paths import CONFIG_DIR


_lock = threading.Lock()
_cached = []
_expires = 0.0


def inventory(refresh=False):
    global _cached, _expires
    with _lock:
        if refresh or time.monotonic() >= _expires:
            _cached = _discover()
            limits = json.loads((CONFIG_DIR / "research/vla-monitor.json").read_bytes())["execution"]
            _expires = time.monotonic() + limits["inventory_cache_s"]
        return list(_cached)


def _discover():
    def query(field):
        result = subprocess.run(
            ["nvidia-smi", field, "--format=csv,noheader,nounits"],
            text=True, capture_output=True, timeout=3, check=True,
        )
        return csv.reader(result.stdout.splitlines(), skipinitialspace=True)

    try:
        busy = {row[0] for row in query("--query-compute-apps=gpu_uuid,pid") if len(row) == 2}
        cards = []
        for index, uid, name, memory in query("--query-gpu=index,uuid,name,memory.total"):
            if not uid.startswith("GPU-"):
                raise ValueError("Physical GPU identity unavailable")
            cards.append(dict(index=int(index), uuid=uid, name=name, memory_mib=int(memory), ready=uid not in busy))
        return cards
    except (OSError, subprocess.SubprocessError, ValueError):
        return []


@lru_cache(maxsize=4)
def _nccl(python, changed_ns):
    try:
        result = subprocess.run([python, "-c", "import torch; raise SystemExit(0 if "
                                 "torch.distributed.is_available() and torch.distributed.is_nccl_available() else 1)"],
                                capture_output=True, timeout=15, check=False)
        return result.returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def supports_ddp(python):
    try:
        return _nccl(python, Path(python).stat().st_mtime_ns)
    except OSError:
        return False


def allocation(devices, requested, default_index, *, distributed):
    indices = [default_index] if requested is None else requested
    if (not isinstance(indices, list) or not indices or any(type(i) is not int or i < 0 for i in indices)
            or len(set(indices)) != len(indices)):
        raise ValueError("Choose distinct nonnegative physical GPU indices.")
    if len(indices) > 1 and not distributed:
        raise ValueError("This workload supports one GPU per job.")
    indexed = {card["index"]: card for card in devices}
    if any(i not in indexed for i in indices):
        raise ConfigChanged("A selected GPU is unavailable. Refresh the hardware list.")
    selected = [indexed[i] for i in indices]
    if any(not card["ready"] for card in selected):
        raise ConfigChanged("A selected GPU is in use. Choose an available card.")
    return selected
