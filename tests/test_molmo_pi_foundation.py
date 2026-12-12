"""Exercise native stage contracts without requiring accelerator packages on the web host."""
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest

from dozo.robot_learning.policies.vla.molmoact2 import molmoact2_adapter as molmoact2
from dozo.robot_learning.policies.vla.pi05 import pi05_adapter as pi05
from dozo.robot_learning.training.publisher.registry import models


class NativeTrainingContracts(unittest.TestCase):
    def setUp(self):
        scratch = TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        self.catalog = models()

    def context(self, model, stage):
        recipe = self.catalog[model]["stages"][stage]
        assets = {name: self.root / "weights" / name
                  for name in (recipe["weight"], *recipe.get("required_weights", []))}
        return SimpleNamespace(
            source=self.root / "code", weights=assets[recipe["weight"]], assets=assets,
            python=self.root / "venv/bin/python", stage=stage, gpus=1, dataset=self.root / "dataset",
            output=self.root / "job/native", settings=recipe["sample_settings"].copy(),
            dataset_features=recipe.get("dataset_features", {}),
            required_dataset_repos=("allenai/droid_lerobot", "test/second") if stage == "pretrain" else ())

    def populate(self, root, meta, files):
        (root / "meta").mkdir(parents=True)
        (root / "meta/info.json").write_text(json.dumps(meta))
        for name in files:
            path = root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b"fixture")

    def robot_dataset(self, root):
        features = {"observation.images.front": {"dtype": "image"}, "action": {"shape": [7]},
                    "observation.state": {"shape": [8]}}
        self.populate(root, {"features": features, "codebase_version": "v3.0"},
                      ["meta/tasks.parquet", "meta/episodes/chunk-000/file-000.parquet",
                       "data/chunk-000/file-000.parquet"])
        stats = {k: {"q01": [-1] * n, "q99": [1] * n} for k, n in [("action", 7), ("observation.state", 8)]}
        (root / "meta/stats.json").write_text(json.dumps(stats))

    def test_pi05_uses_v2_local_inputs_and_native_checkpoint(self):
        ctx = self.context("pi05", "finetune")
        meta = {"codebase_version": "v2.1", "total_frames": 8, "features": {
            "state": {"shape": [8], "dtype": "float32"}, "actions": {"shape": [7], "dtype": "float32"},
            "image": {"dtype": "image"}, "wrist_image": {"dtype": "video"}}}
        self.populate(ctx.dataset, meta, ["meta/episodes.jsonl", "meta/tasks.jsonl",
                      "meta/episodes_stats.jsonl", "data/chunk-000/episode_000000.parquet"])
        cmd, env, cwd = pi05.prepare(ctx)
        self.assertEqual(cwd, ctx.source)
        self.assertEqual(cmd[:2], [str(ctx.python), str(Path(pi05.__file__).resolve())])
        self.assertEqual(json.loads(cmd[2])["weights"], str(ctx.weights))
        self.assertEqual(env["JAX_PLATFORMS"], "cuda")
        self.assertEqual(env["HF_HUB_OFFLINE"], "1")
        self.assertEqual(set(self.catalog["pi05"]["stages"]), {"finetune"})
        ctx.stage = "pretrain"
        with self.assertRaisesRegex(ValueError, "fine-tuning"):
            pi05.prepare(ctx)
        ctx.stage = "finetune"
        meta["features"]["actions"]["shape"] = [8]
        (ctx.dataset / "meta/info.json").write_text(json.dumps(meta))
        with self.assertRaisesRegex(ValueError, "actions"):
            pi05.validate(ctx)
        meta["codebase_version"] = "v3.0"
        (ctx.dataset / "meta/info.json").write_text(json.dumps(meta))
        with self.assertRaisesRegex(ValueError, "v2"):
            pi05.validate(ctx)
        recipe = self.catalog["pi05"]["stages"]["finetune"]
        self.assertGreater(recipe["memory_by_setting"]["min_total_memory_gib"]["full"], 24)
        self.assertLessEqual(recipe["memory_by_setting"]["min_total_memory_gib"]["lora"], 24)

    def test_molmoact2_accepts_a_single_pinned_hub_dataset(self):
        ctx = self.context("molmoact2", "finetune")
        self.robot_dataset(ctx.dataset)
        _, env, _ = molmoact2.prepare(ctx)
        root = Path(env["LEROBOT_DATA_ROOT"])
        self.assertEqual((root / ctx.settings["repo_id"]).resolve(), ctx.dataset.resolve())
        self.assertFalse(root.is_relative_to(ctx.output))
        self.assertFalse(any(p.is_symlink() for p in ctx.dataset.rglob("*")))

    def test_molmoact2_schedules_distinct_objectives_and_explicit_local_tokenizers(self):
        for stage in ("pretrain", "finetune"):
            with self.subTest(stage=stage):
                ctx = self.context("molmoact2", stage)
                if stage == "pretrain":
                    for repo in ctx.required_dataset_repos:
                        self.robot_dataset(ctx.dataset / repo)
                else:
                    self.robot_dataset(ctx.dataset / "lab/arm-a")
                argv, env, cwd = molmoact2.prepare(ctx)
                self.assertIn("--nproc-per-node=1", argv)
                self.assertIn(str(ctx.assets["qwen-tokenizer"]), argv)
                self.assertIn(str(ctx.weights), argv)
                self.assertIn("--save_final_unsharded_checkpoint=true", argv)
                self.assertEqual(cwd, ctx.source / "experiments")
                self.assertEqual(env["HF_HUB_OFFLINE"], "1")
                self.assertEqual(Path(env["LEROBOT_DATA_ROOT"]), ctx.dataset)
                self.assertFalse(Path(env["HF_HOME"]).is_relative_to(ctx.output))
                if stage == "pretrain":
                    self.assertIn("--action_format=discrete", argv)
                    self.assertIn("--discrete_action_tokenizer=" + str(ctx.assets["fast-tokenizer"]), argv)
                    self.assertIn("--add_action_expert=false", argv)
                    self.assertEqual(ctx.weights.name, "er")
                else:
                    self.assertIn("--ft_action_expert=true", argv)
                    self.assertIn("--ft_vlm=false", argv)
                    self.assertEqual(ctx.weights.name, "base")
                    ctx.settings["repo_id"] = "../other-workspace"
                    with self.assertRaisesRegex(ValueError, "repository ID"):
                        molmoact2.validate(ctx)

    def test_molmoact2_pretrain_requires_the_published_mixture_or_a_validated_custom_binding(self):
        ctx = self.context("molmoact2", "pretrain")
        self.robot_dataset(ctx.dataset / ctx.required_dataset_repos[0])
        with self.assertRaisesRegex(ValueError, "test/second"):
            molmoact2.validate(ctx)
        other = ctx.dataset / ctx.required_dataset_repos[1]
        self.robot_dataset(other)
        (other / "meta/stats.json").write_text("{}")
        with self.assertRaisesRegex(ValueError, "q01"):
            molmoact2.validate(ctx)
        self.assertEqual(self.catalog["molmoact2"]["stages"]["pretrain"]["required_dataset_manifest"]["count"], 1963)
        ctx.settings["batch_size"] = 3
        with self.assertRaisesRegex(ValueError, "divisible"):
            molmoact2.validate(ctx)
