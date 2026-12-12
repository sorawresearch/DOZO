"""Compute usage and placement rules: the GPU-hour ledger, who may read it, and saving rules against a revision."""

from datetime import datetime, timedelta
from concurrent.futures import Future, ThreadPoolExecutor
from threading import Event
from types import SimpleNamespace
from contextlib import closing
from unittest.mock import patch
import json
from pathlib import Path
import sys
import tempfile
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_workcell_entry as fixtures
import compute_api
from dozo.compute.registry import LOCAL, Registry, override_path

ACTION = {"X-Workcell-Action": "compute"}
T0 = 1_800_000_000  # Aligned to a minute.


def run(identity, state="running", workspace="lab", machine=LOCAL, started=T0, finished=None, gpus=1, gpu_index=0):
    return {"id": identity, "source": "vla", "kind": "Training", "state": state, "workspace": workspace, "machine": machine,
            "started_at": started, "finished_at": finished, "requests": {"gpus": gpus, "note": None}, "gpu_index": gpu_index}


class LedgerTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.reg = Registry(self.root)

    def test_compute_counts_linked_storage_but_never_a_linked_job(self):
        from dozo.robot_learning.evaluation import study_runs
        base = study_runs.directory(self.root)
        base.parent.mkdir(parents=True, exist_ok=True)
        storage = self.root / "storage"
        folder = storage / ("study-run-" + "a" * 32)
        folder.mkdir(parents=True)
        base.symlink_to(storage, target_is_directory=True)
        (storage / ("study-run-" + "b" * 32)).symlink_to(folder, target_is_directory=True)
        now = time.time()
        (folder / "job.json").write_text(json.dumps({
            "id": folder.name, "study_id": "test", "phase": "pilot", "workspace": "lab",
            "state": "succeeded", "created_at": now - 60, "finished_at": now,
        }))
        self.assertEqual(list(study_runs.run_records(self.root)), [])
        server = SimpleNamespace(launch_root=self.root)
        visible, unavailable = compute_api.dashboard_jobs(server, self.reg.config)
        self.assertFalse(unavailable)
        for rows in (compute_api.jobs(self.root, self.reg.config), visible):
            self.assertEqual([row["id"] for row in rows], [folder.name])

    def test_overlapping_dashboard_scans_recheck_grants_and_release_failed_reads(self):
        server = SimpleNamespace(launch_root=self.root)
        config = self.reg.config
        waiting = Event()

        class ObservedFuture(Future):
            def result(self, timeout=None):
                if not self.done():
                    waiting.set()
                return super().result(timeout)

        def scan(*args, dashboard):
            self.assertTrue(dashboard)
            self.assertTrue(waiting.wait(3))
            return [run("native", "running")], True

        with patch.object(compute_api, "Future", ObservedFuture), \
                patch.object(compute_api, "_scan_jobs", side_effect=scan) as scans, \
                patch.object(compute_api.ResourceCatalog, "job_grants", side_effect=[
                    {("vla", "native"): {"workspace": "lab"}}, {}]) as grants, ThreadPoolExecutor(2) as pool:
            results = list(pool.map(lambda _: compute_api.dashboard_jobs(server, config), range(2)))
        self.assertEqual((scans.call_count, grants.call_count), (1, 2))
        self.assertTrue(all(unavailable for _, unavailable in results))
        self.assertCountEqual([compute_api.redact(rows, {"workspace": "lab"})[0]["id"] for rows, _ in results],
                              ["native", None])
        with patch.object(compute_api, "_scan_jobs", side_effect=[OSError("interrupted"), ([], False)]):
            with self.assertRaises(OSError):
                compute_api.dashboard_jobs(server, config)
            self.assertEqual(compute_api.dashboard_jobs(server, config), ([], False))

    def test_lifecycle_and_telemetry_are_accounted_once_and_survive_a_restart(self):
        # Ten closed minutes on GPU 0: six at 80 % and four at 2 %, which counts as held but idle.
        for minute in range(11):
            self.reg.record(LOCAL, {"time": T0 + 60 * minute + 1, "cpu_percent": 5, "memory_used": 1,
                                    "gpus": [{"index": 0, "util": 80 if minute < 6 else 2, "memory_used": 1, "temperature": 50, "power": 100},
                                             {"index": 1, "util": 100, "memory_used": 1, "temperature": 50, "power": 100}]})
        rows = [run("vla-a"), run("vla-queued", state="queued", started=None), run("vla-cpu", gpus=0)]
        now = T0 + 630
        self.reg.account(rows, now)
        self.reg.account(rows, now)  # A second pass in the same minute adds nothing.
        [row] = self.reg.usage(0)
        self.assertEqual((row["job"], row["workspace"], row["machine"], row["start"], row["end"]), ("vla:vla-a", "lab", LOCAL, T0, now))
        self.assertEqual(row["sampled_s"], 600)
        self.assertAlmostEqual(row["busy_s"], 6 * 48 + 4 * 1.2)
        self.assertEqual(row["idle_s"], 240)
        # The run finishes; its finish time ends the interval and later minutes are not its own.
        self.reg.account([run("vla-a", state="succeeded", finished=T0 + 480)], T0 + 700)
        restarted = Registry(self.root)
        [row] = restarted.usage(0)
        self.assertEqual((row["end"], row["sampled_s"]), (T0 + 480, 480))
        # A run without a reported start counts from the first pass that saw it running.
        restarted.account([run("queue-b", started=None, gpu_index=None)], T0 + 900)
        restarted.account([run("queue-b", state="succeeded", started=None, finished=T0 + 1500, gpu_index=None)], T0 + 1600)
        started = {r["job"]: (r["start"], r["end"]) for r in restarted.usage(0)}
        self.assertEqual(started["vla:queue-b"], (T0 + 900, T0 + 1500))
        # Retention removes a run that ended before it.
        restarted.account([], T0 + 401 * 86400)
        self.assertEqual(restarted.usage(0), [])

    def test_closed_minutes_intersections_late_samples_and_concurrent_replays(self):
        def point(t, values):
            self.reg.record(LOCAL, {"time": T0 + t, "cpu_percent": 5, "memory_used": 1,
                                    "gpus": [{"index": i, "util": v, "memory_used": 1, "temperature": None, "power": None}
                                             for i, v in values.items()]})
        job = dict(run("multi", state="completed", started=T0+30, finished=T0+135, gpus=2), gpu_indices=[0, 1])
        point(1, {0: 100, 1: 0})
        point(122, {1: 40})
        self.reg.account([job], T0+200)
        [r] = self.reg.usage(0)
        self.assertEqual((r["sampled_s"], r["busy_s"], r["idle_s"]), (75, 36, 30))
        point(65, {0: 25})
        # The late minute can reach an already-terminal job outside the current queue snapshot.
        self.reg.account([], T0+220)
        restarted = Registry(self.root)
        with ThreadPoolExecutor(2) as pool:
            list(pool.map(lambda reg: reg.account([job], T0+240), (self.reg, restarted)))
        [row] = restarted.usage(0)
        self.assertEqual((row["sampled_s"], row["busy_s"], row["idle_s"]), (135, 51, 30))
        [part] = restarted.usage(T0+117, "lab", until=T0+130)
        self.assertEqual((part["sampled_s"], part["busy_s"]), (13, 4.75))
        # Later evidence for the other GPU in an already frozen minute fills only that missing card.
        point(68, {1: 50})
        self.reg.account([], T0+250)
        self.reg.account([], T0+260)
        [amended] = restarted.usage(0)
        self.assertEqual((amended["sampled_s"], amended["busy_s"], amended["idle_s"]), (195, 81, 30))
        # A stale concurrent running snapshot cannot resurrect an observed terminal run.
        restarted.account([dict(job, state="running", finished_at=None)], T0+999)
        self.assertEqual(restarted.usage(0)[0]["end"], T0+135)

    def test_running_job_advances_across_open_minutes(self):
        for t in (1, 61, 121):
            self.reg.record(LOCAL, {"time": T0+t, "cpu_percent": 0, "memory_used": 1,
                            "gpus": [{"index": 0, "util": 50, "memory_used": 1, "temperature": 40, "power": 1}]})
        job = run("continuous", started=T0+10)
        for now, sampled in ((50, 0), (75, 50), (120, 110), (125, 110), (200, 170)):
            self.reg.account([job], T0+now)
            [row] = self.reg.usage(0)
            self.assertEqual((row["sampled_s"], row["busy_s"], row["end"]), (sampled, sampled/2, T0+now))

    def test_numerical_settlement_covers_bursts_retries_and_concurrent_restarts(self):
        from dozo.training.queue import TrainingQueue
        queue = TrainingQueue(self.root)
        now = int(time.time())
        with queue._db(True) as db:
            for i in range(71):
                key = "train-" + format(i, "032x")
                db.execute("INSERT INTO jobs(id,version_id,dataset_digest,recipe,epochs,learning_rate,state,"
                           "created_at,updated_at,compute_device) VALUES(?,'v','d','linear',1,.1,'queued',?,?,'CUDA')",
                           (key, now-500, now-500))
                db.execute("UPDATE jobs SET state='running',attempts=1,updated_at=? WHERE id=?", (now-450, key))
                db.execute("UPDATE jobs SET state=?,updated_at=? WHERE id=?", ("failed" if i==0 else "completed", now-430, key))
                if i == 0:
                    db.execute("UPDATE jobs SET state='queued',updated_at=? WHERE id=?", (now-400, key))
                    db.execute("UPDATE jobs SET state='running',attempts=2,updated_at=? WHERE id=?", (now-100, key))
                    db.execute("UPDATE jobs SET state='completed',updated_at=? WHERE id=?", (now-90, key))
        peer = Registry(self.root)
        with ThreadPoolExecutor(2) as pool:
            list(pool.map(lambda reg: compute_api.account_jobs(reg, self.root), (self.reg, peer)))
        rows = peer.usage(0)
        self.assertEqual((len(rows), sum(r["end"] - r["start"] for r in rows)), (72, 71*20+10))
        self.assertGreater(peer.numerical_cursor(), 71)
        self.assertEqual(queue.usage_attempts(peer.numerical_cursor(), 0)[0], [])
        with closing(peer._db()) as db:
            db.execute("CREATE TRIGGER detect_replay BEFORE INSERT ON usage BEGIN SELECT RAISE(FAIL,'duplicate settlement'); END")
        compute_api.account_jobs(peer, self.root)

    def test_legacy_aggregates_are_preserved_and_unverified_samples_excluded(self):
        import sqlite3
        with tempfile.TemporaryDirectory() as directory:
            from dozo.compute.registry import SCHEMA
            path = Path(directory) / "var/dozo/compute/registry.sqlite3"
            path.parent.mkdir(parents=True)
            with closing(sqlite3.connect(path)) as db, db:
                db.executescript(SCHEMA)
                db.execute("INSERT INTO usage VALUES('vla:old','Training','lab','simulation',0,1,?,?,120,60,0,?)",
                           (T0, T0+60, T0+60))
            reg = Registry(directory)
            report = compute_api.usage_report(reg, 7, "lab", now=T0+120)
            self.assertEqual((report["sampled_hours"], report["legacy_unverified_jobs"]), (0, 1))
            self.assertGreater(report["total_hours"], 0)
            with closing(reg._db()) as db:
                self.assertEqual(db.execute("SELECT sampled_s FROM usage_v1").fetchone()[0], 120)

    def test_report_splits_runs_at_midnight_and_filters_by_workspace(self):
        midnight = datetime.now().replace(hour=0, minute=0, second=0, microsecond=0)
        start, end = (midnight - timedelta(hours=1)).timestamp(), (midnight + timedelta(hours=2)).timestamp()
        self.reg.account([run("night", state="succeeded", started=start, finished=end, gpus=2),
                          run("vision", state="succeeded", workspace="vision", started=start, finished=end)], end + 60)
        report = compute_api.usage_report(self.reg, 7, "lab", now=end + 60)
        self.assertEqual(report["workspaces"], ["lab"])
        self.assertEqual(report["total_hours"], 6)
        self.assertEqual([d["hours"].get("lab") for d in report["days"][-2:]], [2, 4])
        self.assertEqual(len(report["days"]), 7)
        everyone = compute_api.usage_report(self.reg, 7, None, now=end + 60)
        self.assertEqual(everyone["workspaces"], ["lab", "vision"])
        self.assertEqual(everyone["total_hours"], 9)
        self.assertEqual(everyone["machines"], [{"id": LOCAL, "name": "Simulation Computer", "hours": 9}])
        self.assertIn("lab,simulation,Simulation Computer,2.000", compute_api._csv(report).decode())


