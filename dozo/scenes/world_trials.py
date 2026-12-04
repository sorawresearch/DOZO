"""Physical trial scheduling, verified frame delivery and explicitly released development evidence."""
import hashlib
import re

from dozo.data.integrity import digest_json, IntegrityError
from dozo.hardware.deployment import station_protocol
from dozo.hardware.deployment.transfer import RECORDING_SOURCES, check_current_measurement, check_package
from .store import text_value
from .world_capture import decode_png


BINDINGS = ("scene_id", "world_id", "run_id", "checkpoint_id", "checkpoint_digest", "device_id", "package_sha256")


def receipt(family, event, identity):
    return next((entry["receipt"] for entry in family["events"] if entry["event"] == event
                 and entry["receipt"].get("trial_id") == identity), None)


def package_for(family, sha):
    item = next((e["receipt"] for e in family["events"] if e["event"] == "handover"
                 and e["receipt"]["package_sha256"] == sha), None)
    if item is None:
        raise ValueError("Select this family's handover.")
    return item


def plan(store, family, body, actor):
    package = package_for(family, body["package_sha256"])
    check_package(package)
    check_current_measurement(family, package)
    station_protocol.current(family, package)
    trial_id = body["trial_id"]
    recording_source = body.get("recording_source", "autonomous_policy")
    if (recording_source not in RECORDING_SOURCES or
            (recording_source != "autonomous_policy" and body["purpose"] != "development")
            or not isinstance(trial_id, str) or not re.fullmatch("[0-9a-f]{32}", trial_id)
            or body["purpose"] not in ("development", "independent_evaluation")
            or type(body["steps"]) is not int or not 1 <= body["steps"] <= package["limits"]["max_steps"]):
        raise ValueError("Select a purpose, trial identity and horizon within the station budget.")
    item = {key: package[key] for key in BINDINGS}
    item.update(schema="dozo.physical.plan.v1", trial_id=trial_id, purpose=body["purpose"],
                batch=text_value(body["batch"], 96, "trial batch"), steps=body["steps"],
                criterion=text_value(body["criterion"], 500, "task criterion"), registered_by=actor, recording_source=recording_source)
    return store.bind(family["id"], "trial_planned", item, body["revision"])


def check_plan_binding(family, item):
    planned = receipt(family, "trial_planned", item["trial_id"])
    provided = item.get("trial", {}).get("plan_digest")
    if ((planned is None and provided is not None)
            or (planned is not None and (provided != digest_json(planned)
                or item["package_sha256"] != planned["package_sha256"]
                or item["trial"].get("requested_steps") != planned["steps"]
                or item["trial"].get("capture_source") != planned.get("recording_source","autonomous_policy")))):
        raise ValueError("The trial conflicts with its preregistered plan.")


def frame_map(item):
    trial = item["trial"]
    images = list(trial.get("observations", []))
    if trial.get("terminal_observation"):
        images.append(trial["terminal_observation"])
    return {obs["file"]: obs["image_sha256"] for obs in images}


def delivery_status(store, family, identity):
    item = receipt(family, "physical_trial", identity)
    if item is None:
        raise FileNotFoundError("Import the physical trial first.")
    files = frame_map(item)
    with store._db() as db:
        received = {r[0] for r in db.execute(
            "SELECT sha FROM trial_frames WHERE workspace=? AND family=? AND trial=?",
            (store.workspace, family["id"], identity))}
    return {"trial_id": identity, "files": files, "missing": sorted(set(files.values()) - received),
            "confirmation": receipt(family, "physical_episode", identity)}


def frame(store, family, identity, sha, encoded=None):
    item = receipt(family, "physical_trial", identity)
    if not item or sha not in frame_map(item).values():
        raise FileNotFoundError("No such frame in this physical trial.")
    key = (store.workspace, family["id"], identity, sha)
    with store._db() as db:
        if encoded is None:
            row = db.execute("""SELECT i.data FROM trial_frames f JOIN images i
                ON i.workspace=f.workspace AND i.sha=f.sha
                WHERE f.workspace=? AND f.family=? AND f.trial=? AND f.sha=?""", key).fetchone()
            if not row:
                raise FileNotFoundError("This original frame has not arrived.")
            if hashlib.sha256(row[0]).hexdigest() != sha:
                raise IntegrityError("Stored physical frame failed verification.")
            return row[0]
        package = package_for(family, item["package_sha256"])
        raw, image, _ = decode_png(encoded, "rgb", store.profile["limits"])
        if (image["sha256"] != sha or image["shape"] != package.get("camera_shape")
                or len(raw) > package["limits"]["max_frame_bytes"]):
            raise ValueError("Frame differs from its expected digest, camera shape or package budget.")
        db.execute("INSERT OR IGNORE INTO images VALUES (?,?,?)", (store.workspace, sha, raw))
        db.execute("INSERT OR IGNORE INTO trial_frames VALUES (?,?,?,?)", key)
    return {"received": sha}


