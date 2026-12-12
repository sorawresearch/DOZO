"""Compute through the research gateway: registration, heartbeats, management, history and job visibility."""

import fcntl
from http.client import HTTPConnection
import json
import os
from pathlib import Path
import sys
import time
import unittest
from unittest.mock import patch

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

    def member(self, workspace="lab", user="member", role="viewer"):
        a = self.research.accounts
        a.manage("admin", {"action": "create_account", "user": user, "password": "portable member secret"})
        try:
            a.manage("admin", {"action": "create_workspace", "id": workspace, "name": workspace})
        except ValueError:
            pass  # A second member joins the workspace the first one created.
        a.manage("admin", {"action": "grant_workspace", "id": workspace, "subject_type": "user", "subject": user, "role": role})
        token = a.sign_in(user, "portable member secret")["token"]
        a.select_workspace(token, workspace)
        return token

    def test_builtin_machine_uses_site_label_in_state_usage_and_export(self):
        import compute_api
        now = time.time()
        compute_api.registry(self.research).account([{
            "id": "local-run", "source": "vla", "kind": "Training", "state": "succeeded", "workspace": "lab",
            "machine": "simulation", "started_at": now - 7200, "finished_at": now - 3600, "requests": {"gpus": 1},
        }], now)
        with patch.object(compute_api, "site", return_value={"labels": {"research": "Lab server"}}):
            status, state = self.state()
            self.assertEqual(status, 200)
            host = state["machines"][0]
            self.assertEqual((host["id"], host["name"]), ("simulation", "Lab server"))
            status, _, body = self.call(self.research, "/api/compute/usage", token=self.admin)
            self.assertEqual(status, 200)
            self.assertEqual(json.loads(body)["machines"][0]["name"], host["name"])
            status, _, body = self.call(self.research, "/api/compute/usage?format=csv", token=self.admin)
            self.assertEqual(status, 200)
            self.assertIn(b",lab,simulation,Lab server,", body)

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

    def test_network_details_follow_machine_workspace_allocations(self):
        import compute_api
        interfaces = [{"name": "eth0", "mac": "00:11:22:33:44:55", "ips": ["192.0.2.7"]}]
        self.enterContext(patch.object(compute_api.agent, "hardware", return_value={"interfaces": interfaces}))
        lab, other = self.member(), self.member("other", "another")
        _, join = self.manage({"action": "create_join", "name": "Bench", "kind": "server",
                               "rules": {"workspaces": ["lab"]}})
        _, machine = self.machine("/api/compute/agent/join", {"code": join["code"]})
        body = {"hardware": {"interfaces": interfaces}, "sample": SAMPLE}
        self.assertEqual(self.machine("/api/compute/agent/heartbeat", body, machine["key"])[0], 200)
        for token, expected in ((other, []), (lab, interfaces), (self.admin, interfaces)):
            rows = self.state(token)[1]["machines"]
            local = next(m for m in rows if m["builtin"])
            self.assertEqual(local["hardware"]["interfaces"], interfaces if token == self.admin else [])
            row = next(m for m in rows if m["id"] == machine["machine"])
            self.assertEqual(row["hardware"]["interfaces"], expected)

    def test_gateway_close_stops_accounting_and_notification_pollers(self):
        import compute_api
        import notification_api

        compute_api.registry(self.research)
        notification_api.ensure_watcher(self.research)
        threads = tuple(self.research._pollers)
        self.assertCountEqual([thread.name for thread in threads], ["compute-local-sampler", "notification-watcher"])
        self.research.shutdown()
        self.research.server_close()
        self.assertFalse(any(thread.is_alive() for thread in threads))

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

    def test_older_active_numerical_job_and_workspace_projection(self):
        import compute_api
        from dozo.training.queue import TrainingQueue
        from resource_catalog import ResourceCatalog
        token = self.member("lab")
        queue = TrainingQueue(self.root)
        ids = ["train-" + format(i, "032x") for i in range(304)]
        now = time.time()
        with queue._db(True) as db:
            db.executemany("INSERT INTO jobs(id,version_id,dataset_digest,recipe,epochs,learning_rate,state,created_at,updated_at) "
                           "VALUES(?,'v','d','linear',1,.1,?,?,?)",
                           [(key, "running" if i < 4 else "completed", now - 500 + i, now - 500 + i)
                            for i, key in enumerate(ids)])
        cat = ResourceCatalog(self.root)
        with cat.db(True) as db:
            db.executemany("INSERT INTO resources VALUES('training',?,?,?,?)",
                           [(ids[0], "lab", "member", 0), (ids[1], "other", "elsewhere", 0),
                            (ids[2], "lab", "member", 1)])
        status, state = self.state(token)
        self.assertEqual(status, 200)
        active = [r for r in state["jobs"] if r["source"] == "training" and r["state"] == "running"]
        self.assertEqual(len(active), 4)
        self.assertEqual([r["id"] for r in active if r["id"]], [ids[0]])
        self.assertEqual([r["owner"] for r in active if r["id"]], ["member"])
        for row in active:
            if not row["id"]:
                self.assertTrue(all(row[k] is None for k in ("href", "owner", "progress", "started_at")))
        self.assertEqual(sum(r["state"] == "completed" for r in state["jobs"]), 50)
        raw = [dict(id="simulation", sample={"processes": [{"pid": 42, "name": "python", "label": ids[1]}]})]
        sample = raw[0]["sample"]
        with patch.object(Path, "read_bytes", return_value=ids[1].encode()):
            compute_api.attach_processes(raw, active)
        self.assertEqual((raw[0]["sample"]["processes"][0]["job"], raw[0]["sample"]["processes"][0]["label"]), (None, None))
        self.assertEqual(sample["processes"][0]["label"], ids[1])
        self.assertNotIn("job", sample["processes"][0])
        self.research.accounts.select_workspace(self.admin, "legacy")
        admin = {r["id"] for r in self.state()[1]["jobs"] if r["id"]}
        self.assertTrue(set(ids[:4]) - {ids[2]} <= admin)
        self.assertNotIn(ids[2], admin)

    def test_parts_match_the_whole_state_for_each_reader(self):
        """The Machines and Jobs panels read parts that equal the whole state, for an administrator and two workspaces."""
        from dozo.training.queue import TrainingQueue
        from resource_catalog import ResourceCatalog
        lab, editor, other = self.member("lab"), self.member("lab", "editor", "editor"), self.member("other", "outsider")
        ids = ["train-" + format(i, "032x") for i in range(2)]
        now = time.time()
        with TrainingQueue(self.root)._db(True) as db:
            db.executemany("INSERT INTO jobs(id,version_id,dataset_digest,recipe,epochs,learning_rate,state,created_at,updated_at) "
                           "VALUES(?,'v','d','linear',1,.1,'running',?,?)", [(key, now, now) for key in ids])
        with ResourceCatalog(self.root).db(True) as db:
            db.executemany("INSERT INTO resources VALUES('training',?,?,?,?)", [(ids[0], "lab", "member", 0), (ids[1], "other", "outsider", 0)])
        machine_keys = ("machines", "hold", "clock", "ca_fingerprint", "config", "can_manage")
        for token in (self.admin, lab, editor, other):
            whole = self.state(token)[1]
            status, _, body = self.call(self.research, "/api/compute/state?part=machines", token=token)
            machines = json.loads(body)
            self.assertEqual(status, 200)
            self.assertNotIn("jobs", machines)
            self.assertEqual({k: machines[k] for k in machine_keys if k != "machines"}, {k: whole[k] for k in machine_keys if k != "machines"})
            self.assertEqual([m["id"] for m in machines["machines"]], [m["id"] for m in whole["machines"]])
            with patch("compute_api.machines", side_effect=OSError("machine registry offline")):
                status, _, body = self.call(self.research, "/api/compute/state?part=jobs", token=token)
            jobs = json.loads(body)
            self.assertEqual(status, 200)
            self.assertEqual((jobs["jobs"], jobs["processes"], jobs["can_manage"]), (whole["jobs"], {}, whole["can_manage"]))
            self.assertNotIn("machines", jobs)
            visible = {r["id"] for r in jobs["jobs"] if r["id"]}
            self.assertEqual(visible, {ids[0]} if token in (lab, editor) else {ids[1]} if token == other else visible)
        self.assertEqual(self.call(self.research, "/api/compute/state?part=queue", token=lab)[0], 400)
        self.assertEqual(self.call(self.research, "/api/compute/state?part=jobs")[0], 401)

    def test_unreadable_study_volume_does_not_hide_training_or_allow_placement(self):
        import compute_api
        from dozo.robot_learning.evaluation import study_runs
        from dozo.training.queue import TrainingQueue
        storage = self.root / "volume"
        storage.mkdir()
        runs = study_runs.directory(self.root)
        runs.parent.mkdir(parents=True, exist_ok=True)
        runs.symlink_to(storage, target_is_directory=True)
        job = "train-" + "a" * 32
        now = time.time()
        with TrainingQueue(self.root)._db(True) as db:
            db.execute("INSERT INTO jobs(id,version_id,dataset_digest,recipe,epochs,learning_rate,state,created_at,updated_at) "
                       "VALUES(?,'v','d','linear',1,.1,'running',?,?)", (job, now, now))

        scan = os.scandir

        def unavailable(folder):
            if folder == runs:
                raise PermissionError("Private study storage path")
            return scan(folder)

        with patch.object(os, "scandir", unavailable):
            for suffix in ("?part=jobs", ""):
                status, _, body = self.call(self.research, "/api/compute/state" + suffix, token=self.admin)
                self.assertEqual(status, 200)
                state = json.loads(body)
                self.assertTrue(state["study_jobs_unavailable"])
                self.assertIn(job, [row["id"] for row in state["jobs"]])
                self.assertNotIn(b"Private study storage path", body)
            with self.assertRaises(PermissionError):
                compute_api.placement_snapshot(self.research)
        self.assertFalse(self.state()[1].get("study_jobs_unavailable"))
        storage.rmdir()  # An unmounted volume must not count as an empty queue.
        self.assertTrue(self.state()[1]["study_jobs_unavailable"])
        with self.assertRaises(FileNotFoundError):
            compute_api.placement_snapshot(self.research)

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

    def test_missing_memory_is_distinct_from_zero(self):
        from dozo.compute.registry import fold
        for value in (None, 0):
            sample = dict(SAMPLE, memory_used=value, gpus=[dict(SAMPLE["gpus"][0], memory_used=value)])
            point = fold([sample], 1)
            self.assertEqual((point["mem"], point["gpus"]["0"]["mem"]), (value, value))

    def test_burst_cannot_grow_chart_history_without_bound(self):
        history = History(60)
        for i in range(500):
            history.add(dict(SAMPLE, time=6000 + i / 100))
        self.assertEqual(len(history.recent), 301)
        self.assertEqual(history.recent[-1]["t"], 6004.99)
        self.assertEqual(len(history.acc), 60)

    def test_recent_readings_at_report_resolution(self):
        history = History(60)
        for i in range(211):  # Seven minutes of reports two seconds apart.
            history.add({"time": 6000 + 2 * i, "cpu_percent": i % 7 / 10, "memory_used": 100 + i,
                         "gpus": [{"index": 0, "util": i % 100, "memory_used": 7, "temperature": 60, "power": 300}]})
        recent = list(history.recent)
        self.assertEqual((len(recent), recent[0]["t"], recent[-1]["t"]), (151, 6120, 6420))  # The last five minutes, each report.
        self.assertEqual((recent[-1]["cpu"], recent[-1]["mem"], recent[-1]["gpus"]["0"]["util"]), (0.0, 310, 10))
        self.assertEqual(recent[-2]["cpu"], 0.6)
        self.assertEqual(len(history.read()), 8)  # The per-minute history is unchanged.

        _, join = self.manage({"action": "create_join", "name": "Bench", "kind": "server", "rules": {}})
        key, machine = (j := self.machine("/api/compute/agent/join", {"code": join["code"]})[1])["key"], j["machine"]
        for cpu in (12.5, 37.5):
            self.assertEqual(self.machine("/api/compute/agent/heartbeat", {"sample": dict(SAMPLE, cpu_percent=cpu)}, key)[0], 200)
        status, _, body = self.call(self.research, f"/api/compute/machines/{machine}/history?window=recent", token=self.admin)
        self.assertEqual(status, 200)
        self.assertEqual([p["cpu"] for p in json.loads(body)["points"]], [12.5, 37.5])
        import compute_api
        reg = compute_api.registry(self.research)
        with patch("dozo.compute.registry.time.time", return_value=time.time() + 301):
            self.assertEqual(reg.series(machine, recent=True), [])
            self.assertEqual(reg.latest(machine)["cpu_percent"], 37.5)
        status, _, body = self.call(self.research, f"/api/compute/machines/{machine}/history", token=self.admin)
        self.assertEqual([p["cpu"] for p in json.loads(body)["points"]][-1], 25.0)

    def test_rename_keeps_the_machine_id_and_checks_the_revision(self):
        _, join = self.manage({"action": "create_join", "name": "Jetson", "kind": "edge", "rules": {"accepts": ["edge"]}})
        machine = self.machine("/api/compute/agent/join", {"code": join["code"], "hardware": {
            "interfaces": [{"name": "eth0", "mac": "48:b0:2d:01:02:03", "ips": ["192.168.1.40", "100.64.0.9"]}]}})[1]["machine"]
        row = next(m for m in self.state()[1]["machines"] if m["id"] == machine)
        self.assertEqual(row["hardware"]["interfaces"], [{"name": "eth0", "mac": "48:b0:2d:01:02:03", "ips": ["192.168.1.40", "100.64.0.9"]}])
        self.assertEqual(self.manage({"action": "update", "id": machine, "revision": "stale", "name": "Onboard Computer"})[0], 409)
        self.assertEqual(self.manage({"action": "update", "id": machine, "revision": row["revision"], "name": "\x07"})[0], 400)
        status, reply = self.manage({"action": "update", "id": machine, "revision": row["revision"], "name": " Onboard Computer "})
        self.assertEqual(status, 200, reply)
        renamed = next(m for m in reply["machines"] if m["id"] == machine)
        self.assertEqual(renamed["name"], "Onboard Computer")
        self.assertNotEqual(renamed["revision"], row["revision"])
        self.assertEqual(self.manage({"action": "update", "id": machine, "revision": row["revision"], "name": "Old tab"})[0], 409)
        self.assertEqual(self.manage({"action": "update", "id": machine, "revision": renamed["revision"], "name": "x"}, self.member())[0], 403)


if __name__ == "__main__":
    unittest.main()
