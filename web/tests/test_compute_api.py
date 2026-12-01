"""Compute through the research gateway: registration, heartbeats, management, history and job visibility."""

import fcntl
from http.client import HTTPConnection
import json
from pathlib import Path
import sys
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_workcell_entry as fixtures
from dozo.compute.registry import History

ACTION = {"X-Workcell-Action": "compute"}
SAMPLE = {"cpu_percent": 41.5, "memory_used": 8e9, "memory_total": 64e9, "load1": 2.1, "disks": [{"path": "/", "used": 4e11, "total": 1e12}],
          "gpus": [{"index": 0, "util": 99, "memory_used": 14.7e9, "memory_total": 24e9, "temperature": 66, "power": 402, "power_limit": 450}],
          "processes": [{"pid": 41822, "gpu_index": 0, "memory_used": 14.7e9, "name": "python", "label": "batch.worker"}]}


class ComputeTest(unittest.TestCase):
    setUp = fixtures.WorkcellEntryTest.setUp
    call = fixtures.WorkcellEntryTest.call

    def state(self, token=None):
        status, _, body = self.call(self.research, "/api/compute/state", token=token or self.admin)
        return status, json.loads(body)

    def manage(self, body, token=None, headers=ACTION):
        status, _, data = self.call(self.research, "/api/compute/machines", "POST", token=token or self.admin, data=body, headers=headers)
        return status, json.loads(data)

    def machine(self, path, body, key=None, origin=False):
        conn = HTTPConnection(*self.research.server_address, timeout=4)
        try:
            headers = {"Content-Type": "application/json", **({"Authorization": "Bearer " + key} if key else {}),
                       **({"Origin": f"http://127.0.0.1:{self.research.server_port}"} if origin else {})}
            conn.request("POST", path, body=json.dumps(body), headers=headers)
            res = conn.getresponse()
            return res.status, json.loads(res.read() or b"{}")
        finally:
            conn.close()

    def member(self, workspace="lab"):
        a = self.research.accounts
        a.manage("admin", {"action": "create_account", "user": "member", "password": "portable member secret"})
        a.manage("admin", {"action": "create_workspace", "id": workspace, "name": workspace})
        a.manage("admin", {"action": "grant_workspace", "id": workspace, "subject_type": "user", "subject": "member", "role": "viewer"})
        token = a.sign_in("member", "portable member secret")["token"]
        a.select_workspace(token, workspace)
        return token

    def test_join_heartbeat_manage_and_remove(self):
        status, state = self.state()
        self.assertEqual(status, 200)
        self.assertEqual(state["machines"][0]["id"], "simulation")
        self.assertTrue(state["can_manage"])
        rules = {"accepts": ["batch", "training"], "workspaces": ["vision"], "max_jobs": 2, "keep_free_gb": 2, "availability": "always"}
        self.assertEqual(self.manage({"action": "create_join", "name": "RunPod pod", "kind": "cloud", "rules": rules}, headers={})[0], 403)
        status, join = self.manage({"action": "create_join", "name": "RunPod pod", "kind": "cloud", "rules": rules})
        self.assertEqual(status, 200, join)
        code = join["code"]
        self.assertEqual(self.machine("/api/compute/agent/join", {"code": code}, origin=True)[0], 403)
        status, joined = self.machine("/api/compute/agent/join", {"code": code, "hardware": {"hostname": "pod", "gpus": [{"index": 0, "name": "RTX 4090"}]}})
        self.assertEqual(status, 200, joined)
        self.assertEqual(self.machine("/api/compute/agent/join", {"code": code})[0], 401)
        key, machine = joined["key"], joined["machine"]
        self.assertTrue(machine.startswith("runpod-pod-"))
        noisy = dict(SAMPLE, cpu_percent=250, processes=SAMPLE["processes"] * 200)
        status, reply = self.machine("/api/compute/agent/heartbeat", {"sample": noisy}, key)
        self.assertEqual((status, reply["paused"]), (200, False))
        self.assertEqual(self.machine("/api/compute/agent/heartbeat", {"sample": SAMPLE}, "dz_machine_wrong")[0], 401)
        row = next(m for m in self.state()[1]["machines"] if m["id"] == machine)
        self.assertEqual(row["status"], "online")
        self.assertIsNone(row["sample"]["cpu_percent"])  # 250 % is out of range and dropped.
        self.assertEqual(len(row["sample"]["processes"]), 64)
        self.assertEqual(row["rules"]["workspaces"], ["vision"])
        revision = row["revision"]
        self.assertEqual(self.manage({"action": "pause", "id": machine, "revision": "stale", "paused": True})[0], 409)
        self.assertEqual(self.manage({"action": "pause", "id": machine, "revision": revision, "paused": True})[0], 200)
        self.assertTrue(self.machine("/api/compute/agent/heartbeat", {"sample": SAMPLE}, key)[1]["paused"])
        self.assertEqual(self.manage({"action": "update", "id": "simulation", "revision": None, "name": "x"})[0], 400)
        self.assertEqual(self.manage({"action": "remove", "id": machine, "confirmation": "wrong"})[0], 400)
        self.assertEqual(self.manage({"action": "remove", "id": machine, "confirmation": machine})[0], 200)
        self.assertEqual(self.machine("/api/compute/agent/heartbeat", {"sample": SAMPLE}, key)[0], 401)
        actions = [r["action"] for r in self.research.accounts.directory("admin")["audit"]]
        self.assertIn("compute_create_join", actions)
        self.assertIn("compute_join", actions)
        self.assertIn("compute_remove", actions)

    def test_members_read_and_other_workspaces_are_hidden(self):
        token = self.member("lab")
        runs = self.root / "var/dozo/studies/runs"
        locks = []
        for identity, workspace in (("study-run-" + "a" * 32, "lab"), ("study-run-" + "b" * 32, "other")):
            folder = runs / identity
            folder.mkdir(parents=True)
            (folder / "job.json").write_text(json.dumps({"id": identity, "study_id": "vision", "title": "Grasp reuse study", "phase": "confirm",
                                                          "workspace": workspace, "actor": "alice", "state": "running", "created_at": time.time(),
                                                          "started_at": time.time(), "finished_at": None, "needs_gpu": False}))
            lock = (folder / "worker.lock").open("a")
            fcntl.flock(lock, fcntl.LOCK_EX)
            locks.append(lock)
        try:
            status, state = self.state(token)
        finally:
            for lock in locks:
                lock.close()
        self.assertEqual(status, 200)
        self.assertFalse(state["can_manage"])
        titles = sorted(j["title"] for j in state["jobs"] if j["source"] == "study")
        self.assertEqual(titles, ["Grasp reuse study · confirm", "Job in another workspace"])
        hidden = next(j for j in state["jobs"] if j["title"] == "Job in another workspace")
        self.assertIsNone(hidden["owner"])
        self.assertIsNone(hidden["id"])
        self.assertEqual(self.manage({"action": "create_join", "name": "Bench", "kind": "server"}, token)[0], 403)
        self.assertEqual(self.call(self.research, "/api/compute/state")[0], 401)

    def test_agent_script_and_history(self):
        conn = HTTPConnection(*self.research.server_address, timeout=4)
        conn.request("GET", "/api/compute/agent.py")
        res = conn.getresponse()
        self.assertEqual(res.status, 200)
        self.assertIn(b"DOZO compute agent", res.read())
        conn.close()
        history = History(3)
        for minute in range(5):
            for second in (0, 30):
                history.add({"time": 6000 + minute * 60 + second, "cpu_percent": 10.0 * minute, "memory_used": 100 + second,
                             "gpus": [{"index": 0, "util": 50 + second, "memory_used": 7, "temperature": 60, "power": 300}]})
        points = history.read()
        self.assertEqual(len(points), 4)  # Three closed minutes are kept, plus the open one.
        self.assertEqual(points[-1]["cpu"], 40.0)
        self.assertEqual(points[-1]["gpus"]["0"]["util"], 65.0)
        self.assertEqual(points[-1]["mem"], 130)


if __name__ == "__main__":
    unittest.main()