class UsageAccessTest(unittest.TestCase):
    setUp = fixtures.WorkcellEntryTest.setUp
    call = fixtures.WorkcellEntryTest.call

    def viewer(self, user, workspace):
        a = self.research.accounts
        a.manage("admin", {"action": "create_account", "user": user, "password": "portable member secret"})
        a.manage("admin", {"action": "create_workspace", "id": workspace, "name": workspace})
        a.manage("admin", {"action": "grant_workspace", "id": workspace, "subject_type": "user", "subject": user, "role": "viewer"})
        token = a.sign_in(user, "portable member secret")["token"]
        a.select_workspace(token, workspace)
        return token

    def usage(self, token, query="days=14"):
        status, headers, body = self.call(self.research, "/api/compute/usage?" + query, token=token)
        return status, headers, body

    def test_viewers_see_their_workspace_and_administrators_see_all(self):
        lab, other = self.viewer("member", "lab"), self.viewer("outsider", "other")
        now = time.time()
        reg = compute_api.registry(self.research)
        reg.account([run("lab-run", state="succeeded", started=now - 7200, finished=now - 3600),
                     run("vision-run", state="succeeded", workspace="vision", started=now - 7200, finished=now - 3600, gpus=2),
                     run("queue-run", state="succeeded", workspace=None, started=now - 7200, finished=now - 3600)], now)
        # A finished GPU study run reaches the ledger through the queue rows the page already reads.
        folder = self.root / "var/dozo/studies/runs" / ("study-run-" + "c" * 32)
        folder.mkdir(parents=True)
        (folder / "job.json").write_text(json.dumps({"id": folder.name, "study_id": "vision", "title": "Grasp reuse study", "phase": "confirm",
                                                     "workspace": "lab", "actor": "alice", "state": "succeeded", "created_at": now - 1900,
                                                     "started_at": now - 1800, "finished_at": now - 900, "needs_gpu": True}))
        # The background sampler writes the ledger. Refreshing the report is read-only.
        reg.account(compute_api.jobs(self.root, reg.config))
        with patch.object(reg, "account", side_effect=AssertionError("report attempted to settle usage")):
            status, _, body = self.usage(self.admin)
        self.assertEqual(status, 200, body)
        report = json.loads(body)
        self.assertTrue(report["all_workspaces"])
        self.assertEqual(report["workspaces"], ["", "lab", "vision"])
        self.assertAlmostEqual(report["total_hours"], 4.25, places=1)
        status, _, body = self.usage(lab)
        mine = json.loads(body)
        self.assertEqual((status, mine["workspaces"], mine["all_workspaces"]), (200, ["lab"], False))
        self.assertAlmostEqual(mine["total_hours"], 1.25, places=1)
        self.assertEqual({c["workspace"] for c in mine["cells"]}, {"lab"})
        status, _, body = self.usage(other)
        self.assertEqual((status, json.loads(body)["total_hours"], json.loads(body)["cells"]), (200, 0, []))
        status, headers, body = self.usage(lab, "days=7&format=csv")
        self.assertEqual((status, headers["Content-Type"]), (200, "text/csv; charset=utf-8"))
        self.assertIn("attachment", headers["Content-Disposition"])
        self.assertTrue(body.startswith(b"date,workspace,machine,machine_name,gpu_hours"))
        self.assertNotIn(b"vision", body)
        self.assertEqual(self.usage(self.admin, "days=9")[0], 400)
        self.assertEqual(self.usage(None)[0], 401)


