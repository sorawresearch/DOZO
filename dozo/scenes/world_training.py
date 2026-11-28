"""Pin native demonstrations from explicitly selected train and validation worlds."""
from pathlib import Path
from tempfile import TemporaryDirectory

from dozo.data.integrity import IntegrityError, digest_json
from dozo.scenes.sealed_evaluation import geometry as layout_digest
from dozo.scenes.worlds import WorldStore, selected_scene
from dozo.training import vla_runs


def pin_recordings(root, workspace, rows, target):
    store = WorldStore(root, workspace)
    if not isinstance(rows, list) or not 2 <= len(rows) <= store.profile["limits"]["max_worlds"]:
        raise ValueError("Select at least two different worlds within the configured world limit.")
    sources, episodes, seen, geometry, capture_groups = [], [], set(), {}, {}
    manifests = []
    (target / "episodes").mkdir()
    for row in rows:
        if not isinstance(row, dict) or set(row) != {"family_id", "world_id", "run_id", "split"} or row["split"] not in ("train", "validation"):
            raise ValueError("A world training source requires a family, world, recording and split.")
        family = store.get(row["family_id"])
        expected = selected_scene(family, row["world_id"])
        with TemporaryDirectory(dir=target) as tmp:
            source_dir = Path(tmp)
            source = vla_runs.pin_scene_recording(root, row["run_id"], source_dir)
            if (source["scene_id"] != expected or source["task_id"] != family["task_id"]
                    or any(s["scene_id"] == expected or s["run_id"] == row["run_id"] for s in sources)):
                raise ValueError("Each recording must belong to a different chosen world with the same task.")
            folder = root / "var/dozo/scenes/runs" / row["run_id"]
            plan = vla_runs.read(folder / "plan.json")
            job = vla_runs.read(folder / "job.json")
            if (digest_json(plan) != job["plan_digest"] or plan.get("world_binding") != {
                    "family_id": family["id"], "world_id": row["world_id"]}):
                raise IntegrityError("Re-record this demonstration from the selected transfer world.")
            # Renamed copies of identical layouts must not cross splits.
            layout = layout_digest(plan["scene"])
            if geometry.setdefault(layout, row["split"]) != row["split"]:
                raise ValueError("A physical layout occurs in both training and validation.")
            capture_groups.setdefault(family["capture"]["rgb"]["sha256"], set()).add(row["split"])
            manifest = vla_runs.read(source_dir / "demonstrations.json")
            manifests.append(manifest)
            sources.append({**row, **source})
            for episode in manifest["episodes"]:
                if episode["sha256"] in seen:
                    raise ValueError("A demonstration appears more than once in this selection.")
                seen.add(episode["sha256"])
                identity = f"world{len(sources)}_{episode['id']}"
                filename = f"episodes/{identity}.npz"
                (source_dir / episode["file"]).rename(target / filename)
                episodes.append({**episode, "id": identity, "file": filename, "split": row["split"],
                                 "native_episode": episode["id"], "native_split": episode["split"],
                                 "source_run_id": source["run_id"]})
    if {s["split"] for s in sources} != {"train", "validation"} or len({s["task_id"] for s in sources}) != 1:
        raise ValueError("Use one task and separate entire training and validation worlds.")
    anchor = next(s for s in sources if s["split"] == "train")
    manifest = {"schema_version": 2, "task_id": anchor["task_id"],
                "instruction": manifests[0]["instruction"], "action_schema": manifests[0]["action_schema"]}
    grouping = "within_capture" if any(len(v) > 1 for v in capture_groups.values()) else "disjoint_capture_images"
    manifest.update(scene_id=anchor["scene_id"], scene_revision=anchor["scene_revision"],
                    episodes=episodes, sources=sources, split_scope=grouping)
    path = target / "demonstrations.json"
    vla_runs.write(path, manifest)
    return {**{k: anchor[k] for k in ("run_id","scene_id","scene_revision","task_id")},
            "sources": sources, "split_scope": grouping, "manifest_sha256": vla_runs.file_digest(path)}
