"""Workspace-owned Real-to-World families and append-only simulation and transfer evidence."""

from contextlib import closing, contextmanager
import hashlib
import json
from pathlib import Path
import re
import sqlite3
import time

from dozo.core.paths import CONFIG_DIR
from dozo.data.integrity import IntegrityError
from .assets import digest
from .library import FileConflict
from .store import SceneStore, text_value
from .tasks import TASKS
from .world_capture import decode_png, validated_capture
from .physics_calibration import fit_contact
from .world_geometry import cousin_environment, generate, placements, role_objects, surface_match


CONFIG = CONFIG_DIR / "simulation/worlds.json"
FAMILY_ID = r"world-family-[0-9a-f]{64}"


class WorldConflict(FileConflict):
    """A concurrent operator or a different receipt already populated this evidence slot."""


def _sha(value):
    return isinstance(value, str) and re.fullmatch("[0-9a-f]{64}", value)


def _load_profile(path):
    profile = json.loads(Path(path).read_text())
    limits, defaults, shape = profile["limits"], profile["defaults"], profile["geometry"]
    registration = limits["base_registration"]
    counts = ("min_fit_points", "min_holdout_points", "max_points_per_group")
    distances = ("min_separation_m", "min_span_m", "min_depth_m", "max_fit_error_m", "max_holdout_error_m")
    if (any(type(registration.get(k)) is not int for k in counts)
            or not 4 <= registration["min_fit_points"] <= registration["max_points_per_group"] <= 256
            or not 1 <= registration["min_holdout_points"] <= registration["max_points_per_group"]
            or any(type(registration.get(k)) not in (float,int) or not 0 < registration[k] <= 1 for k in distances)):
        raise ValueError("Invalid measured registration limits.")
    if (profile["schema_version"] != 1 or
            any(type(limits[k]) is not int or limits[k] <= 0
                for k in ("max_capture_bytes", "max_image_pixels", "max_worlds")) or
            not (0 < limits["max_offset_m"] <= 5 and 0 <= defaults["count"] <= limits["max_worlds"]
                 and 0 <= defaults["offset_xy_m"] <= limits["max_offset_m"]
                 and 0 < shape["reach_min_m"] < shape["reach_max_m"]
                 and 0 < shape["surface_match_tolerance_m"] and 0 < shape["support_tolerance_m"]
                 and 0 <= shape["clearance_m"])):
        raise ValueError("Invalid Real-to-World profile.")
    for variant in profile.get("variation_profiles", {}).values():
        def bounded_pair(key, low, high):
            values = variant.get(key)
            return (isinstance(values, list) and len(values) == 2
                    and all(type(x) in (int, float) and low <= x <= high for x in values)
                    and values[0] <= values[1])
        if (not bounded_pair("target_scale_multiplier", .01, 10) or not bounded_pair("light_gain", .05, 8)
                or not bounded_pair("support_friction", .001, 5)
                or not isinstance(variant.get("max_yaw_delta_deg"),(int,float))
                or not 0 <= variant["max_yaw_delta_deg"] <= 180
                or not isinstance(variant.get("max_opening_m"),(int,float)) or not 0 < variant["max_opening_m"] <= 2):
            raise ValueError("Invalid digital cousin scale, yaw, jaw, light or contact bounds.")
        for key in ("target_colors", "ground_colors"):
            colors = variant.get(key)
            if not isinstance(colors, list) or not colors or not all(
                    isinstance(v,str) and re.fullmatch(r"#[0-9a-fA-F]{6}",v) for v in colors):
                raise ValueError("Specify a nonempty list of RGB colors for digital cousin appearance.")
    return profile


def _dump(obj):
    return json.dumps(obj, allow_nan=False, sort_keys=True, separators=(",", ":"))


def _database_path(root):
    return Path(root) / "var/dozo/scenes/worlds/families.sqlite3"


def matrix_checkpoints(root):
    """All workspaces retain their preregistered weights, even before a native run exists."""
    path = _database_path(root)
    if not path.exists():
        return set()
    identities = set()
    with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=10)) as db:
        for raw, checksum in db.execute("SELECT receipt,sha FROM world_events WHERE event='matrix'"):
            receipt = json.loads(raw)
            if digest(receipt) != checksum:
                raise IntegrityError("Evaluation matrix failed its integrity check.")
            identities.update(cell["checkpoint_id"] for cell in receipt["cells"])
    return identities


