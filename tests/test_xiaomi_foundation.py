"""Check XR1 data/launcher wiring without allocating a GPU or deserializing weights."""
from contextlib import chdir
import json
import os
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from dozo.robot_learning.policies.vla.xiaomi_robotics_1 import xiaomi_robotics_1_adapter as xr1
from dozo.robot_learning.training.publisher.registry import models


class XiaomiFoundationTests(unittest.TestCase):
    def setUp(self):
        scratch = TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        root = Path(scratch.name).resolve()
        self.ctx = SimpleNamespace(source=root / "code", weights=root / "weights",
                                   dataset=root / "dataset", python=Path("/isolated/bin/python"),
                                   output=root / "job/artifacts", gpus=2, stage="finetune",
                                   settings={"max_steps": 2, "statistics": "normalize.json"},
                                   assets={"qwen3-vl-processor": root / "processor"})
        (self.ctx.source / "xr1/configs/data").mkdir(parents=True)
        processor = self.ctx.assets["qwen3-vl-processor"]
        processor.mkdir()
        (processor / "tokenizer.json").write_text("{}")
        (processor / "extra.bin").write_bytes(b"unregistered")
        (processor / ".dozo-weights.json").write_text(json.dumps({"files": [{"path": "tokenizer.json"}]}))
        (self.ctx.dataset / "json").mkdir(parents=True)
        (self.ctx.dataset / "videos").mkdir()
        self.annotation = self.ctx.dataset / "json/episode.json"
        self.example = {"num_frames": 1, "proprios": {k: [[0]] for k in xr1.STATE},
                        "actions": {k: [[0]] for k in xr1.ACTION}, "observations": {},
                        "instruction": {"general": [{"images": [f"observations.{v}" for v in xr1.VIEWS],
                            "conversations": [{"from": "human", "value": "<image><image><image> Load the washer."},
                                              {"from": "gpt", "value": ""}]}]}}
        for view in xr1.VIEWS:
            (self.ctx.dataset / "videos" / (view + ".mp4")).write_bytes(b"fixture")
            self.example["observations"][view] = [{"path": f"data/videos/{view}.mp4"}]
        self.annotation.write_text(json.dumps(self.example))
        self.stats = {key: [[0.0] * 60 for _ in range(rows)]
                      for key, rows in (("mean", 30), ("std", 30), ("q01", 1), ("q99", 1))}
        (self.ctx.dataset / "normalize.json").write_text(json.dumps(self.stats))

    def test_pinned_launch_resolves_views_and_keeps_private_inputs_outside_output(self):
        original = self.annotation.read_bytes()
        start, env, cwd = xr1.prepare(self.ctx)
        self.assertFalse(cwd.is_relative_to(self.ctx.output))
        self.assertEqual(env["HF_HUB_OFFLINE"], "1")
        self.assertEqual(Path(start[1]).resolve(), Path(xr1.__file__).resolve())
        with chdir(cwd), patch.object(os, "execv") as spawn:
            xr1.run(*map(Path, start[2:7]), json.loads(start[7]), int(start[8]))
        command = spawn.call_args.args[1]
        self.assertIn("--nproc-per-node=2", command)
        self.assertIn("trainer.default_root_dir=" + json.dumps(str(self.ctx.output)), command)
        self.assertIn("model.params.pretrained=" + json.dumps(str(self.ctx.weights / "model_states.pt")), command)
        self.assertIn("trainer.save_interval=2", command)
        self.assertEqual(original, self.annotation.read_bytes())
        fixed = json.loads((cwd / "episodes/00000000.json").read_bytes())
        self.assertEqual(fixed["observations"]["ego"][0]["path"], str(self.ctx.dataset / "videos/ego.mp4"))
        self.assertEqual([p.name for p in (cwd / "Qwen/Qwen3-VL-4B-Instruct").iterdir()],
                         ["tokenizer.json"])
        config = json.loads((cwd / "configs/data/dozo.yaml").read_text().split("\n", 1)[1])
        self.assertEqual(config["data"]["params"]["train_datasets"]["std"], self.stats["std"])
        self.assertFalse((self.ctx.source / "xr1/assets/config.py").exists())

    def test_validation_checks_later_annotations_before_registration(self):
        later = self.annotation.parent / "second/episode.json"
        later.parent.mkdir()
        later.write_bytes(self.annotation.read_bytes())
        xr1.validate(self.ctx)
        del self.example["observations"]["ego"]
        later.write_text(json.dumps(self.example))
        with self.assertRaisesRegex(ValueError, "json/second/episode.json"):
            xr1.validate(self.ctx)

    def test_metrics_report_one_rank_and_one_update(self):
        events = []
        def record(step, **values):
            events.append((step, values))
        deps = {"lightning": SimpleNamespace(Callback=object),
                "native_metrics": SimpleNamespace(record=record)}
        with patch.dict(sys.modules, deps):
            observer = xr1.training_observer()
        trainer = SimpleNamespace(is_global_zero=False, global_step=1,
                                  callback_metrics={"train/loss": 0.5, "lr": 1e-4, "unrelated": 100})
        for primary in (False, True, True):
            trainer.is_global_zero = primary
            observer.on_train_batch_end(trainer, None, None, None, 0)
        self.assertEqual(events, [(1, {"loss": 0.5, "learning_rate": 1e-4})])

    def test_runtime_requires_matching_interpreter_headers(self):
        bad = SimpleNamespace(returncode=1, stderr="Python.h: No such file")
        with (patch.object(xr1.shutil, "which", return_value="/usr/bin/gcc"),
              patch.object(xr1.subprocess, "check_output", return_value="/usr/include/python3.12\n3\n12\n"),
              patch.object(xr1.subprocess, "run", return_value=bad) as compile_script):
            with self.assertRaisesRegex(ValueError, "requires C headers matching"):
                xr1.verify_runtime(self.ctx.python, self.ctx.source)
        program = compile_script.call_args.kwargs["input"]
        self.assertIn("PY_MINOR_VERSION != 12", program)
        self.assertIn("#include <Python.h>", program)

    def test_dataset_and_phase_boundaries(self):
        self.ctx.stage = "pretrain"
        with self.assertRaisesRegex(ValueError, "fine-tuning"):
            xr1.validate(self.ctx)
        self.ctx.stage = "finetune"
        self.example["observations"]["ego"][0]["path"] = "/etc/passwd"
        self.annotation.write_text(json.dumps(self.example))
        with self.assertRaisesRegex(ValueError, "inside the registered"):
            xr1.validate(self.ctx)
        self.annotation.write_text("null")
        with self.assertRaisesRegex(ValueError, "episode length"):
            xr1.validate(self.ctx)

    def test_release_labels_do_not_substitute_variants_or_training_stages(self):
        catalog = models()
        self.assertFalse(catalog["wall-oss-1"]["stages"])
        self.assertFalse(catalog["wall-oss-1"]["weights"])
        self.assertEqual(set(catalog["xiaomi-robotics-1"]["stages"]), {"finetune"})
        self.assertGreater(catalog["xiaomi-robotics-1"]["stages"]["finetune"]["min_total_memory_gib"], 24)
