"""Registered compute machines, one-time join codes, live samples, a per-minute history and the GPU-hour ledger.

The registry is a small SQLite file. Live samples and history are kept in memory on the gateway:
they describe the present and the last day, and a restart starts a new history. The ledger of
GPU time held by each run is in the file and kept for the configured retention.
"""
from collections import deque
from contextlib import closing
import fcntl
from functools import lru_cache
import hashlib
import ipaddress
import json
import math
from pathlib import Path
import re
import secrets
import sqlite3
import threading
import time

from . import usage as gpu_usage
from dozo.core.paths import CONFIG_DIR
from dozo.core.records import write_json

SCHEMA = """
CREATE TABLE IF NOT EXISTS machines(
 id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE,
 rules TEXT NOT NULL, paused INTEGER NOT NULL DEFAULT 0, hardware TEXT NOT NULL DEFAULT '{}',
 created_by TEXT NOT NULL, created_at REAL NOT NULL, last_seen REAL, revision TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS join_codes(
 code_hash TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, rules TEXT NOT NULL,
 created_by TEXT NOT NULL, expires REAL NOT NULL, used_at REAL);
CREATE TABLE IF NOT EXISTS flags(name TEXT PRIMARY KEY, value TEXT NOT NULL, changed_by TEXT, changed_at REAL);
CREATE TABLE IF NOT EXISTS usage(
 job TEXT PRIMARY KEY, kind TEXT NOT NULL, workspace TEXT, machine TEXT NOT NULL, gpu_index INTEGER, gpus INTEGER NOT NULL,
 start REAL NOT NULL, end REAL NOT NULL, sampled_s REAL NOT NULL DEFAULT 0, busy_s REAL NOT NULL DEFAULT 0,
 idle_s REAL NOT NULL DEFAULT 0, sampled_until REAL NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS usage_end ON usage(end);
"""
LOCAL = "simulation"
NAME = re.compile(r"[^\x00-\x1f]{1,48}\Z")
MAC = re.compile(r"[0-9a-f]{2}(?::[0-9a-f]{2}){5}\Z")
PROFILE = CONFIG_DIR / "project/compute.json"
EDITABLE = ("night_window", "scheduled")  # Placement rules an administrator may change from the Compute page.
PLACED = ("studies",)  # Kinds of work DOZO places on registered machines itself.
RECENT_S = 300  # Seconds of reports the live charts draw at the report interval.


class Conflict(ValueError):
    pass


def validate(data):
    for key in ("heartbeat_s", "offline_after_s", "join_code_ttl_s", "history_minutes", "max_machines", "max_request_bytes", "max_processes",
                "recent_jobs_h", "job_silence_s", "max_upload_bytes", "usage_retention_days"):
        if type(data.get(key)) is not int or data[key] < 1:
            raise ValueError(f"Invalid compute setting: {key}.")
    night = data.get("night_window")
    if (not isinstance(night, dict) or set(night) != {"start_hour", "end_hour", "weekends"}
            or any(type(night[k]) is not int or not 0 <= night[k] <= 23 for k in ("start_hour", "end_hour"))
            or night["start_hour"] == night["end_hour"] or type(night["weekends"]) is not bool):
        raise ValueError("The night window needs a start and an end hour from 0 to 23 that differ, and weekends true or false.")
    scheduled = data.get("scheduled")
    if (not isinstance(scheduled, list) or any(not isinstance(k, str) for k in scheduled) or len(set(scheduled)) != len(scheduled)
            or not set(scheduled) <= set(data["accepts"]) & set(PLACED)):
        raise ValueError(f"DOZO places only {', '.join(PLACED)} on registered machines; other kinds are started by hand.")
    return data


def override_path(root):
    """The operator's placement-rule changes, kept beside the profile of the installation and preserved by releases."""
    return Path(root) / "configs/project/compute.local.json"