def finalize(store, family, identity, revision):
    item = receipt(family, "physical_trial", identity)
    if not item or item["trial"]["schema"] != "dozo.physical.trial.v2":
        raise ValueError("A station v2 trace is required to confirm original frames.")
    delivery = delivery_status(store, family, identity)
    if delivery["missing"]:
        raise ValueError("Upload all missing frames before confirming the episode.")
    for sha in set(delivery["files"].values()):
        frame(store, family, identity, sha)
    record = {key: item[key] for key in (*BINDINGS, "trial_id", "trace_sha256")}
    record.update(episode_sha256=digest_json(item["trial"]), files=delivery["files"])
    return store.bind(family["id"], "physical_episode", record, revision)


def aligned_tcp_pair(before, after):
    return (before.get("deadman_epoch") is not None and before["deadman_epoch"] == after.get("deadman_epoch")
            and all("tcp_base" in obs and abs(obs["tcp_unix_s"] - obs["sample_unix_s"]) <= obs["sync_tolerance_s"]
                    for obs in (before, after)) and before["tcp_unix_s"] < after["tcp_unix_s"])


def release_development(store, family, identity, body, actor):
    source = receipt(family, "physical_episode", identity)
    reviewed = receipt(family, "physical_assessment", identity)
    plan = receipt(family, "trial_planned", identity)
    if not source or not plan or plan["purpose"] != "development" or not reviewed:
        raise ValueError("Only a preregistered, reviewed development episode with confirmed delivery is eligible.")
    record = {key: source[key] for key in (*BINDINGS, "trial_id", "episode_sha256")}
    trace = receipt(family, "physical_trial", identity)["trial"]
    frames = trace["observations"] + ([trace["terminal_observation"]] if trace["terminal_observation"] else [])
    from .action_schema import ACTION_SCHEMA
    eligible = (trace["capture_source"] == "human_demonstration" and reviewed["verdict"] == "success"
                and trace["outcome"] == "completed" and trace["action_schema"] == ACTION_SCHEMA
                and len(frames) == trace["requested_steps"]+1
                and all(aligned_tcp_pair(before, after) for before, after in zip(frames, frames[1:])))
    record.update(imitation_eligible=eligible, verdict=reviewed["verdict"], release_reason=text_value(body["reason"], 500, "development reason"),
                  released_by=actor, capture_source=trace["capture_source"], purpose="development_analysis")
    return store.bind(family["id"], "development_episode", record, body["revision"])


def ledger(family):
    rows = {}
    for event in family["events"]:
        kind, data = event["event"], event["receipt"]
        identity = data.get("trial_id")
        if not identity:
            continue
        row = rows.setdefault(identity, {"trial_id": identity, "planned": False, "purpose": "unassigned",
                                         "outcome": None, "verdict": None, "delivery": "awaiting_return",
                                         "development_released": False})
        if kind == "trial_planned":
            row.update(planned=True, batch=data["batch"], purpose=data["purpose"], steps=data["steps"],
                       recording_source=data.get("recording_source","autonomous_policy"))
        elif kind == "physical_trial":
            row.update(outcome=data["outcome"], recording_source=data.get("trial",{}).get("capture_source", "unknown"), delivery=("awaiting_frames" if data.get("trial", {}).get("schema") ==
                       "dozo.physical.trial.v2" else "legacy_trace"))
        elif kind == "physical_episode":
            row["delivery"] = "confirmed"
        elif kind == "physical_assessment":
            row["verdict"] = data["verdict"]
        elif kind == "development_episode":
            row["development_released"] = True
    return list(rows.values())


def development_catalog(store):
    with store._db() as db:
        rows = db.execute("""SELECT DISTINCT id FROM world_events WHERE workspace=? AND event='development_episode'
                             ORDER BY id""", (store.workspace,))
        return [row[0] for row in rows]


def development_export(family, identity):
    release = receipt(family, "development_episode", identity)
    if release is None:
        raise FileNotFoundError("No development release for this episode.")
    return {"schema": "dozo.physical.development.v1", "family_id": family["id"], "release": release,
            "plan": receipt(family, "trial_planned", identity), "assessment": receipt(family, "physical_assessment", identity),
            "revision": receipt(family, "development_revision", identity),
            "delivery": receipt(family, "physical_episode", identity), "trial": receipt(family, "physical_trial", identity)["trial"]}


