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


def insert_minutes(db, snapshots):
    added = {}
    for machine, points in snapshots.items():
        if not points:
            continue
        times = db.execute("INSERT INTO usage_minutes(machine,t,utils) "
                           "SELECT ?,CAST(key AS INTEGER),value FROM json_each(?) WHERE true "
                           "ON CONFLICT(machine,t) DO NOTHING RETURNING t", (machine, json.dumps(points)))
        added[machine] = sorted(t for t, in times)
    return added


def account(reg, jobs, now):
    cutoff = now - reg.config["usage_retention_days"] * 86400
    current = {f'{j["source"]}:{j["id"]}': j for j in jobs if j.get("id") and
               (j.get("requests") or {}).get("gpus", 0) and (j["state"] in ACTIVE or j.get("finished_at"))}
    # Copy each changed machine series once outside the database writer lock. Persist the first
    # closed observation for each minute. A late observation for a previously absent minute is accepted.
    with reg.lock:
        stamps = {machine: (reg.history_generation[machine], int(now // 60)) for machine in reg.history}
    snapshots = {}
    for machine, stamp in stamps.items():
        if reg.meter_stamps.get(machine) == stamp:
            continue
        previous = reg.meter_times.get(machine, set())
        snapshots[machine] = {
            p["t"]: {k: g["util"] for k, g in p["gpus"].items() if g["util"] is not None and 0 <= g["util"] <= 100}
            for p in reg.series(machine) if cutoff - 60 < p["t"] <= now - 60 and p["t"] not in previous}

    with closing(reg._db()) as db:
        db.execute("BEGIN IMMEDIATE")
        for table, column in (("usage", "end"), ("usage_v1", "end"), ("usage_minutes", "t")):
            db.execute(f"DELETE FROM {table} WHERE {column} < ?", (cutoff - (60 if table == "usage_minutes" else 0),))
        added = insert_minutes(db, snapshots)
        stored = {r["job"]: r for r in db.execute("SELECT * FROM usage WHERE job IN (SELECT value FROM json_each(?))",
                                                  (json.dumps(list(current)),))}
        for machine, times in added.items():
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
            times = added.get(machine, ())
            matches = times[bisect_right(times, start - 60):bisect_left(times, end)]
            same = row and all(row[k] == v for k, v in (("devices", encoded), ("machine", machine), ("start", start)))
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
        db.execute("COMMIT")
    oldest = now - (reg.config["history_minutes"] + 1) * 60
    for machine, points in snapshots.items():
        reg.meter_stamps[machine] = stamps[machine]
        reg.meter_times[machine] = {t for t in reg.meter_times.get(machine, set()).union(points) if t >= oldest}
