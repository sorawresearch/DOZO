"""Publish frozen native policy studies into a workspace with verified replay and weight files."""
import argparse
import hashlib
import json
import math
from pathlib import Path
import re
import sqlite3
import tempfile
import time

from dozo.robot_learning.policies.agentic_robotics.world_learning.world_learning_protocol import digest
from dozo.data.native import open_native
from dozo.scenes.world_skills import experience


def _catalog(root):
    folder = Path(root) / "var/dozo/world-studies"
    folder.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(folder / "registry.sqlite3", timeout=20)
    db.row_factory = sqlite3.Row
    db.execute("CREATE TABLE IF NOT EXISTS studies (workspace TEXT, id TEXT, title TEXT NOT NULL, "
               "created REAL NOT NULL, detail TEXT NOT NULL, PRIMARY KEY(workspace,id))")
    return db, folder


def _source(folder, name):
    if not isinstance(name, str) or not name:
        raise ValueError("Research evidence must name a local file.")
    path = Path(name)
    if path.is_absolute() or ".." in path.parts or not (folder / path).resolve().is_relative_to(folder):
        raise ValueError("Research evidence must stay inside the study folder.")
    return folder / path


def _verify_protocol(source, receipt):
    def read(name):
        with open_native(source / name) as artifact:
            return json.load(artifact)

    commitment = read("commitment.json")
    with open_native(source / "freeze.json") as stream:
        frozen_bytes = stream.read()
    freeze = json.loads(frozen_bytes)
    registered = commitment.pop("sha256", None)
    if (registered != receipt["commitment_sha256"] or digest(commitment) != registered
            or registered != freeze.get("commitment_sha256")
            or hashlib.sha256(frozen_bytes).hexdigest() != receipt["freeze_sha256"]
            or any(receipt[k] != freeze.get(k) for k in ("agent", "skill", "models"))
            or digest(read("reference-plan.json")) != commitment.get("reference_plan_sha256")
            or read("world-learning.json") != commitment["profile"]):
        raise ValueError("Study evidence differs from the registered plan or frozen models.")
    if commitment.get("prior_skill") and digest(read("prior-skill.json")) != commitment["prior_skill"]["source_sha256"]:
        raise ValueError("The reused procedure differs from the registered skill card.")
    if commitment.get("transfer_input_sha256") and digest(read("transfer-input.json")) != commitment["transfer_input_sha256"]:
        raise ValueError("The reconstructed scene or contact fit differs from admission.")
    completed = receipt.get("partitions_completed")
    if completed not in (["heldout"], ["heldout", "integrated"]):
        raise ValueError("A study requires its prospective held-out evaluation.")
    observed = [(t["partition"], t["model"], t["world"], t["repetition"]) for t in receipt["trials"]]
    expected = set()
    for partition in ["development", *completed]:
        layouts = commitment["splits"][partition]
        if partition != "development":
            record = read(partition + "-reserved.json")
            if record["freeze_sha256"] != receipt["freeze_sha256"] or record["layouts"] != layouts:
                raise ValueError("The evaluation reservation differs from the frozen study.")
            if partition == "integrated" and digest(read("sealed-cousins.json")) != record.get("external_digest"):
                raise ValueError("The reconstructed world plans differ from the evaluation reservation.")
        models = ("baseline", "improved") if partition == "development" else receipt["models"]
        repeats = 1 if partition == "development" else commitment["profile"]["repetitions"]
        expected.update((partition, model, layout["id"], rep) for layout in layouts
                        for model in models for rep in range(repeats))
    if len(observed) != len(expected) or set(observed) != expected:
        raise ValueError("The study must contain every precommitted trial exactly once.")
    return read("reference-plan.json"), commitment["profile"]


