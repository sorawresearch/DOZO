"""Pin reviewed human demonstrations into the existing OpenVLA RGB-action format."""
from datetime import datetime, timezone
import hashlib
from io import BytesIO

from dozo.core.records import write_json
from dozo.data.integrity import file_hash
from .action_schema import ACTION_SCHEMA
from .tasks import TASKS
from .world_trials import development_export, frame, learning_views, package_for
from .worlds import WorldStore


def _capture_days(samples):
    times = {sample[key] for sample in samples for key in ("exposure_unix_s", "next_exposure_unix_s")}
    try:
        return sorted({datetime.fromtimestamp(stamp, timezone.utc).date().isoformat() for stamp in times})
    except (OverflowError, OSError, ValueError) as exc:
        raise ValueError("Physical exposure is outside the supported UTC date range.") from exc


def _write_recording(store, family, identity, shape, samples, path):
    import numpy as np
    from PIL import Image

    pixels = np.empty((len(samples), *shape), dtype=np.uint8)
    for index, sample in enumerate(samples):
        raw = frame(store, family, identity, sample["rgb_sha256"])
        with Image.open(BytesIO(raw)) as image:
            if image.mode != "RGB" or image.size != tuple(shape[:2][::-1]):
                raise ValueError("Physical RGB differs from the handover camera.")
            pixels[index] = np.asarray(image)
    actions = np.array([sample["measured_action"] for sample in samples], dtype="<f4")
    np.savez_compressed(path, rgb=pixels, action=actions)
    return file_hash(path), hashlib.sha256(actions.tobytes()).hexdigest()


def pin_recordings(root, workspace, selection, target):
    store = WorldStore(root, workspace)
    if not isinstance(selection, list) or not 2 <= len(selection) <= store.profile["limits"]["max_worlds"]:
        raise ValueError("Select a bounded set of training and validation physical demonstrations.")

    (target / "episodes").mkdir()
    episodes, sources = [], []
    groups, contents, identities = {}, set(), set()
    for row in selection:
        if (not isinstance(row, dict) or set(row) != {"family_id", "trial_id", "episode_sha256", "split"}
                or row["split"] not in ("train", "validation")):
            raise ValueError("Select a released episode digest and its split.")
        family = store.get(row["family_id"])
        identity, split = row["trial_id"], row["split"]
        export = development_export(family, identity)
        release, plan, trial = export["release"], export["plan"], export["trial"]
        if (release["episode_sha256"] != row["episode_sha256"] or release["capture_source"] != "human_demonstration"
                or release["verdict"] != "success" or plan["purpose"] != "development"
                or trial["outcome"] != "completed" or trial["action_schema"] != ACTION_SCHEMA):
            raise ValueError("Imitation requires a successful, reviewed, released human development demonstration.")
        if identity in identities:
            raise ValueError("Duplicate physical trial.")
        identities.add(identity)
        samples = learning_views(family, identity)["views"]["vla"]
        if not samples or [sample["step"] for sample in samples] != list(range(trial["requested_steps"])):
            raise ValueError("The entire demonstration needs synchronized RGB and measured TCP motion, including its terminal exposure.")

        days = _capture_days(samples)
        group_keys = [("batch", release["device_id"], plan["batch"])]
        group_keys.extend(("day", release["device_id"], day) for day in days)
        for group in group_keys:
            if groups.setdefault(group, split) != split:
                raise ValueError("A workcell batch or recorded UTC day cannot cross physical demonstration splits.")

        package = package_for(family, release["package_sha256"])
        filename = f"episodes/{identity}.npz"
        digest, action_digest = _write_recording(store, family, identity, package["camera_shape"], samples, target / filename)
        if digest in contents:
            raise ValueError("Duplicate physical demonstration pixels and actions.")
        contents.add(digest)
        scene = family["scene_id"]
        sources.append({
            **row, "source_key": identity, "run_id": release["run_id"], "world_id": release["world_id"],
            "scene_id": scene, "scene_revision": scene.removeprefix("scene-"), "task_id": family["task_id"],
            "capture_source": release["capture_source"], "device_id": release["device_id"], "batch": plan["batch"],
            "workcell_utc_days": days, "calibration_id": trial["calibration_id"], "package_sha256": release["package_sha256"],
            "exposure_intervals_s": [sample["next_exposure_unix_s"] - sample["exposure_unix_s"] for sample in samples],
        })
        episodes.append({
            "id": identity, "split": split, "file": filename, "sha256": digest, "frames": len(samples),
            "action_sha256": action_digest, "native_episode": identity, "native_split": split, "source_run_id": identity,
        })
    if {source["split"] for source in sources} != {"train", "validation"} or len({s["task_id"] for s in sources}) != 1:
        raise ValueError("Use separate train and validation groups for one physical task.")

    anchor = next(source for source in sources if source["split"] == "train")
    binding = {key: anchor[key] for key in ("scene_id", "scene_revision", "task_id")}
    scope = "disjoint_workcell_days_and_batches"
    manifest = {
        **binding, "schema_version": 2, "instruction": TASKS[anchor["task_id"]].instruction, "action_schema": ACTION_SCHEMA,
        "sources": sources, "episodes": episodes, "split_scope": scope,
    }
    path = target / "demonstrations.json"
    write_json(path, manifest)
    return {**binding, "run_id": anchor["run_id"], "sources": sources, "split_scope": scope, "manifest_sha256": file_hash(path)}
