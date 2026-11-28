"""Frame-aligned demonstrations from one or more versioned DOZO simulation worlds."""
import hashlib
import json
from pathlib import Path
import re

import numpy as np

from dozo.scenes.action_schema import ACTION_SCHEMA
from dozo.scenes.tasks import recorded_task

from dozo.data.integrity import file_hash


class SceneDemonstrations:
    def __init__(self, config, directory):
        source = config["scene_input"]
        self.directory = Path(directory)
        self.manifest_path = self.directory / "demonstrations.json"
        self.expected_manifest = source["manifest_sha256"]
        if self.manifest_path.is_symlink() or file_hash(self.manifest_path) != self.expected_manifest:
            raise ValueError("Scene demonstration manifest differs from the pinned recording")
        manifest = json.loads(self.manifest_path.read_bytes())
        if (manifest["scene_id"] != source["scene_id"] or
                manifest["scene_revision"] != source["scene_revision"] or manifest["action_schema"] != ACTION_SCHEMA):
            raise ValueError("Recording refers to a different scene or action coordinate system")
        task = recorded_task(manifest)
        if source.get("task_id", task.id) != task.id:
            raise ValueError("Training task differs from the pinned demonstration task.")
        self.instructions = {"scene_motion": task.instruction}
        self.keys = {"train": [], "validation": []}
        self.frames, self.hashes, self.manifest = {}, {}, []
        training_actions, seen_bytes = [], set()
        native_sources = {row["run_id"]: row for row in source.get("sources", [])}
        if native_sources and manifest.get("sources") != source["sources"]:
            raise ValueError("The world source lineage differs from the pinned training configuration.")
        for episode in manifest["episodes"]:
            identity, split, filename = episode["id"], episode["split"], episode["file"]
            if (split not in self.keys or not re.fullmatch(r"[a-zA-Z0-9_-]+", identity) or
                    filename != f"episodes/{identity}.npz" or filename in self.hashes):
                raise ValueError("Invalid or duplicate scene episode")
            path = self.directory / filename
            checksum = episode["sha256"]
            if (path.is_symlink() or not path.resolve().is_relative_to(self.directory.resolve()) or
                    file_hash(path) != checksum or checksum in seen_bytes):
                raise ValueError("Scene episode is duplicated or its bytes have changed")
            seen_bytes.add(checksum)
            self.hashes[filename] = checksum
            with np.load(path, allow_pickle=False) as data:
                rgb, action = data["rgb"], data["action"]
            # The simulator renders the upright pre-command camera and measures the
            # subsequent world-frame TCP displacement. Keep the paired time index.
            if (rgb.ndim != 4 or rgb.dtype != np.uint8 or rgb.shape[-1] != 3 or min(rgb.shape[:3]) < 1 or
                    len(rgb) != episode["frames"] or action.shape != (len(rgb), 7) or
                    not np.isfinite(action).all() or not np.isin(action[:, 6], [-1, 1]).all()):
                raise ValueError("Expected upright uint8 RGB [T,H,W,3] and finite world-frame actions [T,7]")
            if "action_sha256" in episode:
                labels = np.ascontiguousarray(action, dtype="<f4")
                if action.dtype != np.dtype("<f4") or hashlib.sha256(labels.tobytes()).hexdigest() != episode["action_sha256"]:
                    raise ValueError("Training labels differ from the measured demonstration actions.")
            if split == "train":
                training_actions.append(action[:, :6])
            count = config[f"{split}_frames_per_episode"]
            if type(count) is not int or count < 1:
                raise ValueError("Select a positive number of scene frames per episode")
            selected = np.linspace(0, len(rgb) - 1, min(count, len(rgb)), dtype=int).tolist()
            for i in selected:
                key = ("scene_motion", identity, i)
                self.keys[split].append(key)
                self.frames[key] = (rgb[i].copy(), action[i].astype(np.float64))
            lineage = source
            if native_sources:
                lineage = native_sources.get(episode.get("source_run_id"))
                if not lineage or lineage["split"] != split:
                    raise ValueError("The episode belongs to another world or split.")
                lineage = {**lineage, "native_episode": episode["native_episode"], "native_split": episode["native_split"],
                           "split_scope": source["split_scope"]}
            self.manifest.append({**lineage, "episode": identity, "split": split, "file": filename, "sha256": checksum,
                                  "task": "scene_motion", "instruction": task.instruction, "task_id": task.id, "length": len(rgb),
                                  "frames": selected, "rgb_shape": list(rgb.shape), "action_shape": list(action.shape),
                                  "action_schema": ACTION_SCHEMA})
        if not all(self.keys.values()):
            raise ValueError("Scene recordings need separate training and validation episodes")
        lo, hi = config["quantile_bounds"]
        if not 0 <= lo < hi <= 1:
            raise ValueError("Invalid normalization quantiles")
        low, high = np.quantile(np.concatenate(training_actions), [lo, hi], axis=0)
        self.stats = {"q01": [*low.tolist(), 0.0], "q99": [*high.tolist(), 1.0],
                      "mask": [True] * 6 + [False], "quantile_bounds": [lo, hi],
                      "action_schema": ACTION_SCHEMA, "gripper": "Recorded -1=open, +1=closed"}

    def samples(self, split):
        return self.keys[split].copy()

    def read(self, key):
        from PIL import Image
        pixels, action = self.frames[key]
        return Image.fromarray(pixels), action, self.instructions[key[0]]

    def verify_sources(self):
        if file_hash(self.manifest_path) != self.expected_manifest or any(
                file_hash(self.directory / f) != h for f, h in self.hashes.items()):
            raise ValueError("Scene recording changed during the experiment")
