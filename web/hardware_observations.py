"""Read-only sensor observations submitted to the research host by workcell publishers."""

import json
import math
import re
import sqlite3
import time

from access_capabilities import effective_access
from auth_routes import _reply, session_token
from hardware_registry import EXTERNAL_SOURCE, InventoryConflict, builtin_policy, observation_limits
from json_request import request_body

BASE = "/api/hardware/observations"
DEVICE = re.compile(BASE + r"/([a-z][a-z0-9_-]{0,47})\Z")
NAME = re.compile(r"[a-zA-Z][a-zA-Z0-9_]{0,47}\Z")
FRAME = re.compile(r"[a-zA-Z][a-zA-Z0-9_./-]{0,95}\Z")
QUERY = """SELECT d.id,d.name,d.observation,p.since,p.enabled,o.sampled,o.received,o.payload,o.publisher
           FROM hardware_devices d JOIN hardware_instance_policy p ON p.device=d.id LEFT JOIN hardware_observations o ON d.id=o.device
           WHERE d.observation LIKE 'external:%'"""


def number(value):
    if type(value) not in (int, float):
        return False
    try:
        return math.isfinite(value)
    except OverflowError:
        return False


def validate(body, now):
    cap = observation_limits()
    if set(body) != {"source", "sampled_at", "ttl_s", "frame", "measurements"}:
        raise ValueError("Supply source, sampled_at, ttl_s, frame and measurements.")
    if not isinstance(body["source"], str) or not EXTERNAL_SOURCE.fullmatch(body["source"]):
        raise ValueError("Specify the registered external source.")
    stamp, ttl = body["sampled_at"], body["ttl_s"]
    if not number(stamp) or stamp <= 0 or stamp > now:
        raise ValueError("sampled_at must be a past or current Unix timestamp in seconds.")
    if type(ttl) is not int or not 1 <= ttl <= cap["max_ttl_s"]:
        raise ValueError(f"ttl_s must be an integer from 1 to {cap['max_ttl_s']}.")
    if not isinstance(body["frame"], str) or not FRAME.fullmatch(body["frame"]):
        raise ValueError("Specify a short coordinate frame, such as bench or base_link.")
    measures = body["measurements"]
    if not isinstance(measures, dict) or not 1 <= len(measures) <= cap["max_measurements"]:
        raise ValueError("Supply a bounded map of named measurements.")
    for key, metric in measures.items():
        if not NAME.fullmatch(key) or not isinstance(metric, dict) or set(metric) != {"unit", "value"}:
            raise ValueError("Each named measurement requires exactly unit and value.")
        unit, value = metric["unit"], metric["value"]
        if not isinstance(unit, str) or not 1 <= len(unit) <= 32 or not unit.isprintable() or unit.strip() != unit:
            raise ValueError("Supply a unit of up to 32 printable characters, using 1 for dimensionless data.")
        if isinstance(value, list):
            if 1 <= len(value) <= cap["max_vector_length"] and all(number(v) for v in value):
                continue
        elif number(value):
            continue
        raise ValueError("Use a finite scalar or a bounded one-dimensional numeric vector.")


def schema(sample):
    # A binding has a stable frame, set of channels, units and shapes. A scalar
    # and a vector of length one have different measurement contracts.
    return sample["frame"], {name: (item["unit"], len(item["value"]) if isinstance(item["value"], list) else None)
                             for name, item in sample["measurements"].items()}


def view(row, now, admission):
    sample = json.loads(row["payload"]) if row["payload"] else None
    expires = row["sampled"] + sample["ttl_s"] if sample else None
    if not admission["devices"]["workcell"] or not row["enabled"]:
        state = "excluded"
    elif not sample or row["sampled"] < row["since"]:
        state = "awaiting"
    else:
        state = "fresh" if row["sampled"] <= now < expires else "stale"
    return dict(device=row["id"], name=row["name"], source=row["observation"], state=state,
        sample=sample, age_s=now - row["sampled"] if sample else None, expires_at=expires,
        received_at=row["received"], publisher=row["publisher"])


def serve(handler, path, actor):
    match = DEVICE.fullmatch(path)
    key = match[1] if match else None
    writing = handler.command == "POST"
    if path != BASE and not key:
        return _reply(handler, 404, {"error": "Unknown observation source."})
    if handler.command not in ("GET", "HEAD", "POST") or (writing and not key):
        return _reply(handler, 405, {"error": "Read observations with GET or publish to a bound device with POST."})
    permission = "workcell_edit" if writing else "workcell_view"
    if not effective_access(actor)[permission]:
        return _reply(handler, 403, {"error": "Workcell permissions are required for this observation."})
    try:
        body = request_body(handler, observation_limits()["max_request_bytes"]) if writing else None
        authority = handler.server.accounts
        with authority.transaction(write=writing) as db:
            current = authority._principal(db, session_token(handler), touch=False)
            if not current or current["user"] != actor["user"] or not effective_access(current)[permission]:
                raise PermissionError("The current workcell role does not permit this action.")
            if current["workspace"] != actor["workspace"]:
                raise InventoryConflict("The active workspace changed. Refresh and try again.")
            now = time.time()
            admission = builtin_policy(db)
            if not key:
                result = {"observations": [view(row, now, admission) for row in db.execute(QUERY + " ORDER BY d.name,d.id")]}
            else:
                row = db.execute(QUERY + " AND d.id=?", (key,)).fetchone()
                if not row:
                    raise LookupError("No external observation binding on this device.")
                if writing:
                    if not admission["devices"]["workcell"] or not row["enabled"]:
                        raise InventoryConflict("Monitoring is excluded for this device.")
                    validate(body, now)
                    if body["source"] != row["observation"]:
                        raise InventoryConflict("The external source does not match the current binding.")
                    prior = json.loads(row["payload"]) if row["payload"] else None
                    if prior == body and body["sampled_at"] < row["since"]:
                        raise InventoryConflict("The observation predates the current monitoring selection.")
                    if prior != body:
                        if now - body["sampled_at"] >= body["ttl_s"]:
                            raise ValueError("The observation has already expired.")
                        if body["sampled_at"] < row["since"]:
                            raise InventoryConflict("The observation predates the current monitoring selection.")
                        if prior and (body["sampled_at"] <= row["sampled"] or schema(prior) != schema(body)):
                            raise InventoryConflict("Publish a newer sample with the same frame, units and shapes.")
                        db.execute("""INSERT INTO hardware_observations VALUES(?,?,?,?,?)
                            ON CONFLICT(device) DO UPDATE SET sampled=excluded.sampled, received=excluded.received,
                            publisher=excluded.publisher, payload=excluded.payload""",
                            (key, body["sampled_at"], now, current["user"], json.dumps(body, allow_nan=False)))
                        row = db.execute(QUERY + " AND d.id=?", (key,)).fetchone()
                result = view(row, now, admission)
        return _reply(handler, 200, result)
    except PermissionError as exc:
        return _reply(handler, 403, {"error": str(exc)})
    except InventoryConflict as exc:
        return _reply(handler, 409, {"error": str(exc)})
    except LookupError as exc:
        return _reply(handler, 404, {"error": str(exc)})
    except (ValueError, OverflowError, RecursionError) as exc:
        return _reply(handler, 400, {"error": str(exc)})
    except sqlite3.Error:
        return _reply(handler, 503, {"error": "Hardware observations are temporarily unavailable."})
