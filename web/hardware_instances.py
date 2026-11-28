"""Read-only instance acquisition on the research gateway. Publishers keep ownership of their sensors."""

import json
import logging
import math
import sqlite3
import threading
import time
from urllib.parse import urlsplit

from access_capabilities import effective_access
from hardware_registry import ADMISSION_DEVICES, admission_snapshot, devices_enabled
from site_config import arm_feedback_window, site


USB = "/api/hardware/discovery"
STATUS = "/api/telemetry?status_only=1"


def _time(value):
    return value if type(value) in (int, float) and 0 < value < 1e12 and math.isfinite(value) else None


def snapshot(db, now):
    policy = admission_snapshot(db)
    readings = {row["device"]:row for row in db.execute("""SELECT p.device,p.since,
        o.payload,o.sampled AS external_time,r.sampled,r.last_seen,r.state
        FROM hardware_instance_policy p LEFT JOIN hardware_observations o ON o.device=p.device
        LEFT JOIN hardware_presence r ON r.device=p.device""")}
    instances = []
    for item in policy.get("instances", []):
        enabled = devices_enabled(policy, item["key"])
        row = readings[item["id"]]
        source = item["observation"] or ""
        state = row["state"] or "awaiting"
        sampled, seen = row["sampled"], row["last_seen"]
        sample = None
        if source.startswith("external:") and row["payload"]:
            sample = json.loads(row["payload"])
            sampled = seen = row["external_time"]
            state = "fresh" if sampled <= now < sampled + sample["ttl_s"] else "stale"
        if not enabled:
            state = "excluded"
        elif not source:
            state = "unbound"
        elif state in ("fresh", "stale", "absent") and (
                (sampled is not None and sampled < row["since"]) or
                (state == "fresh" and seen is not None and seen < row["since"])):
            state = "awaiting"
        elif state in ("fresh", "absent") and not source.startswith("external:"):
            if sampled is None or not 0 <= now - sampled <= site()["ui"]["monitor_stale_s"]:
                state = "stale"
            elif state == "fresh" and source in ("arm_A", "arm_B"):
                # A legacy workcell can keep reporting its online flag after joint replies stop.
                if seen is None or not 0 <= now - seen < arm_feedback_window(site()):
                    state = "stale"
        instances.append({**item, "enabled":enabled, "state":state, "sampled_at":sampled,
                          "last_seen":seen, "sample":sample})
    return {"revision":policy["revision"], "instances":instances}


def serve(handler, actor):
    from auth_routes import session_token
    if handler.command not in ("GET", "HEAD"):
        return handler.json_reply(405, {"error":"Use GET to read the registered device states."})
    try:
        authority = handler.server.accounts
        with authority.transaction(write=False) as db:
            current = authority._principal(db, session_token(handler), touch=False)
            if not current or not effective_access(current)["workcell_view"] or current["workspace"] != actor["workspace"]:
                return handler.json_reply(403, {"error":"Current workcell access is required."})
            state = snapshot(db, time.time())
        from access_gateway import _json_result
        return _json_result(handler, 200, state, etag=True)
    except (sqlite3.Error, ValueError):
        return handler.json_reply(503, {"error":"Device readings are temporarily unavailable."})


def _peer_read(server, path):
    from access_gateway import _service_key, _workcell_json, _workcell_signature
    key = _service_key(server.launch_root)
    if not key:
        return {}
    # USB discovery requires admin scope on the peer. Only presence for selected
    # bindings leaves the collector; USB serials and unrelated rows are never stored.
    scope = "admin" if path == USB else "member"
    stamp = str(int(time.time()))
    signature = _workcell_signature(key, "GET", path, scope, stamp)
    status, result, _ = _workcell_json(getattr(server, "gateway_nodes", None), path,
                                       {"X-Dozo-Workcell-Request": f"{scope}:{stamp}:{signature}"})
    return result if status == 200 else {}


