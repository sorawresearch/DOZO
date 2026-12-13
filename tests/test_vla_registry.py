"""Race, restart and artifact-integrity checks for the managed GPU workflow."""
from contextlib import ExitStack
from concurrent.futures import ThreadPoolExecutor
import os
import sqlite3
import fcntl
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

from dozo.data.integrity import IntegrityError
from dozo.core.research_config import ConfigChanged, research_config
from dozo.training import vla_runs as registry


class VlaRunTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.config = research_config()
        self.native = {"checkpoint": "/unused", "dataset_root": "/unused", "tasks": ["one"]}
        settings = {"recipes": [{"id": "lora", "label": "LoRA"}], "suites": [{"id":"task","label":"Task"}],
                    "execution": {"default_wall_time_s": 3600, "max_wall_time_s": 86400}, "metrics": [], "python": sys.executable, "gpu_index": 0}
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.rev = registry.digest([settings, {"lora": self.native, "task": {}}])
        stack.enter_context(patch.object(registry, "catalog", return_value=(settings, {"lora": self.native, "task": {}}, self.rev)))
        stack.enter_context(patch.object(registry, "readiness", return_value={"ready": True}))
        stack.enter_context(patch.object(registry.gpu_devices, "inventory", return_value=[dict(index=i, uuid=f"GPU-test-{i}", ready=True) for i in (0, 2)]))
        stack.enter_context(patch.object(registry.gpu_devices, "supports_ddp", return_value=True))
        self.process = stack.enter_context(patch.object(registry.subprocess, "Popen"))

    def submit(self, body=None, revision=None):
        return registry.launch(self.root, {"kind":"finetune", "recipe":"lora"} if body is None else body,
                               revision or self.rev, self.config, lambda refresh: {"ready": True})

    def test_final_metrics_validate_the_last_optimizer_observation(self):
        path = self.root / "metrics.jsonl"
        path.write_bytes(b'{"step":1,"loss":0.25}\n{"step":2,')
        self.assertEqual(len(registry.metric_history(path)), 1)
        with self.assertRaises(IntegrityError):
            registry.metric_history(path, finalized=True)
        path.write_bytes(b'{"step":1}\n{"step":2,"loss":0.0}')
        self.assertEqual([row["step"] for row in registry.metric_history(path, finalized=True)], [1, 2])
        for invalid in [b'[]', b'{"step":1,"loss":NaN}', b'{"step":2,"metrics":[1e999]}', b'{"step":0}']:
            path.write_bytes(b'{"step":1}\n' + invalid)
            with self.assertRaises(IntegrityError):
                registry.metric_history(path, finalized=True)

    def test_incomplete_trace_fails_publication_but_preserves_previous_steps(self):
        job = self.submit()
        folder = registry.run_path(self.root, job["id"])
        def incomplete(args, directory, env, leases, grace, wall_time):
            (directory / "metrics.jsonl").write_bytes(b'{"step":1,"loss":0.5}\n{"step":2')
            registry.write(directory / "report.json", {"steps":2})
            return True
        with patch.object(registry, "run_command", side_effect=incomplete):
            self.assertFalse(registry.execute(self.root, job["id"], sys.executable, []))
        detail = registry.detail(self.root, job["id"])
        self.assertEqual((detail["state"], detail["has_checkpoint"]), ("failed", False))
        self.assertIsNotNone(detail["metrics_warning"])
        self.assertEqual(detail["history"], [{"step":1, "loss":0.5}])
        self.assertFalse((folder / "artifacts.json").exists())
        (folder / "report.json").write_bytes(b'{"steps":')
        failed = registry.detail(self.root, job["id"])
        self.assertEqual(failed["output_warnings"], ["The report file is incomplete."])
        self.assertEqual(failed["history"], detail["history"])

    def test_admission_and_interruption(self):
        with self.assertRaises(ConfigChanged):
            self.submit(revision="old")
        for body in ({"kind": "program"}, {"kind": "finetune", "recipe": "../evil"},
                     {"kind": "benchmark", "suite": "task", "parent_id": "../job"}):
            with self.assertRaises((ValueError, KeyError)):
                self.submit(body)
        with (self.root / "logs/simulation-gpu.lock").open("a") as simulation:
            fcntl.flock(simulation, fcntl.LOCK_EX)
            with self.assertRaises(ConfigChanged):
                self.submit()
        self.process.assert_not_called()
        job = self.submit()
        self.assertEqual(registry.overview(self.root, True)["runs"][0]["state"], "interrupted")
        with self.assertRaises(KeyError):
            registry.detail(self.root, "../../secrets")
        (registry.run_path(self.root, job["id"]) / "config.json").write_text("{}")
        with self.assertRaises(IntegrityError):
            registry.detail(self.root, job["id"])

    def test_completed_run_reusable_and_tamper_rejected(self):
        job = self.submit()
        folder = registry.run_path(self.root, job["id"])
        def fake(args, directory, env, leases, grace, wall_time_s):
            c = directory / "checkpoint"
            c.mkdir()
            (c / "adapter_model.safetensors").write_bytes(b"fixed weights")
            (directory / "metrics.jsonl").write_text('{"step":1,"train_loss":2}\n')
            registry.write(directory / "report.json", {"steps":1})
            return True
        with patch.object(registry, "run_command", side_effect=fake):
            self.assertTrue(registry.execute(self.root, job["id"], sys.executable, []))
        result = registry.detail(self.root, job["id"])
        self.assertEqual(result["state"], "completed")
        self.assertEqual(result["history"][0]["step"], 1)
        body = {"kind": "benchmark", "suite": "task", "parent_id": job["id"]}
        self.assertEqual(self.submit(body)["parent_artifact_digest"], result["artifact_digest"])
        (folder / "checkpoint/adapter_model.safetensors").write_bytes(b"changed")
        with self.assertRaises(IntegrityError):
            self.submit(body)
        (folder / "metrics.jsonl").write_text('{"step":99}\n')
        with self.assertRaises(IntegrityError):
            registry.detail(self.root, job["id"])

    def completed_fit(self):
        job = self.submit()
        def fake(args, directory, env, leases, grace, wall_time_s):
            package = directory / "checkpoint"
            package.mkdir()
            (package / "adapter_model.safetensors").write_bytes(b"fixture weights")
            (package / "README.md").write_bytes(b"notes")
            (directory / "metrics.jsonl").write_text('{"step":1,"train_loss":1}\n')
            registry.write(directory / "report.json", {"model":"fixture", "evaluation":{"adapted":{"action_mae":0.25}}})
            return True
        with patch.object(registry, "run_command", side_effect=fake):
            self.assertTrue(registry.execute(self.root, job["id"], sys.executable, []))
        return job["id"]

    def test_checkpoint_metadata_cas_download_visibility_and_completed_benchmark(self):
        from dozo.training import checkpoints
        identity = self.completed_fit()
        entry, = checkpoints.index(self.root, self.config)
        folder = registry.run_path(self.root, identity)
        self.assertEqual(entry["bytes"], 20)
        self.assertEqual(entry["metrics"]["action_mae"], 0.25)
        body = dict(digest=entry["digest"], revision=0, changes={"tags":["Try","try"], "starred":True})
        def edit(_):
            try:
                return checkpoints.update(self.root,self.config,identity,body)["revision"]
            except ConfigChanged:
                return 0
        with ThreadPoolExecutor(2) as pool:
            self.assertEqual(sorted(pool.map(edit, range(2))), [0,1])
        child = self.submit({"kind":"benchmark", "suite":"task", "parent_id":identity})
        trashed = checkpoints.update(self.root,self.config,identity,{**body, "revision":1,"changes":{"trashed":True}})
        self.assertEqual(trashed["tags"],["Try"])
        self.assertFalse(registry.detail(self.root,identity)["has_checkpoint"])
        with self.assertRaises(KeyError):
            registry.resource(folder, registry.record(folder), "checkpoint/adapter_model.safetensors")
        with self.assertRaises(ValueError):
            self.submit({"kind":"benchmark", "suite":"task", "parent_id":identity})
        def score(args, directory, *_):
            registry.write(directory/"benchmark.json", {"kind":"offline","samples":3,"metrics":{"token_accuracy":0.0}})
            return True
        with patch.object(registry, "run_command", side_effect=score):
            self.assertTrue(registry.execute(self.root,child["id"],sys.executable,[]))
        entry, = checkpoints.index(self.root,self.config)
        self.assertEqual(entry["benchmarks"][0]["metrics"]["token_accuracy"],0.0)
        report = registry.detail(self.root, child["id"])["benchmark"]
        self.assertEqual(report, {"kind":"offline", "samples":3, "metrics":{"token_accuracy":0.0}, "tasks":[]})
        raw = registry.run_path(self.root, child["id"]) / "benchmark.json"
        self.assertNotIn("tasks", json.loads(raw.read_bytes()))
        with self.assertRaisesRegex(ConfigChanged,child["id"]):
            checkpoints.update(self.root,self.config,identity,dict(action="purge",revision=2,confirmation=identity,
                                                                  digest=entry["digest"],bytes=entry["bytes"]))
        checkpoints.update(self.root,self.config,identity,{**body, "revision":2,"changes":{"trashed":False}})
        self.assertEqual(registry.checkpoint(folder)["artifact_digest"],entry["digest"])

    def test_checkpoint_catalog_preserves_sealed_headline_and_protocol(self):
        from dozo.training import checkpoints
        parent = self.completed_fit()
        child = self.submit({"kind": "benchmark", "suite": "task", "parent_id": parent})
        report = {"kind": "offline", "samples": 3, "headline_metric": "translation_rmse",
                  "config_revision": "a" * 64, "metrics": {"translation_rmse": 0.0}}

        def score(args, directory, *_):
            registry.write(directory / "benchmark.json", report)
            return True

        with patch.object(registry, "run_command", side_effect=score):
            self.assertTrue(registry.execute(self.root, child["id"], sys.executable, []))
        for _ in range(2):
            entry, = checkpoints.index(self.root, self.config)
            benchmark, = entry["benchmarks"]
            self.assertEqual({key: benchmark[key] for key in report}, report)
            self.assertIsNone(benchmark["protocol_id"])

    def test_latest_attempt_is_the_same_record_in_the_registry_and_the_checkpoint(self):
        from dozo.training import checkpoints
        parent = self.completed_fit()
        entry, = checkpoints.index(self.root, self.config)
        # The fixture report names a model; a report without one still starts from published weights.
        self.assertEqual(entry["base_model"], "fixture")
        children = [self.submit({"kind": "benchmark", "suite": "task", "parent_id": parent}) for _ in range(2)]
        def score(args, directory, *_):
            registry.write(directory / "benchmark.json", {"kind": "offline", "samples": 3, "metrics": {"token_accuracy": 0.5}})
            return True
        with patch.object(registry, "run_command", side_effect=score):
            for child in children:
                self.assertTrue(registry.execute(self.root, child["id"], sys.executable, []))
        # A legacy record without the parent's weight digest, created at the same moment.
        legacy = "vla-" + "f" * 32
        folder = registry.run_path(self.root, legacy)
        folder.mkdir()
        registry.write(folder / "job.json", {**registry.record(registry.run_path(self.root, children[0]["id"])),
                                             "id": legacy, "parent_artifact_digest": None})
        for child in children:
            path = registry.run_path(self.root, child["id"]) / "job.json"
            registry.write(path, {**registry.record(path.parent), "created_at": 1000.0})
        registry.write(folder / "job.json", {**registry.record(folder), "created_at": 1000.0})
        runs = registry.registry_view(self.root)["runs"]
        latest = next(r for r in runs if r["kind"] == "benchmark")
        verified = sorted(c["id"] for c in children)[-1]
        self.assertEqual(latest["id"], verified)
        entry, = checkpoints.index(self.root, self.config)
        self.assertEqual([b["id"] for b in entry["benchmarks"]], sorted((c["id"] for c in children), reverse=True))
        self.assertEqual(entry["benchmarks"][0]["suite_label"], "Task")
        self.assertEqual(entry["unverified_benchmarks"], 1)

    def test_persisted_projections_preserve_scope_files_and_seals(self):
        from dozo.training import checkpoints
        first = self.completed_fit()
        other = self.completed_fit()
        with ThreadPoolExecutor(3) as pool:
            snapshots = list(pool.map(lambda _: checkpoints.index(self.root, self.config), range(3)))
        self.assertEqual(snapshots, [snapshots[0]] * 3)
        self.assertEqual({r["id"] for r in snapshots[0]}, {first, other})
        only_first = lambda kind, key: key == first
        saved = registry.detail(self.root, first)
        with (patch.object(registry, "artifact_manifest", side_effect=AssertionError("reopened inventory")),
              patch.object(registry, "metric_rows", side_effect=AssertionError("rescanned metrics")),
              patch.object(registry, "record", wraps=registry.record) as record):
            view = registry.registry_view(self.root, lambda key: key == first)
            row, = checkpoints.index(self.root, self.config, only_first)
            self.assertEqual([r["id"] for r in view["runs"]], [first])
            self.assertEqual(row["id"], first)
            record.assert_not_called()
            self.assertEqual(registry.detail(self.root, first), saved)
        folder = registry.run_path(self.root, first)
        (folder / "checkpoint/adapter_model.safetensors").unlink()
        row, = checkpoints.index(self.root, self.config, only_first)
        self.assertIsNone(row["bytes"])
        self.assertTrue(any(f["url"] is None for f in row["files"]))
        report = folder / "report.json"
        report.write_bytes(report.read_bytes().replace(b"0.25", b"0.15"))
        with self.assertRaises(IntegrityError):
            checkpoints.index(self.root, self.config, only_first)
        with self.assertRaises(IntegrityError):
            registry.detail(self.root, first)
        self.assertEqual([r["id"] for r in checkpoints.index(self.root, self.config, lambda kind, key: key == other)], [other])

    def test_notification_reads_skip_finished_folders_and_files_and_check_scope_live(self):
        index = registry.NoticeRegistry()
        parent = self.completed_fit()
        other = self.completed_fit()
        child = "vla-" + "d"*32
        folder = registry.run_path(self.root, child)
        folder.mkdir()
        registry.write(folder / "job.json", {"id":child, "kind":"benchmark","parent_id":parent,
                                            "state":"completed","suite":"held-out","has_checkpoint":False,"label":"Test"})
        with patch.object(registry, "open_native", wraps=registry.open_native) as reads:
            self.assertEqual({r["id"] for r in index.read(self.root, None, 300)["runs"]}, {parent, other, child})
            self.assertEqual([call.args[0].name for call in reads.call_args_list], ["job.json"]*3)
            reads.reset_mock()
            only = index.read(self.root, lambda identity: identity != parent, 300)
            self.assertEqual([row["id"] for row in only["runs"]], [other])
            reads.assert_not_called()
            active = self.submit()
            with (registry.run_path(self.root, active["id"]) / "owner.lock").open("a") as owner:
                fcntl.flock(owner, fcntl.LOCK_EX)
                rows = index.read(self.root, None, 300)["runs"]
                self.assertEqual([r["state"] for r in rows if r["id"] == active["id"]], ["starting"])
                self.assertTrue(all(call.args[0].parent.name == active["id"] for call in reads.call_args_list
                                    if call.args[0].name == "job.json" and call.args[0].parent.name != parent))
            self.assertEqual(next(r["state"] for r in index.read(self.root,None,300)["runs"] if r["id"]==active["id"]), "interrupted")
            invalid = registry.run_path(self.root, "vla-" + "e"*32)
            invalid.mkdir()
            (invalid / "job.json").symlink_to(folder / "job.json")
            self.assertEqual({r["id"] for r in index.read(self.root, None, 300)["runs"]},
                             {parent, other, child, active["id"]})

    def test_warmup_never_claims_a_lease_or_recovers_a_pending_purge(self):
        from dozo.training import checkpoints
        self.completed_fit()
        saved = self.completed_fit()
        active = self.submit()
        folder = registry.run_path(self.root, saved)
        pending = {"revision": 2, "tags": [], "starred": False, "trashed": True, "purged": True, "purge_pending": True}
        registry.write(folder / "checkpoint-card.json", pending)
        with (patch.object(checkpoints, "_evidence", side_effect=AssertionError("opened a saved report at startup")),
              patch.object(registry, "locked", side_effect=AssertionError("checked worker lease")),
              patch.object(checkpoints, "_finish_purge", side_effect=AssertionError("started deletion"))):
            checkpoints.warm_registry(self.root)
        self.assertTrue((folder / "checkpoint/adapter_model.safetensors").exists())
        self.assertEqual(registry.read(folder / "checkpoint-card.json"), pending)
        self.assertEqual(registry.read(registry.run_path(self.root, active["id"]) / "job.json")["state"], "starting")

    def test_damaged_derived_database_falls_back_to_verified_receipts(self):
        from dozo.training import checkpoints
        key = self.completed_fit()
        row, = checkpoints.index(self.root, self.config)
        path = self.root / "var/dozo/training/registry-v1.sqlite3"
        # A valid JSON payload substituted for another run must also lose its cache hit.
        with sqlite3.connect(path) as db:
            db.execute("UPDATE projections SET data=replace(data,?,?) WHERE kind='run'", (key, "vla-" + "a" * 32))
        db.close()
        self.assertEqual(registry.registry_view(self.root)["runs"][0]["id"], key)
        path.write_bytes(b"incomplete cache")
        self.assertEqual(registry.registry_view(self.root)["runs"][0]["id"], key)
        self.assertEqual(checkpoints.index(self.root, self.config), [row])
        (registry.run_path(self.root, key) / "report.json").write_bytes(b"{}")
        with self.assertRaises(IntegrityError):
            checkpoints.index(self.root, self.config)

    def test_permanent_delete_requires_confirmation_and_recovers_partial_unlinks(self):
        from dozo.training import checkpoints
        identity = self.completed_fit()
        entry, = checkpoints.index(self.root,self.config)
        folder = registry.run_path(self.root,identity)
        checkpoints.update(self.root,self.config,identity,dict(revision=0,digest=entry["digest"],changes={"trashed":True}))
        body=dict(action="purge",confirmation=identity,revision=1,bytes=entry["bytes"],digest=entry["digest"])
        for wrong in ({"confirmation":"wrong"},{"revision":0},{"bytes":1}):
            with self.assertRaises((ValueError,ConfigChanged)):
                checkpoints.update(self.root,self.config,identity,{**body,**wrong})
        extra = self.root / "external-weight"
        os.link(folder/"checkpoint/adapter_model.safetensors",extra)
        with self.assertRaisesRegex(ConfigChanged,"hard link"):
            checkpoints.update(self.root,self.config,identity,body)
        self.assertTrue(extra.is_file())
        extra.unlink()
        with patch.object(checkpoints,"_finish_purge",side_effect=OSError("simulated interruption")):
            with self.assertRaises(OSError):
                checkpoints.update(self.root,self.config,identity,body)
        (folder/"checkpoint/README.md").unlink()
        result,=checkpoints.index(self.root,self.config)
        self.assertFalse((folder/"checkpoint").exists())
        self.assertEqual(checkpoints.update(self.root,self.config,identity,body), result["card"])
        self.assertEqual((result["bytes"],result["card"]["removed_files"],result["card"]["removed_bytes"]), (0,2,20))
        self.assertEqual(result["metrics"]["action_mae"],0.25)
        self.assertEqual(registry.detail(self.root,identity)["report"]["model"],"fixture")
        with self.assertRaises(ConfigChanged):
            checkpoints.update(self.root,self.config,identity,dict(revision=2,digest=entry["digest"],changes={"trashed":False}))

    def test_concurrent_restore_and_purge_publish_one_consistent_outcome(self):
        from dozo.training import checkpoints
        identity=self.completed_fit()
        row,=checkpoints.index(self.root,self.config)
        change={"revision":0,"digest":row["digest"],"changes":{"trashed":True}}
        checkpoints.update(self.root,self.config,identity,change)
        requests=[{**change,"revision":1,"changes":{"trashed":False}},
                  dict(action="purge",confirmation=identity,revision=1,bytes=row["bytes"],digest=row["digest"])]
        def attempt(request):
            try:
                return checkpoints.update(self.root,self.config,identity,request)
            except ConfigChanged:
                return None
        with ThreadPoolExecutor(2) as pool:
            results=list(pool.map(attempt,requests))
        self.assertEqual(sum(r is not None for r in results),1)
        latest,=checkpoints.index(self.root,self.config)
        kept=not latest["card"]["trashed"]
        self.assertEqual(registry.detail(self.root,identity)["has_checkpoint"],kept)
        self.assertEqual(latest["bytes"],row["bytes"] if kept else 0)
        self.assertEqual(latest["metrics"],row["metrics"])

    def test_active_cancel_only_targets_named_run(self):
        job = self.submit()
        folder = registry.run_path(self.root, job["id"])
        with (folder / "owner.lock").open("a") as lease:
            fcntl.flock(lease, fcntl.LOCK_EX)
            self.assertTrue(registry.cancel(self.root, job["id"], self.rev)["cancel_requested"])
        self.assertTrue((folder / "cancel.requested").exists())
