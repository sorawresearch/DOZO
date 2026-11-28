"""Frame-aligned images and native end-effector commands from LIBERO HDF5."""
import json
from pathlib import Path
import re

import numpy as np

from dozo.data.integrity import file_hash


def normalize(raw, stats):
    """Convert native [7] OSC commands to OpenVLA's bounded vocabulary inputs."""
    raw = np.asarray(raw, dtype=np.float64)
    if raw.shape != (7,) or not np.isfinite(raw).all() or abs(raw[-1]) != 1:
        raise ValueError("Invalid native LIBERO command")
    low, high = np.asarray(stats["q01"])[:6], np.asarray(stats["q99"])[:6]
    # A constant training axis uses its single observed value at decode time.
    width = high - low
    normalized = np.divide(2 * (raw[:6] - low), width, out=np.ones(6), where=width > 0) - 1
    # Official OpenVLA convention: gripper 1.0 is open; LIBERO sends -1 for open.
    return np.r_[np.clip(normalized, -1, 1), (1 - raw[-1]) / 2]


def native_action(normalized, stats):
    normalized = np.asarray(normalized, dtype=np.float64)
    low, high = np.asarray(stats["q01"])[:6], np.asarray(stats["q99"])[:6]
    cartesian = low + (normalized[:6] + 1) * (high - low) / 2
    return np.r_[cartesian, -1.0 if normalized[6] >= 0.5 else 1.0]


def encode_openvla_action(normalized, vocab_size, bins):
    """[7] continuous → [7] token IDs with upstream's right-open bin edges."""
    return vocab_size - np.digitize(np.clip(normalized, -1, 1), np.linspace(-1, 1, bins))


class OpenVLALiberoEpisodes:
    def __init__(self, config):
        import h5py
        self.root = Path(config["dataset_root"])
        self.instructions, self.files, self.manifest = {}, {}, []
        self.keys = {"train": [], "validation": []}
        train = config["train_episodes"]
        val = config["validation_episodes"]
        if not train or not val or len(set(train + val)) != len(train + val) or any(type(i) is not int or i < 0 for i in train + val):
            raise ValueError("Choose distinct whole episodes for training and validation")
        tasks = config["tasks"]
        if not tasks or len(set(tasks)) != len(tasks):
            raise ValueError("Select distinct LIBERO tasks")
        actions = []
        for task in tasks:
            if not re.fullmatch("[a-z0-9_]+", task):
                raise ValueError("Invalid LIBERO task name")
            path = self.root / (task + "_demo.hdf5")
            self.files[task] = path
            manifest = {"task": task, "file": path.name, "bytes": path.stat().st_size, "sha256": file_hash(path), "episodes": []}
            if config["dataset_sha256"].get(task) != manifest["sha256"]:
                raise ValueError("LIBERO file differs from the pinned demonstration dataset: " + task)
            with h5py.File(path, "r") as db:
                data = db["data"]
                instruction = json.loads(data.attrs["problem_info"])["language_instruction"]
                if instruction.strip().replace(" ", "_").lower() != task:
                    raise ValueError("HDF5 language instruction does not match the catalog task")
                self.instructions[task] = instruction
                for split in self.keys:
                    for episode in config[split + "_episodes"]:
                        group = data[f"demo_{episode}"]
                        images, native = group["obs/agentview_rgb"], group["actions"][()]
                        if (images.ndim != 4 or images.shape[-1] != 3 or images.dtype != np.uint8
                                or native.shape != (len(images), 7) or not np.isfinite(native).all()
                                or not np.isin(native[:, 6], [-1, 1]).all() or np.any(np.abs(native[:, :6]) > 1.00001)):
                            raise ValueError("Expected paired RGB [T,H,W,3] and finite native OSC [T,7]")
                        if split == "train":
                            actions.append(native)
                        n = config[split + "_frames_per_episode"]
                        if type(n) is not int or not 1 <= n <= len(images):
                            raise ValueError("Invalid frame sample count")
                        frames = np.linspace(0, len(images) - 1, n, dtype=int).tolist()
                        self.keys[split].extend((task, episode, i) for i in frames)
                        manifest["episodes"].append(dict(split=split, episode=episode, length=len(images), frames=frames))
            self.manifest.append(manifest)
        lo_q, hi_q = config["quantile_bounds"]
        if not 0 <= lo_q < hi_q <= 1:
            raise ValueError("Invalid normalization quantiles")
        low, high = np.quantile(np.concatenate(actions)[:, :6], [lo_q, hi_q], axis=0)
        self.stats = {"q01": [*low.tolist(), 0.], "q99": [*high.tolist(), 1.], "mask": [True]*6 + [False],
                      "quantile_bounds": [lo_q, hi_q], "gripper": "OpenVLA 1=open, native LIBERO -1=open"}

    def verify_sources(self):
        for source in self.manifest:
            if file_hash(self.files[source["task"]]) != source["sha256"]:
                raise ValueError("A demonstration source changed during the experiment")

    def samples(self, split):
        return list(self.keys[split])

    def read(self, key):
        import h5py
        from PIL import Image
        task, episode, frame = key
        with h5py.File(self.files[task], "r") as db:
            demo = db[f"data/demo_{episode}"]
            # Both official demonstrations and the live simulator provide raw camera
            # orientation. A single 180° rotation aligns these with OpenVLA's view.
            image = Image.fromarray(demo["obs/agentview_rgb"][frame][::-1, ::-1].copy())
            native = np.asarray(demo["actions"][frame], dtype=np.float64)
        return image, native, self.instructions[task]