def learning_views(family, identity):
    """Project one approved episode; every row retains its original step and Unix timestamps."""
    export = development_export(family, identity)
    trial, plan = export["trial"], export["plan"]
    package = package_for(family, plan["package_sha256"])
    observations = trial["observations"] + ([trial["terminal_observation"]] if trial["terminal_observation"] else [])
    views = {"vla": [], "trajectory": [], "world_model": []}
    autonomous = trial["capture_source"] == "autonomous_policy"
    view_errors = {}
    for index, before in enumerate(trial["observations"]):
        step = trial["steps"][index] if index < len(trial["steps"]) else None
        if autonomous and (step is None or step["status"] != "acknowledged"):
            continue
        sample = {"episode_sha256": export["release"]["episode_sha256"], "trial_id": identity, "step": index,
                  "exposure_unix_s": before["sample_unix_s"], "rgb_sha256": before["image_sha256"],
                  "deadman_epoch": before.get("deadman_epoch")}
        if step is not None:
            sample["feedback_received_unix_s"] = step["feedback_unix_s"]
            target = step.get("acknowledged_target_rad")
            if target is not None:
                views["trajectory"].append({**sample, "initial_joints_rad": step["before_joints_rad"],
                                            "target_joints_rad": target})
                views["world_model"].append({**sample, "before_joints_rad": step["before_joints_rad"],
                                             "acknowledged_target_rad": target, "after_joints_rad": step["after_joints_rad"]})
        if index + 1 >= len(observations):
            continue
        before, after = observations[index:index+2]
        if ((step is not None and after["sample_unix_s"] < step["feedback_unix_s"]) or
                not aligned_tcp_pair(before, after)):
            continue
        try:
            import numpy as np
            from .capture import delta
        except ImportError:
            view_errors["vla"] = "Install the scene numerical runtime to project measured TCP motion."
            continue
        transform = np.asarray(package["world_from_base"])
        start = package["policy_initial_state"]
        jaw = after["joints_rad"][-1]
        close = abs(jaw-start["jaw_closed_rad"]) < abs(jaw-start["jaw_open_rad"])
        action = delta(transform @ before["tcp_base"], transform @ after["tcp_base"], 1. if close else -1.)
        views["vla"].append({**sample, "next_rgb_sha256": after["image_sha256"], "next_exposure_unix_s": after["sample_unix_s"],
                             "action_schema": trial["action_schema"], "measured_action": action.tolist()})
    present = {name: {row["step"] for row in rows} for name, rows in views.items()}
    missing = [{"step":index, "exposure_unix_s":obs["sample_unix_s"],
                "missing_views":[name for name, steps in present.items() if index not in steps]}
               for index, obs in enumerate(trial["observations"])]
    return {
        "schema": "dozo.physical.learning_views.v1", "trial_id": identity, "capture_source": trial["capture_source"],
        "calibration_id": trial["calibration_id"], "views": views, "clock": trial["clock"],
        "units": {"exposure":"Unix seconds", "joints":"radians", "vla":trial["action_schema"]},
        "sampling": {"vla":"adjacent synchronized exposures in one continuously enabled workcell interval",
                     "trajectory":"measured initial joints paired with the acknowledged target of one step",
                     "world_model":"initial joints, acknowledged target and measured feedback of the same step"},
        "missing_by_step": missing, "unavailable": [name for name, rows in views.items() if not rows],
        "view_errors": view_errors,
    }


def link_position_revision(store, family, identity, revised, hypothesis, actor, revision):
    release = receipt(family, "development_episode", identity)
    if not release or release["verdict"] != "failure":
        raise ValueError("Choose a reviewed, released physical development failure.")
    parent = revised.get("measured_parent")
    if (not parent or revised["id"] == family["id"] or revised["scene_id"] == family["scene_id"]
            or revised["capture_digest"] == family["capture_digest"] or revised["capture_origin"] != "measured"
            or revised["capture"].get("robot_device_id") != release["device_id"]
            or any(revised[key] != family[key] for key in ("task_id", "target_id", "robot_id"))):
        raise ValueError("Select a newly measured target placement for the same task, robot and target.")
    record = {key: release[key] for key in (*BINDINGS, "trial_id", "episode_sha256")}
    record.update(revised_family_id=revised["id"], revised_scene_id=revised["scene_id"],
                  revised_capture_digest=revised["capture_digest"], revised_position_m=parent["proposed_anchor_xyz_m"],
                  hypothesis=text_value(hypothesis, 500, "placement hypothesis"), approved_by=actor,
                  change="remeasured_target_position")
    return store.bind(family["id"], "development_revision", record, revision)
