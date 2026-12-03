"""A read-only SSH snapshot holds camera demand until a matched product arrives."""
import fcntl
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile
from tempfile import TemporaryDirectory
import time
import unittest


class SnapshotDemandTests(unittest.TestCase):
    def test_first_snapshot_wakes_a_dormant_producer(self):
        script = Path(__file__).resolve().parents[2] / "scripts/roarm_observation/snapshot.py"
        with TemporaryDirectory() as tmp:
            folder = Path(tmp) / "captures/monitor"
            folder.mkdir(parents=True)
            lease = folder / "snapshot.lease"
            lease.touch(mode=0o444)
            with lease.open("rb") as producer, subprocess.Popen(
                [sys.executable, script], env={**os.environ, "DOZO_ROOT": tmp},
                stdout=subprocess.PIPE, stderr=subprocess.PIPE
            ) as proc:
                deadline = time.monotonic() + 2
                while True:
                    try:
                        fcntl.flock(producer, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    except BlockingIOError:
                        break
                    fcntl.flock(producer, fcntl.LOCK_UN)
                    if time.monotonic() >= deadline:
                        self.fail("The snapshot consumer did not request a cloud")
                    time.sleep(.005)
                (folder / "cloud.ply").write_bytes(b"fixture cloud")
                (folder / "cloud-rgb.jpg").write_bytes(b"fixture image")
                (folder / "cloud-meta.json").write_text("{}")
                (folder / "monitor-status.json").write_text(json.dumps({"updated_unix_s": time.time()}))
                data, errors = proc.communicate(timeout=4)
                self.assertEqual(proc.returncode, 0, errors)
                with tarfile.open(fileobj=io.BytesIO(data)) as archive:
                    self.assertEqual(archive.extractfile("cloud.ply").read(), b"fixture cloud")
                fcntl.flock(producer, fcntl.LOCK_EX | fcntl.LOCK_NB)
