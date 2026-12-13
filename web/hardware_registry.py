"""Platform hardware inventory. Registration records are separate from device observations."""

from contextlib import closing
from functools import lru_cache
import json
import math
import time
from pathlib import Path
import re
import sqlite3
from uuid import uuid4

from account_directory import SLUG


SCHEMA = """
CREATE TABLE IF NOT EXISTS workcell_admission(
 singleton INTEGER PRIMARY KEY CHECK(singleton=1), revision INTEGER NOT NULL CHECK(revision>=1),
 workcell INTEGER NOT NULL CHECK(workcell IN (0,1)), camera INTEGER NOT NULL CHECK(camera IN (0,1)),
 arm_A INTEGER NOT NULL CHECK(arm_A IN (0,1)), arm_B INTEGER NOT NULL CHECK(arm_B IN (0,1)));
CREATE TABLE IF NOT EXISTS hardware_models(
 id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE, manufacturer TEXT NOT NULL COLLATE NOCASE,
 category TEXT NOT NULL, revision TEXT NOT NULL, UNIQUE(manufacturer,name));
CREATE TABLE IF NOT EXISTS hardware_devices(
 id TEXT PRIMARY KEY, name TEXT NOT NULL, model_id TEXT NOT NULL REFERENCES hardware_models(id),
 role TEXT NOT NULL, interface TEXT NOT NULL, identifier TEXT NOT NULL,
 observation TEXT UNIQUE, revision TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS hardware_observations(
 device TEXT PRIMARY KEY REFERENCES hardware_devices(id) ON DELETE CASCADE,
 sampled REAL NOT NULL, received REAL NOT NULL, publisher TEXT NOT NULL, payload TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS hardware_library(
 model_id TEXT PRIMARY KEY REFERENCES hardware_models(id) ON DELETE CASCADE,
 kind TEXT NOT NULL, tags TEXT NOT NULL, description TEXT NOT NULL, license TEXT NOT NULL,
 version TEXT NOT NULL, package TEXT, source TEXT);
CREATE TABLE IF NOT EXISTS hardware_sources(
 id TEXT PRIMARY KEY, kind TEXT NOT NULL, repository TEXT NOT NULL, grp TEXT NOT NULL, revision TEXT NOT NULL,
 commit_sha TEXT NOT NULL, label TEXT NOT NULL, added_by TEXT NOT NULL, added REAL NOT NULL);
CREATE TABLE IF NOT EXISTS hardware_instance_policy(
 device TEXT PRIMARY KEY REFERENCES hardware_devices(id) ON DELETE CASCADE,
 enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), since REAL NOT NULL, placement TEXT);
CREATE TABLE IF NOT EXISTS hardware_presence(
 device TEXT PRIMARY KEY REFERENCES hardware_devices(id) ON DELETE CASCADE,
 state TEXT NOT NULL, sampled REAL, last_seen REAL);
-- A shared stream's monitoring flag from before a registered unit was bound to it.
CREATE TABLE IF NOT EXISTS hardware_slot_prior(
 slot TEXT PRIMARY KEY, enabled INTEGER NOT NULL CHECK(enabled IN (0,1)));
-- Before instance admission existed, registered external publishers could submit observations.
INSERT OR IGNORE INTO hardware_instance_policy(device,enabled,since)
 SELECT id,CASE WHEN observation LIKE 'external:%' THEN 1 ELSE 0 END,0 FROM hardware_devices;
CREATE TRIGGER IF NOT EXISTS clear_rebound_hardware_observation
AFTER UPDATE OF observation ON hardware_devices WHEN NEW.observation IS NOT OLD.observation
BEGIN DELETE FROM hardware_observations WHERE device=OLD.id; END;
"""

