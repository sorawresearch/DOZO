"""Durable host samples and device observations, shared by the two telemetry services."""
from contextlib import closing
import json
import logging
import math
from pathlib import Path
import sqlite3
import threading
import time
from urllib.parse import parse_qs, urlsplit

from site_config import site


class TelemetryArchive:
    def __init__(self, root, role, config=None):
        self.role = role
        self.config = dict(config or site()["telemetry"])
        self.stale_s = max(site()["ui"]["monitor_stale_s"], self.config["interval_s"] * 3)
        self.path = Path(root) / "var/telemetry/observations.sqlite3"
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with closing(self.connect()) as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.executescript("""
                CREATE TABLE IF NOT EXISTS samples (at REAL PRIMARY KEY, payload TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS devices (
                    name TEXT PRIMARY KEY, state TEXT NOT NULL, since REAL NOT NULL,
                    last_seen REAL, observed REAL NOT NULL
                );
                CREATE TABLE IF NOT EXISTS transitions (
                    name TEXT NOT NULL, at REAL NOT NULL, state TEXT NOT NULL,
                    reason TEXT NOT NULL, previous_observed_at REAL,
                    PRIMARY KEY (name, at)
                );
                CREATE INDEX IF NOT EXISTS transition_expiry ON transitions(at);
                INSERT INTO transitions(name, at, state, reason)
                    SELECT d.name, d.since, d.state, 'baseline' FROM devices d
                    WHERE NOT EXISTS (SELECT 1 FROM transitions t WHERE t.name=d.name);
            """)

    def connect(self):
        return sqlite3.connect(self.path, timeout=4)

    def record(self, row, observations):
        """Commit a complete sample and its states together. Keep unknown sensors as JSON null."""
        stamp = row["time"]
        payload = json.dumps(row, allow_nan=False, separators=(",", ":"))
        with closing(self.connect()) as db, db:
            inserted = db.execute("INSERT OR IGNORE INTO samples VALUES (?,?)", (stamp, payload))
            if not inserted.rowcount:
                return
            for name, (state, seen) in observations.items():
                if state not in ("online", "offline", "unknown"):
                    raise ValueError("Invalid device state")
                last_seen = seen if isinstance(seen, (float, int)) and 0 < seen <= stamp else None
                previous = db.execute("SELECT state,observed FROM devices WHERE name=?", (name,)).fetchone()
                if not previous or stamp > previous[1]:
                    reason = None
                    if not previous:
                        reason = "baseline"
                    elif stamp - previous[1] > self.stale_s:
                        reason = "resumed"
                    elif previous[0] != state:
                        reason = "changed"
                    if reason:
                        db.execute("INSERT INTO transitions VALUES (?,?,?,?,?)",
                                   (name, stamp, state, reason, previous[1] if previous else None))
                # A recording outage breaks the evidence for a continuous state. An offline
                # device can keep its last genuine feedback timestamp across any restart.
                db.execute("""
                    INSERT INTO devices VALUES (?,?,?,?,?)
                    ON CONFLICT(name) DO UPDATE SET
                      since=CASE WHEN devices.state != excluded.state OR excluded.observed-devices.observed > ?
                                 THEN excluded.since ELSE devices.since END,
                      state=excluded.state, observed=excluded.observed,
                      last_seen=CASE WHEN devices.last_seen IS NULL OR excluded.last_seen > devices.last_seen
                                     THEN excluded.last_seen ELSE devices.last_seen END
                    WHERE excluded.observed > devices.observed
                """, (name, state, stamp, last_seen, stamp, self.stale_s))
            cutoff = stamp - self.config["retention_s"]
            db.execute("DELETE FROM samples WHERE at < ?", (cutoff,))
            db.execute("DELETE FROM transitions WHERE at < ?", (cutoff,))

    def snapshot(self, query="", now=None):
        now = time.time() if now is None else now
        cfg = self.config
        options = parse_qs(query, strict_parsing=True, keep_blank_values=True, max_num_fields=6) if query else {}
        if set(options) - {"after", "before", "seconds", "status_only", "device", "limit"} or any(len(v) != 1 for v in options.values()):
            raise ValueError("Unknown or repeated telemetry parameter")
        device = options.get("device", [None])[0]
        limit = int(options.get("limit", [cfg["page_size"]])[0])
        if device is not None and device not in (("research",) if self.role == "research" else ("workcell","camera","arm_A","arm_B")):
            raise ValueError("Unknown device")
        if not 1 <= limit <= cfg["page_size"] or ("limit" in options and not device):
            raise ValueError("Invalid journal page size")
        seconds = int(options.get("seconds", [cfg["retention_s"] if device else cfg["chart_window_s"]])[0])
        after = float(options.get("after", [0])[0])
        before = float(options.get("before", [now])[0])
        status = options.get("status_only", ["0"])[0]
        if (not 1 <= seconds <= cfg["retention_s"] or not all(math.isfinite(t) and t >= 0 for t in (after,before))
                or status not in ("0","1")):
            raise ValueError("Invalid telemetry interval or cursor")
        end = min(before, now)
        start = max(now - cfg["retention_s"], end - seconds)
        with closing(self.connect()) as db:
            db.execute("BEGIN")
            if device:
                # Events are newest first. A previous page's final timestamp is an exclusive cursor.
                upper = "<" if "before" in options else "<="
                events = db.execute(f"""SELECT at,state,reason,previous_observed_at FROM transitions
                       WHERE name=? AND at >= ? AND at > ? AND at {upper} ? ORDER BY at DESC LIMIT ?""",
                                    (device,start,after,end,limit+1)).fetchall()
                return dict(device=device, now=now, retention_s=cfg["retention_s"], has_more=len(events)>limit,
                            transitions=[dict(at=at,state=state,reason=reason,previous_observed_at=prior)
                                         for at,state,reason,prior in events[:limit]])
            rows = [] if status == "1" else db.execute(
                "SELECT payload FROM samples WHERE at >= ? AND at > ? AND at <= ? ORDER BY at LIMIT ?",
                (start, after, end, cfg["page_size"] + 1)).fetchall()
            devices = {name: dict(state=state, state_since=since, last_seen=seen, observed_at=at)
                       for name,state,since,seen,at in db.execute("SELECT * FROM devices")}
        for device in devices.values():
            if not 0 <= now - device["observed_at"] <= self.stale_s:
                device.update(last_observed_state=device["state"], last_observed_state_since=device["state_since"],
                              state="stale", state_since=None)
        return dict(host="RTX 3090" if self.role == "research" else "Jetson", interval_s=cfg["interval_s"],
                    retention_s=cfg["retention_s"], stale_s=self.stale_s, devices=devices, now=now,
                    has_more=len(rows) > cfg["page_size"],
                    samples=[json.loads(r[0]) for r in rows[:cfg["page_size"]]])

    def serve(self, handler):
        try:
            data = self.snapshot(urlsplit(handler.path).query)
            status = 200
        except (ValueError, OverflowError):
            data, status = {"error": "Invalid telemetry time window or cursor."}, 400
        except sqlite3.Error:
            data, status = {"error": "Telemetry archive unavailable."}, 503
        body = json.dumps(data, allow_nan=False, separators=(",", ":")).encode()
        handler.send_response(status)
        handler.send_header("Content-Type", "application/json")
        handler.send_header("Cache-Control", "no-store")
        handler.send_header("Content-Length", str(len(body)))
        handler.end_headers()
        if handler.command == "HEAD":
            return
        try:
            handler.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def start(self, sample):
        """One writer owned by the host service, independent of requests or connected tabs."""
        stop = threading.Event()
        def collect():
            while not stop.is_set():
                started = time.monotonic()
                try:
                    self.record(*sample())
                except Exception:
                    # Preserve old samples and retry recoverable disk/sensor failures on the next tick.
                    logging.exception("Unable to record %s telemetry", self.role)
                stop.wait(max(0, self.config["interval_s"] - (time.monotonic() - started)))
        thread = threading.Thread(target=collect, name=self.role + "-telemetry", daemon=True)
        thread.start()
        return stop
