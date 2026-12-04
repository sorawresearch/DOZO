"""Held GPU intervals and closed minute observations. All writes share one SQLite transaction."""
from bisect import bisect_right, bisect_left
from contextlib import closing
import json

ACTIVE = ("running", "starting")
IDLE_UTIL = 5


def initialize(db):
    db.execute("PRAGMA journal_mode=WAL")
    db.execute("BEGIN IMMEDIATE")
    if "devices" not in {r[1] for r in db.execute("PRAGMA table_info(usage)")}:
        # Historical totals used whole minutes. Preserve the original evidence before adopting
        # exact intersections; held intervals remain valid even when original telemetry is gone.
        db.execute("CREATE TABLE usage_v1 AS SELECT * FROM usage")
        db.execute("CREATE INDEX usage_v1_end ON usage_v1(end)")
        db.execute("ALTER TABLE usage ADD COLUMN devices TEXT")
        db.execute("ALTER TABLE usage ADD COLUMN terminal INTEGER NOT NULL DEFAULT 0")
    db.execute("CREATE TABLE IF NOT EXISTS usage_cursor(source TEXT PRIMARY KEY, sequence INTEGER NOT NULL)")
    db.execute("CREATE UNIQUE INDEX IF NOT EXISTS usage_v1_key ON usage_v1(job)")
    db.execute("CREATE TABLE IF NOT EXISTS usage_minutes(machine TEXT,t INTEGER,utils TEXT NOT NULL,PRIMARY KEY(machine,t))")
    db.execute("CREATE INDEX IF NOT EXISTS usage_minutes_end ON usage_minutes(t)")
    db.execute("CREATE INDEX IF NOT EXISTS usage_workspace_end ON usage(workspace,end)")
    db.execute("CREATE INDEX IF NOT EXISTS usage_machine_end ON usage(machine,end)")
    db.execute("COMMIT")


def measured(points, start, end, devices):
    sampled = busy = idle = 0.0
    for timestamp, utils in points:
        seconds = min(end, timestamp + 60) - max(start, timestamp)
        if seconds <= 0:
            continue
        # A single unpinned run uses the busiest observed GPU. Unknown additional devices
        # contribute no fabricated readings. Explicit multi-GPU assignments use each own meter.
        readings = (utils.get(str(index)) for index in devices) if devices else [max(utils.values(), default=None)]
        for utilization in readings:
            if utilization is not None:
                sampled += seconds
                busy += seconds * utilization / 100
                idle += seconds if utilization < IDLE_UTIL else 0
    return sampled, busy, idle


def meter_range(db, machine, start, end, devices):
    points = db.execute("SELECT t,utils FROM usage_minutes WHERE machine=? AND t>? AND t<?",
                        (machine, start - 60, end))
    return measured(((t, json.loads(utils)) for t, utils in points), start, end, devices)


def pending_minutes(points, previous, cutoff, now):
    pending = {}
    for point in points:
        t = point["t"]
        if not cutoff - 60 < t <= now - 60:
            continue
        utils = {key: gpu["util"] for key, gpu in point["gpus"].items()
                 if gpu["util"] is not None and 0 <= gpu["util"] <= 100}
        missing = utils.keys() - previous.get(t, ())
        if missing:
            minute = pending.setdefault(t, {})
            for key in missing:
                minute.setdefault(key, utils[key])
    return pending


def insert_minutes(db, snapshots):
    added, amended = {}, {}
    for machine, points in snapshots.items():
        if not points:
            continue
        existing = {t for t, in db.execute("SELECT t FROM usage_minutes WHERE machine=? "
                    "AND t IN (SELECT value FROM json_each(?))", (machine, json.dumps(list(points))))}
        times = db.execute("INSERT INTO usage_minutes(machine,t,utils) "
                           "SELECT ?,CAST(key AS INTEGER),value FROM json_each(?) WHERE true "
                           "ON CONFLICT(machine,t) DO UPDATE SET utils=json_patch(excluded.utils,usage_minutes.utils) "
                           "WHERE EXISTS(SELECT 1 FROM json_each(excluded.utils) e WHERE "
                           "NOT EXISTS(SELECT 1 FROM json_each(usage_minutes.utils) u WHERE u.key=e.key)) RETURNING t",
                           (machine, json.dumps(points)))
        changed = sorted(t for t, in times)
        added[machine] = [t for t in changed if t not in existing]
        amended[machine] = [t for t in changed if t in existing]
    return added, amended


def overlap_times(values, start, end):
    return values[bisect_right(values, start - 60):bisect_left(values, end)]


