"""The directory and independent workspace stores must agree on which workspaces are empty."""
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import sys
from threading import Event
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "web"), str(ROOT / "tests")]
import fixture_study_coin_flip as coin
import test_workcell_entry as fixture
from test_rsi_api import body as line_settings
from dozo.core import research_components
from dozo.core.records import write_json
from dozo.core.workspace_settings import WorkspaceSettings
from dozo.model_arena import jobs
from dozo.robot_learning.evaluation import study_registry, study_runs
from dozo.robot_learning.rsi import profile, store
from dozo.scenes.worlds import WorldStore
from resource_catalog import ResourceCatalog

RUN = {"study_id": "coin-flip", "phase": "pilot", "queue": True}
SWEEP = {**RUN, "vary": {"seed": [1, 2]}}


class WorkspaceRetirementTests(unittest.TestCase):
    call = fixture.WorkcellEntryTest.call

    def setUp(self):
        fixture.WorkcellEntryTest.setUp(self)
        self.accounts = self.research.accounts
        self.catalog = ResourceCatalog(self.root, self.accounts)
        source = self.root / "studies.json"
        write_json(source, coin.registry())
        self.enterContext(patch.object(study_registry, "SOURCE", source))
        self.enterContext(patch.object(study_runs, "dispatch", return_value=[]))
        for name in ("alpha", "beta"):
            self.manage("create_workspace", id=name, name=name)
        self.accounts.select_workspace(self.admin, "alpha")

    def manage(self, action, **body):
        return self.accounts.manage("admin", {"action": action, **body})

    def submit(self, route, data, token=None):
        headers = {"X-Workcell-Action": "study", "X-Dozo-Workspace": "alpha",
                   "X-Dozo-Study-Config": study_registry.catalog(self.root, "alpha")[2]}
        status, _, raw = self.call(self.research, "/api/studies/" + route, "POST",
                                   token=token or self.admin, headers=headers, data=data)
        return status, json.loads(raw)

    def blocked(self, workspace="alpha"):
        with self.assertRaisesRegex(ValueError, "still owns resources"):
            self.manage("delete_workspace", id=workspace)
        self.assertTrue(self.accounts.valid_owner(workspace, "admin"))

    def test_local_foundation_dataset_registration_blocks_retirement(self):
        folder = self.root / "var/dozo/foundation/bindings/alpha/model/finetune"
        folder.mkdir(parents=True)
        write_json(folder / "local.json", {"workspace": "alpha"})
        self.blocked()
        self.manage("delete_workspace", id="beta")

    def test_web_launch_uses_the_per_run_report_as_its_publication_point(self):
        from simulation_profile import configured_catalog
        from simulation_catalog import get_catalog
        self.enterContext(configured_catalog())
        self.enterContext(patch.object(fixture.Research, "gpu_status", return_value={"ready": True}))
        child = self.enterContext(patch("preview_server.subprocess.Popen", side_effect=OSError("Cannot spawn")))
        (self.root / "logs").mkdir(exist_ok=True)

        def launch(workspace):
            headers = {"X-Workcell-Action": "launch", "X-Dozo-Workspace": workspace,
                       "X-Dozo-Sim-Config": get_catalog()["revision"]}
            return self.call(self.research, "/api/launch", "POST", token=self.admin,
                             headers=headers, data={"preset": "mujoco"})[0]

        observed = []

        def interrupt(logs, run):
            self.assertTrue((logs / (run["id"] + ".launch.json")).exists())
            self.blocked()
            observed.append(self.catalog.entry("run", run["id"])["publication"])
            raise OSError("Cannot write report")

        with patch("preview_server.publish_submission", interrupt), patch.object(self.research, "handle_error"):
            self.assertEqual(launch("alpha"), 500)
        self.assertEqual(observed, ["preparing"])
        child.assert_not_called()
        self.manage("delete_workspace", id="alpha")
        [failed] = self.catalog.entries("alpha", "run").values()
        self.assertEqual(failed["publication"], "failed")

        self.accounts.select_workspace(self.admin, "beta")
        self.assertEqual(launch("beta"), 503)
        child.assert_called_once()
        [saved] = self.catalog.entries("beta", "run").values()
        self.assertFalse(saved["archived"])
        report = json.loads((self.root / "logs" / (saved["id"] + ".json")).read_bytes())
        self.assertEqual((report["id"], report["state"]), (saved["id"], "failed"))
        self.blocked("beta")
        child.side_effect = None
        self.assertEqual(launch("beta"), 202)
        run_id = json.loads((self.root / "logs/web-simulation.json").read_bytes())["id"]
        path = "/api/runs/" + run_id + "/status"
        self.assertEqual(self.call(self.research, path, token=self.admin)[0], 200)
        self.accounts.select_workspace(self.admin, "legacy")
        self.assertEqual(self.call(self.research, path, token=self.admin)[0], 404)

    def test_waiting_sweep_and_archived_registry_remain_accessible(self):
        self.manage("create_account", user="member", password="temporary test password")
        def grant(role):
            self.manage("grant_workspace", id="alpha", subject_type="user", subject="member", role=role)
        grant("viewer")
        token = self.accounts.sign_in("member", "temporary test password")["token"]
        self.assertEqual(self.submit("sweeps", SWEEP, token)[0], 403)
        grant("editor")
        status, sweep = self.submit("sweeps", SWEEP, token)
        self.assertEqual(status, 202, sweep)
        self.assertEqual(sweep["counts"], {"waiting": 2})
        self.blocked()
        self.assertTrue(self.accounts.valid_owner("alpha", "member"))
        self.assertEqual(study_runs.sweep_detail(self.root, "alpha", sweep["id"]), sweep)
        self.assertFalse(self.catalog.has_resources("beta"))
        study_registry.save_study(self.root, "beta", "admin", dict(coin.STUDY, id="saved"), None)
        study_registry.archive_study(self.root, "beta", "saved", True, 1)
        self.blocked("beta")

    def test_standalone_run_survives_retirement_checks_without_status_polling(self):
        with patch.object(study_runs, "_start", side_effect=study_runs.ConfigChanged("busy")):
            status, job = self.submit("runs", RUN)
        self.assertEqual((status, job["state"]), (202, "waiting"))
        with patch.object(study_runs, "status", side_effect=AssertionError("unexpected supervisor poll")):
            self.blocked()
            self.manage("delete_workspace", id="beta")
        study_runs.cancel(self.root, "alpha", job["id"])
        self.blocked()

    def test_linked_study_volume_protects_owner_without_following_individual_links(self):
        runs = study_runs.directory(self.root)
        runs.mkdir(parents=True, exist_ok=True)
        volume = runs.rename(self.root / "study-volume")
        runs.symlink_to(volume, target_is_directory=True)
        target = self.root / "other-run"
        target.mkdir()
        (target / "job.json").write_text('{"workspace":"beta"}')
        (runs / ("study-run-" + "1" * 32)).symlink_to(target, target_is_directory=True)
        job = runs / ("study-run-" + "2" * 32)
        job.mkdir()
        (job / "job.json").write_text('{"workspace":"alpha"}')
        self.assertFalse(study_runs.has_records(self.root, "beta"))
        self.blocked()
        volume.rename(self.root / "offline-volume")
        with self.assertRaisesRegex(ValueError, "Could not verify ownership"):
            self.manage("delete_workspace", id="alpha")
        self.assertTrue(self.accounts.valid_owner("alpha", "admin"))

    def test_preparing_sweep_protects_workspace_before_its_first_run(self):
        entered, resume = Event(), Event()
        create = study_runs._create

        def hold(*args, **kwargs):
            entered.set()
            self.assertTrue(resume.wait(3))
            return create(*args, **kwargs)

        with patch.object(study_runs, "_create", hold), ThreadPoolExecutor(1) as pool:
            request = pool.submit(self.submit, "sweeps", SWEEP)
            try:
                self.assertTrue(entered.wait(3))
                self.blocked()
            finally:
                resume.set()
            self.assertEqual(request.result()[0], 202)

    def test_retirement_wins_after_session_check_before_admission(self):
        from study_api import read_body
        def retire(*args):
            self.manage("delete_workspace", id="alpha")
            return read_body(*args)
        with patch("study_api.read_body", retire):
            self.assertEqual(self.submit("sweeps", SWEEP)[0], 403)
        self.assertFalse(self.catalog.has_resources("alpha"))
        self.assertFalse(self.accounts.valid_owner("alpha", "admin"))

    def test_rsi_line_before_generation_survives_component_removal(self):
        (self.root / research_components.RECEIPT).parent.mkdir(parents=True, exist_ok=True)
        write_json(self.root / research_components.RECEIPT, {"schema_version": 1, "enabled": ["rsi"]})
        status, _, raw = self.call(self.research, "/api/rsi/lines", "POST", token=self.admin,
                                   headers={"X-Workcell-Action": "rsi", "X-Dozo-RSI-Config": profile.revision()},
                                   data=line_settings())
        self.assertEqual(status, 202, raw)
        (self.root / research_components.RECEIPT).unlink()
        self.blocked()
        self.assertEqual(store.read(self.root, "alpha", json.loads(raw)["id"])["generation"], 0)
        self.manage("delete_workspace", id="beta")

    def test_templates_calibrations_and_inflight_arena_reads(self):
        WorkspaceSettings(self.root, "alpha").save("simulation", "example", {"example": {}}, None)
        self.blocked()
        self.assertFalse(self.catalog.has_resources("beta"))
        WorldStore(self.root, "beta").save_fit({}, dict(schema="test", input_sha256="f"*64,
                                                       source="fixture", origin="simulated", accepted=False))
        self.blocked("beta")
        self.manage("create_workspace", id="arena", name="Arena")
        with patch.object(jobs, "kick"):
            jobs.create(self.root, "arena", "admin", {"source_url": "https://example.org/results.csv"})
        self.blocked("arena")
