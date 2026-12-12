"""The notification log: dedupe, retention, access by workspace, preferences, and study runs and sweeps announcing themselves."""
from concurrent.futures import ThreadPoolExecutor
import json
import threading
from unittest.mock import patch
from pathlib import Path
import sys
import tempfile
import time
import unittest

TESTS = Path(__file__).resolve().parent
sys.path.insert(0, str(TESTS))
from dozo.core import notifications
from dozo.robot_learning.evaluation import study_runs
import test_study_runs


def event(store, key, workspace="lab", kind="finished", at=None):
    return store.add(key, kind, "success", "Run completed · " + key, "detail", workspace, "?run=x#studies", {"type": "study-run", "id": key}, at)


class StoreTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.config = {**notifications.settings(), "max_events_per_workspace": 3}
        self.store = notifications.Notifications(self.root, self.config)

    def test_shipped_settings_are_valid(self):
        config = notifications.settings()
        self.assertEqual(config["defaults"]["quiet_hours"], {"enabled": False, "start": "22:00", "end": "07:00"})
        self.assertEqual(set(config["defaults"]["kinds"]), set(notifications.KINDS))

    def test_a_transition_is_recorded_once(self):
        self.assertIsNotNone(event(self.store, "study-run:a"))
        self.assertIsNone(event(self.store, "study-run:a"))
        self.assertIsNone(notifications.emit(self.root, "study-run:a", "finished", "success", "t", "d", "lab", "#", {}))
        self.assertEqual(self.store.listing("u", ["lab"], False)["counts"]["all"], 1)
        # A failure to notify never fails the writer that changed the state.
        self.assertIsNone(notifications.emit(self.root, "x", "unknown-kind", "success", "t", "d", "lab", "#", {}))

    def test_retention_bounds_each_workspace_and_age_and_keeps_keys(self):
        for n in range(5):
            event(self.store, f"lab-{n}")
        event(self.store, "other-0", "other")
        items = self.store.listing("u", ["lab", "other"], False)["items"]
        self.assertEqual([i["title"].split(" · ")[1] for i in items if i["workspace"] == "lab"], ["lab-4", "lab-3", "lab-2"])
        self.assertEqual(sum(i["workspace"] == "other" for i in items), 1)
        self.assertIsNone(event(self.store, "lab-0"))  # Pruned, but its transition is not announced again.
        old = time.time() - 31 * 86400
        event(self.store, "stale", at=old)
        event(self.store, "fresh")
        titles = [i["title"] for i in self.store.listing("u", ["lab"], False)["items"]]
        self.assertNotIn("Run completed · stale", titles)
        self.assertEqual(len(titles), 3)

    def test_access_filters_counts_and_read_state(self):
        mine, theirs = event(self.store, "a"), event(self.store, "b", "other")
        machine = event(self.store, "m", None, "machine")
        review = event(self.store, "r", "lab", "review")
        member = self.store.listing("viewer", ["lab"], False)
        self.assertEqual({i["id"] for i in member["items"]}, {mine, review})
        self.assertEqual(member["counts"], {"all": 2, "runs": 1, "compute": 0, "reviews": 1})
        admin = self.store.listing("admin", ["lab", "other"], True)
        self.assertEqual({i["id"] for i in admin["items"]}, {mine, theirs, machine, review})
        self.assertEqual([i["id"] for i in self.store.listing("admin", ["lab", "other"], True, "compute")["items"]], [machine])
        self.assertEqual(self.store.listing("viewer", ["lab"], False, after=mine)["items"][0]["id"], review)
        # An account cannot mark, or learn about, events outside its workspaces.
        self.assertEqual(self.store.mark_read("viewer", ["lab"], False, ids=[theirs, machine, mine]), 1)
        self.assertEqual(self.store.listing("viewer", ["lab"], False)["unread"], {"all": 1, "runs": 0, "compute": 0, "reviews": 1})
        self.assertEqual(self.store.listing("admin", ["lab", "other"], True)["unread"]["all"], 4)  # Read state is per account.
        self.assertEqual(self.store.mark_read("viewer", ["lab"], False, filter_="all"), 1)
        self.assertEqual(self.store.listing("viewer", ["lab"], False)["unread"]["all"], 0)
        with self.assertRaises(ValueError):
            self.store.listing("viewer", ["lab"], False, "machines")
        with self.assertRaises(ValueError):
            self.store.mark_read("viewer", ["lab"], False, ids=["1"])

    def test_concurrent_edits_have_one_winner(self):
        gate = threading.Barrier(12)
        def save(index):
            value = json.loads(json.dumps(self.config["defaults"]))
            value["quiet_hours"]["start"] = f"22:{index:02d}"
            gate.wait(timeout=10)
            try:
                return self.store.save_preferences("alice", value, 0)
            except notifications.Conflict:
                return None

        with ThreadPoolExecutor(12) as pool:
            winners = [result for result in pool.map(save, range(12)) if result]
        self.assertEqual(winners, [self.store.preferences("alice")])
        self.assertEqual(winners[0]["revision"], 1)

    def test_poll_pages_follow_commit_order_and_share_a_snapshot_with_counts(self):
        now = time.time()
        one = event(self.store, "first", at=now)
        two = event(self.store, "late", at=now - 100)
        event(self.store, "private", workspace="other")
        db = self.store._db()
        def insert(sql):
            if sql.startswith("SELECT e.kind, count"):
                event(self.store, "during-count", at=now + 1)
        db.set_trace_callback(insert)
        with patch.object(self.store, "_db", side_effect=[db, self.store._db()]):
            first = self.store.listing("u", ["lab"], False, after=0, limit=1)
        self.assertEqual((first["latest"], first["counts"]["all"], first["next_after"]), (two, 2, one))
        self.assertEqual(first["items"][0]["id"], one)
        second = self.store.listing("u", ["lab"], False, after=one)
        self.assertEqual([item["id"] for item in second["items"]], [second["latest"], two])
        self.assertIsNone(second["next_after"])
        with self.assertRaises(ValueError):
            self.store.mark_read("u", ["lab"], False, ids=[2**80])

    def test_preferences_are_validated_and_saved_by_revision(self):
        current = self.store.preferences("alice")
        self.assertEqual(current["revision"], 0)
        value = json.loads(json.dumps(current["preferences"]))
        value["kinds"]["finished"]["browser"] = True
        value["quiet_hours"].update(enabled=True, start="21:30")
        for bad in ({}, {**value, "email": True}, {**value, "kinds": {**value["kinds"], "finished": {"app": 1, "browser": True}}},
                    {**value, "kinds": {k: v for k, v in value["kinds"].items() if k != "review"}},
                    {**value, "quiet_hours": {"enabled": True, "start": "24:00", "end": "07:00"}},
                    {**value, "quiet_hours": {"enabled": True, "start": "07:00", "end": "07:00"}}):
            with self.assertRaises(ValueError):
                self.store.save_preferences("alice", bad, 0)
        saved = self.store.save_preferences("alice", value, 0)
        self.assertEqual(saved["revision"], 1)
        with self.assertRaises(notifications.Conflict):
            self.store.save_preferences("alice", value, 0)
        self.assertEqual(self.store.preferences("alice"), saved)
        self.assertEqual(self.store.preferences("bob")["revision"], 0)
        with self.assertRaises(ValueError):
            notifications.settings(self.write_config(max_age_days=1))

    def write_config(self, **changes):
        path = self.root / "notifications.json"
        data = json.loads((notifications.CONFIG_DIR / "project/notifications.json").read_text())
        path.write_text(json.dumps({**data, **changes}))
        return path