@lru_cache(maxsize=8)
def _effective(base, override):
    data = json.loads(base)
    if override is not None:
        changes = json.loads(override)
        if not isinstance(changes, dict) or set(changes) - set(EDITABLE):
            raise ValueError("compute.local.json may set only night_window and scheduled.")
        data.update(changes)
    validate(data)
    data["revision"] = hashlib.sha256(json.dumps(data, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    return data


def settings(root=None):
    """The compute profile with the installation's placement-rule changes, and the revision of the result."""
    try:
        override = override_path(root).read_bytes() if root else None
    except FileNotFoundError:
        override = None
    return _effective(PROFILE.read_bytes(), override)


def save_settings(root, expected, changes):
    """Compare the revision and replace the override under one lock; only differences from the profile are kept."""
    if not isinstance(changes, dict) or not changes or set(changes) - set(EDITABLE):
        raise ValueError("Change the night window or the scheduled kinds.")
    path = override_path(root)
    path.parent.mkdir(parents=True, exist_ok=True)
    with (path.parent / ".compute.local.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        current = settings(root)
        if expected != current["revision"]:
            raise Conflict("Another administrator changed the placement rules. Reload them before saving.")
        base = json.loads(PROFILE.read_bytes())
        candidate = {**{k: current[k] for k in EDITABLE}, **changes}
        validate({**base, **candidate})
        diff = {k: v for k, v in candidate.items() if v != base[k]}
        if diff:
            write_json(path, diff)
        else:
            path.unlink(missing_ok=True)
    return settings(root)


def digest(secret):
    return hashlib.sha256(secret.encode()).hexdigest()


def _finite(value, low=0, high=1e15):
    return value if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and low <= value <= high else None


def clean_sample(raw, limit):
    """Keep only known fields with finite, bounded numbers and short strings."""
    if not isinstance(raw, dict):
        raise ValueError("Send a sample object.")
    text = lambda v, n: v[:n] if isinstance(v, str) else None
    gpus = []
    for g in raw.get("gpus", [])[:16] if isinstance(raw.get("gpus"), list) else []:
        if isinstance(g, dict):
            gpus.append({k: _finite(g.get(k)) for k in ("index", "util", "memory_used", "memory_total", "temperature", "power", "power_limit")}
                        | {"shared_memory": g.get("shared_memory") is True})
    procs = []
    for p in raw.get("processes", [])[:limit] if isinstance(raw.get("processes"), list) else []:
        if isinstance(p, dict) and _finite(p.get("pid")) is not None:
            procs.append({"pid": int(p["pid"]), "gpu_index": _finite(p.get("gpu_index")), "memory_used": _finite(p.get("memory_used")),
                          "name": text(p.get("name"), 64), "label": text(p.get("label"), 80)})
    disks = [{"path": text(d.get("path"), 64), "used": _finite(d.get("used")), "total": _finite(d.get("total"))}
             for d in (raw.get("disks") or [])[:8] if isinstance(d, dict)] if isinstance(raw.get("disks"), list) else []
    return {"time": time.time(), "cpu_percent": _finite(raw.get("cpu_percent"), 0, 100), "memory_used": _finite(raw.get("memory_used")),
            "memory_total": _finite(raw.get("memory_total")), "load1": _finite(raw.get("load1")), "disks": disks, "gpus": gpus, "processes": procs}


def _address(value):
    try:
        return str(ipaddress.ip_address(value)) if isinstance(value, str) else None
    except ValueError:
        return None


def clean_hardware(raw):
    if not isinstance(raw, dict):
        return {}
    text = lambda k, n: raw[k][:n] if isinstance(raw.get(k), str) else None
    gpus = [{"index": _finite(g.get("index")), "name": g.get("name")[:64] if isinstance(g.get("name"), str) else None, "memory_total": _finite(g.get("memory_total"))}
            for g in (raw.get("gpus") or [])[:16] if isinstance(g, dict)] if isinstance(raw.get("gpus"), list) else []
    # Addresses describe the machine; the registry's machine ID stays its identity.
    nics = [{"name": i["name"][:16] if isinstance(i.get("name"), str) else None,
             "mac": i["mac"].lower() if isinstance(i.get("mac"), str) and MAC.fullmatch(i["mac"].lower()) else None,
             "ips": [a for a in map(_address, i["ips"][:8]) if a] if isinstance(i.get("ips"), list) else []}
            for i in raw["interfaces"][:8] if isinstance(i, dict)] if isinstance(raw.get("interfaces"), list) else []
    return {"agent": text("agent", 16), "hostname": text("hostname", 64), "os": text("os", 80), "cpu_model": text("cpu_model", 120),
            "cpu_count": _finite(raw.get("cpu_count"), 0, 4096), "memory_total": _finite(raw.get("memory_total")), "driver": text("driver", 32),
            "cuda": text("cuda", 16), "jetson": raw.get("jetson") is True, "gpus": gpus, "interfaces": nics}


def clean_rules(raw, config):
    if not isinstance(raw, dict) or set(raw) - {"accepts", "workspaces", "max_jobs", "keep_free_gb", "availability", "note"}:
        raise ValueError("Unexpected machine rule.")
    accepts = raw.get("accepts", [])
    if not isinstance(accepts, list) or any(a not in config["accepts"] for a in accepts):
        raise ValueError("Choose the kinds of work from the listed ones.")
    workspaces = raw.get("workspaces", "all")
    if workspaces != "all" and (not isinstance(workspaces, list) or len(workspaces) > 64 or any(not isinstance(w, str) or not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,47}", w) for w in workspaces)):
        raise ValueError("Workspaces are “all” or a list of workspace IDs.")
    max_jobs = raw.get("max_jobs", 1)
    keep = raw.get("keep_free_gb", 0)
    if type(max_jobs) is not int or not 1 <= max_jobs <= 64 or _finite(keep, 0, 1024) is None:
        raise ValueError("Jobs at once is 1 to 64; memory to keep free is 0 to 1024 GB.")
    availability = raw.get("availability", "always")
    if availability not in ("always", "nights", "manual"):
        raise ValueError("Availability is always, nights or manual.")
    note = raw.get("note", "")
    if not isinstance(note, str) or len(note) > 200:
        raise ValueError("The note is up to 200 characters.")
    return {"accepts": list(dict.fromkeys(accepts)), "workspaces": workspaces, "max_jobs": max_jobs, "keep_free_gb": keep, "availability": availability, "note": note.strip()}


def fold(samples, t):
    """One chart point: averages of the samples, maxima for memory."""
    avg = lambda vals: round(sum(vals) / len(vals), 2) if vals else None
    def peak(rows):
        return max((row["memory_used"] for row in rows if row["memory_used"] is not None), default=None)

    gpus = {}
    for s in samples:
        for g in s["gpus"]:
            gpus.setdefault(g["index"], []).append(g)
    return {"t": t, "cpu": avg([s["cpu_percent"] for s in samples if s["cpu_percent"] is not None]),
            "mem": peak(samples),
            "gpus": {str(i): {"util": avg([g["util"] for g in gs if g["util"] is not None]), "mem": peak(gs),
                              "temp": avg([g["temperature"] for g in gs if g["temperature"] is not None]), "power": avg([g["power"] for g in gs if g["power"] is not None])}
                     for i, gs in gpus.items()}}


class History:
    """Per-minute averages (maxima for memory) of the last `minutes` minutes, and every report of the last RECENT_S seconds."""

    def __init__(self, minutes):
        self.points = deque(maxlen=minutes)
        # The shortest supported reporting interval is one second.
        self.recent = deque(maxlen=RECENT_S + 1)
        self.minute, self.acc = None, deque(maxlen=60)

    def add(self, sample):
        minute = int(sample["time"] // 60)
        if self.minute is not None and minute != self.minute:
            self.points.append(fold(self.acc, self.minute * 60))
            self.acc.clear()
        self.minute = minute
        self.acc.append(sample)
        self.recent.append(fold([sample], sample["time"]))
        while sample["time"] - self.recent[0]["t"] > RECENT_S:
            self.recent.popleft()

    def read(self):
        return list(self.points) + ([fold(self.acc, self.minute * 60)] if self.acc else [])


class Registry:
    def __init__(self, root):
        self.root = Path(root)
        self.path = self.root / "var/dozo/compute/registry.sqlite3"
        self.path.parent.mkdir(parents=True, exist_ok=True)
        settings(root)
        self.lock = threading.Lock()
        self.live, self.history, self.persisted = {}, {}, {}
        self.account_lock = threading.Lock()
        self.history_generation, self.meter_stamps, self.meter_devices = {}, {}, {}
        with closing(self._db()) as db:
            db.executescript(SCHEMA)
            gpu_usage.initialize(db)

    @property
    def config(self):
        """Read on every use, so a saved placement rule applies at once in every gateway process."""
        return settings(self.root)

    def _db(self):
        db = sqlite3.connect(self.path, timeout=10, isolation_level=None)
        db.row_factory = sqlite3.Row
        return db

    def machines(self):
        with closing(self._db()) as db:
            rows = [dict(r) for r in db.execute("SELECT id,name,kind,rules,paused,hardware,created_by,created_at,last_seen,revision FROM machines ORDER BY created_at")]
        for r in rows:
            r["rules"], r["hardware"], r["paused"] = json.loads(r["rules"]), json.loads(r["hardware"]), bool(r["paused"])
        return rows

    def create_join(self, actor, name, kind, rules):
        if not isinstance(name, str) or not NAME.fullmatch(name.strip()):
            raise ValueError("Name the machine with up to 48 characters.")
        if kind not in self.config["kinds"]:
            raise ValueError("Choose a GPU server, a cloud pod or an edge device.")
        rules = clean_rules(rules, self.config)
        code = "dz_join_" + secrets.token_urlsafe(24)
        with closing(self._db()) as db:
            db.execute("BEGIN IMMEDIATE")
            db.execute("DELETE FROM join_codes WHERE expires < ?", (time.time() - 86400,))
            if db.execute("SELECT count(*) FROM machines").fetchone()[0] >= self.config["max_machines"]:
                db.execute("ROLLBACK")
                raise Conflict("The machine limit is reached. Remove a machine first.")
            expires = time.time() + self.config["join_code_ttl_s"]
            db.execute("INSERT INTO join_codes VALUES(?,?,?,?,?,?,NULL)", (digest(code), name.strip(), kind, json.dumps(rules), actor, expires))
            db.execute("COMMIT")
        return {"code": code, "expires": expires}

    def join(self, code, hardware):
        """Exchange a one-time code for a machine and its key. The key is returned once and stored hashed."""
        if not isinstance(code, str) or not code.startswith("dz_join_") or len(code) > 80:
            raise PermissionError("Use the join code from Compute → Add a machine.")
        key = "dz_machine_" + secrets.token_urlsafe(32)
        with closing(self._db()) as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT * FROM join_codes WHERE code_hash=?", (digest(code),)).fetchone()
            if not row or row["used_at"] is not None or row["expires"] < time.time():
                db.execute("ROLLBACK")
                raise PermissionError("This join code is used, expired or unknown. Create a new one.")
            base = re.sub(r"[^a-z0-9]+", "-", row["name"].lower()).strip("-")[:32] or "machine"
            machine = f"{base}-{secrets.token_hex(3)}"
            db.execute("INSERT INTO machines(id,name,kind,key_hash,rules,paused,hardware,created_by,created_at,last_seen,revision) VALUES(?,?,?,?,?,0,?,?,?,?,?)",
                       (machine, row["name"], row["kind"], digest(key), row["rules"], json.dumps(clean_hardware(hardware)), row["created_by"], time.time(), time.time(), secrets.token_hex(8)))
            db.execute("UPDATE join_codes SET used_at=? WHERE code_hash=?", (time.time(), row["code_hash"]))
            db.execute("COMMIT")
        return {"machine": machine, "key": key}

    def authenticate(self, key):
        """The machine a key belongs to."""
        if not isinstance(key, str) or not key.startswith("dz_machine_"):
            raise PermissionError("Send the machine key.")
        with closing(self._db()) as db:
            row = db.execute("SELECT id FROM machines WHERE key_hash=?", (digest(key),)).fetchone()
        if not row:
            raise PermissionError("This machine is not registered.")
        return row["id"]

    def hold(self):
        """Whether new jobs are held on every registered machine, and who held them."""
        with closing(self._db()) as db:
            row = db.execute("SELECT value,changed_by,changed_at FROM flags WHERE name='hold'").fetchone()
        return {"on": bool(row and row["value"] == "1"), "by": row["changed_by"] if row else None, "at": row["changed_at"] if row else None}

    def set_hold(self, actor, on):
        if type(on) is not bool:
            raise ValueError("Send hold true or false.")
        with closing(self._db()) as db, db:
            db.execute("INSERT INTO flags(name,value,changed_by,changed_at) VALUES('hold',?,?,?) ON CONFLICT(name) DO UPDATE SET "
                       "value=excluded.value, changed_by=excluded.changed_by, changed_at=excluded.changed_at", ("1" if on else "0", actor, time.time()))

    def heartbeat(self, key, body):
        if not isinstance(key, str) or not key.startswith("dz_machine_"):
            raise PermissionError("Send the machine key.")
        if not isinstance(body, dict) or set(body) - {"sample", "hardware"}:
            raise ValueError("Send a sample and optionally the hardware.")
        sample = clean_sample(body.get("sample"), self.config["max_processes"])
        with closing(self._db()) as db:
            row = db.execute("SELECT id,paused,last_seen FROM machines WHERE key_hash=?", (digest(key),)).fetchone()
            if not row:
                raise PermissionError("This machine is not registered.")
            now = time.time()
            if "hardware" in body:
                db.execute("UPDATE machines SET hardware=? WHERE id=?", (json.dumps(clean_hardware(body["hardware"])), row["id"]))
            if now - self.persisted.get(row["id"], 0) > 60:
                db.execute("UPDATE machines SET last_seen=? WHERE id=?", (now, row["id"]))
                self.persisted[row["id"]] = now
        self.record(row["id"], sample)
        return {"machine": row["id"], "interval_s": self.config["heartbeat_s"], "paused": bool(row["paused"])}

    def record(self, machine, sample):
        with self.lock:
            self.live[machine] = sample
            if machine not in self.history:
                self.history[machine] = History(self.config["history_minutes"])
            self.history[machine].add(sample)
            self.history_generation[machine] = self.history_generation.get(machine, 0) + 1

    def latest(self, machine):
        with self.lock:
            return self.live.get(machine)

    def series(self, machine, recent=False):
        """Per-minute points of the last day, or with `recent` every report of the last RECENT_S seconds."""
        with self.lock:
            h = self.history.get(machine)
            if not h:
                return []
            if recent:
                cutoff = time.time() - RECENT_S
                return [point for point in h.recent if point["t"] >= cutoff]
            return h.read()

    def change(self, machine, revision, *, name=None, rules=None, paused=None):
        with closing(self._db()) as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT * FROM machines WHERE id=?", (machine,)).fetchone()
            if not row:
                db.execute("ROLLBACK")
                raise KeyError(machine)
            if row["revision"] != revision:
                db.execute("ROLLBACK")
                raise Conflict("This machine changed. Reload before saving.")
            if name is not None and (not isinstance(name, str) or not NAME.fullmatch(name.strip())):
                db.execute("ROLLBACK")
                raise ValueError("Name the machine with up to 48 characters.")
            values = (name.strip() if name is not None else row["name"], json.dumps(clean_rules(rules, self.config)) if rules is not None else row["rules"],
                      int(paused) if paused is not None else row["paused"], secrets.token_hex(8), machine)
            db.execute("UPDATE machines SET name=?,rules=?,paused=?,revision=? WHERE id=?", values)
            db.execute("COMMIT")

    def remove(self, machine, confirmation):
        if confirmation != machine:
            raise ValueError("Confirm with the exact machine ID.")
        with closing(self._db()) as db:
            if not db.execute("DELETE FROM machines WHERE id=?", (machine,)).rowcount:
                raise KeyError(machine)
        with self.lock:
            self.live.pop(machine, None)
            self.history.pop(machine, None)

    def numerical_cursor(self):
        with closing(self._db()) as db:
            row = db.execute("SELECT sequence FROM usage_cursor WHERE source='numerical'").fetchone()
            return row[0] if row else 0

    def account(self, jobs, now=None, *, numerical_cursor=None):
        """Record the GPU time each run holds, from its lifecycle and the telemetry of its machine.

        `jobs` are the queue rows of compute_api.jobs. A run without a reported start counts from the first
        time it was seen running. Each closed minute of machine history adds to the run's sampled, busy
        and idle seconds once; a run whose GPU index is not reported uses the busiest GPU of its machine.
        """
        with self.account_lock:
            gpu_usage.account(self, jobs, time.time() if now is None else now, numerical_cursor)

    def usage(self, since, workspace=None, until=None):
        """Ledger rows that overlap `since`..now; with a workspace, only that workspace's rows."""
        query, args = "SELECT usage.*,EXISTS(SELECT 1 FROM usage_v1 v WHERE v.job=usage.job) AS legacy_record FROM usage WHERE end > ?", [since]
        if workspace is not None:
            query, args = query + " AND workspace = ?", [since, workspace]
        with closing(self._db()) as db:
            db.execute("BEGIN")
            if until is not None:
                query += " AND start < ?"
                args.append(until)
            rows = [dict(r) for r in db.execute(query + " ORDER BY start", args)]
            if until is not None:
                for row in rows:
                    if row["devices"] is None:
                        row["sampled_s"] = row["busy_s"] = row["idle_s"] = 0
                    elif row["start"] < since or row["end"] > until:
                        start, end = max(row["start"], since), min(row["end"], until)
                        row["sampled_s"], row["busy_s"], row["idle_s"] = gpu_usage.meter_range(
                            db, row["machine"], start, end, json.loads(row["devices"]))
            return rows