# Immutable version pins survive model removal so historical experiment assets remain reproducible.
SCHEMA += """
CREATE TABLE IF NOT EXISTS hardware_package_imports(
 package TEXT NOT NULL, source_id TEXT NOT NULL, folder TEXT NOT NULL, provenance TEXT NOT NULL,
 PRIMARY KEY(package,source_id,folder));
CREATE TABLE IF NOT EXISTS hardware_package_drafts(
 package TEXT PRIMARY KEY, touched REAL NOT NULL);
CREATE TABLE IF NOT EXISTS hardware_package_versions(
 model_id TEXT NOT NULL, revision TEXT NOT NULL, package TEXT NOT NULL, provenance TEXT,
 PRIMARY KEY(model_id,revision));
CREATE TRIGGER IF NOT EXISTS pin_hardware_package_insert AFTER INSERT ON hardware_library
WHEN NEW.package IS NOT NULL BEGIN
 INSERT OR IGNORE INTO hardware_package_versions SELECT NEW.model_id,revision,NEW.package,NEW.source
 FROM hardware_models WHERE id=NEW.model_id;
END;
CREATE TRIGGER IF NOT EXISTS pin_hardware_package_update AFTER UPDATE ON hardware_library
WHEN NEW.package IS NOT NULL BEGIN
 INSERT OR IGNORE INTO hardware_package_versions SELECT NEW.model_id,revision,NEW.package,NEW.source
 FROM hardware_models WHERE id=NEW.model_id;
END;
INSERT OR IGNORE INTO hardware_package_versions
 SELECT h.model_id,m.revision,h.package,h.source FROM hardware_library h
 JOIN hardware_models m ON h.model_id=m.id WHERE h.package IS NOT NULL;
"""

MODELS = ("name", "manufacturer", "category")
DEVICES = ("name", "model_id", "role", "interface", "identifier", "observation")
CATEGORIES = ("Robot arm", "Gripper", "Humanoid", "Mobile robot", "Camera", "Sensor", "Computer", "Other")
INTERFACES = ("USB", "Serial", "Ethernet", "CAN", "GPIO", "Other")
STREAMS = ("workcell", "research", "camera", "arm_A", "arm_B")
EXTERNAL_SOURCE = re.compile(r"external:[a-z][a-z0-9_-]{0,47}\Z")


@lru_cache(maxsize=1)
def observation_limits():
    path = Path(__file__).resolve().parents[1] / "configs/project/hardware-observations.json"
    settings = json.loads(path.read_text())
    for key in ("max_sources", "max_request_bytes", "max_measurements", "max_vector_length", "max_ttl_s"):
        if type(settings.get(key)) is not int or settings[key] < 1:
            raise ValueError(f"Invalid hardware observation setting: {key}.")
    return settings


class InventoryConflict(ValueError):
    pass


ADMISSION_DEVICES = ("workcell", "camera", "arm_A", "arm_B")


def selection_key(device, source):
    return source if source in ADMISSION_DEVICES else "instance:" + device


def instance_rows(db):
    return db.execute("""SELECT d.id,d.name,d.model_id,d.observation,l.package,p.placement,p.enabled,p.since
            FROM hardware_devices d JOIN hardware_instance_policy p ON p.device=d.id
            LEFT JOIN hardware_library l ON l.model_id=d.model_id ORDER BY d.name,d.id""")


def descriptor(row):
    return {"id":row["id"], "name":row["name"], "model_id":row["model_id"], "observation":row["observation"],
            "key":selection_key(row["id"], row["observation"]), "package":row["package"],
            "placement":json.loads(row["placement"]) if row["placement"] else None}


def claim_binding(db, source, keep=True):
    """Remember a shared stream's monitoring flag before a registered unit takes it over."""
    if source in ADMISSION_DEVICES:
        db.execute(f"INSERT OR REPLACE INTO hardware_slot_prior SELECT ?,{source} FROM workcell_admission WHERE singleton=1",
                   (source,))
        if not keep:
            db.execute(f"UPDATE workcell_admission SET {source}=0 WHERE singleton=1")


def retire_binding(db, source):
    """Release a shared stream without reviving a paused or previously excluded source."""
    if source in ADMISSION_DEVICES:
        prior = db.execute("SELECT enabled FROM hardware_slot_prior WHERE slot=?", (source,)).fetchone()
        # Camera participation also allows new calibration captures. A released camera needs fresh admission.
        keep = prior[0] if prior and source != "camera" else 0
        db.execute(f"UPDATE workcell_admission SET {source}={source} AND ? WHERE singleton=1", (keep,))
        db.execute("DELETE FROM hardware_slot_prior WHERE slot=?", (source,))


def initial_admission():
    """A new gateway only requests the collectors bound by its operator during setup."""
    from site_config import configured_devices, site
    return configured_devices(site())


def advance_admission(db):
    defaults = initial_admission()
    db.execute("""INSERT INTO workcell_admission VALUES(1,1,?,?,?,?)
                  ON CONFLICT(singleton) DO UPDATE SET revision=revision+1""",
               [int(defaults[name]) for name in ADMISSION_DEVICES])


