"""Exercise clean-host recovery using application credentials, scoped records and model readers."""
import hashlib
import json
from pathlib import Path
import shutil
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

REPO = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(REPO / "web"), str(REPO / "web/tests")]

from accounts import Accounts
from resource_catalog import ResourceCatalog
from workspace_scope import Scope
from workbench_runs import record, current_job
from dozo.data import DatasetStore
from dozo.hub import provider
from dozo.hub.imports import Imports
from dozo.hub.worker import Worker
from dozo.training import TrainingQueue
from dozo.training.worker import run_once
from scripts.research_backup import backup, restore
import test_hub_imports as hub_fixture


class RecoveryDrill(unittest.TestCase):
    def test_recovered_study_keeps_its_request_key_and_both_revision_formats(self):
        import test_study_runs as fixtures
        from dozo.core.records import write_json
        from dozo.robot_learning.evaluation import study_runs

        fixture = fixtures.StudyRunTests()
        fixture.setUp()
        self.addCleanup(fixture.doCleanups)
        Accounts(fixture.root).bootstrap("admin", "disposable recovery passphrase")
        body = {"study_id": "coin-flip", "phase": "pilot", "request_id": "recover-study-key"}
        completed = fixture.wait(study_runs.launch(fixture.root, "alpha", "alice", body))
        self.assertEqual(completed["state"], "completed")
        self.assertEqual(completed["runtime_environment"]["code_revision"]["revision"], completed["code_revision"]["revision"])

        # Model an older release record that pinned the UI bundle and had no worker receipt.
        old = fixture.wait(fixture.launch(flips=3))
        old["code_revision"] = {"source": "release", "revision": "a" * 64, "dirty": False}
        old.pop("runtime_environment")
        write_json(study_runs.run_folder(fixture.root, old["id"]) / "job.json", old)
        with tempfile.TemporaryDirectory() as tmp:
            archive, recovered = (Path(tmp).resolve() / name for name in ("archive", "restored"))
            receipt = backup(fixture.root, archive)
            restore(archive, recovered, receipt["manifest_sha256"])
            replay = study_runs.launch(recovered, "alpha", "alice", body)
            self.assertEqual(replay, completed)
            for expected in (old, completed):
                folder, job = study_runs.get(recovered, "alpha", expected["id"])
                self.assertEqual(job, expected)
                self.assertEqual(study_runs.verify(folder, job), expected["artifact_sha256"])
            self.assertEqual(len(study_runs.runs(recovered, "alpha")), 2)

    def test_restore_roles_lineage_media_metrics_and_pinned_bytes(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            live, archive, recovered = base / "live", base / "backup", base / "recovered"
            live.mkdir()
            accounts = Accounts(live)
            admin_password = "disposable administrator passphrase"
            password = "disposable workspace passphrase"
            accounts.bootstrap("admin", admin_password)
            for workspace, user, role in (("labone", "editor", "editor"), ("labtwo", "reader", "viewer")):
                for change in (
                    dict(action="create_workspace", id=workspace, name=workspace),
                    dict(action="create_account", user=user, password=password),
                    dict(action="grant_workspace", id=workspace, subject=user, subject_type="user", role=role),
                ):
                    accounts.manage("admin", change)
            catalog = ResourceCatalog(live, accounts)
            runs = []
            for i in range(2):
                rid = f"web-mujoco-{i:012x}"
                folder = live / "var/runs" / rid
                folder.mkdir(parents=True)
                (folder / "result.json").write_text('{"status":"grasp_passed"}')
                shutil.copy2(REPO / "workbench/tests/fixtures/rollout-replay.mp4", folder / "replay.mp4")
                readings = [dict(t=j*0.1, height_mm=j+i, pads=2, table=False) for j in range(1, 20)]
                (folder / "trajectory.jsonl").write_text("".join(json.dumps(r) + "\n" for r in readings))
                catalog.record("run", rid, "labone", "editor")
                runs.append((dict(id=rid, state="finished", task="yellow_cube_grasp", simulator="mujoco"), folder))
            (live / "logs").mkdir()
            (live / "logs/historic-python").symlink_to("/usr/bin/python3")
            replay = runs[0][1] / "replay.mp4"
            store = DatasetStore(live)
            version = store.create("recovery drill", runs)["id"]
            queue = TrainingQueue(live)
            job = queue.enqueue(version, epochs=2)["id"]
            self.assertTrue(run_once(queue, "drill"))
            history, checkpoint = queue.metrics(job), queue.checkpoint(job)
            self.assertEqual(len(history), 2)
            catalog.record("dataset", version, "labone", "editor")
            catalog.record("training", job, "labone", "editor")
            hub = Imports(live)
            imp = hub.submit("labone", "editor", hub_fixture.BUNDLE)["id"]
            with patch.object(provider, "open_url", hub_fixture.Source().open):
                self.assertTrue(Worker(hub, catalog).run_one())

            durable = ("datasets/libero_spatial/episode.bin", "cache/scene-studio/model.usd",
                       "verification/operator-evidence.json")
            for name in durable:
                (live / name).parent.mkdir(parents=True)
                (live / name).write_bytes(name.encode())

            from dozo.core.node_policy import read_policy, save_policy
            from dozo.core.workspace_settings import WorkspaceSettings
            policy = save_policy(live, read_policy(live)["revision"], {"cpu_keep_warm_s":0, "studio_idle_s":2})
            defaults = WorkspaceSettings(live,"labone").save("training","defaults",{"default_epochs":2},None)
            result = backup(live, archive)
            with self.assertRaisesRegex(ValueError, "manifest differs"):
                restore(archive, recovered, "0" * 64)
            self.assertFalse(recovered.exists())
            receipt = restore(archive, recovered, result["manifest_sha256"])
            self.assertEqual(receipt["files_and_directories"], result["files_and_directories"])
            self.assertEqual((archive.stat().st_mode & 0o777, recovered.stat().st_mode & 0o777), (0o700, 0o700))
            self.assertEqual(read_policy(recovered), policy)
            self.assertEqual(WorkspaceSettings(recovered,"labone").get("training",defaults), {"default_epochs":2})
            self.assertTrue((recovered / "logs/historic-python").is_symlink())
            with self.assertRaises(FileExistsError):
                restore(archive, recovered)
            for name in durable:
                self.assertEqual((recovered / name).read_bytes(), name.encode())
            recovered_accounts = Accounts(recovered)
            self.assertTrue(recovered_accounts.sign_in("admin", admin_password)["admin"])
            holder = SimpleNamespace(server=SimpleNamespace(launch_root=recovered, accounts=recovered_accounts))
            editor = Scope(holder, recovered_accounts.sign_in("editor", password), "labone")
            reader = Scope(holder, recovered_accounts.sign_in("reader", password), "labtwo")
            self.assertTrue(editor.editor)
            self.assertFalse(reader.editor)
            for kind, key in (("run", runs[0][0]["id"]), ("dataset", version), ("training", job)):
                self.assertTrue(editor.visible(kind, key))
                self.assertFalse(reader.visible(kind, key))
            self.assertEqual(record(recovered, runs[0][0]["id"], current_job(recovered))["state"], "finished")
            self.assertEqual((recovered / replay.relative_to(live)).read_bytes(), replay.read_bytes())
            self.assertTrue(DatasetStore(recovered).verify(version)["ok"])
            self.assertEqual(TrainingQueue(recovered).metrics(job), history)
            self.assertEqual(TrainingQueue(recovered).checkpoint(job), checkpoint)
            stream, entry, _ = Imports(recovered).open_file("labone", imp, "weights.safetensors")
            with stream:
                self.assertEqual(hashlib.sha256(stream.read()).hexdigest(), entry["sha256"])
            with self.assertRaises(KeyError):
                Imports(recovered).open_file("labtwo", imp, "weights.safetensors")
            (archive / "data" / replay.relative_to(live)).write_bytes(b"damaged")
            with self.assertRaisesRegex(ValueError, "inventory"):
                restore(archive, base / "damaged")
            self.assertFalse((base / "damaged").exists())
            print("Recovery drill:", json.dumps({**receipt, "bytes": result["bytes"],
                                                  "roles": 3, "verified_training_epochs": len(history)}))