def account(reg, jobs, now, numerical_cursor):
    cutoff = now - reg.config["usage_retention_days"] * 86400
    current = {f'{j["source"]}:{j.get("_meter_id") or j["id"]}': j for j in jobs if j.get("id") and
               (j.get("requests") or {}).get("gpus", 0) and (j["state"] in ACTIVE or j.get("finished_at"))}
    # Freeze the first closed observation of each GPU. New evidence for a missing
    # card or minute is still accepted. Gather history outside the database writer lock.
    with reg.lock:
        stamps = {machine: (reg.history_generation[machine], int(now // 60)) for machine in reg.history}
    snapshots = {machine: pending_minutes(reg.series(machine), reg.meter_devices.get(machine, {}), cutoff, now)
                 for machine, stamp in stamps.items() if reg.meter_stamps.get(machine) != stamp}

    with closing(reg._db()) as db:
        db.execute("BEGIN IMMEDIATE")
        for table, column in (("usage", "end"), ("usage_v1", "end"), ("usage_minutes", "t")):
            db.execute(f"DELETE FROM {table} WHERE {column} < ?", (cutoff - (60 if table == "usage_minutes" else 0),))
        added, amended = insert_minutes(db, snapshots)
        stored = {r["job"]: r for r in db.execute("SELECT * FROM usage WHERE job IN (SELECT value FROM json_each(?))",
                                                  (json.dumps(list(current)),))}
        for machine, times in added.items():
            times = sorted(times + amended[machine])
            if times:
                for row in db.execute("SELECT * FROM usage WHERE machine=? AND start < ? AND end > ?",
                                      (machine, times[-1] + 60, times[0])):
                    stored[row["job"]] = row
        updates = []
        for key in current.keys() | stored.keys():
            row, job = stored.get(key), current.get(key)
            if row:
                kind, workspace, machine, index, count, start, end, encoded, terminal = (
                    row[k] for k in ("kind", "workspace", "machine", "gpu_index", "gpus", "start", "end", "devices", "terminal"))
            if job:
                running = job["state"] in ACTIVE
                # A competing sampler may have taken its running snapshot before another observed the finish.
                if row and row["terminal"] and running and (job.get("started_at") or 0) <= row["end"]:
                    job = None
                else:
                    kind, workspace, machine = job["kind"], job.get("workspace"), job["machine"]
                    count, index = int(job["requests"]["gpus"]), job.get("gpu_index")
                    indices = job.get("gpu_indices") or ([index] if index is not None else [])
                    encoded = json.dumps(sorted(set(indices))[:count])
                    start = job.get("started_at") or (row["start"] if row else now if running else None)
                    if start is None:
                        continue
                    end = max(start, now, row["end"] if row else start) if running else max(start, job["finished_at"])
                    terminal = int(not running)
            if end < cutoff:
                continue
            if encoded is None:
                encoded = json.dumps([index] if index is not None else [])
            matches = overlap_times(added.get(machine, ()), start, end)
            corrected = overlap_times(amended.get(machine, ()), start, end)
            same = row and not corrected and all(row[k] == v for k, v in (("devices", encoded), ("machine", machine), ("start", start)))
            if same and row["end"] == end and not matches and row["workspace"] == workspace and row["kind"] == kind and row["terminal"] == terminal and row["gpus"] == count:
                continue
            devices = json.loads(encoded)
            if same and row["end"] <= end:
                accum = [row[k] for k in ("sampled_s", "busy_s", "idle_s")]
                # New observations may overlap an already-accounted interval, even after a restart.
                late = measured(((t, snapshots[machine][t]) for t in matches), start, row["end"], devices)
                extra = meter_range(db, machine, row["end"], end, devices) if row["end"] < end else (0, 0, 0)
                sampled, busy, idle = (a + b + c for a, b, c in zip(accum, late, extra))
            else:
                sampled, busy, idle = meter_range(db, machine, start, end, devices)
            updates.append((key, kind, workspace, machine, index, count, start, end, sampled, busy, idle, end, encoded, terminal))
        db.executemany("INSERT OR REPLACE INTO usage(job,kind,workspace,machine,gpu_index,gpus,start,end,sampled_s,busy_s,"
                       "idle_s,sampled_until,devices,terminal) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)", updates)
        if numerical_cursor is not None and numerical_cursor[0] != numerical_cursor[1]:
            before, after = numerical_cursor
            db.execute("INSERT INTO usage_cursor VALUES('numerical',?) ON CONFLICT(source) DO UPDATE SET "
                       "sequence=excluded.sequence WHERE usage_cursor.sequence= ? OR usage_cursor.sequence < excluded.sequence",
                       (after, before))
        db.execute("COMMIT")
    oldest = now - (reg.config["history_minutes"] + 1) * 60
    for machine, points in snapshots.items():
        reg.meter_stamps[machine] = stamps[machine]
        known = {t: devices for t, devices in reg.meter_devices.get(machine, {}).items() if t >= oldest}
        for t, utils in points.items():
            known[t] = known.get(t, set()).union(utils)
        reg.meter_devices[machine] = known
