"""Collect eight operator-marked D455/Arm A correspondences from a private local browser."""

import argparse
import getpass
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import math
import os
from pathlib import Path
import secrets
import shlex
import subprocess
import tarfile
from tempfile import TemporaryFile
import threading
import time
from urllib.parse import urlsplit

from arm_a_calibration import fit
from tcp_sample import STATIONARY_JOINT_RAD, measure_pair, same_orientation, validate_capture_pair
from site_config import site

HERE = Path(__file__).resolve().parent
SITE = site()
SNAPSHOT_FILES = {"capture.json", "monitor-status.json", "cloud-rgb.jpg", "cloud.ply", "cloud-meta.json"}
FIT_COUNT, HOLDOUT_COUNT = 6, 2


def write_json(path, value):
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(value, indent=2, allow_nan=False) + "\n")
    tmp.replace(path)


def capture_snapshot(destination):
    """The remote command only copies the monitor's published files into a tar stream."""
    station = SITE["network"]["workcell"]
    if not station["enabled"] or not SITE["camera"]["serial"] or "arm_A" not in SITE["arms"]["ports"]:
        raise ValueError("Configure the workcell, camera and arm_A serial channel before collecting calibration data.")
    destination.mkdir()
    command = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=6"]
    if socket := os.environ.get("DOZO_WORKCELL_SSH_SOCKET"):
        command.extend(["-S", socket])
    user = os.environ.get("DOZO_SSH_USER") or getpass.getuser()
    remote_root = os.environ.get("DOZO_WORKCELL_ROOT") or "/opt/dozo/current"
    remote = shlex.join(["env", f"DOZO_ROOT={remote_root}", "python3", "-", "--max-cloud-age-s", "0.3"])
    command.extend(["-l", user, "--", station["host"], remote])
    with TemporaryFile() as stream:
        completed = subprocess.run(command, input=(HERE / "snapshot.py").read_bytes(), stdout=stream,
                                   stderr=subprocess.PIPE, timeout=25)
        if completed.returncode:
            raise ValueError(completed.stderr.decode(errors="replace").strip()[-600:] or "Station capture failed.")
        stream.seek(0)
        with tarfile.open(fileobj=stream, mode="r:") as archive:
            members = archive.getmembers()
            if len(members) != len(SNAPSHOT_FILES) or {m.name for m in members} != SNAPSHOT_FILES:
                raise ValueError("The station returned an incomplete snapshot.")
            for member in members:
                if not member.isfile() or not 0 < member.size <= 8 * 1024 * 1024:
                    raise ValueError("Invalid snapshot file.")
                (destination / member.name).write_bytes(archive.extractfile(member).read())