def saved_policy(db):
    """The stored selection, kept for devices the site profile does not configure today."""
    row = db.execute("SELECT revision,workcell,camera,arm_A,arm_B FROM workcell_admission WHERE singleton=1").fetchone()
    devices = dict(zip(ADMISSION_DEVICES, map(bool, row[1:]))) if row else initial_admission()
    return {"scope": "workcell", "revision": row[0] if row else 0, "devices": devices}


def builtin_policy(db):
    """The high-frequency camera, arm and archive gateways need only these four flags."""
    state = saved_policy(db)
    configured = initial_admission()
    state["devices"] = {name: state["devices"][name] and configured[name] for name in ADMISSION_DEVICES}
    return state


def admission_snapshot(db):
    """Legacy stream aliases retain their saved policy when a physical unit is registered."""
    state = builtin_policy(db)
    instances = []
    for instance in instance_rows(db):
        item = descriptor(instance)
        instances.append(item)
        state["devices"].setdefault(item["key"], bool(instance["enabled"]))
    if instances:
        state["instances"] = instances
    return state


def read_admission(accounts, *, builtins_only=False):
    with accounts.transaction(write=False) as db:
        return builtin_policy(db) if builtins_only else admission_snapshot(db)


def devices_enabled(snapshot, *devices):
    configured = snapshot["devices"]
    return configured["workcell"] and all(configured[name] for name in devices)


def admission_enabled(accounts, *devices):
    return devices_enabled(read_admission(accounts, builtins_only=all(key in ADMISSION_DEVICES for key in devices)), *devices)


def recording_admission(root):
    """Workers share the research gateway's policy without opening an authenticated session or migrating state."""
    path = root / "var/dozo/auth/accounts.sqlite3"
    with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        return builtin_policy(db)


def capture_monitor(data, policy):
    """Filter newly recorded feedback with the same rules as the live gateway."""
    if all(policy["devices"].values()):
        return data
    from workcell_admission import project_monitor
    return json.dumps(project_monitor(json.loads(data), policy), allow_nan=False).encode()


def workcell_admission(accounts, token, changes=None, workspace=None):
    from access_capabilities import effective_access
    with accounts.transaction(write=changes is not None) as db:
        actor = accounts._principal(db, token, touch=False)
        if not actor or not effective_access(actor)["workcell_view"]:
            raise PermissionError("Workcell access is required.")
        if changes is not None and not actor["admin"]:
            raise PermissionError("Platform administrator access is required to change device participation.")
        if workspace is not None and workspace != actor["workspace"]:
            raise InventoryConflict("The active workspace changed. Refresh before saving.")
        state = admission_snapshot(db)
        if changes is None:
            return state
        partial = "changes" in changes
        field = "changes" if partial else "devices"
        submitted = changes.get(field)
        if (set(changes) != {"revision", field} or type(changes["revision"]) is not int
                or not isinstance(submitted, dict) or any(type(value) is not bool for value in submitted.values())):
            raise ValueError("Include the current revision and boolean device selections.")
        if changes["revision"] != state["revision"]:
            raise InventoryConflict("Device participation changed. Reload the settings before saving.")
        known = set(state["devices"])
        if partial:
            if not submitted or not set(submitted) <= known:
                raise ValueError("Specify one or more registered device selections.")
        # Older clients send exactly four reserved slots; preserve every other selection.
        elif set(submitted) not in (set(ADMISSION_DEVICES), known):
            raise ValueError("Include the registered device selections from the current revision.")
        configured = initial_admission()
        if any(submitted.get(name) and not configured[name] for name in ADMISSION_DEVICES):
            raise InventoryConflict("Configure the workcell in the site profile first.")
        # An unconfigured device keeps its saved value; clients only ever see it masked off.
        submitted = {name: value for name, value in submitted.items() if configured.get(name, True)}
        saved = {**state["devices"], **saved_policy(db)["devices"]}
        devices = {**saved, **submitted}
        if devices == saved:
            return state
        now = time.time()
        for item in state.get("instances", []):
            key = item["key"]
            if (devices[key] != saved[key] or
                    (devices["workcell"] != saved["workcell"] and devices[key])):
                db.execute("UPDATE hardware_instance_policy SET enabled=?,since=? WHERE device=?",
                           (int(devices[key]), now, item["id"]))
        version = state["revision"] + 1
        db.execute("""INSERT INTO workcell_admission(singleton,revision,workcell,camera,arm_A,arm_B) VALUES(1,?,?,?,?,?)
                      ON CONFLICT(singleton) DO UPDATE SET revision=excluded.revision,workcell=excluded.workcell,
                      camera=excluded.camera,arm_A=excluded.arm_A,arm_B=excluded.arm_B""",
                   (version, *(int(devices[name]) for name in ADMISSION_DEVICES)))
        changed = {name: value for name, value in submitted.items() if value != saved[name]}
        accounts._audit(db, actor["user"], "workcell_device_admission", json.dumps({"revision":version, "changes":changed}))
        return admission_snapshot(db)


