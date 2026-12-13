"""Notifications through the research gateway: access by workspace, read state, preferences and the watcher."""

import json
from pathlib import Path
import sys
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_workcell_entry as fixtures
import compute_api
import notification_api
from resource_catalog import ResourceCatalog
from dozo.core import notifications

ACTION = {"X-Workcell-Action": "notifications"}
PASSWORD = "portable member secret"


class NotificationApiTest(unittest.TestCase):
    call = fixtures.WorkcellEntryTest.call

    def setUp(self):
        fixtures.WorkcellEntryTest.setUp(self)
        self.research.notification_watcher = False  # Each test drives the watcher itself.
        a = self.research.accounts
        for workspace in ("lab", "other"):
            a.manage("admin", {"action": "create_workspace", "id": workspace, "name": workspace.title()})
        self.tokens = {}
        for user, workspace, role in (("viewer", "lab", "viewer"), ("editor", "lab", "editor"), ("outsider", "other", "editor")):
            a.manage("admin", {"action": "create_account", "user": user, "password": PASSWORD})
            a.manage("admin", {"action": "grant_workspace", "id": workspace, "subject_type": "user", "subject": user, "role": role})
            self.tokens[user] = a.sign_in(user, PASSWORD)["token"]
            a.select_workspace(self.tokens[user], workspace)
        self.tokens["admin"] = self.admin
        self.store = notifications.Notifications(self.root)

    def get(self, user, query=""):
        status, _, body = self.call(self.research, "/api/notifications" + query, token=self.tokens[user])
        return status, json.loads(body)

    def post(self, user, path, body, headers=ACTION):
        status, _, data = self.call(self.research, "/api/notifications" + path, "POST", token=self.tokens[user], data=body, headers=headers)
        return status, json.loads(data)

    def test_each_account_sees_only_workspaces_it_reads(self):
        lab = self.store.add("study-run:a", "finished", "success", "Run completed · Pilot", "d", "lab", "?run=a#studies", {"type": "study-run", "id": "a"})
        other = self.store.add("study-run:b", "failed", "danger", "Run failed · Pilot", "d", "other", "?run=b#studies", {"type": "study-run", "id": "b"})
        machine = self.store.add("machine:m:silent:1", "machine", "danger", "Bench stopped answering", "d", None, "?machine=m#compute", {"type": "machine", "id": "m"})
        seen = {user: {i["id"] for i in self.get(user)[1]["items"]} for user in self.tokens}
        self.assertEqual(seen, {"viewer": {lab}, "editor": {lab}, "outsider": {other}, "admin": {lab, other, machine}})
        status, data = self.get("viewer")
        self.assertEqual(status, 200)
        self.assertEqual((data["items"][0]["workspace_name"], data["unread"]["all"], data["latest"]), ("Lab", 1, lab))
        self.assertEqual(data["revision"], 0)
        self.assertEqual(self.get("admin", "?filter=compute")[1]["items"][0]["workspace_name"], "Platform")
        self.assertEqual(self.get("viewer", "?filter=machines")[0], 400)
        self.assertEqual(self.get("viewer", "?after=x")[0], 400)
        self.assertEqual(self.get("viewer", "?cursor=nan:1")[0], 400)
        self.assertEqual(self.get("viewer", "?cursor=1:1&after=0")[0], 400)
        first = self.get("admin", "?limit=2")[1]
        self.store.add("new", "machine", "accent", "New", "", None, "#", {})
        second = self.get("admin", "?cursor=" + first["next_cursor"])[1]
        self.assertEqual([item["id"] for item in first["items"] + second["items"]], [machine, other, lab])
        self.assertIsNone(second["next_cursor"])
        self.assertEqual(self.call(self.research, "/api/notifications")[0], 401)
        # Read state needs the action header, ignores events of other workspaces and is kept per account.
        self.assertEqual(self.post("viewer", "/read", {"ids": [lab]}, headers={})[0], 403)
        status, marked = self.post("viewer", "/read", {"ids": [lab, other, machine]})
        self.assertEqual((status, marked["marked"], marked["unread"]["all"]), (200, 1, 0))
        self.assertEqual(self.get("editor")[1]["unread"]["all"], 1)
        self.assertEqual(self.post("outsider", "/read", {"filter": "all"})[1]["marked"], 1)
        self.assertEqual(self.get("admin")[1]["unread"]["all"], 4)
        self.assertEqual(self.post("admin", "/read", {"ids": [1], "filter": "all"})[0], 400)
        # Losing the grant hides the workspace's events at once.
        self.research.accounts.manage("admin", {"action": "grant_workspace", "id": "lab", "subject_type": "user", "subject": "editor", "role": None})
        self.assertEqual(self.get("editor")[1]["items"], [])

    def test_unread_dismiss_and_restore_are_per_account(self):
        lab = self.store.add("study-run:a", "finished", "success", "Run completed", "d", "lab", "?run=a#studies", {"type": "study-run", "id": "a"})
        other = self.store.add("study-run:b", "failed", "danger", "Run failed", "d", "other", "?run=b#studies", {"type": "study-run", "id": "b"})
        self.post("viewer", "/read", {"ids": [lab]})
        status, data = self.post("viewer", "/read", {"ids": [lab, other], "read": False})
        self.assertEqual((status, data["marked"], data["unread"]["all"]), (200, 1, 1))
        self.assertEqual(self.post("viewer", "/read", {"ids": [lab], "read": "no"})[0], 400)
        self.assertEqual(self.post("viewer", "/read", {"filter": "all", "read": False})[0], 400)
        # A dismissed event leaves the list and both counts; another account still sees it.
        self.assertEqual(self.post("viewer", "/dismiss", {"ids": [lab]})[0], 400)
        status, data = self.post("viewer", "/dismiss", {"ids": [lab, other], "dismissed": True})
        self.assertEqual((status, data["marked"], data["counts"]["all"], data["unread"]["all"]), (200, 1, 0, 0))
        self.assertEqual(self.get("viewer")[1]["items"], [])
        hidden = self.get("viewer", "?dismissed=1")[1]
        self.assertEqual(([i["id"] for i in hidden["items"]], hidden["items"][0]["dismissed"], hidden["counts"]["all"]), ([lab], True, 1))
        self.assertEqual(self.get("viewer", "?dismissed=yes")[0], 400)
        self.assertEqual(len(self.get("editor")[1]["items"]), 1)
        self.assertEqual(self.post("viewer", "/dismiss", {"ids": [lab], "dismissed": False})[1]["unread"]["all"], 1)
        self.assertEqual([i["dismissed"] for i in self.get("viewer")[1]["items"]], [False])

    def test_items_say_when_their_record_is_gone(self):
        from dozo.robot_learning.evaluation.study_runs import run_folder
        run, gone = "study-run-" + "a" * 32, "study-run-" + "b" * 32
        folder = run_folder(self.root, run)
        folder.mkdir(parents=True)
        (folder / "job.json").write_text("{}")
        vla = "vla-" + "c" * 32
        self.vla_run(vla, "completed", "lab", time.time())
        for key, resource in (("a", {"type": "study-run", "id": run}), ("b", {"type": "study-run", "id": gone}),
                              ("c", {"type": "vla", "id": vla}), ("d", {"type": "vla", "id": "vla-" + "d" * 32}),
                              ("e", {"type": "training", "id": "train-missing"}), ("f", {"type": "study-sweep", "id": "../x"}),
                              ("g", {"type": "arena-submission", "id": "f" * 32})):
            self.store.add(key, "finished", "success", key, "", "lab", "#", resource)
        available = {i["title"]: i["available"] for i in self.get("viewer")[1]["items"]}
        self.assertEqual(available, {"a": True, "b": False, "c": True, "d": False, "e": False, "f": False, "g": True})
        self.store.add("h", "machine", "danger", "h", "", None, "#", {"type": "machine", "id": "retired"})
        self.assertEqual(self.get("admin", "?filter=compute")[1]["items"][0]["available"], False)

    def test_preferences_round_trip_and_conflict(self):
        status, current = self.get("viewer", "/preferences")
        self.assertEqual((status, current["revision"]), (200, 0))
        value = current["preferences"]
        value["kinds"]["machine"]["browser"] = False
        value["quiet_hours"]["enabled"] = True
        status, saved = self.post("viewer", "/preferences", {"preferences": value, "revision": 0})
        self.assertEqual((status, saved["revision"]), (200, 1))
        self.assertEqual(self.post("viewer", "/preferences", {"preferences": value, "revision": 0})[0], 409)
        self.assertEqual(self.post("viewer", "/preferences", {"preferences": {**value, "email": {}}, "revision": 1})[0], 400)
        self.assertEqual(self.post("viewer", "/preferences", {"preferences": value})[0], 400)
        self.assertEqual(self.get("viewer")[1]["preferences"]["quiet_hours"]["enabled"], True)
        self.assertEqual(self.get("editor", "/preferences")[1]["revision"], 0)

    def vla_run(self, identity, state, workspace, at):
        folder = self.root / "var/dozo/vla/runs" / identity
        folder.mkdir(parents=True)
        (folder / "job.json").write_text(json.dumps({"id": identity, "kind": "finetune", "state": state, "label": "OpenVLA 7B LoRA",
                                                     "updated_at": at, "has_checkpoint": False, "error": "Out of memory" if state == "failed" else None}))
        if workspace:
            ResourceCatalog(self.root).record("vla", identity, workspace, "editor")

    def test_watcher_recovers_store_and_announces_each_attempt_once(self):
        state = {"started": time.time(), "machines": {}}
        with patch.object(notification_api, "_store", side_effect=OSError("private detail")), \
                self.assertLogs(notification_api.__name__, level="WARNING") as logs:
            notification_api.watch(self.research, state)
        self.assertNotIn("private detail", str(logs.output))
        now = time.time()
        ResourceCatalog(self.root).record("training", "train-a", "lab", "editor")
        events = [dict(id="train-a", state="failed", detail="Failed", at=now, recipe="model",
                       attempt=attempt, epochs=3) for attempt in (1, 2)]
        with patch("dozo.training.queue.TrainingQueue.terminal_events", return_value=events):
            for _ in range(2):
                notification_api.watch(self.research, state, now)
        self.assertEqual(self.get("viewer")[1]["counts"]["all"], 2)
        self.assertEqual(self.get("outsider")[1]["counts"]["all"], 0)

    def test_upgrade_does_not_repeat_a_previously_announced_retry(self):
        now = time.time()
        for state in ("failed", "completed"):
            identity = "train-" + state
            self.store.add(f"training:{identity}:{state}", "failed" if state == "failed" else "finished",
                           "neutral", "Job", "", "lab", "#", {"type": "training", "id": identity}, at=now)
            ResourceCatalog(self.root).record("training", identity, "lab", "editor")
            event = dict(id=identity, state=state, detail="", at=now, recipe="model", attempt=2, epochs=3)
            with patch("dozo.training.queue.TrainingQueue.terminal_events", return_value=[event]):
                notification_api.watch(self.research, {"started": now, "machines": {}}, now)
        self.assertEqual(self.get("viewer")[1]["counts"]["all"], 2)

    def test_watcher_announces_training_once_in_its_workspace(self):
        now = time.time()
        self.vla_run("vla-" + "1" * 32, "completed", "lab", now)
        self.vla_run("vla-" + "2" * 32, "failed", "other", now)
        self.vla_run("vla-" + "3" * 32, "completed", "lab", self.store.since - 60)  # Finished before notifications existed.
        state = {"started": now, "machines": {}}
        for _ in range(2):
            notification_api.watch(self.research, state, now)
        viewer = self.get("viewer")[1]["items"]
        self.assertEqual([(i["title"], i["kind"], i["href"]) for i in viewer],
                         [("Training finished · OpenVLA 7B LoRA", "finished", f"?view=runs&job=vla-{'1' * 32}#training")])
        outsider = self.get("outsider")[1]["items"]
        self.assertEqual([(i["title"], i["detail"], i["tone"]) for i in outsider], [("Training failed · OpenVLA 7B LoRA", "Out of memory", "danger")])
        self.assertEqual(self.get("admin")[1]["counts"]["all"], 2)

    def test_watcher_announces_a_silent_machine_and_its_return_once(self):
        reg = compute_api.registry(self.research)
        code = reg.create_join("admin", "Bench workstation", "server", {})["code"]
        joined = reg.join(code, {})
        sample = {"cpu_percent": 10, "gpus": [], "processes": [], "disks": []}
        reg.heartbeat(joined["key"], {"sample": sample})
        now = time.time()
        state = {"started": now - reg.config["offline_after_s"] - 1, "machines": {}}
        notification_api.watch(self.research, state, now)  # The first reading is the baseline.
        self.assertEqual(self.get("admin")[1]["items"], [])
        reg.live[joined["machine"]]["time"] = now - reg.config["offline_after_s"] - 5
        with patch.object(self.research.notification_store, "add", side_effect=OSError("private detail")), \
                self.assertLogs(notification_api.__name__, level="WARNING") as logs:
            notification_api.watch(self.research, state, now)
        self.assertNotIn("private detail", str(logs.output))
        self.assertIn("machines (OSError)", str(logs.output))
        for _ in range(2):
            notification_api.watch(self.research, state, now)
        items = self.get("admin")[1]["items"]
        self.assertEqual([(i["title"], i["kind"], i["tone"]) for i in items], [("Bench workstation stopped answering", "machine", "danger")])
        self.assertEqual((items[0]["href"], items[0]["available"]), (f"?machine={joined['machine']}#compute", True))
        self.assertEqual(self.get("editor")[1]["items"], [])  # Machines are announced to the administrators who manage them.
        reg.heartbeat(joined["key"], {"sample": sample})
        notification_api.watch(self.research, state, now)
        self.assertEqual(self.get("admin", "?filter=compute")[1]["items"][0]["title"], "Bench workstation is answering again")
        self.assertEqual(self.get("admin")[1]["counts"]["compute"], 2)


if __name__ == "__main__":
    unittest.main()
