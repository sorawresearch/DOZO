"""Read-only Jetson and Linux host counters sampled by the monitor."""
import os
from pathlib import Path
import time

MIB = 1024 ** 2
GIB = 1024 ** 3
GPU = Path('/sys/devices/platform/17000000.ga10b')


def number(path):
    try:
        return int(path.read_text().strip())
    except (OSError, ValueError):
        return None


def default_interface():
    try:
        routes = [r.split() for r in Path('/proc/net/route').read_text().splitlines()[1:]]
        candidates = [(int(r[6]), r[0]) for r in routes if len(r) >= 8
                      and r[1] == '00000000' and int(r[3], 16) & 1]
        return min(candidates)[1] if candidates else None
    except (OSError, ValueError):
        return None


class HostIO:
    def __init__(self, data_path):
        self.path = Path(data_path)
        self.previous = {}

    def rate(self, key, source, counters, now):
        last = self.previous.get(key)
        self.previous[key] = (source, counters, now)
        if not last or source != last[0] or now <= last[2]:
            return [None] * len(counters)
        return [(v - p) / (now - last[2]) if p is not None and v is not None and v >= p else None
                for v, p in zip(counters, last[1])]

    def read(self):
        now = time.monotonic()
        interface = default_interface()
        rx = tx = None
        if interface:
            net = Path('/sys/class/net') / interface / 'statistics'
            rx, tx = (number(net / field) for field in ('rx_bytes', 'tx_bytes'))
        down, up = self.rate('network', interface, (rx, tx), now)
        device = None
        sectors_read = sectors_written = busy_ms = available = capacity = None
        try:
            fs = os.statvfs(self.path)
            available, capacity = fs.f_bavail * fs.f_frsize / GIB, fs.f_blocks * fs.f_frsize / GIB
            dev = self.path.stat().st_dev
            block = (Path('/sys/dev/block') / f'{os.major(dev)}:{os.minor(dev)}').resolve(strict=True)
            fields = (block/'stat').read_text().split()
            sectors_read, sectors_written, busy_ms = (int(fields[i]) for i in (2, 6, 9))
            device = block.name
        except (OSError, ValueError, IndexError):
            pass
        read, write, busy = self.rate('storage', device, (sectors_read, sectors_written, busy_ms), now)
        load = number(GPU / 'load')
        freq_path = next((GPU/'devfreq').glob('*/cur_freq'), None)
        freq = number(freq_path) if freq_path else None
        return dict(network_interface=interface, rx_mib_s=None if down is None else down/MIB,
                    tx_mib_s=None if up is None else up/MIB, disk_device=device,
                    disk_read_mib_s=None if read is None else read*512/MIB,
                    disk_write_mib_s=None if write is None else write*512/MIB,
                    disk_busy_percent=None if busy is None else min(100, busy/10),
                    disk_free_gib=available, disk_total_gib=capacity,
                    gpu_percent=load/10 if load is not None and 0<=load<=1000 else None,
                    gpu_mhz=freq/1e6 if freq is not None else None)