def selected_scene(family, world_id):
    # Reject failed preflights for the reference as well as for saved variants.
    world = next((item for item in family["worlds"] if item["id"] == world_id), None)
    if world is None or not world["accepted"]:
        raise ValueError("Choose a world that passed geometric preflight.")
    if world_id == "reference":
        return family["scene_id"]
    for event in family["events"]:
        if event["event"] == "materialized" and event["receipt"]["world_id"] == world_id:
            return event["receipt"]["scene_id"]
    raise ValueError("Materialize the selected world first.")


class WorldStore:
    def __init__(self, root, workspace, config_path=CONFIG):
        self.workspace = text_value(workspace, 128, "workspace")
        self.root = Path(root)
        self.db_path = _database_path(self.root)
        self.profile = _load_profile(config_path)

    @contextmanager
    def _db(self):
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        db = sqlite3.connect(self.db_path, timeout=10)
        db.row_factory = sqlite3.Row
        try:
            db.executescript("""
              CREATE TABLE IF NOT EXISTS families (
                workspace TEXT, id TEXT, created_at REAL NOT NULL, body TEXT NOT NULL, summary TEXT NOT NULL,
                PRIMARY KEY(workspace,id));
              CREATE TABLE IF NOT EXISTS physics_fits (
                workspace TEXT, id TEXT, created_at REAL NOT NULL, body TEXT NOT NULL, summary TEXT NOT NULL,
                PRIMARY KEY(workspace,id));
              CREATE TABLE IF NOT EXISTS images (
                workspace TEXT, sha TEXT, data BLOB NOT NULL, PRIMARY KEY(workspace,sha));
              CREATE TABLE IF NOT EXISTS trial_frames (
                workspace TEXT, family TEXT, trial TEXT, sha TEXT, PRIMARY KEY(workspace,family,trial,sha));
              CREATE TABLE IF NOT EXISTS world_events (
                workspace TEXT, id TEXT, version INTEGER, event TEXT NOT NULL, slot TEXT NOT NULL,
                created_at REAL NOT NULL, receipt TEXT NOT NULL, sha TEXT NOT NULL,
                PRIMARY KEY(workspace,id,version), UNIQUE(workspace,id,event,slot));
              CREATE INDEX IF NOT EXISTS family_dates ON families(workspace,created_at DESC);
            """)
            with db:
                yield db
        finally:
            db.close()

    def save_fit(self, observations, fit):
        content = {"observations": observations, "fit": fit}
        identity = digest(content)
        summary = {key: fit[key] for key in ("schema", "input_sha256", "source", "origin", "accepted")}
        with self._db() as db:
            db.execute("INSERT OR IGNORE INTO physics_fits VALUES(?,?,?,?,?)",
                       (self.workspace, identity, time.time(), _dump(content), _dump(summary)))
        return dict(fit, calibration_id=identity)

    def list_fits(self):
        with self._db() as db:
            rows = db.execute("SELECT id,created_at,summary FROM physics_fits WHERE workspace=? ORDER BY created_at DESC",
                              (self.workspace,)).fetchall()
        return [dict(json.loads(row["summary"]),calibration_id=row["id"],created_at=row["created_at"]) for row in rows]

    def get_fit(self, identity):
        if not _sha(identity):
            raise FileNotFoundError("Unknown physics calibration.")
        with self._db() as db:
            row = db.execute("SELECT body,created_at FROM physics_fits WHERE workspace=? AND id=?",
                             (self.workspace, identity)).fetchone()
        if not row:
            raise FileNotFoundError("Unknown physics calibration.")
        content = json.loads(row["body"])
        if digest(content) != identity:
            raise ValueError("Physics calibration integrity check failed.")
        return dict(content, calibration_id=identity, created_at=row["created_at"])

    def create(self, scene, body, *, development_parent=None, measured_parent=None, parent_revision=None):
        required = {"name", "task_id", "target_id", "robot_id", "support_id", "capture"}
        if not isinstance(body, dict) or not required <= body.keys() <= required | {"count", "seed", "offset_xy_m", "scene_id", "variation_profile", "physics_observations"}:
            raise ValueError("Choose a task, camera observation, reference scene, robot, target and support.")
        # The HTTP boundary authorizes reference scenes including legacy/migrated grants.
        # Always load the content-hashed source here, instead of accepting caller-supplied geometry.
        scene = SceneStore(self.root).get(scene["id"])
        if body.get("scene_id", scene["id"]) != scene["id"]:
            raise ValueError("The selected scene differs from the supplied revision.")
        if not isinstance(body["task_id"], str) or body["task_id"] not in TASKS:
            raise ValueError("Select a registered, versioned scene task.")
        profile = self.profile
        limits, defaults = profile["limits"], profile["defaults"]
        seed, count, offset = (body.get(k, defaults[k]) for k in ("seed", "count", "offset_xy_m"))
        if (type(seed) is not int or not 0 <= seed < (1 << 31) or type(count) is not int
                or not 0 <= count <= limits["max_worlds"] or type(offset) not in (int, float)
                or not 0 <= offset <= limits["max_offset_m"] or count and offset == 0):
            raise ValueError("Use a bounded seed, candidate count, and positive XY variation for candidate generation.")
        roles = role_objects(scene, body)
        capture, pixels = validated_capture(body["capture"], limits)
        variation_id = body.get("variation_profile")
        if variation_id is not None and (not isinstance(variation_id, str) or variation_id not in profile.get("variation_profiles", {})):
            raise ValueError("Choose a configured world variation profile.")
        fit = None
        if "physics_observations" in body:
            if not variation_id:
                raise ValueError("Select a material variation profile to bind the sliding measurements.")
            fit = fit_contact(body["physics_observations"], profile, self.root)
            if not fit["accepted"]:
                raise ValueError("The contact fit failed validation. Inspect the independent release residuals.")
        worlds = generate(scene, roles, seed, count, offset, profile["geometry"],
                          variation=profile.get("variation_profiles", {}).get(variation_id), calibration=fit)
        core = {
            "schema": "dozo.scene.world_family.v1", "workspace": self.workspace, "scene_id": scene["id"],
            "name": text_value(body["name"], 96, "family name"), "task_id": body["task_id"],
            **{k: body[k] for k in ("robot_id", "target_id", "support_id")},
            "capture": capture, "capture_digest": digest(capture), "profile_digest": digest(profile),
            "grounding": surface_match(scene, roles, capture, profile["geometry"]["surface_match_tolerance_m"]),
            "seed": seed, "offset_xy_m": offset, "count": count, "geometry_profile": profile["geometry"],
            "worlds": worlds,
        }
        if variation_id:
            core["variation_profile"] = variation_id
        if fit:
            core.update(physics_calibration=fit, physics_observations=body["physics_observations"])
        if development_parent is not None:
            # Only the scoped development workflow supplies this native, reverified provenance.
            # The public capture request cannot inject it. It participates in family identity.
            core["development_parent"] = development_parent
        if measured_parent is not None:
            # Internal provenance from the calibrated-placement service, outside the public schema.
            core["measured_parent"] = measured_parent
        family_id = "world-family-" + digest(core)
        summary = {k: core[k] for k in ("name", "scene_id", "task_id", "target_id", "robot_id", "support_id")}
        summary.update(id=family_id, world_count=len(worlds), accepted_count=sum(w["accepted"] for w in worlds),
                       capture_origin=capture["origin"], grounding_status=core["grounding"]["status"])
        with self._db() as db:
            if measured_parent is not None:
                db.execute("BEGIN IMMEDIATE")
                source = self._record(db, measured_parent["family_id"])
                existing = db.execute("SELECT 1 FROM families WHERE workspace=? AND id=?",
                                      (self.workspace, family_id)).fetchone()
                if type(parent_revision) is not int or (source["revision"] != parent_revision and not existing):
                    raise WorldConflict("The source family changed. Reopen it before deriving a reference.")
                if source["capture_digest"] != core["capture_digest"] or scene.get("copied_from") != source["scene_id"]:
                    raise ValueError("The derived reference must reuse its immutable registered inputs.")
            # Commit images and the header together. Retries reuse the original creation time.
            for channel, raw in pixels.items():
                db.execute("INSERT OR IGNORE INTO images VALUES (?,?,?)",
                           (self.workspace, capture[channel]["sha256"], raw))
            db.execute("INSERT OR IGNORE INTO families VALUES (?,?,?,?,?)",
                       (self.workspace, family_id, time.time(), _dump(core), _dump(summary)))
        return self.get(family_id)

    def list(self):
        with self._db() as db:
            rows = db.execute("""SELECT f.summary,f.created_at,COUNT(e.version)+1 AS revision,
                          MAX(CASE WHEN e.event='physical_assessment' THEN 2 WHEN e.event='physical_trial' THEN 1 ELSE 0 END) AS physical
                       FROM families f LEFT JOIN world_events e ON f.id=e.id AND f.workspace=e.workspace
                       WHERE f.workspace=? GROUP BY f.id ORDER BY f.created_at DESC,f.id""", (self.workspace,))
            return [dict(json.loads(row["summary"]), revision=row["revision"], created_at=row["created_at"],
                         real_validation=("pending", "physical_trace_recorded", "operator_reviewed")[row["physical"]]) for row in rows]

    def _record(self, db, family_id):
        if not isinstance(family_id, str) or not re.fullmatch(FAMILY_ID, family_id):
            raise FileNotFoundError("Unknown world family.")
        key = (self.workspace, family_id)
        row = db.execute("SELECT body,created_at,summary FROM families WHERE workspace=? AND id=?", key).fetchone()
        if row is None:
            raise FileNotFoundError("Unknown world family.")
        core = json.loads(row["body"])
        if "world-family-" + digest(core) != family_id or core["workspace"] != self.workspace:
            raise ValueError("World family failed its integrity check.")
        events = []
        for entry in db.execute("SELECT * FROM world_events WHERE workspace=? AND id=? ORDER BY version", key):
            receipt = json.loads(entry["receipt"])
            if digest(receipt) != entry["sha"] or entry["version"] != len(events)+2:
                raise ValueError("World evidence failed its integrity check.")
            events.append(dict(event=entry["event"], receipt=receipt, created_at=entry["created_at"],
                               revision=entry["version"]))
        return {**core, "id": family_id, "created_at": row["created_at"], "revision": 1+len(events),
                "events": events, "world_count": len(core["worlds"]),
                "accepted_count": sum(w["accepted"] for w in core["worlds"]),
                "capture_origin": core["capture"]["origin"],
                "real_validation": "operator_reviewed" if any(e["event"] == "physical_assessment" for e in events)
                else "physical_trace_recorded" if any(e["event"] == "physical_trial" for e in events)
                else "pending"}

    def get(self, family_id):
        with self._db() as db:
            # Read the family and all evidence from one consistent snapshot.
            db.execute("BEGIN")
            return self._record(db, family_id)

    def capture_file(self, family_id, channel):
        if channel not in ("rgb", "depth"):
            raise FileNotFoundError("Unknown capture channel.")
        with self._db() as db:
            capture = self._record(db, family_id)["capture"]
            if channel not in capture:
                raise FileNotFoundError("Capture channel not recorded.")
            ref = capture[channel]
            row = db.execute("SELECT data FROM images WHERE workspace=? AND sha=?",
                             (self.workspace, ref["sha256"])).fetchone()
            if row is None or len(row[0]) != ref["bytes"] or hashlib.sha256(row[0]).hexdigest() != ref["sha256"]:
                raise ValueError("Archived capture failed its integrity check.")
            return row[0], ref["sha256"]

    @staticmethod
    def _world(family, world_id):
        world = next((w for w in family["worlds"] if w["id"] == world_id), None)
        if world is None:
            raise FileNotFoundError("Unknown world variant.")
        if not world["accepted"]:
            raise ValueError("The selected world failed geometric preflight.")
        return world

    def candidate_scene(self, family_id, world_id):
        return self._candidate(self.get(family_id), world_id)

    def _candidate(self, family, world_id):
        world = self._world(family, world_id)
        scene = SceneStore(self.root).get(family["scene_id"])
        suffix = f" {family['id'][13:23]} {world_id}"
        return dict(name=scene["name"] if world_id == "reference" else family["name"][:96-len(suffix)] + suffix,
                    objects=placements(scene, family["target_id"], world["offset_xy_m"], world.get("cousin")),
                    base_scene=scene["id"], **({"environment": cousin_environment(world["cousin"], family)}
                                              if world.get("cousin") else {}))

    def assess_trial(self, family_id, trial_id, verdict, note, evidence_png, reviewer, revision):
        if verdict not in ("success", "failure", "inconclusive"):
            raise ValueError("Select a physical assessment outcome.")
        note = text_value(note, 1200, "review note")
        data, image, _ = decode_png(evidence_png, "rgb", self.profile["limits"])
        family = self.get(family_id)
        source = next((e["receipt"] for e in family["events"] if e["event"] == "physical_trial"
                       and e["receipt"]["trial_id"] == trial_id), None)
        if source is None:
            raise FileNotFoundError("Import the matching physical trial first.")
        trace = source.get("trial", {})
        passive = trace.get("capture_source") in ("human_demonstration","operator_takeover") and bool(trace.get("terminal_observation") and trace.get("observations"))
        if verdict == "success" and source.get("steps_completed", 0) < 1 and not passive:
            raise ValueError("No physical command was acknowledged in this trial.")
        receipt = {key: source[key] for key in ("trial_id", "scene_id", "world_id", "run_id", "checkpoint_id",
                   "checkpoint_digest", "package_sha256", "device_id", "trace_sha256")}
        receipt.update(verdict=verdict, note=note, reviewer=reviewer, source="operator_review", evidence=image)
        return self.bind(family_id, "physical_assessment", receipt, revision, image_data=data)

    def assessment_image(self, family_id, trial_id):
        with self._db() as db:
            family = self._record(db, family_id)
            ref = next((e["receipt"]["evidence"] for e in family["events"] if
                        e["event"] == "physical_assessment" and e["receipt"]["trial_id"] == trial_id), None)
            if ref is None:
                raise FileNotFoundError("No physical assessment evidence.")
            row = db.execute("SELECT data FROM images WHERE workspace=? AND sha=?",
                             (self.workspace, ref["sha256"])).fetchone()
            if not row or hashlib.sha256(row[0]).hexdigest() != ref["sha256"]:
                raise ValueError("Physical assessment evidence failed its digest check.")
            return row[0]

    def bind(self, family_id, event, receipt, expected_revision, *, image_data=None):
        """Append server-verified evidence. An identical retry returns the current family."""
        slots = {"station_protocol":"report_sha256", "development_started": "run_id", "matrix": "matrix_id", "position_check": "observation_digest", "materialized": "world_id", "evaluation_reserved": "world_id", "evaluation": "run_id",
                 "handover": "package_sha256", "physical_trial": "trial_id", "physical_assessment": "trial_id",
                 "trial_planned": "trial_id", "physical_episode": "trial_id", "development_episode": "trial_id", "development_revision": "trial_id"}
        if event not in slots or not isinstance(receipt, dict):
            raise ValueError("Unknown world evidence event.")
        slot = text_value(receipt.get(slots[event]), 160, "evidence identity")
        if event == "evaluation_reserved":
            slot += ":" + text_value(receipt.get("checkpoint_digest"), 64, "checkpoint digest")
            if "matrix_cell" in receipt:
                slot += ":" + digest(receipt["matrix_cell"])
        with self._db() as db:
            db.execute("BEGIN IMMEDIATE")
            family = self._record(db, family_id)
            for previous in family["events"]:
                if (previous["event"] == event and previous["receipt"][slots[event]] == receipt[slots[event]]
                        and (event != "evaluation_reserved" or (previous["receipt"]["checkpoint_digest"] == receipt["checkpoint_digest"]
                             and previous["receipt"].get("matrix_cell") == receipt.get("matrix_cell")))):
                    if previous["receipt"] != receipt:
                        raise WorldConflict("Different evidence already occupies this identity.")
                    return family
            if type(expected_revision) is not int or expected_revision != family["revision"]:
                raise WorldConflict("World family changed. Reload and retry.")
            self._validate_event(family, event, receipt)
            if event == "physical_assessment":
                if not isinstance(image_data, bytes) or hashlib.sha256(image_data).hexdigest() != receipt["evidence"]["sha256"]:
                    raise ValueError("A physical assessment requires its original evidence image.")
                db.execute("INSERT OR IGNORE INTO images VALUES (?,?,?)",
                           (self.workspace, receipt["evidence"]["sha256"], image_data))
            version = family["revision"] + 1
            db.execute("INSERT INTO world_events VALUES (?,?,?,?,?,?,?,?)",
                       (self.workspace, family_id, version, event, slot, time.time(), _dump(receipt), digest(receipt)))
            return self._record(db, family_id)

    def _validate_event(self, family, event, receipt):
        world_id = receipt.get("world_id")
        self._world(family, world_id)
        expected_scene = family["scene_id"] if world_id == "reference" else None
        history = [(e["event"], e["receipt"]) for e in family["events"]]
        if event == "station_protocol":
            from dozo.hardware.deployment import station_protocol
            protocol = station_protocol.validate(receipt["protocol"])
            previous = station_protocol.latest(family, protocol["device_id"])
            if (world_id != "reference" or receipt.get("scene_id") != expected_scene
                    or protocol["camera_id"] != family["capture"]["device_id"]
                    or protocol["camera_serial"] != family["capture"].get("camera_serial")
                    or protocol["device_id"] != family["capture"].get("robot_device_id")
                    or protocol["calibration_id"] != family["capture"].get("calibration_id")
                    or digest(protocol) != receipt.get("report_sha256")):
                raise ValueError("Station report differs from the captured device or calibration.")
            if previous and previous["reported_at"] >= protocol["reported_at"]:
                raise WorldConflict("A newer capability report has already been recorded.")
            return
        if event == "matrix":
            from .evaluation_matrix import blocked_pairs
            pairs = {(c["world_id"], c["checkpoint_digest"]) for c in receipt["cells"]}
            seen = {(r["world_id"], r["checkpoint_digest"]) for e, r in history if e in ("evaluation", "evaluation_reserved", "development_started")}
            if (receipt["matrix_id"] != digest({k:v for k,v in receipt.items() if k != "matrix_id"})
                    or pairs & (seen | blocked_pairs(family))):
                raise WorldConflict("Precommit the matrix before these layouts and weights are evaluated.")
            return
        if event == "position_check":
            if (world_id != "reference" or receipt.get("scene_id") != expected_scene
                    or receipt.get("capture_digest") != family["capture_digest"]
                    or not _sha(receipt.get("observation_digest")) or type(receipt.get("passed")) is not bool):
                raise ValueError("Invalid independent target position measurement.")
            return
        if event == "materialized":
            if set(receipt) != {"world_id", "scene_id"}:
                raise ValueError("A materialization receipt requires the exact scene revision.")
            if world_id != "reference":
                payload = self._candidate(family, world_id)
                store = SceneStore(self.root)
                content = store.snapshot_content(payload)
                content["copied_from"] = family["scene_id"]
                if self.workspace != "legacy":
                    content["workspace"] = self.workspace
                expected_scene = "scene-" + digest(content)
                store.get(expected_scene)
            if receipt["scene_id"] != expected_scene:
                raise ValueError("Materialized scene does not match the declared world.")
            return
        materialized = next((r["scene_id"] for e, r in history
                             if e == "materialized" and r["world_id"] == world_id), expected_scene)
        if not materialized or receipt.get("scene_id") != materialized:
            raise ValueError("Bind evidence to the exact materialized world revision.")
        if not _sha(receipt.get("checkpoint_digest")) or not isinstance(receipt.get("checkpoint_id"), str):
            raise ValueError("World evidence requires the pinned checkpoint identity and digest.")
        if event == "development_started":
            from .evaluation_matrix import blocked_pairs
            if ((world_id, receipt["checkpoint_digest"]) in blocked_pairs(family)
                    or any(e == "evaluation_reserved" and r["world_id"] == world_id
                           and r["checkpoint_digest"] == receipt["checkpoint_digest"] for e,r in history)):
                raise WorldConflict("This world and checkpoint are reserved for prospective evaluation.")
            if (not re.fullmatch(r"scene-run-[0-9a-f]{32}", str(receipt.get("run_id")))
                    or not _sha(receipt.get("plan_digest")) or receipt.get("task_id") != family["task_id"]):
                raise ValueError("Invalid development trial identity.")
            return
        if event == "evaluation_reserved":
            if "matrix_cell" in receipt:
                matrix = next((r for e,r in history if e == "matrix" and r["matrix_id"] == receipt["matrix_cell"]["matrix_id"]), None)
                index = receipt["matrix_cell"]["index"]
                if (not matrix or type(index) is not int or not 0 <= index < len(matrix["cells"])
                        or any(receipt[k] != v for k,v in matrix["cells"][index].items() if k != "reset_seed")):
                    raise ValueError("Invalid reservation for a matrix cell.")
            if (set(receipt) - {"matrix_cell"} != {"scene_id", "world_id", "checkpoint_id", "checkpoint_digest", "task_id",
                                 "engine", "plan_digest", "run_id", "layout_sha256"}
                    or receipt["task_id"] != family["task_id"] or receipt["engine"] not in {"isaac", "mujoco"}
                    or not re.fullmatch(r"scene-run-[a-f0-9]{32}", receipt["run_id"])
                    or not _sha(receipt["layout_sha256"]) or not _sha(receipt["plan_digest"])
                    or any("matrix_cell" not in receipt and e == "evaluation" and r["world_id"] == world_id and
                           r["checkpoint_digest"] == receipt["checkpoint_digest"] for e, r in history)):
                raise ValueError("Cannot prospectively reserve this evaluation.")
            return
        if event == "evaluation":
            if (receipt.get("task_id") != family["task_id"] or not _sha(receipt.get("plan_digest"))
                    or not _sha(receipt.get("report_sha256"))
                    or receipt.get("engine") not in ("isaac", "mujoco")
                    or type(receipt.get("task_success")) not in (bool, type(None))):
                raise ValueError("Incomplete or mismatched native evaluation receipt.")
            return
        fields = ("world_id", "scene_id", "run_id", "checkpoint_id", "checkpoint_digest")
        if event == "handover":
            if not any(e == "evaluation" and all(r.get(k) == receipt.get(k) for k in fields) for e, r in history):
                raise ValueError("A handover requires matching native evaluation evidence.")
            if not _sha(receipt.get("package_sha256")) or receipt.get("real_validation") != "pending":
                raise ValueError("A handover must identify a package pending physical validation.")
            return
        fields += ("package_sha256", "device_id")
        if event == "trial_planned":
            if (any(e == "physical_trial" and r["trial_id"] == receipt["trial_id"] for e, r in history)
                    or not any(e == "handover" and all(r.get(k) == receipt.get(k) for k in fields) for e, r in history)):
                raise ValueError("Register the trial before importing any result from its handover.")
            return
        if event in ("physical_episode", "development_episode", "development_revision"):
            parent = {"physical_episode": "physical_trial", "development_episode": "physical_episode",
                      "development_revision": "development_episode"}[event]
            if not any(e == parent and all(r.get(k) == receipt.get(k) for k in (*fields, "trial_id"))
                       for e, r in history):
                raise ValueError("The physical episode must match its original source.")
            return
        if event == "physical_trial":
            from .world_trials import check_plan_binding
            check_plan_binding(family, receipt)
        if event == "physical_assessment":
            if not any(e == "physical_trial" and all(r.get(k) == receipt.get(k)
                       for k in (*fields, "trial_id", "trace_sha256")) for e, r in history):
                raise ValueError("Link the assessment to the original measured trial.")
            return
        if (not any(e == "handover" and all(r.get(k) == receipt.get(k) for k in fields) for e, r in history)
                or not _sha(receipt.get("trace_sha256")) or receipt.get("source") != "operator_import"):
            raise ValueError("A physical trial requires its matching handover and an imported trace.")
