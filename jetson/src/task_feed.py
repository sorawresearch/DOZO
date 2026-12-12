"""Private SSH event writer and read-only workcell task feed."""

import argparse
from contextlib import closing
import fcntl
from http.server import BaseHTTPRequestHandler
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
import subprocess
import tempfile
import time
from site_config import site

ROOT = Path(os.environ.get("DOZO_ROOT", "/opt/dozo/current"))
RUNS = ROOT / "captures" / "tasks"
MODES = {"observe": "Tabletop object localization", "preview": "Arm A wrist rehearsal"}
FINAL = {"complete", "failed", "cancelled"}


def read(path):
    return json.loads(path.read_text())


def event(
    run_id, mode, state, detail, directory=RUNS, *, name=None, method=None, domain=None
):
    if (
        not re.fullmatch(r"[a-f0-9]{32}", run_id)
        or not re.fullmatch(r"[a-z][a-z0-9_]{0,47}", mode)
        or not re.fullmatch(r"[a-z][a-z0-9_]{0,47}", state)
    ):
        raise ValueError("Unknown task, mode or stage")
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / (run_id + ".json")
    with (directory / ".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        now = time.time()
        if not path.exists():
            if state in FINAL or (
                mode not in MODES and not all((name, method, domain))
            ):
                raise ValueError(
                    "New runs need task name, method, domain and an initial stage"
                )
            if any(
                v is not None
                and (not isinstance(v, str) or not 1 <= len(v.strip()) <= 100)
                for v in (name, method, domain)
            ):
                raise ValueError("Invalid experiment metadata")
            row = {
                "id": run_id,
                "name": name or MODES[mode],
                "method": method or "Agentic Policy Base",
                "domain": domain or "Hardware observation",
                "started": now,
                "mode": mode,
                "history": [],
            }
        else:
            row = read(path)
            if row["state"] in FINAL or row["mode"] != mode:
                raise ValueError("Task already finished or mode changed")
        if state not in FINAL:
            row["stage"] = state
        row.update(state=state, updated=now)
        row["history"].append({"state": state, "at": now})
        if detail:
            row["result"] = {**row.get("result", {}), **detail}
        previous_stamp = directory.stat().st_mtime_ns
        with tempfile.NamedTemporaryFile(
            dir=directory, prefix=".event-", delete=False, mode="w"
        ) as tmp:
            json.dump(row, tmp, allow_nan=False)
        os.replace(tmp.name, path)
        # The event JSON is authoritative even when the disposable catalog is unavailable.
        catalog = directory / ".feed-index" / "tasks.sqlite"
        if catalog.is_file():
            try:
                with closing(sqlite3.connect(catalog)) as db, db:
                    if db.execute("SELECT stamp FROM scan").fetchone() == (previous_stamp,):
                        _index_row(db, path, row)
                        db.execute("UPDATE scan SET stamp=?", (directory.stat().st_mtime_ns,))
            except (sqlite3.Error, OSError, ValueError):
                pass


def summary(folder):
    """Only operational fields are sent to the Jetson. No images or raw model prose."""
    result = {"motor_commands": 0}
    for filename in ("result.json", "depth.json", "hover.json"):
        path = folder / filename
        if not path.is_file() or not path.stat().st_size:
            continue
        try:
            data = read(path)
        except ValueError:
            continue
        if filename == "result.json":
            a = data["decision"]
            result.update(
                model=data["model"],
                found=a["found"],
                frame=data["frame"],
                decision_s=data["model_timing"].get("request_elapsed_s"),
            )
            if a["found"]:
                result["pixel"] = [a["u"], a["v"]]
            if "selected_tool" in data:
                result["tool"] = data["selected_tool"]
        elif filename == "depth.json":
            result["depth_m"] = data["median_xyz"][2]
        else:
            result["hover_clearance_m"] = data["clearance_m"]
    return result


def _paired_images(directory, identity):
    return isinstance(identity, str) and re.fullmatch(r"[a-f0-9]{32}", identity) is not None and all(
        (directory / identity / domain / "cloud-rgb.jpg").is_file() for domain in ("sim", "real"))


def _task_row(row, directory, now):
    state = row["state"]
    if row["mode"] in MODES and "method" not in row:
        row.setdefault("method", "Unspecified")
        row.setdefault("domain", "Hardware observation")
        row.setdefault("result", {}).setdefault("motor_commands", 0)
    row["elapsed_s"] = max(
        0, (row["updated"] if state in FINAL else now) - row["started"]
    )
    row["paired_images"] = state == "complete" and row["mode"] == "matched" and _paired_images(directory, row["id"])
    row["fresh"] = now - row["updated"] < 240
    return row


def _catalogless_runs(directory, now):
    # A read-only archive can still serve its original records.
    try:
        files = sorted(directory.glob("*.json"), key=lambda p: p.stat().st_mtime_ns, reverse=True)
    except OSError:
        return []
    active, previous = [], []
    for path in files:
        try:
            row = _task_row(read(path), directory, now)
            if row["id"] + ".json" != path.name:
                continue
            (previous if row["state"] in FINAL or not row["fresh"] else active).append(row)
        except (OSError, ValueError, KeyError, TypeError):
            continue
    recent = previous[:4]
    pairs = [row for row in previous if row["paired_images"]][:4]
    return active + recent + [row for row in pairs if row not in recent]


def _index_row(db, path, row, stat=None):
    # Store only selection keys. Visible history, method and result always come from the source JSON.
    state, mode = row["state"], row["mode"]
    if not isinstance(row["id"], str) or row["id"] + ".json" != path.name:
        raise ValueError("Task identity differs from its event file")
    if not isinstance(row["started"], (int, float)) or not isinstance(row["updated"], (int, float)):
        raise ValueError("Invalid task event time")
    if mode in MODES and "method" not in row and not isinstance(row.get("result", {}), dict):
        raise ValueError("Invalid legacy result")
    stat = stat or path.stat()
    db.execute("INSERT OR REPLACE INTO tasks VALUES (?,?,?,?,?,?,?)",
               (path.name, stat.st_mtime_ns, stat.st_ctime_ns, row["id"], state in FINAL, row["updated"],
                state == "complete" and mode == "matched"))


def _refresh_index(db, directory):
    db.execute("CREATE TABLE IF NOT EXISTS scan(stamp INTEGER, refreshed REAL)")
    db.execute("""CREATE TABLE IF NOT EXISTS tasks(name TEXT PRIMARY KEY, mtime INTEGER, ctime INTEGER, id TEXT,
               terminal INTEGER, updated REAL, pair INTEGER)""")
    db.execute("CREATE INDEX IF NOT EXISTS task_recency ON tasks(mtime DESC)")
    db.execute("CREATE INDEX IF NOT EXISTS task_active ON tasks(updated) WHERE terminal=0")
    db.execute("CREATE INDEX IF NOT EXISTS task_pairs ON tasks(pair, mtime DESC)")
    stamp = directory.stat().st_mtime_ns
    last = db.execute("SELECT stamp,refreshed FROM scan").fetchone()
    if last and last[0] == stamp and abs(time.time() - last[1]) < 60:
        return
    # Old/external writers may publish JSON without notifying event(). Reconcile changed files.
    # The periodic metadata pass also catches administrative edits made in place.
    known = dict(db.execute("SELECT name,ctime FROM tasks"))
    for path in directory.glob("*.json"):
        try:
            stat = path.stat()
            if known.pop(path.name, None) != stat.st_ctime_ns:
                _index_row(db, path, read(path), stat)
        except (OSError, ValueError, KeyError, TypeError):
            db.execute("DELETE FROM tasks WHERE name=?", (path.name,))
    db.executemany("DELETE FROM tasks WHERE name=?", ((name,) for name in known))
    db.execute("DELETE FROM scan")
    db.execute("INSERT INTO scan VALUES (?,?)", (stamp, time.time()))


def _visible_runs(db, directory, now):
    cutoff = now - 240
    active = db.execute("SELECT name FROM tasks INDEXED BY task_active WHERE terminal=0 AND updated>? ORDER BY mtime DESC", (cutoff,))
    recent = db.execute("SELECT name FROM tasks WHERE terminal=1 OR updated<=? ORDER BY mtime DESC LIMIT 4", (cutoff,))
    names = [name for rows in (active, recent) for (name,) in rows]
    pairs = db.execute("SELECT name,id FROM tasks WHERE pair=1 ORDER BY mtime DESC")
    found = 0
    for name, identity in pairs:
        if _paired_images(directory, identity):
            if name not in names:
                names.append(name)
            found += 1
            if found == 4:
                break
    result = []
    for name in names:
        try:
            row = _task_row(read(directory / name), directory, now)
            if row["id"] + ".json" == name:
                result.append(row)
        except (OSError, ValueError, KeyError, TypeError):
            continue
    return result


def runs(directory, now):
    if not directory.is_dir():
        return []
    try:
        with (directory / ".lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            base = directory / ".feed-index"
            base.mkdir(exist_ok=True)
            path = base / "tasks.sqlite"
            for attempt in range(2):
                try:
                    with closing(sqlite3.connect(path)) as db, db:
                        _refresh_index(db, directory)
                        return _visible_runs(db, directory, now)
                except sqlite3.DatabaseError as error:
                    corrupt = getattr(error, "sqlite_errorname", None) in ("SQLITE_CORRUPT", "SQLITE_NOTADB")
                    if attempt or not (corrupt or str(error) in ("file is not a database", "database disk image is malformed")):
                        raise
                    # Only remove a derived index while holding the event writer lock.
                    path.unlink(missing_ok=True)
    except (OSError, sqlite3.Error):
        return _catalogless_runs(directory, now)


def hardware(root, now):
    try:
        data = read(root / "captures/monitor/monitor-status.json")
        live = 0 <= now - data["updated_unix_s"] < 3
        return {
            "monitor_live": live,
            "registered": len(data["scene"]["registered_arms"]) if live else None,
            "arms": {
                key: {
                    "live": bool(live and arm["online"]),
                    "age_s": max(0, now - arm["received_at"])
                    if arm.get("received_at")
                    else None,
                }
                for key, arm in data["arms"].items()
            },
        }
    except (OSError, ValueError, KeyError, TypeError):
        return {"monitor_live": False, "arms": {}, "registered": None}


class Handler(BaseHTTPRequestHandler):
    def end_headers(self):
        from access_gateway import headers
        headers(self)
        if not any(line.lower().startswith(b"cache-control:") for line in self._headers_buffer):
            self.send_header("Cache-Control", "private, no-store")
        super().end_headers()

    def do_POST(self):
        from access_gateway import allow
        if not allow(self):
            return
        if self.path.startswith("/api/workcell-controls/"):
            from workcell_controls import serve
            return serve(self, ROOT, self.path)
        if self.path != "/api/table/refit":
            return self.send_error(404)
        from lab_tls import request_origin
        if (self.headers.get("Origin") != request_origin(self)
                or self.headers.get("X-Workcell-Action") != "refit"):
            return self.send_error(403)
        try:
            Path("/run/dozo-workbench/refit.request").touch()
        except OSError:
            return self.send_error(503, "Table refit queue unavailable")
        self.send_response(202)
        self.end_headers()

    def do_PUT(self):
        from access_gateway import allow
        if allow(self):
            self.send_error(405)

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        from access_gateway import allow
        if not allow(self):
            return
        from workbench_http import send_file
        path = self.path.split("?")[0]
        files = {"/api/monitor": "monitor-status.json", "/api/calibration": "calibration.json"}
        frames = {"/api/rgb.jpg": "rgb.jpg", "/api/depth.jpg": "depth.jpg", "/api/cloud.ply": "cloud.ply"}
        if path == "/api/workcell-controls" or path.startswith("/api/workcell-controls/"):
            from workcell_controls import serve
            return serve(self, ROOT, path)
        if path == "/api/hardware/discovery":
            from usb_discovery import discover
            try:
                payload = discover()
            except OSError:
                return self.json_reply(503, {"error": "USB discovery is unavailable."})
            return self.json_reply(200, payload)
        if path == "/api/telemetry":
            return self.server.telemetry.serve(self)
        if path in frames or path in ("/api/depth-sample", "/api/remote/rgb.jpg", "/api/remote/depth.jpg"):
            from depth_view import camera_image, native_frame, request_product
            folder = ROOT / "captures/monitor"
            if path in frames:
                source = folder / frames[path]
                request_product(Path("/run/dozo-workbench"), source.stem, source)
                return native_frame(self, source)
            kind, name = {
                "/api/depth-sample": ("sample", "depth_raw.png"),
                "/api/remote/rgb.jpg": ("rgb", "rgb.jpg"),
                "/api/remote/depth.jpg": ("depth", "depth.jpg"),
            }[path]
            request_product(Path("/run/dozo-workbench"), kind, folder / name)
            return camera_image(self, folder, kind)
        if path in files:
            return send_file(self, ROOT / "captures/monitor" / files[path])
        if path == "/api/isaac-snapshot":
            try:
                snapshot = subprocess.run([sys.executable, ROOT / "src/snapshot.py"],
                                          check=True, capture_output=True, timeout=8)
            except (OSError, subprocess.SubprocessError):
                return self.send_error(503, "Fresh D455 snapshot unavailable")
            self.send_response(200)
            self.send_header("Content-Type", "application/x-tar")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(snapshot.stdout)))
            self.end_headers()
            self.wfile.write(snapshot.stdout)
            return
        image = re.fullmatch(r"/api/tasks/([a-f0-9]{32})/(sim|real)\.jpg", path)
        if image:
            try:
                payload = (RUNS / image[1] / image[2] / "cloud-rgb.jpg").read_bytes()
            except OSError:
                self.send_error(404)
                return
            self.send_response(200)
            self.send_header("Content-Type", "image/jpeg")
            self.send_header("Cache-Control", "private, no-store")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(payload)
            return
        if path != "/api/tasks":
            self.send_error(404)
            return
        now = time.time()
        task_rows = runs(RUNS, now) if getattr(self, "actor", {}).get("admin", not getattr(self.server, "gateway_role", None)) else []
        self.json_reply(200, {"now": now, "runs": task_rows, "hardware": hardware(ROOT, now)})

    def json_reply(self, status, body):
        payload = json.dumps(body, allow_nan=False, separators=(",", ":")).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        if self.command != "HEAD":
            try:
                self.wfile.write(payload)
            except (BrokenPipeError, ConnectionResetError):
                self.close_connection = True

    def log_message(self, *args):
        pass


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("serve")
    write = sub.add_parser("event")
    for key in ("run_id", "mode", "state"):
        write.add_argument(key)
    for flag in ("name", "method", "domain"):
        write.add_argument("--" + flag)
    clean = sub.add_parser("summary")
    clean.add_argument("folder", type=Path)
    args = parser.parse_args()
    if args.command == "event":
        event(
            args.run_id,
            args.mode,
            args.state,
            json.loads(sys.stdin.read(8192) or "{}"),
            name=args.name,
            method=args.method,
            domain=args.domain,
        )
    elif args.command == "summary":
        print(json.dumps(summary(args.folder), allow_nan=False))
    else:
        node = site()["network"]["workcell"]
        from workbench_http import WorkbenchHTTPServer
        server = WorkbenchHTTPServer((node["listen_host"], node["port"]), Handler)
        from lab_tls import setup_listener
        setup_listener(server)
        server.gateway_role = "workcell"
        server.workcell_root = ROOT
        from workcell_telemetry import workcell_sampler
        from telemetry_archive import TelemetryArchive
        server.telemetry = TelemetryArchive(ROOT, "workcell")
        stop = server.telemetry.start(workcell_sampler(ROOT))
        try:
            server.serve_forever()
        finally:
            stop.set()
            server.server_close()