def serve_admission(handler):
    from auth_routes import session_token
    from json_request import request_body
    if handler.command not in ("GET", "HEAD", "POST"):
        return handler.json_reply(405, {"error": "Use GET or POST for device participation."})
    writing = handler.command == "POST"
    if writing and handler.headers.get("X-Workcell-Action") != "device-admission":
        return handler.json_reply(403, {"error": "Submit the device participation settings form."})
    try:
        state = workcell_admission(handler.server.accounts, session_token(handler),
                                   request_body(handler, observation_limits()["max_request_bytes"]) if writing else None,
                                   handler.headers.get("X-Dozo-Workspace") if writing else None)
        flags = "".join("1" if state["devices"][name] else "0" for name in ADMISSION_DEVICES)
        tag = None if writing else f'"workcell-admission-{state["revision"]}-{flags}"'
        if writing and getattr(handler.server, "instance_collector", None):
            handler.server.instance_collector.wake.set()
        return handler.json_reply(200, state, etag=tag)
    except PermissionError as exc:
        return handler.json_reply(403, {"error": str(exc)})
    except InventoryConflict as exc:
        return handler.json_reply(409, {"error": str(exc)})
    except ValueError as exc:
        return handler.json_reply(400, {"error": str(exc)})
    except sqlite3.Error:
        return handler.json_reply(503, {"error": "Workcell device settings are unavailable."})


def _snapshot(db):
    return {
        "models": [dict(row) for row in db.execute("SELECT * FROM hardware_models ORDER BY manufacturer,name,id")],
        "devices": [{**dict(row), "placement":json.loads(row["placement"]) if row["placement"] else None}
                    for row in db.execute("""SELECT d.*,p.placement FROM hardware_devices d
                            LEFT JOIN hardware_instance_policy p ON p.device=d.id ORDER BY name,id""")],
        "categories": CATEGORIES,
        "interfaces": INTERFACES,
    }


def validate_placement(value):
    if value is None:
        return None
    if not isinstance(value, dict) or set(value) != {"frame", "position_m", "quaternion_xyzw"} or value["frame"] != "workcell":
        raise ValueError("Specify the placement in the workcell frame with position_m and quaternion_xyzw.")
    for name, size in (("position_m", 3), ("quaternion_xyzw", 4)):
        values = value[name]
        if (not isinstance(values, list) or len(values) != size
                or not all(type(v) in (int, float) and abs(v) < 1e10 and math.isfinite(v) for v in values)):
            raise ValueError(f"{name} must contain {size} finite coordinates.")
    if abs(math.hypot(*value["quaternion_xyzw"]) - 1) > 1e-4:
        raise ValueError("The placement quaternion must have unit length.")
    return json.dumps(value, allow_nan=False, separators=(",", ":"))


