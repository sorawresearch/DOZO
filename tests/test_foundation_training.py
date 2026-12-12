"""Check native model admission, workspace lineage and format-preserving run management."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from textwrap import dedent
import unittest
from unittest.mock import Mock, patch

from dozo.core.research_config import ConfigChanged, research_config
from dozo.training import checkpoints, vla_runs as runs
from dozo.robot_learning.training.publisher import assets, native_metrics, registry, runner


class FoundationTraining(unittest.TestCase):
    def test_cli_can_still_bind_a_local_dataset_without_a_hub_import(self):
        from dozo.robot_learning.training.publisher.__main__ import main
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            folder = root / "episodes"
            folder.mkdir()
            (folder / "samples").write_bytes(b"native data")
            args = ["publisher", "--root", str(root), "bind", "pi05", "--stage", "finetune",
                    "--workspace", "lab", "--id", "local", "--label", "Local", "--dataset", str(folder)]
            with patch.object(sys, "argv", args), patch.object(registry, "adapter"), patch("builtins.print"):
                main()
            binding = registry.read_binding(root, "lab", "pi05", "finetune", "local")
            self.assertEqual((binding["path"], binding["digest"]), (str(folder), registry.dataset_identity(folder)))

    def test_registration_matrix(self):
        models = registry.models()
        self.assertEqual({m: set(v["stages"]) for m, v in models.items()}, {
            "wall-oss-1": set(), "xiaomi-robotics-1": {"finetune"}, "pi05": {"finetune"},
            "molmoact2": {"pretrain", "finetune"}})
        self.assertFalse(models["wall-oss-1"]["weights"])
        for model in models.values():
            if model["stages"]:
                self.assertTrue(callable(registry.adapter(model).prepare))
        self.assertNotEqual(models["molmoact2"]["stages"]["pretrain"]["weight"],
                            models["molmoact2"]["stages"]["finetune"]["weight"])

    def test_native_run(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            home = root / "official"
            dataset = root / "episodes"
            dataset.mkdir()
            (dataset / "samples").write_bytes(b"native example")
            source = root / "publisher"
            source.mkdir()
            subprocess.run(["git", "init", "-q", str(source)], check=True)
            (source / "train.py").write_text(
                "from pathlib import Path\nimport sys\n"
                "out = Path(sys.argv[1]) / 'step-1'\nout.mkdir()\n"
                "(out / 'weights').write_bytes(Path(sys.argv[2], 'samples').read_bytes())\n"
            )
            subprocess.run(["git","-C",source,"add","train.py"], check=True)
            subprocess.run(["git","-C",source,"-c","user.email=fixture@example.org","-c","user.name=Fixture",
                            "-c","commit.gpgSign=false","commit","-qm","native trainer"],check=True)
            revision = subprocess.check_output(["git","-C",source,"rev-parse","HEAD"],text=True).strip()
            weight = {"provider":"hf","id":"base","repo":"fixture/native","revision":"a"*40,"description":"Fixture","url":"https://example.org"}
            stage = {"weight":"base","min_gpus":1,"max_gpus":1,"hardware":"One CUDA device","checkpoint_globs":["*/weights"]}
            stage.update(job_parameters=["steps"], sample_settings={"steps": 1})
            model = {"id":"native","label":"Native model","description":"Fixture","source":{"url":str(source),"revision":revision},
                     "weights":[weight],"stages":{"pretrain":stage}}
            tree = assets.prepare_source(home,model)
            self.assertEqual(tree,assets.source_path(home,model))
            venv = home / "environments/native" / revision
            (venv/"bin").mkdir(parents=True)
            (venv/"bin/python").symlink_to(sys.executable)
            (venv/".dozo-runtime.json").write_text(json.dumps({"revision":revision}))
            version = assets.weight_path(home,model,weight)
            version.mkdir(parents=True)
            payload = b"official"
            (version/"model").write_bytes(payload)
            sha=hashlib.sha256(payload).hexdigest()
            entries=[dict(path="model",size=len(payload),algorithm="sha256",digest=sha,sha256=sha)]
            (version/assets.RECEIPT).write_text(json.dumps(dict(repo=weight["repo"],revision=weight["revision"],
                                                 files=entries,inventory_sha256=assets.content_id(entries))))
            path=registry.binding_directory(root,"team-a","native","pretrain")
            path.mkdir(parents=True)
            binding=dict(id="training-set",label="Training set",model="native",stage="pretrain",workspace="team-a",
                         path=str(dataset),digest=registry.dataset_identity(dataset),settings={})
            (path/"training-set.json").write_text(json.dumps(binding))
            devices=[dict(index=0,uuid="GPU-fixture",name="fixture",ready=True,memory_mib=24576)]
            class Native:
                @staticmethod
                def validate(ctx):
                    if not (ctx.dataset/"samples").exists(): raise ValueError("Missing samples")
                @staticmethod
                def prepare(ctx):
                    return [ctx.python,ctx.source/"train.py",ctx.output,ctx.dataset],{},ctx.source
            cfg=research_config()
            key="native.pretrain"
            profiles={"gpu_index":0,"execution":{"default_wall_time_s":120,"max_wall_time_s":600},"recipes":[],
                      "suites":[],"metrics":[],"python":sys.executable}
            protocols={key:dict(model=model,stage="pretrain",home=str(home))}
            rev=runs.digest([profiles,protocols])
            body=dict(kind="foundation",recipe=key,dataset_id="training-set",gpu_indices=[0],parameters={'steps': 2})
            with (patch.object(runs,"catalog",return_value=(profiles,protocols,rev)),
                  patch.object(runs.gpu_devices,"inventory",return_value=devices), patch.object(registry,"adapter",return_value=Native())):
                ready=registry.preflight(root,"team-a",model,"pretrain","training-set",devices=devices,home=home)
                self.assertTrue(ready["ready"],ready)
                with self.assertRaises(KeyError):
                    runs.launch(root,body,rev,cfg,None,workspace="team-b")
                with self.assertRaises(ConfigChanged):
                    runs.launch(root,body,"stale",cfg,None,workspace="team-a")
                for changes in ({"dataset": "/other"}, {"steps": True}, {"steps": 1.25}, {"steps": 10**100}):
                    with self.assertRaises(ValueError):
                        runs.launch(root, {**body, "parameters": changes}, rev, cfg, None, workspace="team-a")
                # Real subprocesses still validate Git revisions. Intercept only the asynchronous supervisor.
                real_popen = subprocess.Popen
                def spawn(argv, *args, **kwargs):
                    if "dozo.training.vla_runs" in argv:
                        return Mock()
                    return real_popen(argv, *args, **kwargs)
                with patch.object(runs.subprocess, "Popen", side_effect=spawn):
                    job=runs.launch(root,body,rev,cfg,None,workspace="team-a")
                folder=runs.run_path(root,job["id"])
                def train(args, directory, env, leases, grace, wall_time):
                    with patch.dict(os.environ,env):
                        runner.train(runs.read(directory/"config.json"), directory)
                    return True
                with patch.object(runs,"run_command",side_effect=train):
                    self.assertTrue(runs.execute(root,job["id"],sys.executable,[]),runs.read(folder/"job.json"))
                item=runs.detail(root,job["id"])
                self.assertEqual(item["report"]["dataset_sha256"],binding["digest"])
                self.assertEqual(item["report"]["settings"], {"steps": 2})
                self.assertEqual(registry.read_binding(root,"team-a","native","pretrain","training-set")["settings"], {})
                self.assertIn("checkpoint/step-1/weights",item["artifact_links"])
                self.assertEqual(runs.resource(folder,item,"checkpoint/step-1/weights").read_bytes(),b"native example")
                with self.assertRaises(ValueError): runs.checkpoint(folder)
                card,=checkpoints.index(root,cfg)
                self.assertEqual(card["kind"],"foundation")
                checkpoints.update(root,cfg,job["id"],dict(revision=0,digest=item["artifact_digest"],changes={"trashed":True}))
                checkpoints.update(root,cfg,job["id"],dict(action="purge",confirmation=job["id"],revision=1,
                                                          digest=item["artifact_digest"],bytes=len(b"native example")))
                self.assertFalse((folder/"checkpoint").exists())
                # The worker verifies actual file content even when size and receipt still match.
                (version/"model").write_bytes(b"tampered")
                with self.assertRaisesRegex(ValueError,"digest"):
                    assets.check_weight(version,weight,full=True)


    def test_native_metrics_import_with_safe_python_path(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            inherited = root / "parent-only"
            inherited.mkdir()
            (inherited / "fixture_parent_module.py").write_text("VALUE = 1\n")
            upstream = [root / "publisher", root / "publisher-dependency"]
            for directory, module in zip(upstream, ("fixture_policy", "fixture_data")):
                directory.mkdir()
                (directory / (module + ".py")).write_text("VALUE = 0.25\n")
            # A same-named publisher module must not override the platform's metrics writer.
            (upstream[0] / "native_metrics.py").write_text("PUBLISHER_MODULE = True\n")
            script = root / "trainer.py"
            script.write_text(dedent("""\
                import importlib
                import importlib.util
                from pathlib import Path
                import sys
                import native_metrics

                assert sys.flags.safe_path
                assert Path(native_metrics.__file__).resolve() == Path(sys.argv[2])
                assert importlib.util.find_spec("fixture_parent_module") is None
                loss = sum(importlib.import_module(name).VALUE for name in sys.argv[3:])
                native_metrics.record(1, train_loss=loss)
                Path(sys.argv[1], "weights").write_bytes(b"checkpoint")
            """))
            stage = {"weight": "base", "checkpoint_globs": ["weights"]}
            model = {"id": "fixture", "label": "Fixture", "source": {"revision": "fixture"},
                     "weights": [{"id": "base", "revision": "weights"}], "stages": {"finetune": stage}}
            binding = {"id": "data", "path": str(root), "digest": "data", "settings": {}}
            protocol = {"model": model, "stage": "finetune", "home": str(root), "binding": binding}
            parent_env = {"DOZO_TRAINING_WORLD_SIZE": "1", "PYTHONSAFEPATH": "1",
                          "PYTHONPATH": str(inherited), "RANK": "0"}

            # pi05 supplies no module path. MolmoAct supplies its trainer and LeRobot directories.
            for name, paths, modules in [("plain", [], []), ("with-adapter", upstream, ["fixture_policy", "fixture_data"])]:
                with self.subTest(name=name):
                    job = root / name
                    job.mkdir()
                    extra = {"PYTHONPATH": os.pathsep.join(map(str, paths))} if paths else {}
                    native = Mock()
                    native.prepare.return_value = (
                        [sys.executable, str(script), str(job / "native"), str(Path(native_metrics.__file__).resolve()), *modules],
                        extra, job,
                    )
                    with (patch.dict(os.environ, parent_env), patch.object(registry, "adapter", return_value=native),
                          patch.object(registry, "verify_inputs")):
                        try:
                            runner.train(protocol, job)
                        except subprocess.CalledProcessError as exc:
                            self.fail(f"Native Python exited {exc.returncode}: {(job / 'native.log').read_text()}")
                    self.assertEqual(runs.metric_history(job / "metrics.jsonl"),
                                     [{"step": 1, "train_loss": 0.25 * len(modules)}])

    def test_weight_registration_requires_the_entire_official_inventory(self):
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory).resolve()
            payload = b"model"
            sha = hashlib.sha256(payload).hexdigest()
            rows = [{"path": name, "size": len(payload), "algorithm": "sha256", "digest": sha, "sha256": sha}
                    for name in ("weights", "tokenizer")]
            weight = {"repo": "fixtures/weights", "revision": "a"*40, "id": "weights",
                      "publisher_inventory_sha256": assets.content_id(sorted([r["path"], len(payload), "sha256", sha] for r in rows))}
            for item in rows:
                (folder / item["path"]).write_bytes(payload)
            def receipt(entries):
                data = {"files": entries, "inventory_sha256": assets.content_id(entries),
                        "repo": weight["repo"], "revision": weight["revision"]}
                (folder / assets.RECEIPT).write_text(json.dumps(data))
            receipt(rows)
            self.assertEqual(assets.check_weight(folder, weight, full=True), assets.content_id(rows))
            receipt(rows[:1])
            with self.assertRaisesRegex(ValueError, "inventory"):
                assets.check_weight(folder, weight)

    def test_rank_zero_metrics_preserve_publisher_step_and_nulls(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "metrics.jsonl"
            with patch.dict(os.environ, {"DOZO_METRICS_PATH": str(path), "RANK": "0"}):
                native_metrics.record(0, flow_loss=0.125)
                native_metrics.record(1, flow_loss=float("nan"), grad_norm=3)
                with patch.dict(os.environ, {"RANK": "1"}):
                    native_metrics.record(1, flow_loss=12)
            self.assertEqual(runs.metric_history(path), [
                {"step": 0, "flow_loss": 0.125}, {"step": 1, "flow_loss": None, "grad_norm": 3.0}])
