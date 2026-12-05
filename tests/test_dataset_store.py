"""Datasets survive source removal, retries and concurrent writers."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import hashlib
import json
from pathlib import Path
import shutil
import sqlite3
import tempfile
import time
import unittest
from unittest.mock import patch

from dozo.data import DatasetStore
from dozo.data.integrity import IntegrityError, file_hash, verified_copy


def _create_frozen(root, rows):
    return DatasetStore(root).create("Race", rows, workspace="lab")["id"]


class VerifiedCopyTests(unittest.TestCase):
    def test_verified_snapshot_opens_as_a_zip_archive(self):
        import zipfile
        from types import SimpleNamespace
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "episode.npz"
            with zipfile.ZipFile(path, "w") as archive:
                archive.writestr("rgb.npy", b"frames")
            settings = SimpleNamespace(spool_memory_bytes=1 << 20, stream_chunk_bytes=4)
            with verified_copy(path, file_hash(path), settings) as snapshot, zipfile.ZipFile(snapshot) as archive:
                self.assertEqual(archive.open("rgb.npy").read(), b"frames")


class DatasetStoreTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.store = DatasetStore(self.root)

    def source(self, token, simulator="isaac", offset=0):
        folder = self.root / "archive" / token
        folder.mkdir(parents=True)
        times = [0.1, 0.2, 0.3]
        t_key, lift_key = ("sim_time", "lift_mm") if simulator == "isaac" else ("t", "height_mm")
        rows = [{t_key: t, lift_key: i * 20 + offset, "pads": i, "table": i == 0} for i, t in enumerate(times)]
        (folder / "trajectory.jsonl").write_text("".join(json.dumps(r) + "\n" for r in rows))
        (folder / "result.json").write_text('{"model":"actual","status":"grasp_failed"}')
        return dict(id=token, simulator=simulator, task="yellow_cube_grasp", model="requested",
                    state="finished", method="Grasp"), folder

    def test_library_and_episode_index_do_not_read_pinned_recordings(self):
        from dozo.data import store as storage
        pinned = self.store.create("Indexed", [self.source("A"), self.source("B", offset=4)])
        with (patch.object(self.store, "_manifest", side_effect=AssertionError("read full dataset manifest")),
              patch.object(storage, "verified_copy", side_effect=AssertionError("opened a native object"))):
            self.assertEqual(self.store.list()[0]["sample_count"], 4)
        with patch.object(storage, "_episode_facts", side_effect=AssertionError("opened an unrelated native object")):
            _, rows = self.store.episodes(pinned["id"], summaries_only=True)
            self.assertTrue(all(r["facts_loaded"] for r in rows))
            self.assertAlmostEqual(rows[0]["duration_s"], 0.2)
        # An older catalog has no projection. Only its requested episode is materialized.
        with closing(self.store._connect()) as db, db:
            db.execute("DROP TABLE episode_facts")
        with patch.object(storage, "_episode_facts", wraps=storage._episode_facts) as opened:
            _, rows = self.store.episodes(pinned["id"], summaries_only=True)
            self.assertTrue(all(not r["facts_loaded"] for r in rows))
            opened.assert_not_called()
            _, selected = self.store.episodes(pinned["id"], run_id="A")
            self.assertEqual([r["run_id"] for r in selected], ["A"])
            self.assertAlmostEqual(selected[0]["start_s"], 0.1)
            self.assertEqual(opened.call_count, 1)
            _, rows = DatasetStore(self.root).episodes(pinned["id"], summaries_only=True)
            self.assertEqual([r["facts_loaded"] for r in rows], [True, False])
            self.assertEqual(opened.call_count, 1)

    def test_reuse_numeric_projection_rechecks_native_result_and_workspace(self):
        from dozo.data import trajectory
        source, folder = self.source("A")
        with patch.object(trajectory, "capture", wraps=trajectory.capture) as project:
            first = self.store.create("Study", [(source, folder)], workspace="lab")
            self.store.save_annotation(first["id"], "A", {"outcome": "success"}, "labeled", None)
            self.assertEqual(first["id"], DatasetStore(self.root).create("Study", [(source, folder)], workspace="lab")["id"])
            self.assertEqual(project.call_count, 1)
            # Current result and run metadata are captured even when the projection is identical.
            result = folder / "result.json"
            result.write_text('{"status":"succeeded","model":"new"}')
            source["method"] = "new procedure"
            updated = self.store.create("Study", [(source, folder)], workspace="lab", labels_from=first["id"])
            self.assertEqual(project.call_count, 1)
            self.assertEqual(updated["sources"][0]["model"], "new")
            self.assertEqual(updated["sources"][0]["method"], "new procedure")
            self.assertEqual(self.store.annotations(updated["id"]), [])
            self.assertEqual(first["sources"][0]["channel_sha256"], updated["sources"][0]["channel_sha256"])
            source["result_sha256"] = "0" * 64
            with self.assertRaisesRegex(ValueError, "result differs"):
                self.store.create("Study", [(source, folder)], workspace="lab")
            del source["result_sha256"]
            self.store.create("Study", [(source, folder)], workspace="other")
            self.assertEqual(project.call_count, 2)
            # A genuinely changed legacy recording, with no trusted native manifest, gets projected anew.
            trajectory_file = folder / "trajectory.jsonl"
            trajectory_file.write_bytes(trajectory_file.read_bytes().replace(b'"lift_mm": 0', b'"lift_mm": 9'))
            self.store.create("Study", [(source, folder)], workspace="lab")
            self.assertEqual(project.call_count, 3)
            source.update(recording_sha256="recorded", trajectory_sha256=first["sources"][0]["sha256"])
            with self.assertRaisesRegex(ValueError, "trajectory differs"):
                self.store.create("Study", [(source, folder)], workspace="lab")
            self.assertTrue(self.store.verify(first["id"])["ok"])

    def test_capture_threads_open_the_catalog_one_at_a_time(self):
        # SQLite 3.51.0 deadlocks when several threads open and close one WAL catalog at once.
        opened, peak = [], []

        class Tracked(sqlite3.Connection):
            def close(self):
                opened.pop()
                super().close()

        def connect():
            opened.append(1)
            peak.append(len(opened))
            time.sleep(0.01)  # Long enough for another capture thread to reach its lookup.
            return sqlite3.connect(self.store.database, factory=Tracked)

        with patch.object(self.store, "_connect", connect):
            self.store.create("Serial", [self.source(str(i), offset=i) for i in range(8)], workspace="lab")
        self.assertEqual(max(peak), 1)

    def test_native_source_and_result_share_a_directory_snapshot(self):
        from dozo.data import trajectory, trajectory_projection
        from dozo.data.native import snapshot_result
        for reuse in (False, True):
            source, folder = self.source("source-" + str(reuse))
            other, replacement = self.source("replacement-" + str(reuse), offset=50)
            (replacement / "result.json").write_text('{"status":"different-folder"}')
            if reuse:
                self.store.create("Preload", [(source, folder)])
            def rotate(*args, **kwargs):
                folder.rename(folder.with_suffix(".finished"))
                replacement.rename(folder)
                return snapshot_result(*args, **kwargs)
            module = trajectory_projection if reuse else trajectory
            with patch.object(module, "snapshot_result", side_effect=rotate):
                frozen = self.store.create("Capture", [(source, folder)])
            self.assertEqual(frozen["sources"][0]["outcome"], "grasp_failed")
            self.assertTrue(self.store.verify(frozen["id"])["ok"])

    def test_projection_migration_recovery_and_process_race(self):
        from concurrent.futures import ProcessPoolExecutor
        import multiprocessing
        from dozo.data import trajectory
        rows = [self.source("A"), self.source("B", offset=4)]
        with ProcessPoolExecutor(2, mp_context=multiprocessing.get_context("spawn")) as workers:
            futures = [workers.submit(_create_frozen, self.root, rows) for _ in range(2)]
            first, second = [f.result() for f in futures]
        self.assertEqual(first, second)
        frozen = self.store.get(first)
        with closing(self.store._connect()) as db, db:
            db.execute("DROP TABLE trajectory_projections")
        with patch.object(trajectory, "capture", wraps=trajectory.capture) as project:
            self.assertEqual(_create_frozen(self.root, rows), first)
            self.assertEqual(project.call_count, 2)
            with closing(self.store._connect()) as db, db:
                db.execute("UPDATE trajectory_projections SET seal='damaged'")
            self.assertEqual(_create_frozen(self.root, rows), first)
            self.assertEqual(project.call_count, 4)
            (self.store.objects / frozen["sources"][0]["channel_sha256"]).unlink()
            self.assertEqual(_create_frozen(self.root, rows), first)
            self.assertEqual(project.call_count, 5)
            self.assertTrue(self.store.verify(first)["ok"])
            self.assertEqual(_create_frozen(self.root, rows), first)
            self.assertEqual(project.call_count, 5)

    def test_verified_preview_seeks_only_to_the_requested_shard_blocks(self):
        from dozo.data import preview_pages
        source, folder = self.source("Long")
        total = self.store.config.dataset.max_preview_page_size * 12
        native = "".join(json.dumps({"sim_time":i / 16, "lift_mm":10, "pads":2, "table":False}) + "\n" for i in range(total+1))
        (folder / "trajectory.jsonl").write_text(native)
        pinned = self.store.create("Recorded sequence", [(source, folder)])
        with patch.object(preview_pages, "_page_map", wraps=preview_pages._page_map) as scan:
            self.assertEqual(self.store.preview(pinned["id"], "Long", limit=1)["preview"][0]["t_s"], 0)
            self.assertEqual(scan.call_count, 1)
            index = total - 3
            repeated = DatasetStore(self.root).preview(pinned["id"], "Long", offset=index, limit=3)
            self.assertEqual([r["t_s"] for r in repeated["preview"]], [i/16 for i in range(index,total)])
            self.assertEqual(scan.call_count, 1)
            # An out-of-page change invalidates the previous all-object verification.
            shard = self.store.objects / pinned["sources"][0]["channel_sha256"]
            shard.chmod(0o644)
            with shard.open("r+b") as data:
                data.write(b"!")
            with self.assertRaisesRegex(IntegrityError, "SHA-256"):
                self.store.preview(pinned["id"], "Long", offset=index, limit=1)
            self.assertEqual(scan.call_count, 2)

    def test_each_workspace_has_its_own_version_sequence_and_identical_bytes_remain_deduplicated(self):
        source = self.source("same")
        identities = []
        old = self.store.create("Capture", [source])
        alpha = self.store.create("Capture", [source], workspace="alpha", on_create=identities.append)
        beta = self.store.create("Capture", [source], workspace="beta", on_create=identities.append)
        repeated = self.store.create("Capture", [source], workspace="alpha", on_create=identities.append)
        self.assertEqual(identities, [alpha["id"], beta["id"]])
        self.assertEqual(alpha, repeated)
        self.assertEqual(len({old["id"], alpha["id"], beta["id"]}), 3)
        self.assertEqual({v["version"] for v in (old, alpha, beta)}, {1})
        self.assertEqual({v["digest"] for v in (old, alpha, beta)}, {old["digest"]})
        self.assertEqual(self.store.get(beta["id"])["origin_workspace"], "beta")

    def test_ingestion_verifies_the_actual_bytes_against_the_simulation_record(self):
        row, folder = self.source("sealed")
        row.update(recording_sha256="a" * 64,
                   trajectory_sha256=hashlib.sha256((folder / "trajectory.jsonl").read_bytes()).hexdigest(),
                   result_sha256=hashlib.sha256((folder / "result.json").read_bytes()).hexdigest())
        self.store.create("accepted", [(row, folder)])
        for key in ("trajectory_sha256", "result_sha256"):
            with self.subTest(key=key), self.assertRaisesRegex(ValueError, "recording manifest"):
                self.store.create("changed", [({**row, key: "b" * 64}, folder)])

    def test_mixed_engines_snapshot_hashes_splits_and_stream(self):
        sources = [self.source("A"), self.source("B", "mujoco", offset=1)]
        pinned = self.store.create("Yellow", sources)
        self.assertEqual((pinned["sample_count"], pinned["splits"]), (4, {"train": 2, "validation": 2}))
        self.assertEqual([s["model"] for s in pinned["sources"]], ["actual", "actual"])
        expected = hashlib.sha256((sources[0][1] / "trajectory.jsonl").read_bytes()).hexdigest()
        self.assertEqual(pinned["sources"][0]["sha256"], expected)
        self.assertEqual(self.store.create("Yellow", sources[::-1])["id"], pinned["id"])
        shutil.rmtree(self.root / "archive")
        fresh = DatasetStore(self.root)
        self.assertEqual(fresh.get(pinned["id"]), pinned)
        self.assertEqual(fresh.list()[0]["digest"], pinned["digest"])
        rows = list(fresh.samples(pinned["id"]))
        self.assertEqual((rows[0]["state"], rows[0]["next_state"]), ([0, 0, 1], [20, 1, 0]))
        self.assertEqual(len(list(fresh.samples(pinned["id"], "validation"))), 2)
        shards = [list(fresh.samples(pinned["id"], shard_index=i, shard_count=2)) for i in (0, 1)]
        self.assertEqual(shards[0] + shards[1], rows)
        self.assertNotEqual(shards[0][0]["run_id"], shards[1][0]["run_id"])
        with self.assertRaises(ValueError):
            list(fresh.samples(pinned["id"], shard_index=2, shard_count=2))
        self.assertEqual(rows[1]["next_state"], [40, 2, 0])
        self.assertEqual(rows[2]["state"], [1, 0, 1])  # Never produce an inter-run transition.

    def test_concurrent_idempotence_then_new_version_and_duplicates_stay_together(self):
        first, duplicate, different = self.source("A"), self.source("B", "mujoco"), self.source("C", offset=5)
        selections = [[first, duplicate], [different]] * 6
        with ThreadPoolExecutor(max_workers=6) as pool:
            results = list(pool.map(lambda group: DatasetStore(self.root).create("Yellow", group), selections))
        self.assertEqual(len({r["id"] for r in results}), 2)
        self.assertEqual({r["version"] for r in results}, {1, 2})
        self.assertEqual(results[0]["splits"]["validation"], 0)
        third = self.store.create("Yellow", [first, duplicate, different])
        self.assertEqual(third["version"], 3)
        self.assertEqual(third["sources"][0]["split"], third["sources"][1]["split"])

    def test_corrupt_existing_blob_blocks_publication_and_valid_json_edits_block_reads(self):
        sources = [self.source("A")]
        version = self.store.create("Original", sources)
        changed = self.store.objects / version["sources"][0]["channel_sha256"]
        original = changed.read_bytes()
        changed.chmod(0o644)
        changed.write_bytes(original.replace(b"20.0", b"21.0"))
        with self.assertRaises(IntegrityError):
            self.store.create("Corrupt destination", sources)
        with self.assertRaises(IntegrityError):
            self.store.preview(version["id"])
        with self.assertRaises(IntegrityError):
            next(self.store.samples(version["id"]))
        self.assertEqual([v["id"] for v in self.store.list()], [version["id"]])
        changed.write_bytes(original)
        self.assertTrue(self.store.verify(version["id"])["ok"])

    def test_catalog_summary_count_and_content_digest_agree_before_serving(self):
        version = self.store.create("A", [self.source("A")])
        with closing(sqlite3.connect(self.store.database)) as db, db:
            db.execute("UPDATE versions SET summary=json_set(summary,'$.sample_count',-1)")
        with self.assertRaises(IntegrityError):
            self.store.get(version["id"])
        with self.assertRaises(IntegrityError):
            self.store.list()
        with closing(sqlite3.connect(self.store.database)) as db, db:
            db.execute("UPDATE versions SET summary=json_set(summary,'$.sample_count',2), "
                       "manifest=json_set(manifest,'$.sources[0].sha256',?)", ("0"*64,))
        with self.assertRaises(IntegrityError):
            list(self.store.samples(version["id"]))

    def test_failure_never_exposes_partial_dataset(self):
        good, bad = self.source("good"), self.source("bad")
        with (bad[1] / "trajectory.jsonl").open("a") as f:
            f.write('{"sim_time":0.1,"lift_mm":35,"pads":1,"table":false}\n')
        with self.assertRaisesRegex(ValueError, "line 4"):
            self.store.create("Broken", [good, bad])
        self.assertEqual(self.store.list(), [])
        self.assertEqual(list(self.store.objects.iterdir()), [])
        with self.assertRaises(KeyError):
            self.store.get("unknown")
        (bad[1] / "trajectory.jsonl").unlink()
        (bad[1] / "trajectory.jsonl").symlink_to(good[1] / "trajectory.jsonl")
        self.assertFalse(self.store.eligible(*bad))
        self.assertFalse(self.store.eligible(dict(good[0], state="running"), good[1]))
        self.assertFalse(self.store.eligible(dict(good[0], trashed=True), good[1]))

    def robot(self, token):
        folder = self.root / "archive" / token
        sim = folder / "sim"
        sim.mkdir(parents=True)
        (folder / "result.json").write_text('{"status":"incomplete"}')
        (sim / "native_result.json").write_text('{"episode_id":"ep","native_control_steps":2}')
        actions = [dict(step=i, command=[i / 4] * 14, observation_id="ep:0") for i in (1, 2)]
        (sim / "actions.jsonl").write_text("".join(json.dumps(a) + "\n" for a in actions))
        frames = [dict(native_control_step=i, simulation_time_s=i * 0.04) for i in (0, 1, 2)]
        (sim / "video-frames.jsonl").write_text("".join(json.dumps(a) + "\n" for a in frames))
        for step in (0, 1, 2):
            d = sim / "observations" / f"{step:06}"
            d.mkdir(parents=True)
            arm = dict(joint_pos=[step / 4] * 6, gripper=1, measured_gripper=0.7)
            (d / "state.json").write_text(json.dumps(dict(step_id=step, episode_id="ep",
                observation_id=f"ep:{step}", arms={"left": arm, "right": arm}), indent=2))
        return dict(id=token, simulator="robodojo", task="build_tower", state="finished", method="Replay"), folder

    def test_carried_labels_require_matching_native_instruction_and_result(self):
        # Keep a stable episode as a positive control while editing only nonnumeric inputs.
        episodes = [self.robot(token) for token in ("stable", "instruction", "outcome")]
        original = self.store.create("Lab", episodes)
        for source, _ in episodes:
            self.store.save_annotation(original["id"], source["id"], {"outcome": "success"}, "labeled", None)
        frame = episodes[1][1] / "sim/observations/000000/state.json"
        frame.write_text(json.dumps({**json.loads(frame.read_text()), "instruction": "Use the other arm"}))
        (episodes[2][1] / "result.json").write_text('{"status":"failed"}')
        updated = self.store.create("Lab", episodes, labels_from=original["id"])
        self.assertEqual([s["channel_sha256"] for s in original["sources"]],
                         [s["channel_sha256"] for s in updated["sources"]])
        self.assertEqual([r["run_id"] for r in self.store.annotations(updated["id"])], ["stable"])
        self.assertEqual(len(self.store.annotations(original["id"])), 3)

    def test_native_actions_and_immutable_artifact_export(self):
        robot = self.robot("R")
        v = self.store.create("Dynamics", [robot])
        self.assertEqual((v["channel"], v["schema"]["action_shape"]), ("robodojo-joint-control-v1", [14]))
        sample, second = list(self.store.samples(v["id"]))
        self.assertEqual((second["state"], sample["dt_s"]), (sample["next_state"], 0.04))
        self.assertEqual(sample["state"][6], 0.7)  # 'gripper' target proxy was 1.0 in the native state.
        self.assertEqual(sample["action"], [0.25] * 14)
        native = self.store.source_file(v["id"], "R", "native")
        lines = [json.loads(line) for line in native.read_text().splitlines()]
        self.assertEqual("".join(i["raw"] for i in lines if i["path"] == "sim/actions.jsonl"),
                         (robot[1] / "sim/actions.jsonl").read_text())
        self.assertEqual(hashlib.sha256(native.read_bytes()).hexdigest(), v["sources"][0]["sha256"])
        self.assertFalse(native.stat().st_mode & 0o222)
        integrity = self.store.verify(v["id"])
        self.assertEqual((integrity["ok"], integrity["objects"]), (True, 3))
        native.chmod(0o600)
        native.write_bytes(b"corrupt")
        self.assertEqual(self.store.verify(v["id"])["invalid"], [v["sources"][0]["sha256"]])
        with self.assertRaises(KeyError):
            self.store.source_file(v["id"], "elsewhere", "native")
        with self.assertRaisesRegex(ValueError, "same data channel"):
            self.store.create("Mixed", [robot, self.source("A")])
        frame = robot[1] / "sim/observations/000001/state.json"
        data = json.loads(frame.read_text())
        data["episode_id"] = "another"
        frame.write_text(json.dumps(data))
        with self.assertRaisesRegex(ValueError, "misaligned observation"):
            self.store.create("Broken", [robot])

    def test_extra_actions_and_missing_sensor_never_become_training_samples(self):
        robot = self.robot("R")
        actions = robot[1] / "sim/actions.jsonl"
        original = actions.read_bytes()
        actions.write_bytes(original + original)
        with self.assertRaisesRegex(ValueError, "extra actions"):
            self.store.create("Broken", [robot])
        actions.write_bytes(original)
        state = robot[1] / "sim/observations/000000/state.json"
        data = json.loads(state.read_bytes()); del data["arms"]["left"]["measured_gripper"]
        state.write_text(json.dumps(data))
        with self.assertRaisesRegex(ValueError, "measured_gripper"):
            self.store.create("Broken", [robot])
        self.assertEqual(self.store.list(), [])


if __name__ == "__main__":
    unittest.main()