class StudyRunNotifications(unittest.TestCase):
    setUp = test_study_runs.StudyRunTests.setUp
    register = test_study_runs.StudyRunTests.register
    launch = test_study_runs.StudyRunTests.launch
    wait = test_study_runs.StudyRunTests.wait

    def listing(self, workspace="alpha"):
        return notifications.Notifications(self.root).listing("alice", [workspace], False)["items"]

    def test_runs_announce_how_they_ended_once(self):
        done = self.wait(self.launch(flips=4))
        failed = self.wait(self.launch(behavior="exit_nonzero"))
        items = {i["resource"]["id"]: i for i in self.listing()}
        self.assertEqual((items[done["id"]]["kind"], items[done["id"]]["tone"]), ("finished", "success"))
        self.assertEqual(items[done["id"]]["href"], f"?run={done['id']}#studies")
        self.assertTrue(items[done["id"]]["title"].startswith("Run completed · "))
        self.assertEqual((items[failed["id"]]["kind"], items[failed["id"]]["tone"]), ("failed", "danger"))
        self.assertIn("exited with status 3", items[failed["id"]]["detail"])
        self.assertEqual(self.listing("beta"), [])
        # Reading the runs again, as the dispatcher does every few seconds, announces nothing new.
        study_runs.runs(self.root, None)
        study_runs.dispatch(self.root)
        self.assertEqual(len(self.listing()), 2)

    def test_a_sweep_announces_itself_and_not_each_run(self):
        sweep = study_runs.create_sweep(self.root, "alpha", "alice", {"study_id": "coin-flip", "phase": "pilot",
                                                                       "params": {"flips": 3}, "vary": {"seed": [1, 2]}, "max_parallel": 2})
        deadline = time.monotonic() + 30
        while study_runs.sweep_detail(self.root, "alpha", sweep["id"])["state"] != "completed" and time.monotonic() < deadline:
            study_runs.dispatch(self.root)
            time.sleep(0.05)
        study_runs.dispatch(self.root)
        items = self.listing()
        self.assertEqual(len(items), 1, items)
        self.assertEqual(items[0]["resource"], {"type": "study-sweep", "id": sweep["id"]})
        self.assertEqual(items[0]["detail"].split(" · ")[0], "2 completed, 0 failed")
        self.assertTrue(items[0]["title"].startswith("Sweep finished · ") and items[0]["title"].endswith(" × 2"))

    def test_a_cancelled_waiting_sweep_is_announced_as_stopped_work(self):
        sweep = study_runs.create_sweep(self.root, "alpha", "alice", {"study_id": "coin-flip", "phase": "pilot", "params": {"behavior": "slow"},
                                                                       "vary": {"seed": [1, 2, 3]}, "max_parallel": 1})
        study_runs.control_sweep(self.root, "alpha", sweep["id"], "stop")
        items = self.listing()
        self.assertEqual([(i["kind"], i["tone"]) for i in items], [("failed", "neutral")])
        self.assertTrue(items[0]["title"].startswith("Sweep cancelled"))


if __name__ == "__main__":
    unittest.main()
