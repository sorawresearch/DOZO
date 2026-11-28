"""Registered held-out π0.5 receipt, data and checkpoint compatibility contracts."""
import hashlib
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import numpy as np
from dozo.model_arena import lab as arena_lab
from dozo.data.integrity import digest_json, IntegrityError
from dozo.core.paths import CONFIG_DIR
from dozo.training import vla_runs
from dozo.robot_learning.evaluation import pi05_heldout


class Pi05Heldout(unittest.TestCase):
    def setUp(self):
        self.cfg = json.loads((CONFIG_DIR / "evaluation/pi05-libero-heldout-actions.json").read_bytes())
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)

    def test_data_identity_and_method_are_required(self):
        suite = {**self.cfg, "id": self.cfg["suite"]}
        job = dict(kind="foundation", model_id="pi05", stage="finetune", dataset_sha256=self.cfg["eligible_training_dataset_sha256"])
        self.assertEqual(vla_runs.benchmark_suites(job, [suite]), [suite["id"]])
        for different in (dict(model_id="molmoact2"), dict(stage="pretrain"), dict(dataset_sha256="unknown"), dict(kind="finetune")):
            self.assertFalse(vla_runs.benchmark_suites({**job, **different}, [suite]))
        with self.assertRaisesRegex(ValueError, "disjoint"):
            pi05_heldout.worker_context(self.cfg, {"model":{"id":"pi05"}, "stage":"finetune", "binding":{"digest":"other"}}, self.root)
        with self.assertRaisesRegex(ValueError, "Missing benchmark input"):
            pi05_heldout.inputs(self.cfg,self.root)
        data=self.root/self.cfg["directory"]
        data.mkdir(parents=True)
        (data/Path(self.cfg["episode"]["path"]).name).write_bytes(b"wrong split")
        with self.assertRaisesRegex(ValueError, "SHA-256"):
            pi05_heldout.inputs(self.cfg,self.root)

    def test_native_units_and_invalid_arrays(self):
        gold = [[0, 0, 0, 0, 0, 0, -1], [1, 1, 1, 1, 1, 1, 1]]
        predicted = [[1, 1, 1, 2, 2, 2, 1], [2, 2, 2, 3, 3, 3, 1]]
        values = pi05_heldout.metrics(predicted, gold, [10, 20])
        self.assertEqual(values, dict(translation_rmse=1, rotation_rmse=2, gripper_accuracy=.5, mean_inference_ms=15))
        with self.assertRaises(ValueError):
            pi05_heldout.metrics(np.full((1,7),np.nan),np.zeros((1,7)),[1])

    def test_sealed_continuous_report_keeps_unbounded_units_and_coverage(self):
        run_root=self.root/"var/dozo/vla/runs"
        def write(path,data):
            path.parent.mkdir(exist_ok=True,parents=True)
            raw=json.dumps(data).encode()
            path.write_bytes(raw)
            return hashlib.sha256(raw).hexdigest()
        parent, child=("vla-"+n*32 for n in "ab")
        parent_manifest={"report.json":write(run_root/parent/"report.json",{"settings":{"tuning":"lora"}})}
        write(run_root/parent/"artifacts.json",parent_manifest)
        write(run_root/parent/"job.json",dict(id=parent,kind="foundation",state="completed",model_id="pi05",
              artifact_digest=digest_json(parent_manifest)))
        report=dict(suite=self.cfg["suite"],kind="offline",status="completed",headline_metric="translation_rmse",
                    config_revision=digest_json(self.cfg),checkpoint={"run_id":parent,"report_sha256":parent_manifest["report.json"]},
                    data_source={"sha256":self.cfg["episode"]["sha256"],"frames":self.cfg["frames"]},
                    planned_episodes=1,episodes=1,samples=3,metrics={"translation_rmse":1.3,"gripper_accuracy":0})
        manifest={"benchmark.json":write(run_root/child/"benchmark.json",report), "config.json":write(run_root/child/"config.json",self.cfg)}
        trace=b"".join(json.dumps(dict(frame=frame, episode=self.cfg["episode"]["id"], prediction=[1.3]*3 + [0]*4,
                                      target=[0]*7)).encode()+b"\n" for frame in self.cfg["frames"])
        (run_root/child/"actions.jsonl").write_bytes(trace)
        manifest["actions.jsonl"]=hashlib.sha256(trace).hexdigest()
        write(run_root/child/"artifacts.json",manifest)
        write(run_root/child/"job.json",dict(id=child,kind="benchmark",state="completed",suite=self.cfg["suite"],parent_id=parent,
              parent_artifact_digest=digest_json(parent_manifest),artifact_digest=digest_json(manifest),config_digest=digest_json(self.cfg)))
        view=arena_lab.overview(self.root,[{"id":"pi05","foundation_id":"pi05"}])
        row=view["lab"][0]
        self.assertEqual((row["value"],row["metric"],row["unit"],row["higher_is_better"],row["comparable"]),
                         (1.3,"translation_rmse","controller units",False,True))

    def test_empty_unpublished_step_is_ignored(self):
        relative="checkpoint/checkpoints/pi05_libero/run"
        for step in ("8", "9", "100"):
            (self.root/relative/step/"params").mkdir(parents=True)
        (self.root/"artifacts.json").write_text(json.dumps({f"{relative}/8/params/tensor":"a", f"{relative}/9/params/tensor":"b"}))
        self.assertEqual(pi05_heldout.checkpoint_step(self.root), self.root/relative/"9")

    def test_admission_reads_metadata_and_worker_rechecks_native_weight_bytes(self):
        job = dict(kind="foundation", model_id="pi05", stage="finetune", state="completed",
                   checkpoint_card={}, has_checkpoint=True, artifact_digest="a"*64)
        tensor = self.root / "checkpoint/checkpoints/pi05_libero/run/2/params/tensor"
        tensor.parent.mkdir(parents=True)
        tensor.write_bytes(b"damaged native parameters")
        report = self.root / "report.json"
        report.write_bytes(b"{}")
        manifest = {tensor.relative_to(self.root).as_posix():"b"*64,
                    "report.json":hashlib.sha256(report.read_bytes()).hexdigest()}
        with patch.object(vla_runs, "record", return_value=job), patch.object(vla_runs, "artifact_manifest",return_value=manifest):
            with patch.object(vla_runs, "file_digest", wraps=vla_runs.file_digest) as hashed:
                self.assertEqual(vla_runs.checkpoint(self.root, foundation_model="pi05", verify_weights=False), job)
                self.assertEqual([call.args[0] for call in hashed.call_args_list], [report])
            with self.assertRaisesRegex(IntegrityError, "Parent artifact failed verification"):
                vla_runs.checkpoint(self.root, job["artifact_digest"], foundation_model="pi05")

    def test_native_checkpoint_rejects_unsealed_additional_step(self):
        job=dict(kind="foundation",model_id="pi05",stage="finetune",state="completed",checkpoint_card={},has_checkpoint=True,artifact_digest="a"*64)
        package=self.root/"checkpoint/checkpoints/pi05_libero/run/99/params"
        package.mkdir(parents=True);(package/"extra").write_text("not part of the sealed training output")
        with patch.object(vla_runs,"record",return_value=job), patch.object(vla_runs,"artifact_manifest",return_value={}):
            with self.assertRaisesRegex(IntegrityError,"inventory"):
                vla_runs.checkpoint(self.root,foundation_model="pi05")


if __name__ == "__main__":
    unittest.main()
