"""Frame-aligned RGB and measured actions from pinned simulation or workcell demonstrations."""
from collections import OrderedDict
import hashlib
import json
import math
import os
import shutil
from tempfile import TemporaryFile
from zipfile import ZipFile
from pathlib import Path
import re

import numpy as np

from dozo.scenes.action_schema import ACTION_SCHEMA
from dozo.scenes.tasks import recorded_task

from dozo.core.research_config import research_config
from dozo.data.integrity import IntegrityError, check_object, file_hash, verified_copy
from dozo.data.native import open_native


def _rgb_header(stream):
    version = np.lib.format.read_magic(stream)
    if version == (1, 0):
        return np.lib.format.read_array_header_1_0(stream)
    if version in ((2, 0), (3, 0)):
        return np.lib.format.read_array_header_2_0(stream)
    raise ValueError("Unsupported NumPy RGB array encoding.")


def _file_identity(path):
    stat = path.lstat()
    return stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns


def _read_frame(raw, shape, fortran, index, chunk_bytes):
    from PIL import Image
    length, height, width, channels = shape
    size = height * width * channels
    if not fortran:
        return Image.frombytes("RGB", (width, height), os.pread(raw.fileno(), size, index * size))

    # In Fortran order, the same frame occurs every T bytes in the flattened payload.
    # Gather it in bounded windows without mapping a potentially huge legacy episode.
    pixels = np.empty(size, dtype=np.uint8)
    per_window = max(1, chunk_bytes // length)
    for first in range(0, size, per_window):
        count = min(size - first, per_window)
        block = os.pread(raw.fileno(), (count - 1) * length + 1, first * length + index)
        pixels[first:first+count] = np.frombuffer(block, dtype=np.uint8)[::length]
    return Image.fromarray(pixels.reshape((height, width, channels), order="F"))


def _consume_bytes(stream, count, chunk_bytes, output=None):
    while count:
        data = stream.read(min(count, chunk_bytes))
        if not data:
            raise ValueError("Truncated RGB frame in the pinned recording.")
        if output is not None:
            output.write(data)
        count -= len(data)


def _write_selected(rgb, shape, fortran, frames, chunk, indexed):
    frame_bytes = math.prod(shape[1:])
    offsets = {}
    if fortran:
        with TemporaryFile() as raw:
            shutil.copyfileobj(rgb, raw, chunk)
            raw.flush()
            for frame in frames:
                offsets[frame] = indexed.tell()
                indexed.write(_read_frame(raw, shape, True, frame, chunk).tobytes())
    else:
        position = 0
        for frame in frames:
            start = frame * frame_bytes
            _consume_bytes(rgb, start - position, chunk)
            offsets[frame] = indexed.tell()
            _consume_bytes(rgb, frame_bytes, chunk, indexed)
            position = start + frame_bytes
        # A one-frame sample may end before EOF. Finish the member to check its ZIP CRC.
        _consume_bytes(rgb, shape[0] * frame_bytes - position, chunk)
    indexed.flush()
    return offsets


class SceneDemonstrations:
    def __init__(self, config, directory, *, shared=None, world_size=1):
        source = config["scene_input"]
        self.directory = Path(directory)
        self.manifest_path = self.directory / "demonstrations.json"
        self.expected_manifest = source["manifest_sha256"]
        with open_native(self.manifest_path) as stream:
            raw_manifest = stream.read()
        if hashlib.sha256(raw_manifest).hexdigest() != self.expected_manifest:
            raise ValueError("Scene demonstration manifest differs from the pinned recording")
        manifest = json.loads(raw_manifest)
        if (manifest["scene_id"] != source["scene_id"] or
                manifest["scene_revision"] != source["scene_revision"] or manifest["action_schema"] != ACTION_SCHEMA):
            raise ValueError("Recording refers to a different scene or action coordinate system")
        task = recorded_task(manifest)
        if source.get("task_id", task.id) != task.id:
            raise ValueError("Training task differs from the pinned demonstration task.")
        self.instructions = {"scene_motion": task.instruction}
        self.keys = {"train": [], "validation": []}
        self.actions, self.hashes, self.manifest = {}, {}, []
        self._cached = None
        self._selected = {}
        self._indices = OrderedDict()
        self._index_bytes = 0
        self._pid = os.getpid()
        self._budget = config.get("scene_frame_cache_bytes", 0)
        if type(self._budget) is not int or self._budget < 0:
            raise ValueError("scene_frame_cache_bytes must be a nonnegative integer.")
        self._shared = shared
        self._shared_identities = {}
        if shared is not None and (shared.manifest != self.expected_manifest or shared.size > self._budget):
            raise ValueError("Shared RGB selection belongs to a different recording or cache budget.")
        self._budget = (self._budget - (shared.size if shared else 0)) // world_size
        self._reader_settings = research_config().api
        training_actions, seen_bytes = [], set()
        native_sources = {row.get("source_key", row["run_id"]): row for row in source.get("sources", [])}
        if native_sources and manifest.get("sources") != source["sources"]:
            raise ValueError("The world source lineage differs from the pinned training configuration.")
        for episode in manifest["episodes"]:
            identity, split, filename = episode["id"], episode["split"], episode["file"]
            if (split not in self.keys or not re.fullmatch(r"[a-zA-Z0-9_-]+", identity) or
                    filename != f"episodes/{identity}.npz" or filename in self.hashes):
                raise ValueError("Invalid or duplicate scene episode")
            path = self.directory / filename
            checksum = episode["sha256"]
            if path.is_symlink() or not path.resolve().is_relative_to(self.directory.resolve()) or checksum in seen_bytes:
                raise ValueError("Invalid or duplicate scene recording bytes.")
            seen_bytes.add(checksum)
            self.hashes[filename] = checksum
            try:
                with verified_copy(path, checksum, self._reader_settings) as snapshot:
                    with ZipFile(snapshot) as archive:
                        with archive.open("rgb.npy") as rgb:
                            shape, _, dtype = _rgb_header(rgb)
                            if archive.getinfo("rgb.npy").file_size != rgb.tell() + math.prod(shape) * dtype.itemsize:
                                raise ValueError("RGB array size differs from the recorded shape.")
                        with archive.open("action.npy") as labels:
                            action = np.lib.format.read_array(labels, allow_pickle=False)
            except IntegrityError as exc:
                raise ValueError("Scene episode bytes differ from the pinned recording.") from exc
            if (len(shape) != 4 or dtype != np.uint8 or shape[-1] != 3 or min(shape[:3]) < 1 or
                    shape[0] != episode["frames"] or action.shape != (shape[0], 7) or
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
            selected = np.linspace(0, shape[0] - 1, min(count, shape[0]), dtype=int).tolist()
            self._selected[filename] = selected
            for i in selected:
                key = ("scene_motion", identity, i)
                self.keys[split].append(key)
                self.actions[key] = action[i].astype(np.float64)
            lineage = source
            if native_sources:
                lineage = native_sources.get(episode.get("source_run_id"))
                if not lineage or lineage["split"] != split:
                    raise ValueError("The episode belongs to another world or split.")
                lineage = {**lineage, "native_episode": episode["native_episode"], "native_split": episode["native_split"],
                           "split_scope": source["split_scope"]}
            self.manifest.append({**lineage, "episode": identity, "split": split, "file": filename, "sha256": checksum,
                                  "task": "scene_motion", "instruction": task.instruction, "task_id": task.id, "length": shape[0],
                                  "frames": selected, "rgb_shape": list(shape), "action_shape": list(action.shape),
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

    def write_shared_training_frames(self, output):
        entries = {}
        chunk = self._reader_settings.stream_chunk_bytes
        for episode in self.manifest:
            filename = episode["file"]
            shape, frames = episode["rgb_shape"], episode["frames"]
            frame_bytes = math.prod(shape[1:])
            if episode["split"] != "train" or output.tell() + len(frames) * frame_bytes > self._budget:
                continue
            path = self.directory / filename
            identity = _file_identity(path)
            with verified_copy(path, self.hashes[filename], self._reader_settings) as snapshot:
                with ZipFile(snapshot) as archive, archive.open("rgb.npy") as rgb:
                    shape, fortran, _ = _rgb_header(rgb)
                    offsets = _write_selected(rgb, shape, fortran, frames, chunk, output)
            checks = {i: (offset, hashlib.sha256(os.pread(output.fileno(), frame_bytes, offset)).digest())
                      for i, offset in offsets.items()}
            entries[filename] = {"identity": identity, "frames": checks, "size": (shape[2], shape[1])}
        return entries

    def _load_frames(self, filename, identity):
        # Anonymous scratch files belong to this worker; a crash or close releases them.
        chunk = self._reader_settings.stream_chunk_bytes
        if self._cached is not None:
            self._cached[1].close()
            self._cached = None
        with verified_copy(self.directory / filename, self.hashes[filename], self._reader_settings) as snapshot:
            with ZipFile(snapshot) as archive, archive.open("rgb.npy") as rgb:
                shape, fortran, _ = _rgb_header(rgb)
                frame_bytes = math.prod(shape[1:])
                frames = self._selected[filename]
                needed = len(frames) * frame_bytes
                if needed > self._budget:
                    raw = TemporaryFile()
                    try:
                        shutil.copyfileobj(rgb, raw, chunk)
                        raw.flush()
                    except BaseException:
                        raw.close()
                        raise
                    self._cached = identity, raw, shape, fortran
                    return
                while self._indices and (self._index_bytes + needed > self._budget or len(self._indices) >= 32):
                    self._drop_index(next(iter(self._indices)))
                indexed = TemporaryFile()
                try:
                    offsets = _write_selected(rgb, shape, fortran, frames, chunk, indexed)
                    self._indices[filename] = identity, indexed, shape, offsets, needed
                    self._index_bytes += needed
                except BaseException:
                    indexed.close()
                    raise

    def _drop_index(self, filename):
        _, stream, _, _, size = self._indices.pop(filename)
        stream.close()
        self._index_bytes -= size

    def read(self, key):
        from PIL import Image
        action = self.actions[key]
        filename = f"episodes/{key[1]}.npz"
        if self._pid != os.getpid():
            self.close()
            self._pid = os.getpid()
        identity = (filename, _file_identity(self.directory / filename))
        if self._shared is not None and filename in self._shared.episodes:
            entry = self._shared.episodes[filename]
            if self._shared_identities.get(filename, entry["identity"]) != identity[1]:
                try:
                    check_object(self.directory / filename, self.hashes[filename], self._reader_settings.stream_chunk_bytes)
                except IntegrityError as exc:
                    raise ValueError("Scene recording changed during the experiment.") from exc
                self._shared_identities[filename] = identity[1]
            image = self._shared.read(filename, key[2])
            return image, action.copy(), self.instructions[key[0]]
        if filename in self._indices and self._indices[filename][0] != identity:
            self._drop_index(filename)
        if filename not in self._indices and (self._cached is None or self._cached[0] != identity):
            try:
                self._load_frames(filename, identity)
            except IntegrityError as exc:
                raise ValueError("Scene recording changed during the experiment.") from exc
        if filename in self._indices:
            _, stream, shape, offsets, _ = self._indices[filename]
            self._indices.move_to_end(filename)
            data = os.pread(stream.fileno(), math.prod(shape[1:]), offsets[key[2]])
            image = Image.frombytes("RGB", (shape[2], shape[1]), data)
        else:
            _, raw, shape, fortran = self._cached
            image = _read_frame(raw, shape, fortran, key[2], self._reader_settings.stream_chunk_bytes)
        return image, action.copy(), self.instructions[key[0]]

    def close(self):
        if getattr(self, "_cached", None) is not None:
            self._cached[1].close()
            self._cached = None
        while getattr(self, "_indices", None):
            self._drop_index(next(iter(self._indices)))

    def __del__(self):
        self.close()

    def __getstate__(self):
        return {**self.__dict__, "_cached": None, "_indices": OrderedDict(), "_index_bytes": 0}

    def verify_sources(self):
        if file_hash(self.manifest_path) != self.expected_manifest or any(
                file_hash(self.directory / f) != h for f, h in self.hashes.items()):
            raise ValueError("Scene recording changed during the experiment")