def _status(packet, source):
    values = packet.get("devices")
    row = values.get(source) if isinstance(values, dict) else None
    if not isinstance(row, dict):
        return "unavailable", None, None
    state = {"online":"fresh", "offline":"absent", "stale":"stale"}.get(row.get("state"), "unavailable")
    sampled, seen = _time(row.get("observed_at")), _time(row.get("last_seen"))
    if state == "fresh" and (sampled is None or seen is None):
        state = "unavailable"
    return state, sampled, seen


def revision_matches(db, revision):
    current = db.execute("SELECT revision FROM workcell_admission WHERE singleton=1").fetchone()
    return (current[0] if current else 0) == revision


def collect(server, read=_peer_read):
    """Batch by upstream and discard the full wave if its saved bindings changed in flight."""
    with server.accounts.transaction(write=False) as db:
        policy = admission_snapshot(db)
    selected = [d for d in policy.get("instances", []) if devices_enabled(policy,d["key"]) and d["observation"]]
    usb = [d for d in selected if d["observation"].startswith("usb:")]
    builtin = [d for d in selected if d["observation"] in ADMISSION_DEVICES]
    research = [d for d in selected if d["observation"] == "research"]
    updates = {}
    if usb:
        packet = read(server, USB)
        stamp = _time(packet.get("observed_at"))
        rows = packet.get("usb")
        if stamp and isinstance(rows, list):
            present = {r.get("source") for r in rows if isinstance(r, dict) and isinstance(r.get("source"), str)}
            for item in usb:
                seen = item["observation"] in present
                updates[item["id"]] = ("fresh" if seen else "absent", stamp, stamp if seen else None)
        else:
            updates.update({d["id"]:("unavailable", None, None) for d in usb})
    if builtin:
        if usb:
            with server.accounts.transaction(write=False) as db:
                if not revision_matches(db, policy["revision"]):
                    return True
        data = read(server, STATUS)
        for item in builtin:
            updates[item["id"]] = _status(data, item["observation"])
    if research:
        local = getattr(server, "telemetry", None)
        data = local.snapshot(urlsplit(STATUS).query) if local else {}
        for item in research:
            updates[item["id"]] = _status(data, "research")
    if updates:
        with server.accounts.transaction() as db:
            if not revision_matches(db, policy["revision"]):
                return True
            for device, (state, stamp, seen) in updates.items():
                db.execute("""INSERT INTO hardware_presence(device,state,sampled,last_seen) VALUES(?,?,?,?)
                    ON CONFLICT(device) DO UPDATE SET state=excluded.state,
                    sampled=COALESCE(excluded.sampled,hardware_presence.sampled),
                    last_seen=CASE WHEN excluded.last_seen IS NULL THEN hardware_presence.last_seen
                                   WHEN hardware_presence.last_seen>excluded.last_seen THEN hardware_presence.last_seen
                                   ELSE excluded.last_seen END
                    WHERE excluded.sampled IS NULL OR hardware_presence.sampled IS NULL
                          OR excluded.sampled>=hardware_presence.sampled""", (device,state,stamp,seen))

    return bool(updates)


class InstanceCollector:
    def __init__(self, server):
        self.server = server
        self.wake = threading.Event()
        self.stopped = threading.Event()
        self.thread = threading.Thread(target=self.run, name="hardware-instances", daemon=True)

    def run(self):
        while not self.stopped.is_set():
            self.wake.clear()
            delay = site()["telemetry"]["interval_s"]
            try:
                if not collect(self.server):
                    delay = site()["ui"]["catalog_poll_ms"] / 1000
            except (OSError, sqlite3.Error, ValueError, TypeError):
                logging.getLogger(__name__).exception("Unable to refresh registered hardware readings")
            self.wake.wait(delay)

    def stop(self):
        self.stopped.set()
        self.wake.set()
        self.thread.join(timeout=2 * site()["ui"]["request_timeout_ms"] / 1000 + 1)