def _change(db, body):
    action = body.get("action")
    if action not in ("save_device", "save_model", "remove_device", "remove_model"):
        raise ValueError("Unknown inventory action.")
    model = action.endswith("_model")
    table = "hardware_models" if model else "hardware_devices"
    fields = MODELS if model else DEVICES
    remove = action.startswith("remove_")
    expected = {"action", "id", "revision", "confirmation"} if remove else {"action", "id", "revision", *fields}
    if action == "save_device" and "placement" in body:
        expected.add("placement")
    if set(body) != expected:
        raise ValueError("Unexpected inventory fields.")
    key, revision = body["id"], body["revision"]
    if not isinstance(key, str) or not SLUG.fullmatch(key):
        raise ValueError("Use a lowercase ID with at most 48 letters, digits, hyphens or underscores.")
    current = db.execute(f"SELECT revision FROM {table} WHERE id=?", (key,)).fetchone()
    if (current and revision != current["revision"]) or (not current and (revision is not None or remove)):
        raise InventoryConflict("This record changed. Refresh the inventory and review the current values.")
    if remove:
        if body["confirmation"] != key:
            raise ValueError("Confirm the exact inventory ID.")
        if model and db.execute("SELECT 1 FROM hardware_devices WHERE model_id=?", (key,)).fetchone():
            raise InventoryConflict("Devices still reference this model. Reassign them before removing it.")
        if not model:
            advance_admission(db)
            retire_binding(db, db.execute("SELECT observation FROM hardware_devices WHERE id=?", (key,)).fetchone()[0])
        db.execute(f"DELETE FROM {table} WHERE id=?", (key,))
        return
    values = {}
    for field in fields:
        value = body[field]
        if not isinstance(value, str) or len(value) > 160 or (value and not value.isprintable()):
            raise ValueError("Inventory fields must be single-line text up to 160 characters.")
        values[field] = value.strip()
        if not values[field] and field not in ("identifier", "manufacturer", "observation"):
            raise ValueError(f"Specify {field.replace('_', ' ')}.")
    if model:
        if values["category"] not in CATEGORIES:
            raise ValueError("Choose a supported device category.")
    else:
        if values["interface"] not in INTERFACES:
            raise ValueError("Choose a supported interface.")
        source = values["observation"]
        if source and source not in STREAMS and not EXTERNAL_SOURCE.fullmatch(source) and not re.fullmatch(r"usb:[a-f0-9]{64}", source):
            raise ValueError("Choose a recognized observation source.")
        if EXTERNAL_SOURCE.fullmatch(source):
            # Bound the total retained samples as well as the payload per device.
            count = db.execute("""SELECT count(*) FROM hardware_devices
                    WHERE observation LIKE 'external:%' AND id<>?""", (key,)).fetchone()[0]
            if count >= observation_limits()["max_sources"]:
                raise InventoryConflict("The external source capacity is full.")
        values["observation"] = source or None
        if not db.execute("SELECT 1 FROM hardware_models WHERE id=?", (values["model_id"],)).fetchone():
            raise InventoryConflict("This model is unavailable. Refresh the inventory.")
    old_source = None
    if not model and current:
        old_source = db.execute("SELECT observation FROM hardware_devices WHERE id=?", (key,)).fetchone()[0]
    values["revision"] = uuid4().hex
    if current:
        assignments = ",".join(f"{field}=?" for field in values)
        db.execute(f"UPDATE {table} SET {assignments} WHERE id=?", (*values.values(), key))
    else:
        columns = ",".join(values)
        placeholders = ",".join("?" for _ in values)
        db.execute(f"INSERT INTO {table}(id,{columns}) VALUES(?,{placeholders})", (key, *values.values()))

    if not model:
        advance_admission(db)
        if not current:
            db.execute("INSERT INTO hardware_instance_policy VALUES(?,0,?,NULL)", (key, time.time()))
            claim_binding(db, values["observation"])
        elif old_source != values["observation"]:
            # A new source has no verified history or permission from its predecessor.
            retire_binding(db, old_source)
            claim_binding(db, values["observation"], keep=False)
            db.execute("UPDATE hardware_instance_policy SET enabled=0,since=? WHERE device=?", (time.time(),key))
            db.execute("DELETE FROM hardware_presence WHERE device=?", (key,))
        if "placement" in body:
            db.execute("UPDATE hardware_instance_policy SET placement=? WHERE device=?", (validate_placement(body["placement"]), key))
    elif db.execute("SELECT 1 FROM hardware_devices WHERE model_id=? LIMIT 1", (key,)).fetchone():
        advance_admission(db)


def inventory(authority, token, body=None):
    # Check the current session and commit its audit entry in the same transaction as the mutation.
    with authority.transaction(write=body is not None) as db:
        actor = authority._principal(db, token, touch=False)
        if not actor or not actor["admin"]:
            raise PermissionError("Platform administrator access required.")
        if body is not None:
            try:
                _change(db, body)
            except sqlite3.IntegrityError:
                raise InventoryConflict("The model name or observation source is already registered.") from None
            authority._audit(db, actor["user"], "hardware_" + body["action"], body["id"])
        return _snapshot(db)


def serve_inventory(handler):
    from auth_routes import _body, _reply, session_token

    if handler.command not in ("GET", "HEAD", "POST"):
        return _reply(handler, 405, {"error": "Use GET or POST for the hardware inventory."})
    try:
        body = _body(handler) if handler.command == "POST" else None
        result = inventory(handler.server.accounts, session_token(handler), body)
        if body and getattr(handler.server, "instance_collector", None):
            handler.server.instance_collector.wake.set()
        return _reply(handler, 200, result)
    except PermissionError as exc:
        return _reply(handler, 403, {"error": str(exc)})
    except InventoryConflict as exc:
        return _reply(handler, 409, {"error": str(exc)})
    except ValueError as exc:
        return _reply(handler, 400, {"error": str(exc)})
