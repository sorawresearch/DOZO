"""Pin real-shaped authored observations, keep episode splits intact, and reject modified inputs."""
import json
from pathlib import Path
import tempfile
import unittest

import numpy as np

from dozo.data.integrity import IntegrityError
from dozo.training.vla_runs import pin_scene_recording, file_digest, catalog
from dozo.robot_learning.policies.vla.openvla.openvla_finetune import openvla_dataset
from dozo.scenes.action_schema import ACTION_SCHEMA
from dozo.scenes.tasks import SweepLeftReturn


def _shared_worker(config, job, shared, count):
    import fcntl
    import os
    reader = openvla_dataset(config, job, shared=shared, world_size=count)
    try:
        images = [reader.read(key)[0].tobytes() for key in reader.samples("train")]
        st = os.fstat(shared.stream.fileno())
        access = fcntl.fcntl(shared.stream.fileno(), fcntl.F_GETFL) & os.O_ACCMODE
        return images, (st.st_dev, st.st_ino, st.st_nlink, st.st_size), access, reader._index_bytes
    finally:
        reader.close()
        shared.close()


def _gloo_scene_optimizer(rank, world_size, rendezvous, config, job, shared):
    from datetime import timedelta
    import os
    import time
    import torch
    from torch import distributed as dist
    from dozo.robot_learning.policies.vla.openvla.openvla_finetune import optimize_adapter
    class Runner:
        def __init__(self):
            self.model = torch.nn.Linear(1, 1)
        def train_sample(self, image, instruction, target):
            feature = torch.tensor([image.getpixel((0, 0))[0] / 255.0])
            loss = (self.model(feature)[0] - target[0]).square()
            return loss, 0, [loss.item()]
    dist.init_process_group("gloo", init_method=rendezvous, rank=rank, world_size=world_size, timeout=timedelta(seconds=30))
    reader = openvla_dataset(config, job, shared=shared, world_size=world_size)
    try:
        optimize_adapter(config, job, reader, Runner(), rank, world_size, torch.device("cpu"), time.monotonic())
        st = os.fstat(shared.stream.fileno())
        (job / f"rank-{rank}.json").write_text(json.dumps([st.st_dev, st.st_ino, st.st_nlink, reader._index_bytes]))
    finally:
        reader.close()
        shared.close()
        dist.destroy_process_group()


def _exit_with_shared_frame(shared):
    import os
    os._exit(19 if shared.stream.readable() else 18)


def _read_in_worker(reader, keys):
    try:
        return [reader.read(key)[0].tobytes() for key in keys]
    finally:
        reader.close()


class SceneTrainingTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.run_id = "scene-run-" + "a" * 32
        self.scene_id = "scene-" + "b" * 64
        self.source = self.root / "var/dozo/scenes/runs" / self.run_id
        (self.source / "episodes").mkdir(parents=True)
        self.job = self.root / "training"
        self.inputs = self.job / "inputs"
        self.inputs.mkdir(parents=True)
        self.manifest = {"schema_version": 1, "scene_id": self.scene_id, "scene_revision": self.scene_id[6:],
                         "action_schema": ACTION_SCHEMA, "instruction": SweepLeftReturn.instruction, "episodes": []}
        for i, split in enumerate(("train", "validation")):
            rgb = np.zeros((4, 6, 8, 3), dtype=np.uint8)
            rgb[:, 0, 0] = (12, 34, 56)
            action = np.full((4, 7), .01 + i)
            action[:, 6] = -1
            name = f"episodes/episode_{i}.npz"
            np.savez_compressed(self.source/name, rgb=rgb, action=action)
            self.manifest["episodes"].append(dict(id=f"episode_{i}", split=split, frames=4, file=name,
                                                  sha256=file_digest(self.source / name)))
        self.publish()

    def publish(self):
        path = self.source / "demonstrations.json"
        path.write_text(json.dumps(self.manifest))
        (self.source / "job.json").write_text(json.dumps(dict(id=self.run_id, state="completed", mode="demonstrate",
            scene_id=self.scene_id, scene_revision=self.scene_id[6:], demonstrations_sha256=file_digest(path))))

    def test_staging_checks_run_volume_before_and_after_copy_and_handles_filesystem_quota(self):
        import errno
        from types import SimpleNamespace
        from unittest.mock import patch
        from dozo.core.research_config import ConfigChanged, research_config
        from dozo.training import gpu_devices, vla_runs

        cards = [dict(index=0, uuid="GPU-test", ready=True)]
        run_directory = self.root / "var/dozo/vla/runs"
        revision = catalog()[2]
        body = dict(kind="finetune", recipe="openvla-scene-lora", scene_run_id=self.run_id)
        with (patch.object(gpu_devices, "inventory", return_value=cards),
              patch.object(vla_runs, "readiness", return_value={"ready": True}),
              patch.object(gpu_devices, "reservation", side_effect=AssertionError("GPU reserved before capacity checks"))):
            for fault in ("full_before", "full_after", "quota_during_copy", "quota_after_copy"):
                with self.subTest(fault=fault):
                    copies = []
                    original_copy = vla_runs.shutil.copyfile
                    original_write = vla_runs.write
                    def write(path, value):
                        if fault == "quota_after_copy" and path.name == "config.json" and path.parent.parent == run_directory:
                            raise OSError(errno.EDQUOT, "Project quota exceeded")
                        return original_write(path, value)
                    def copy(source, dest):
                        self.assertTrue(dest.is_relative_to(run_directory))
                        copies.append(dest)
                        if fault == "quota_during_copy":
                            raise OSError(errno.EDQUOT, "Project quota exceeded")
                        return original_copy(source, dest)
                    def space(directory):
                        free = 0 if (fault == "full_before" or
                                     fault == "full_after" and directory == run_directory and copies) else 1 << 30
                        return SimpleNamespace(f_bavail=free, f_frsize=1, f_files=1024, f_favail=64)
                    with (patch.object(vla_runs.os, "statvfs", side_effect=space),
                          patch.object(vla_runs.shutil, "copyfile", side_effect=copy),
                          patch.object(vla_runs, "write", side_effect=write),
                          self.assertRaisesRegex(ConfigChanged, "storage")):
                        vla_runs.launch(self.root, body, revision, research_config(), lambda: {"ready": True})
                    self.assertEqual(len(copies), {"full_before": 0, "full_after": 3, "quota_during_copy": 1, "quota_after_copy": 3}[fault])
                    self.assertEqual(list(run_directory.iterdir()), [])
                    for episode in self.manifest["episodes"]:
                        self.assertEqual(file_digest(self.source / episode["file"]), episode["sha256"])

    def test_scene_snapshot_and_action_alignment(self):
        cfg = {**catalog()[1]["openvla-scene-lora"],
               "scene_input": pin_scene_recording(self.root, self.run_id, self.inputs)}
        (self.source / "episodes/episode_0.npz").unlink()
        ds = openvla_dataset(cfg, self.job)
        image, target, _ = ds.read(ds.samples("validation")[0])
        self.assertEqual(image.getpixel((0, 0)), (12, 34, 56))
        self.assertEqual(target.tolist(), [1.01] * 6 + [-1.0])
        self.assertEqual(ds.stats["q99"][:6], [.01] * 6)
        self.assertTrue(set(ds.samples("train")).isdisjoint(ds.samples("validation")))
        ds.verify_sources()
        (self.inputs / "episodes/episode_1.npz").write_bytes(b"changed")
        with self.assertRaisesRegex(ValueError, "changed"):
            ds.verify_sources()

    def test_lazy_reader_matches_all_original_frames_labels_quantiles_and_rechecks_changed_cache(self):
        train = None
        for index, episode in enumerate(self.manifest["episodes"]):
            path = self.source / episode["file"]
            shape = (episode["frames"], 64, 100, 3)
            # Incompressible pixels span several ZIP read windows before action.npy.
            pixels = np.random.default_rng(index).integers(0, 256, size=shape, dtype=np.uint8)
            if index:
                pixels = np.asfortranarray(pixels)
            labels = np.arange(shape[0] * 7, dtype="<f4").reshape(shape[0], 7) + index
            labels[:, 6] = [-1, 1, -1, 1]
            if not index:
                train = labels[:, :6]
            np.savez_compressed(path, rgb=pixels, action=labels)
            episode["sha256"] = file_digest(path)
        self.publish()
        cfg = {**catalog()[1]["openvla-scene-lora"], "scene_input": pin_scene_recording(self.root, self.run_id, self.inputs)}
        ds = openvla_dataset(cfg, self.job)
        self.assertIsNone(ds._cached)
        for split in ("train", "validation"):
            keys = ds.samples(split)
            for key in reversed(keys):
                with np.load(self.inputs / "episodes" / (key[1]+".npz")) as reference:
                    image, actions, _ = ds.read(key)
                    np.testing.assert_array_equal(np.asarray(image), reference["rgb"][key[2]])
                    np.testing.assert_array_equal(actions, reference["action"][key[2]])
            self.assertEqual([key[2] for key in keys], ds.manifest[0 if split=="train" else 1]["frames"])
        q01, q99 = np.quantile(train, cfg["quantile_bounds"], axis=0)
        np.testing.assert_array_equal(ds.stats["q01"][:6], q01)
        np.testing.assert_array_equal(ds.stats["q99"][:6], q99)
        cached = ds.samples("validation")[0]
        (self.inputs / "episodes" / (cached[1]+".npz")).write_bytes(b"changed")
        with self.assertRaisesRegex(ValueError, "changed"):
            ds.read(cached)

    def test_selected_frame_disk_budget_and_spawned_reader(self):
        from concurrent.futures import ProcessPoolExecutor
        import multiprocessing
        from unittest.mock import patch
        from dozo.robot_learning.datasets import scene_demonstrations as module
        cfg = {**catalog()[1]["openvla-scene-lora"], "scene_input": pin_scene_recording(self.root, self.run_id, self.inputs)}
        per_episode = 4 * 6 * 8 * 3
        # Three selected validation frames and four training frames fit simultaneously.
        cfg["scene_frame_cache_bytes"] = 2 * per_episode
        ds = openvla_dataset(cfg, self.job)
        self.addCleanup(ds.close)
        keys = [ds.samples(part)[0] for part in ("train", "validation", "train", "validation")]
        with patch.object(module, "verified_copy", wraps=module.verified_copy) as checked:
            expected = [ds.read(k)[0].tobytes() for k in keys]
            self.assertEqual(checked.call_count, 2)
        with ProcessPoolExecutor(2, mp_context=multiprocessing.get_context("spawn")) as workers:
            futures = [workers.submit(_read_in_worker, ds, keys) for _ in range(2)]
            self.assertEqual([f.result() for f in futures], [expected, expected])
        files = [value[1] for value in ds._indices.values()]
        ds.close()
        self.assertTrue(all(f.closed for f in files))
        for limit, visits in [(per_episode, 4), (0, 4)]:
            cfg["scene_frame_cache_bytes"] = limit
            reader = openvla_dataset(cfg, self.job)
            with patch.object(module, "verified_copy", wraps=module.verified_copy) as checked:
                self.assertEqual(_read_in_worker(reader, keys), expected)
                self.assertEqual(checked.call_count, visits)
                self.assertLessEqual(reader._index_bytes, limit)

    def test_ddp_supervisor_builds_once_shares_descriptors_and_releases_on_rank_failure(self):
        from concurrent.futures import ProcessPoolExecutor
        import multiprocessing
        import os
        from unittest.mock import patch
        try:
            import torch
        except ImportError:
            self.skipTest("PyTorch spawn is optional")
        from dozo.robot_learning.datasets.scene_demonstrations import SceneDemonstrations
        from dozo.robot_learning.policies.vla.openvla import openvla_finetune as training

        cfg = {**catalog()[1]["openvla-scene-lora"], "scene_input": pin_scene_recording(self.root, self.run_id, self.inputs)}
        ordinary = openvla_dataset(cfg, self.job)
        expected = _read_in_worker(ordinary, ordinary.samples("train"))
        owners = []
        def spawn(callback, *, args, nprocs, join):
            self.assertIs(callback, training.distributed_rank)
            self.assertEqual(args[:1], (2,))
            world_size, _, config, output, shared = args
            owners.append(shared)
            with ProcessPoolExecutor(nprocs, mp_context=multiprocessing.get_context("spawn")) as pool:
                futures = [pool.submit(_shared_worker, config, output, shared, world_size) for _ in range(nprocs)]
                left, right = [f.result() for f in futures]
            self.assertEqual(left, right)
            pixels, identity, access, private = left
            self.assertEqual(pixels, expected)
            self.assertEqual(identity[2:], (0, shared.size))
            self.assertEqual((access, private), (os.O_RDONLY, 0))
            raise RuntimeError("rank failure after reading")
        with (patch.dict(os.environ, DOZO_TRAINING_WORLD_SIZE="2"),
              patch.object(torch.cuda, "device_count", return_value=2),
              patch.object(torch.distributed, "is_nccl_available", return_value=True),
              patch.object(torch.multiprocessing, "spawn", side_effect=spawn),
              patch.object(SceneDemonstrations, "write_shared_training_frames", autospec=True,
                           side_effect=SceneDemonstrations.write_shared_training_frames) as builds,
              self.assertRaisesRegex(RuntimeError, "rank failure")):
            training.finetune_openvla(cfg, self.job)
        self.assertEqual(builds.call_count, 1)
        self.assertTrue(owners[0].stream.closed)
        self.assertEqual(list(self.job.iterdir()), [self.inputs])

    def test_finetune_entry_spawns_real_gloo_optimizers_with_the_same_selection(self):
        import os
        from unittest.mock import patch
        try:
            import torch
        except ImportError:
            self.skipTest("Optional PyTorch Gloo runtime")
        if not torch.distributed.is_gloo_available():
            self.skipTest("Optional PyTorch Gloo runtime")
        from dozo.robot_learning.policies.vla.openvla import openvla_finetune as training
        cfg = {**catalog()[1]["openvla-scene-lora"], "steps": 1,
               "scene_input": pin_scene_recording(self.root, self.run_id, self.inputs)}
        with (patch.dict(os.environ, DOZO_TRAINING_WORLD_SIZE="2"), patch.object(torch.cuda, "device_count", return_value=2),
              patch.object(torch.distributed, "is_nccl_available", return_value=True),
              patch.object(training, "distributed_rank", _gloo_scene_optimizer)):
            training.finetune_openvla(cfg, self.job)
        ranks = [json.loads((self.job / f"rank-{rank}.json").read_text()) for rank in range(2)]
        self.assertEqual(ranks[0], ranks[1])
        self.assertEqual(ranks[0][2:], [0, 0])
        metrics = json.loads((self.job / "metrics.jsonl").read_text())
        self.assertTrue(np.isfinite(metrics["train_loss"]))
        self.assertEqual(metrics["step"], 1)
        self.assertEqual([p for p in self.job.iterdir() if p.is_dir()], [self.inputs])

    def test_shared_frames_budget_corruption_and_quota_fallback(self):
        import errno
        from unittest.mock import patch
        from dozo.robot_learning.datasets import shared_scene_frames as sharing
        cfg = {**catalog()[1]["openvla-scene-lora"], "scene_input": pin_scene_recording(self.root, self.run_id, self.inputs)}
        with sharing.prepare_shared_scene_frames(cfg, self.job, self.job, 2) as shared:
            reader = openvla_dataset(cfg, self.job, shared=shared, world_size=2)
            key = reader.samples("train")[0]
            entry = shared.episodes["episodes/" + key[1] + ".npz"]
            offset, checksum = entry["frames"][key[2]]
            entry["frames"][key[2]] = (offset, bytes(32))
            with self.assertRaisesRegex(ValueError, "Shared RGB frame"):
                reader.read(key)
            entry["frames"][key[2]] = (offset, checksum)
            source = self.inputs / "episodes" / (key[1] + ".npz")
            original = source.read_bytes()
            source.write_bytes(b"modified recording")
            with self.assertRaisesRegex(ValueError, "changed"):
                reader.read(key)
            source.write_bytes(original)
            self.assertEqual(reader.read(key)[0].getpixel((0,0)), (12,34,56))
            reader.close()
        def fill_then_fail(reader, stream):
            stream.write(b"x" * 4096)
            raise OSError(errno.ENOSPC, "quota during first episode")
        from dozo.robot_learning.datasets.scene_demonstrations import SceneDemonstrations
        with (patch.object(SceneDemonstrations, "write_shared_training_frames", fill_then_fail),
              sharing.prepare_shared_scene_frames(cfg, self.job, self.job, 2) as abandoned):
            self.assertIsNone(abandoned)
        import multiprocessing
        with sharing.prepare_shared_scene_frames(cfg, self.job, self.job, 2) as owner:
            proc = multiprocessing.get_context("spawn").Process(target=_exit_with_shared_frame, args=(owner,))
            proc.start()
            proc.join(20)
            self.assertEqual(proc.exitcode, 19)
            self.assertTrue(owner.stream.readable())
        self.assertTrue(owner.stream.closed)
        for quota, budget in ((False, 1), (True, 4096)):
            cfg["scene_frame_cache_bytes"] = budget
            factory = sharing.NamedTemporaryFile
            with (patch.object(sharing, "NamedTemporaryFile", side_effect=OSError(errno.ENOSPC, "full") if quota else factory),
                  sharing.prepare_shared_scene_frames(cfg, self.job, self.job, 2) as empty):
                self.assertIsNone(empty)
                reader = openvla_dataset(cfg, self.job, shared=empty, world_size=2)
                self.assertEqual(reader._budget, budget//2)
                self.assertEqual(reader.read(reader.samples("train")[0])[0].getpixel((0,0)), (12,34,56))
                reader.close()
        self.assertEqual(list(self.job.iterdir()), [self.inputs])

    def test_shared_budget_can_fit_one_of_two_training_episodes(self):
        from dozo.robot_learning.datasets.shared_scene_frames import prepare_shared_scene_frames
        extra = dict(self.manifest["episodes"][0], id="extra", file="episodes/extra.npz")
        path = self.source / extra["file"]
        np.savez_compressed(path, rgb=np.full((4, 6, 8, 3), 91, dtype=np.uint8), action=np.ones((4,7)))
        extra["sha256"] = file_digest(path)
        self.manifest["episodes"].append(extra)
        self.publish()
        cfg = {**catalog()[1]["openvla-scene-lora"], "scene_frame_cache_bytes": 4*6*8*3,
               "scene_input": pin_scene_recording(self.root, self.run_id, self.inputs)}
        with prepare_shared_scene_frames(cfg, self.job, self.job, 4) as shared:
            self.assertEqual(set(shared.episodes), {"episodes/episode_0.npz"})
            reader = openvla_dataset(cfg, self.job, shared=shared, world_size=4)
            self.assertEqual(reader._budget, 0)
            self.assertEqual(reader.read(reader.samples("train")[-1])[0].getpixel((0, 0)), (91,91,91))
            self.assertEqual(reader.read(reader.samples("train")[0])[0].getpixel((0, 0)), (12,34,56))
            reader.close()

    def test_one_selected_frame_checks_the_complete_zip_member(self):
        import struct
        from zipfile import BadZipFile, ZipFile
        episode = self.manifest["episodes"][0]
        path = self.source / episode["file"]
        pixels = np.zeros((4, 128, 128, 3), dtype=np.uint8)
        actions = np.ones((4, 7), dtype=np.float32)
        np.savez(path, rgb=pixels, action=actions)
        with ZipFile(path) as archive:
            member = archive.getinfo("rgb.npy")
        with path.open("r+b") as stream:
            stream.seek(member.header_offset + 26)
            name, extra = struct.unpack("<HH", stream.read(4))
            stream.seek(member.header_offset + 30 + name + extra + member.file_size - 1)
            stream.write(b"\xfe")
        episode["sha256"] = file_digest(path)
        self.publish()
        cfg = {**catalog()[1]["openvla-scene-lora"], "train_frames_per_episode": 1,
               "scene_input": pin_scene_recording(self.root, self.run_id, self.inputs)}
        reader = openvla_dataset(cfg, self.job)
        with self.assertRaises(BadZipFile):
            reader.read(reader.samples("train")[0])
        self.assertFalse(reader._indices)

    def test_training_rejects_labels_that_disagree_with_the_trace_digest(self):
        self.manifest["episodes"][0]["action_sha256"] = "0" * 64
        self.publish()
        cfg = {**catalog()[1]["openvla-scene-lora"],
               "scene_input": pin_scene_recording(self.root, self.run_id, self.inputs)}
        with self.assertRaisesRegex(ValueError, "measured demonstration actions"):
            openvla_dataset(cfg, self.job)

    def test_changed_episode_not_accepted(self):
        (self.source / "episodes/episode_1.npz").write_bytes(b"modified")
        with self.assertRaises(IntegrityError):
            pin_scene_recording(self.root, self.run_id, self.inputs)

    def test_refuse_non_episode_path_and_incomplete_recording(self):
        self.manifest["episodes"][0]["file"] = "../other.npz"
        self.publish()
        with self.assertRaises(IntegrityError):
            pin_scene_recording(self.root, self.run_id, self.inputs)
        (self.source / "job.json").write_text('{"state":"running"}')
        with self.assertRaises(ValueError):
            pin_scene_recording(self.root, self.run_id, self.inputs)