def _check_trace(file, trial, plan, profile):
    """Recompute the verdict from native per-step evidence before publishing any score."""
    import numpy as np
    from dozo.simulation.grasp_settings import passed_grasp

    hz, fps = (plan["settings"][key] for key in ("physics_hz","fps"))
    nominal = plan["grasp"]["motion"]["hold_seconds"]
    seconds = nominal + (profile["extended_hold_s"] if trial["partition"] == "integrated" else 0.0)
    count = round(seconds * hz) if trial["partition"] == "integrated" else math.ceil(seconds * hz)
    with np.load(file, allow_pickle=False) as trace:
        samples, initial = trace["native_hold_samples"], trace["initial_grasp_sample"]
        if (samples.ndim != 3 or samples.shape[1:] != (hz // fps, 3) or samples.size < count * 3
                or initial.shape != (3,) or initial[2] != 1 or not np.isfinite(initial).all()
                or not np.isfinite(samples).all() or not np.isin(samples[:,:,1],(0,1,2)).all()
                or not np.isin(samples[:,:,2],(0,1)).all()):
            raise ValueError("Native grasp measurements are missing or invalid.")
        tail = samples.reshape(-1,3)[-count:]
        minimum = float((tail[:,0].min() - initial[0]) * 1000)
        bilateral = float(np.mean(tail[:,1] == 2))
        support = int(np.sum(tail[:,2]))
    computed = dict(hold_steps=count, hold_seconds=count/hz, minimum_hold_lift_mm=minimum,
                    bilateral_hold_fraction=bilateral, table_contact_steps=support,
                    task_success=passed_grasp(plan["grasp"]["evaluation"],minimum,bilateral,support))
    metrics = trial["metrics"]
    if any(type(metrics.get(k)) is not type(v) or metrics[k] != v for k,v in computed.items()):
        raise ValueError("Reported grasp metrics differ from the native contact trace.")


def publish(root, workspace, folder, title, *, source_run=None, scene_id=None, transfer_scene_id=None):
    source = Path(folder).resolve(strict=True)
    if not workspace or not title.strip() or len(title) > 140:
        raise ValueError("Choose a workspace and a study title of up to 140 characters.")
    with open_native(source / "results.json") as f:
        raw = f.read()
    receipt = json.loads(raw)
    if receipt.get("schema") != "dozo.world-learning.study.v1" or not receipt.get("trials") or not receipt.get("models"):
        raise ValueError("Expected a completed DOZO world learning study with models and trials.")
    plan, profile = _verify_protocol(source, receipt)
    db, directory = _catalog(root)
    try:
        with tempfile.TemporaryDirectory(dir=directory) as temporary:
            staging = Path(temporary)
            assets = {}
            def copy_asset(name, extensions, expected=None):
                src = _source(source, name)
                if src.suffix not in extensions:
                    raise ValueError("Unsupported research evidence type: " + src.suffix)
                h = hashlib.sha256()
                target = staging / "copy"
                with open_native(src) as data, target.open("wb") as output:
                    for chunk in iter(lambda: data.read(1024 * 1024), b""):
                        h.update(chunk)
                        output.write(chunk)
                sha = h.hexdigest()
                if expected and sha != expected:
                    raise ValueError("Published file differs from the frozen study: " + name)
                key = sha + src.suffix
                target.replace(staging / key)
                assets[key] = {"name": src.name, "bytes": (staging / key).stat().st_size}
                return key
            manifest = copy_asset("results.json", {".json"}, hashlib.sha256(raw).hexdigest())
            models = {}
            for label, model in receipt["models"].items():
                if not re.fullmatch(r"[a-f0-9]{64}", model.get("sha256", "")):
                    raise ValueError("A frozen model needs a SHA-256 weight digest.")
                models[label] = copy_asset(model["file"], {".npz", ".safetensors"}, model["sha256"])
            trials = []
            for trial in receipt["trials"]:
                with open_native(_source(source, trial["folder"] + "/result.json")) as stream:
                    if json.load(stream) != trial:
                        raise ValueError("The scored trial differs from its native result.")
                metrics = trial["metrics"]
                if trial["model"] not in models or type(metrics.get("task_success")) is not bool:
                    raise ValueError("Every scored trial must name its model and native success verdict.")
                if trial.get("checkpoint_sha256") != receipt["models"][trial["model"]]["sha256"]:
                    raise ValueError("A trial references different weights from its frozen policy.")
                evidence = {"partition": trial["partition"], "model": trial["model"], "world": trial["world"],
                            "repetition": trial["repetition"], "metrics": metrics}
                for key, filename, digest in (("replay", trial["replay"], "replay_sha256"),
                        ("trace", trial["folder"] + "/trace.npz", "trace_sha256"),
                        ("native_scene", trial["folder"] + "/scene.xml", "native_scene_sha256")):
                    if not re.fullmatch(r"[a-f0-9]{64}", trial.get(digest, "")):
                        raise ValueError("A trial is missing a frozen artifact digest.")
                    evidence[key] = copy_asset(filename, {".mp4", ".npz", ".xml"}, trial[digest])
                _check_trace(staging / evidence["trace"], trial, plan, profile)
                trials.append(evidence)
            supporting = {}
            for name in ("transfer-input.json", "heldout-reserved.json", "commitment.json", "freeze.json", "corrections.json", "world-learning.json",
                         "reference-plan.json", "integrated-reserved.json", "sealed-cousins.json",
                         "prior-skill.json", "agent-review/decision.json", "agent-review/development.jpg",
                         "baseline-demonstrations.npz", "improved-demonstrations.npz", "random_control-demonstrations.npz"):
                if (source / name).is_file():
                    expected = None
                    for label, model in receipt["models"].items():
                        if name == label + "-demonstrations.npz":
                            expected = model["dataset_sha256"]
                    supporting[name] = copy_asset(name, {".json", ".jpg", ".npz"}, expected)
            card = experience(receipt)
            aggregate = {}
            for trial in trials:
                count = aggregate.setdefault(trial["partition"], {}).setdefault(trial["model"], {"passed": 0, "total": 0})
                count["total"] += 1
                count["passed"] += int(trial["metrics"]["task_success"])
            # Two imports with different source ACLs must remain independently addressable.
            payload = sorted(assets)
            if source_run or scene_id or transfer_scene_id:
                payload = [payload, source_run, scene_id, transfer_scene_id]
            fingerprint = hashlib.sha256(json.dumps(payload, separators=(",", ":")).encode()).hexdigest()
            identity = "study-" + fingerprint
            detail = {"id": identity, "source_run": source_run, "scene_id": scene_id, "transfer_scene_id":transfer_scene_id, "manifest": manifest, "assets": assets, "models": models, "trials": trials,
                      "scores": aggregate, "supporting":supporting,"card":card, "skill": receipt.get("skill"), "title": title}
            db.execute("BEGIN IMMEDIATE")
            dest = directory / identity
            if not dest.is_dir():
                staging.rename(dest)
            db.execute("INSERT OR IGNORE INTO studies VALUES (?,?,?,?,?)",
                       (workspace, identity, title, time.time(), json.dumps(detail, allow_nan=False)))
            db.commit()
            return identity
    finally:
        db.close()


def studies(root, workspace, identity=None):
    db, _ = _catalog(root)
    try:
        if identity is None:
            return [dict(row) for row in db.execute("SELECT id,title,created,json_extract(detail,'$.scene_id') AS scene_id,json_extract(detail,'$.transfer_scene_id') AS transfer_scene_id,json_extract(detail,'$.source_run') AS source_run FROM studies WHERE workspace=? ORDER BY created DESC",
                                                    (workspace,))]
        row = db.execute("SELECT detail FROM studies WHERE workspace=? AND id=?", (workspace, identity)).fetchone()
        if row is None:
            raise FileNotFoundError("Study unavailable in this workspace.")
        return json.loads(row["detail"])
    finally:
        db.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", required=True, type=Path)
    parser.add_argument("--workspace", required=True)
    parser.add_argument("--title", required=True)
    parser.add_argument("directory", type=Path)
    args = parser.parse_args()
    print(publish(args.root, args.workspace, args.directory, args.title))


if __name__ == "__main__":
    main()
