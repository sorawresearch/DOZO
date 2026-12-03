"""On the Jetson, write one consistent monitor observation to stdout as a tar file."""

import argparse
import fcntl
import io
import json
import os
import sys
import tarfile
import time
from pathlib import Path

root = Path(os.environ.get("DOZO_ROOT", "/opt/dozo/current")) / "captures/monitor"
names = ["cloud.ply", "cloud-rgb.jpg", "cloud-meta.json"]
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--max-cloud-age-s", type=float, default=3.0,
                    help="Wait for an RGB-D publication younger than this many seconds.")
args = parser.parse_args()
if not 0 < args.max_cloud_age_s <= 3:
    parser.error("Expected a maximum cloud age in (0, 3] seconds.")


def versions():
    stats = [(root / name).stat() for name in names]
    return [(s.st_ino, s.st_mtime_ns, s.st_size) for s in stats]


# Also runs from stdin over SSH, independently of the HTTP preview process.
try:
    lease = (root / "snapshot.lease").open("rb")
except FileNotFoundError:
    lease = None  # Previous releases publish the cloud continuously.
if lease is not None:
    fcntl.flock(lease, fcntl.LOCK_SH)
for attempt in range(40):
    try:
        before = versions()
        data = {name: (root / name).read_bytes() for name in names}
        data["monitor-status.json"] = (root / "monitor-status.json").read_bytes()
    except FileNotFoundError:
        time.sleep(0.07)
        continue
    now = time.time()
    times = [version[1] / 1e9 for version in before]
    status = json.loads(data["monitor-status.json"])
    # The producer atomically replaces the cloud, RGB and metadata in that order.
    if (
        before == versions()
        and times == sorted(times)
        and times[-1] - times[0] < 0.5
        and 0 <= now - times[-1] < args.max_cloud_age_s
        and 0 <= now - status["updated_unix_s"] < 2
    ):
        break
    time.sleep(0.07)
else:
    sys.exit("No fresh matched RGB-D observation and monitor status")

if lease is not None:
    lease.close()

data["capture.json"] = json.dumps(
    {"cloud_published_unix_s": times[-1], "snapshot_unix_s": now}
).encode()
with tarfile.open(fileobj=sys.stdout.buffer, mode="w|") as archive:
    for name, blob in data.items():
        item = tarfile.TarInfo(name)
        item.size = len(blob)
        item.mtime = int(now)
        archive.addfile(item, io.BytesIO(blob))
