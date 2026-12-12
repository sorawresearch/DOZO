"""The Arena ranks comparable, sealed evidence in the selected workspace only."""
import hashlib
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from dozo.model_arena import lab as arena_lab
from dozo.data.integrity import digest_json


class ArenaLabTest(unittest.TestCase):
    def setUp(self):
        work = TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.root = Path(work.name)
        self.runs = self.root / "var/dozo/vla/runs"
        self.suites = [{"id": "held-out", "kind": "offline"}, {"id": "rollout", "kind": "simulation"},
                       {"id": "scene", "kind": "offline", "input": "scene_demonstrations"}]
        mocked = patch.object(arena_lab.vla_runs, "catalog", return_value=({"suites": self.suites}, {}, "revision"))
        mocked.start()
        self.addCleanup(mocked.stop)
        self.counter = 0

    def job(self, fields):
        self.counter += 1
        identity = f"vla-{self.counter:032x}"
        directory = self.runs / identity
        directory.mkdir(parents=True)
        job = dict(id=identity, created_at=self.counter, updated_at=self.counter, **fields)
        self.write(directory / "job.json", job)
        return identity, directory, job

    def write(self, path, value):
        data = json.dumps(value).encode()
        path.write_bytes(data)
        return hashlib.sha256(data).hexdigest()

    def parent(self, data_hash="d" * 64):
        key, folder, job = self.job(dict(kind="finetune", recipe="openvla-lora", state="completed", has_checkpoint=True))
        (folder / "checkpoint").mkdir()
        dataset = [{"task":"task", "sha256":data_hash, "episodes":[{"split":"validation","episode":0,"frames":[0,1,2,3]}]}]
        manifest = {"normalization.json": "b" * 64, "dataset.json": self.write(folder / "dataset.json", dataset),
                    "report.json": self.write(folder / "report.json", {})}
        self.write(folder / "artifacts.json", manifest)
        self.write(folder / "job.json", {**job, "artifact_digest": digest_json(manifest)})
        return key, digest_json(manifest), manifest["report.json"]

    def measured(self, parent, *, offline=True, negative=False):
        p, parent_digest, source = parent
        key, folder, job = self.job(dict(kind="benchmark", state="completed", has_checkpoint=False, parent_id=p,
                                         parent_artifact_digest=parent_digest, config_digest="a" * 64,
                                         suite="held-out" if offline else "rollout"))
        protocol = {"suite":job["suite"], "kind":"offline" if offline else "simulation", "tasks":[{"id":"task"}], "initial_states":[0]}
        job["config_digest"] = digest_json(protocol)
        result = dict(suite=job["suite"], config_revision=job["config_digest"], status="completed",
                      checkpoint={"run_id": p, "report_sha256": source}, planned_episodes=1, episodes=1,
                      samples=4, errors=0, kind="offline" if offline else "simulation")
        if offline:
            result.update(metrics={"token_accuracy": 0.25, "translation_rmse": 0.78}, base_metrics={"token_accuracy": 0.25})
        else:
            result.update(successes=0, metrics={"success_rate": 0.0},
                          tasks=[{"trials": [{"status": "scored", "task_id": "task", "initial_state": 0,
                                              "success": False, "bddl_sha256": "a" * 64, "initial_state_sha256": "b" * 64}]}])
        if negative:
            result["episodes"] = 0
        manifest = {"benchmark.json": self.write(folder / "benchmark.json", result), "config.json":self.write(folder/"config.json",protocol)}
        if offline:
            actions = [dict(task="task", episode=0, frame=frame, stage=stage, target_tokens=[1]*7, predicted_tokens=[int(frame == 0)]*7)
                       for stage in ("base","adapted") for frame in range(4)]
            raw = b"".join(json.dumps(row).encode()+b"\n" for row in actions)
            (folder/"actions.jsonl").write_bytes(raw)
            manifest["actions.jsonl"] = hashlib.sha256(raw).hexdigest()
        self.write(folder / "artifacts.json", manifest)
        self.write(folder / "job.json", {**job, "artifact_digest": digest_json(manifest)})
        return key, folder

    def test_checkpoint_projection_uses_arena_protocol_and_invalidates_changed_evidence(self):
        from dozo.training import checkpoints, registry_index
        parent = self.parent()
        child, folder = self.measured(parent)
        job = json.loads((folder / "job.json").read_bytes())
        source = json.loads((self.runs / parent[0] / "job.json").read_bytes())
        scored, = arena_lab.overview(self.root, [])["lab"]
        self.assertEqual(scored["run_id"], child)
        self.assertTrue(scored["protocol_id"])
        with registry_index.open_index(self.root) as project:
            def projection():
                return checkpoints._evidence(project, folder, job, "benchmark.json", source)
            self.assertEqual(projection()["protocol_id"], scored["protocol_id"])
            (folder / "actions.jsonl").unlink()
            self.assertIsNone(projection()["protocol_id"])

    def test_scoped_sources_metrics_protocol_identity_and_coverage(self):
        a, b = self.parent(), self.parent(data_hash="e" * 64)
        a1, _ = self.measured(a)
        a2, _ = self.measured(a)
        b1, _ = self.measured(b)
        closed, _ = self.measured(a, offline=False)
        partial, _ = self.measured(a, offline=False, negative=True)
        failed, _, _ = self.job(dict(kind="benchmark", state="failed", parent_id=a[0], suite="held-out", error="loader stopped"))
        view = arena_lab.overview(self.root, [])
        scores = {r["run_id"]: r for r in view["lab"]}
        self.assertEqual(scores[a1]["protocol_id"], scores[a2]["protocol_id"])
        self.assertNotEqual(scores[a1]["protocol_id"], scores[b1]["protocol_id"])
        self.assertNotEqual(scores[a1]["protocol_id"], scores[closed]["protocol_id"])
        self.assertEqual((scores[a1]["value"], scores[a1]["metric"], scores[a1]["base_metrics"]["token_accuracy"]), (25.0, "token_accuracy", 0.25))
        self.assertEqual((scores[closed]["value"], scores[closed]["successes"], scores[closed]["comparable"]), (0.0, 0, True))
        self.assertEqual(scores[a1]["evidence_url"], f"/api/training/vla/runs/{a1}/files/benchmark")
        self.assertIsNone(scores[partial]["protocol_id"])
        self.assertEqual([r["run_id"] for r in view["lab_attempts"]], [failed])
        # Neither a cross-workspace child nor a child referencing a hidden parent may disclose evidence.
        with patch.object(arena_lab, "document", wraps=arena_lab.document) as reads:
            view = arena_lab.overview(self.root, [], include=lambda x: x in (a[0], a1, b1, failed))
            self.assertEqual([r["run_id"] for r in view["lab"]], [a1])
            self.assertEqual([r["id"] for r in view["checkpoints"]], [a[0]])
            self.assertFalse(any(call.args[0].parent.name in (b[0], closed) for call in reads.call_args_list))
        self.assertEqual(arena_lab.overview(self.root, [], include=lambda _: False)["lab_attempts"], [])

    def test_archived_checkpoint_or_changed_report_cannot_be_used_for_new_ranking(self):
        a = self.parent()
        key, folder = self.measured(a, offline=False)
        view = arena_lab.overview(self.root, [])
        self.assertEqual(view["checkpoints"][0]["compatible_suites"], ["held-out", "rollout"])
        self.write(self.runs / a[0] / "checkpoint-card.json", {"trashed": True})
        card = arena_lab.overview(self.root, [])["checkpoints"][0]
        self.assertEqual((card["available"], card["compatible_suites"]), (False, []))
        self.assertEqual(len(arena_lab.overview(self.root, [])["lab"]), 1)
        result = json.loads((folder / "benchmark.json").read_text())
        result["metrics"]["success_rate"] = 0.97
        self.write(folder / "benchmark.json", result)
        view = arena_lab.overview(self.root, [])
        self.assertEqual(view["lab"], [])
        self.assertEqual(view["lab_attempts"][0]["state"], "unverified")
        self.assertEqual(view["lab_attempts"][0]["run_id"], key)

    def test_partial_or_inconsistent_native_evidence_isolated_from_other_scores(self):
        parent = self.parent()
        good, _ = self.measured(parent)
        edited, folder = self.measured(parent)
        def reseal(path, report, actions=None):
            manifest = json.loads((path / "artifacts.json").read_bytes())
            manifest["benchmark.json"] = self.write(path / "benchmark.json", report)
            if actions is not None:
                (path / "actions.jsonl").write_bytes(actions)
                manifest["actions.jsonl"] = hashlib.sha256(actions).hexdigest()
            self.write(path / "artifacts.json", manifest)
            job = json.loads((path / "job.json").read_bytes())
            self.write(path / "job.json", {**job, "artifact_digest":digest_json(manifest)})
        report = json.loads((folder / "benchmark.json").read_bytes())
        report["metrics"]["token_accuracy"] = 1.0
        reseal(folder, report)
        partial, sub = self.measured(parent)
        report = json.loads((sub / "benchmark.json").read_bytes())
        report.update(samples=3)
        lines = (sub / "actions.jsonl").read_bytes().splitlines(keepends=True)
        reseal(sub, report, b"".join(line for line in lines if json.loads(line)["frame"] < 3))
        duplicated, closed = self.measured(parent, offline=False)
        report = json.loads((closed / "benchmark.json").read_bytes())
        report.update(episodes=2,planned_episodes=2)
        report["tasks"][0]["trials"] *= 2
        reseal(closed, report)
        malformed, damaged = self.measured(parent, offline=False)
        report = json.loads((damaged / "benchmark.json").read_bytes())
        report["tasks"] = [None]
        reseal(damaged, report)
        view = arena_lab.overview(self.root, [])
        self.assertEqual([row["run_id"] for row in view["lab"] if row["comparable"]], [good])
        self.assertEqual({row["run_id"] for row in view["lab"] if not row["comparable"]}, {partial, duplicated})
        self.assertEqual({row["run_id"] for row in view["lab_attempts"]}, {edited,malformed})

    def test_checkpoint_exists_before_evaluation_and_legacy_score_is_not_ranked(self):
        parent = self.parent()
        self.assertEqual(arena_lab.overview(self.root, [])["checkpoints"][0]["id"], parent[0])
        _, folder, _ = self.job(dict(kind="benchmark", state="completed", suite="rollout", parent_id=parent[0]))
        self.write(folder / "benchmark.json", {"metrics": {"success_rate": 0}, "episodes": 2, "kind": "native"})
        score = arena_lab.overview(self.root, [])["lab"][0]
        self.assertFalse(score["comparable"])
        self.assertIsNone(score["evidence_url"])
        self.assertEqual(score["value"], 0)


if __name__ == "__main__":
    unittest.main()