class PlacementRulesTest(unittest.TestCase):
    setUp = fixtures.WorkcellEntryTest.setUp
    call = fixtures.WorkcellEntryTest.call
    viewer = UsageAccessTest.viewer

    def config(self, token=None):
        status, _, body = self.call(self.research, "/api/compute/state", token=token or self.admin)
        self.assertEqual(status, 200)
        return json.loads(body)["config"]

    def save(self, body, token=None, headers=ACTION):
        status, _, data = self.call(self.research, "/api/compute/settings", "POST", token=token or self.admin, data=body, headers=headers)
        return status, json.loads(data)

    def test_rules_save_against_a_revision_and_conflict_when_stale(self):
        member = self.viewer("member", "lab")
        before = self.config()
        self.assertEqual((before["night_window"]["start_hour"], before["scheduled"], before["placed"]), (20, ["studies"], ["studies"]))
        night = {"start_hour": 19, "end_hour": 7, "weekends": False}
        self.assertEqual(self.save({"revision": before["revision"], "night_window": night}, member)[0], 403)
        self.assertEqual(self.save({"revision": before["revision"], "night_window": night}, headers={})[0], 403)
        bad = {"start_hour": 8, "end_hour": 8, "weekends": True}
        self.assertEqual(self.save({"revision": before["revision"], "night_window": bad})[0], 400)
        self.assertEqual(self.save({"revision": before["revision"], "scheduled": ["training"]})[0], 400)
        self.assertEqual(self.save({"revision": before["revision"], "heartbeat_s": 1})[0], 400)
        status, saved = self.save({"revision": before["revision"], "night_window": night})
        self.assertEqual(status, 200, saved)
        self.assertNotEqual(saved["config"]["revision"], before["revision"])
        override = override_path(self.root)
        self.assertEqual(json.loads(override.read_text()), {"night_window": night})
        # Another administrator's edit of the old revision is refused and the saved rule stays.
        status, error = self.save({"revision": before["revision"], "scheduled": []})
        self.assertEqual(status, 409, error)
        after = self.config(member)
        self.assertEqual((after["night_window"], after["scheduled"], after["revision"]), (night, ["studies"], saved["config"]["revision"]))
        # Unscheduling studies keeps them off every registered machine.
        status, saved = self.save({"revision": after["revision"], "scheduled": []})
        self.assertEqual(status, 200, saved)
        reg = compute_api.registry(self.research)
        reg.join(reg.create_join("admin", "Bench", "server", {"accepts": ["studies"]})["code"], {})
        self.assertTrue(all(m["reason"] == "Studies are not scheduled on registered machines." for m in compute_api.candidates(self.research, "lab", False)))
        # Restoring the profile's values removes the override file.
        status, saved = self.save({"revision": saved["config"]["revision"], "night_window": before["night_window"], "scheduled": ["studies"]})
        self.assertEqual((status, override.exists(), saved["config"]["revision"]), (200, False, before["revision"]))
        actions = [r["action"] for r in self.research.accounts.directory("admin")["audit"]]
        self.assertIn("compute_settings", actions)


if __name__ == "__main__":
    unittest.main()