class Collection:
    def __init__(self, folder, *, existing=False):
        if not existing:
            folder.mkdir(parents=True, exist_ok=False, mode=0o700)
        self.folder = folder
        self.marker = None
        self.reference_orientation = None
        self.rows = []
        self.pending = None
        self.validation = None
        self.fit_error = None
        self.lock = threading.Lock()

    def setup_marker(self, mode, offset=None):
        if self.marker is not None:
            raise ValueError("The marker reference is already fixed for this collection.")
        if mode == "reported_tcp" and offset is None:
            self.marker = {"marker_at_tcp": True}
        elif (mode == "measured_offset" and isinstance(offset, list) and len(offset) == 3 and
              all(type(v) in (int, float) and math.isfinite(v) for v in offset) and any(offset)):
            self.marker = {"marker_to_tcp_base_mm": offset}
        else:
            raise ValueError("Confirm the marker is the reported TCP, or enter its measured nonzero offset in millimetres.")
        self.persist()

    def capture(self, slot, *, snapshot=None):
        snapshot = snapshot or capture_snapshot
        if self.marker is None or self.validation:
            raise ValueError("Capture needs a configured, unfinished session.")
        if type(slot) is not int or not 0 <= slot <= min(len(self.rows), FIT_COUNT + HOLDOUT_COUNT - 1):
            raise ValueError("Choose the next pose or an existing pose to retake.")
        self.pending = None
        for attempt in range(3):
            name = "pose-" + secrets.token_hex(8)
            path = self.folder / name
            path.mkdir()
            snapshot(path / "first")
            time.sleep(1)
            snapshot(path / "second")
            try:
                validate_capture_pair(path / "first", path / "second")
            except ValueError:
                if attempt == 2:
                    raise
                continue
            self.pending = {"id": name, "slot": slot}
            return

    def save(self, name, u, v):
        if not self.pending or self.pending["id"] != name:
            raise ValueError("This image is no longer active. Reload and mark the current capture.")
        if type(u) is not int or type(v) is not int:
            raise ValueError("Choose a pixel inside the frozen image.")
        slot = self.pending["slot"]
        path = self.folder / name
        row = measure_pair(path / "first", path / "second", (u, v), **self.marker)
        row.update(capture_id=name, slot=slot)
        if self.reference_orientation is not None and not same_orientation(row["orientation_rad"], self.reference_orientation):
            raise ValueError("Match the tool tilt, roll and jaw opening used to measure the offset at pose 1.")
        if self.marker.get("marker_to_tcp_base_mm") and slot == 0 and "reference_yaw_rad" in self.marker:
            difference = math.remainder(row["orientation_rad"][0] - self.marker["reference_yaw_rad"], math.tau)
            if abs(difference) > STATIONARY_JOINT_RAD:
                raise ValueError("Retake the reference pose at its original base yaw, or begin a new measured collection.")
        # Changing the fit after viewing independent validation requires newly captured held-out points.
        rows = self.rows[:FIT_COUNT] if slot < FIT_COUNT else self.rows.copy()
        for i, other in enumerate(rows):
            if i == slot:
                continue
            if math.dist(row["base_mm"], other["base_mm"]) < 10 or math.dist(row["camera_m"], other["camera_m"]) < .01:
                raise ValueError("This pose is within 10 mm of an existing pose. Capture a distinct pose.")
            if self.marker.get("marker_to_tcp_base_mm") and not same_orientation(row["orientation_rad"], other["orientation_rad"]):
                raise ValueError("A marker offset requires matching tool tilt, roll and jaw opening at every pose.")
        if self.marker.get("marker_to_tcp_base_mm") and not self.rows:
            self.marker["reference_yaw_rad"] = row["reference_yaw_rad"]
            self.reference_orientation = row["orientation_rad"]
        rows[slot:slot+1] = [row]
        error, validation = None, None
        if len(rows) == FIT_COUNT + HOLDOUT_COUNT:
            try:
                validation = fit(self.pairs(rows), expected_camera_serial=SITE["camera"]["serial"])
            except ValueError as exc:
                error = str(exc)
        # Raw captures and each accepted annotation remain on disk when a slot is retaken.
        write_json(path / "annotation.json", row)
        write_json(self.folder / "pairs.json", self.pairs(rows))
        if validation:
            write_json(self.folder / "calibration.json", validation)
        self.rows, self.validation, self.fit_error, self.pending = rows, validation, error, None

    def pairs(self, rows):
        return {"arm": "arm_A", "camera_serial": SITE["camera"]["serial"],
                "tool_point": "reported_tcp" if self.marker.get("marker_at_tcp") else "gripper_marker",
                "marker": self.marker, "reference_orientation_rad": self.reference_orientation,
                "fit": rows[:FIT_COUNT], "holdout": rows[FIT_COUNT:]}

    def persist(self):
        write_json(self.folder / "pairs.json", self.pairs(self.rows))

    def state(self):
        return {"marker": self.marker, "pose_count": len(self.rows), "fit_count": FIT_COUNT, "holdout_count": HOLDOUT_COUNT,
                "pending": self.pending, "validation": self.validation, "fit_error": self.fit_error}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, status, content, mime="application/json"):
        if mime == "application/json":
            content = json.dumps(content, allow_nan=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(content)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-inline'; "
                         "style-src 'unsafe-inline'; img-src blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'")
        self.end_headers()
        self.wfile.write(content)

    def authorized(self, *, page=False):
        host = f"127.0.0.1:{self.server.server_port}"
        if self.headers.get("Host") != host:
            self.reply(403, {"error": "Use the local collector link."})
            return False
        if page:
            return True
        token = self.headers.get("X-Collection-Key", "").encode()
        if not hmac.compare_digest(token, self.server.token.encode()):
            self.reply(403, {"error": "Reopen the private link printed by the collector."})
            return False
        if self.command == "POST" and self.headers.get("Origin") != "http://" + host:
            self.reply(403, {"error": "Use the local collector page."})
            return False
        return True

    def do_GET(self):
        path = urlsplit(self.path).path
        if not self.authorized(page=path == "/"):
            return
        if path == "/":
            self.reply(200, (HERE / "collect_tcp.html").read_bytes(), "text/html; charset=utf-8")
            return
        session = self.server.collection
        with session.lock:
            if path == "/state":
                self.reply(200, session.state())
            elif session.pending and path == "/image/" + session.pending["id"]:
                blob = (session.folder / session.pending["id"] / "first/cloud-rgb.jpg").read_bytes()
                self.reply(200, blob, "image/jpeg")
            else:
                self.reply(404, {"error": "Unknown or superseded image."})

    def do_POST(self):
        if not self.authorized():
            return
        session = self.server.collection
        try:
            size = int(self.headers.get("Content-Length", "-1"))
            if not 0 < size < 2048 or self.headers.get_content_type() != "application/json":
                raise ValueError("Invalid local request.")
            body = json.loads(self.rfile.read(size))
            if not isinstance(body, dict):
                raise ValueError("Expected a JSON object.")
            with session.lock:
                if self.path == "/marker":
                    session.setup_marker(body["mode"], body.get("offset"))
                elif self.path == "/capture":
                    session.capture(body["slot"])
                elif self.path == "/save":
                    session.save(body["id"], body["u"], body["v"])
                else:
                    self.reply(404, {"error": "Unknown operation."})
                    return
                self.reply(200, session.state())
        except (ValueError, KeyError, TypeError, OSError, subprocess.TimeoutExpired, tarfile.TarError) as exc:
            self.reply(400, {"error": str(exc)})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--run-dir", type=Path, required=True, help="New private directory for raw captures and all measurements.")
    parser.add_argument("--port", type=int, default=0, help="Local port; zero selects an available port.")
    marker = parser.add_mutually_exclusive_group()
    marker.add_argument("--marker-at-tcp", action="store_true", help="The visible point physically coincides with reported TCP.")
    marker.add_argument("--marker-to-tcp-base-mm", type=float, nargs=3, metavar=("X", "Y", "Z"))
    args = parser.parse_args()
    os.umask(0o077)
    with ThreadingHTTPServer(("127.0.0.1", args.port), Handler) as server:
        server.collection = Collection(args.run_dir.resolve())
        if args.marker_at_tcp:
            server.collection.setup_marker("reported_tcp")
        if args.marker_to_tcp_base_mm:
            server.collection.setup_marker("measured_offset", args.marker_to_tcp_base_mm)
        server.token = secrets.token_urlsafe(32)
        print(f"http://127.0.0.1:{server.server_port}/#{server.token}", flush=True)
        server.serve_forever()


if __name__ == "__main__":
    main()
