"""Study phases placed on a registered machine: the real agent runner against the research gateway."""
import json
import os
import shutil
import subprocess
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
import urllib.error

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "tests"))
import fixture_study_coin_flip as coin
import test_compute_api as base
import compute_api
from dozo.compute import agent
from dozo.core.paths import CONFIG_DIR
from dozo.robot_learning.evaluation import study_registry, study_runs

TESTS = Path(__file__).resolve().parents[2] / "tests"
STUDIES = {"accepts": ["studies"], "workspaces": ["lab"], "max_jobs": 1, "keep_free_gb": 0, "availability": "always"}


class RemoteStudyTest(unittest.TestCase):
    call, manage, machine = base.ComputeTest.call, base.ComputeTest.manage, base.ComputeTest.machine

    def setUp(self):
        base.fixtures.WorkcellEntryTest.setUp(self)
        source = self.root / "studies.json"
        source.write_text(json.dumps(coin.registry()))
        self.enterContext(patch.object(study_registry, "SOURCE", source))
        self.enterContext(patch.dict(os.environ, {"PYTHONPATH": str(TESTS), study_runs.INTERPRETER_ENV: sys.executable}))
        self.server = f"http://127.0.0.1:{self.research.server_port}"
        self.work = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.key, self.id = self.join("Bench", "0.2.0")

    def join(self, name, version, rules=STUDIES):
        code = self.manage({"action": "create_join", "name": name, "kind": "server", "rules": rules})[1]["code"]
        joined = self.machine("/api/compute/agent/join", {"code": code, "hardware": {"agent": version, "gpus": []}})[1]
        self.beat(joined["key"])
        return joined["key"], joined["machine"]

    def beat(self, key):
        return self.machine("/api/compute/agent/heartbeat", {"sample": dict(base.SAMPLE, time=time.time())}, key)[1]

    def launch(self, placement, phase="pilot", parents=None, **params):
        body = {"study_id": "coin-flip", "phase": phase, "params": params, "placement": placement, **({"parents": parents} if parents else {})}
        return study_runs.launch(self.root, "lab", "alice", body, lambda e, c: compute_api.place(self.research, "lab", e, c))

    def runner(self, run_id, key=None):
        return agent.Runner(self.server, key or self.key, None, run_id, self.work, sys.executable, interval=0.1)

    def state(self, run_id):
        return study_runs.status(study_runs.run_folder(self.root, run_id))

    def test_pilot_and_confirmation_run_on_the_machine(self):
        job = self.launch(self.id, flips=30)
        self.assertEqual((job["state"], job["remote"]["machine"]), ("queued", self.id))
        self.assertEqual(self.beat(self.key)["jobs"], [job["id"]])
        with self.assertRaisesRegex(study_runs.ConfigChanged, "already has an active run"):
            self.launch(self.id, phase="pilot")  # The study's own limit is checked before placement.
        row = next(r for r in compute_api.candidates(self.research, "lab", False) if r["id"] == self.id)
        self.assertEqual(row["reason"], "Already running 1 of 1 jobs.")
        self.runner(job["id"]).run()
        done = self.state(job["id"])
        self.assertEqual(done["state"], "completed", done)
        self.assertIn("report.json", done["artifact_sha256"])
        self.assertIn("coin flip pilot", (study_runs.run_folder(self.root, job["id"]) / "log.txt").read_text())
        self.assertIn("cuda ''", (study_runs.run_folder(self.root, job["id"]) / "log.txt").read_text())  # CPU study: GPU hidden.
        self.assertEqual(self.beat(self.key)["jobs"], [])
        confirm = self.launch("auto", phase="confirm", parents={"pilot": job["id"]})
        self.assertEqual(confirm["remote"]["machine"], self.id)
        self.runner(confirm["id"]).run()
        self.assertEqual(self.state(confirm["id"])["state"], "completed", self.state(confirm["id"]))
        self.assertFalse((self.work / "runs").exists() and any((self.work / "runs").iterdir()))

    def test_ineligible_machines_and_wrong_keys(self):
        old_key, old = self.join("Old agent", "0.1.0")
        self.join("Other lab", "0.2.0", dict(STUDIES, workspaces=["beta"]))
        with self.assertRaisesRegex(ValueError, "Update the agent"):
            self.launch(old)
        self.assertEqual(self.manage({"action": "hold", "hold": True})[0], 200)
        with self.assertRaisesRegex(ValueError, "held on every machine"):
            self.launch(self.id)
        with self.assertRaisesRegex(ValueError, "No registered machine"):
            self.launch("auto")
        self.manage({"action": "hold", "hold": False})
        job = self.launch("auto")
        self.assertEqual(job["remote"]["machine"], self.id)
        with self.assertRaises(urllib.error.HTTPError) as caught:
            self.runner(job["id"], old_key)._call("start", {})
        self.assertEqual(caught.exception.code, 404)  # Another machine's run.
        with self.assertRaises(urllib.error.HTTPError) as caught:
            self.runner(job["id"], "dz_machine_wrong")._call("start", {})
        self.assertEqual(caught.exception.code, 401)
        self.runner(job["id"])._call("start", {})
        for name in ("../escape", "job.json", "a//b"):
            with self.assertRaises(urllib.error.HTTPError) as caught:
                agent._open(self.server, f"/api/compute/agent/jobs/{job['id']}/files/{name}", self.key, None, "PUT", b"x",
                            {"X-Content-SHA256": "0" * 64}).close()
            self.assertIn(caught.exception.code, (400, 404))
        with self.assertRaises(urllib.error.HTTPError) as caught:
            agent._open(self.server, f"/api/compute/agent/jobs/{job['id']}/files/out.txt", self.key, None, "PUT", b"x",
                        {"X-Content-SHA256": "0" * 64}).close()
        self.assertEqual(caught.exception.code, 409)  # Digest mismatch.
        self.assertFalse(list(study_runs.run_folder(self.root, job["id"]).glob(".*part")))

    def test_cancel_queued_and_running_and_lost_machine(self):
        queued = self.launch(self.id)
        study_runs.cancel(self.root, "lab", queued["id"])
        self.assertEqual(self.state(queued["id"])["state"], "cancelled")
        self.assertEqual(self.beat(self.key)["jobs"], [])
        slow = self.launch(self.id, behavior="slow")
        worker = self.runner(slow["id"])
        worker.start()
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline and not study_runs.read_progress(study_runs.run_folder(self.root, slow["id"])):
            time.sleep(0.1)
        self.assertEqual(self.state(slow["id"])["state"], "running")
        study_runs.cancel(self.root, "lab", slow["id"])
        worker.join(30)
        self.assertFalse(worker.is_alive())
        self.assertEqual(self.state(slow["id"])["state"], "cancelled")
        lost = self.launch(self.id, behavior="slow")
        self.runner(lost["id"])._call("start", {})
        folder = study_runs.run_folder(self.root, lost["id"])
        job = json.loads((folder / "job.json").read_text())
        job["remote"]["reported_at"] -= 1000
        (folder / "job.json").write_text(json.dumps(job))
        self.assertEqual(self.state(lost["id"])["reason"], "supervisor_lost")

    def place_gpu(self, need):
        return compute_api.place(self.research, "lab", {"needs_gpu": True, "gpu_memory_gb": need}, "auto")

    def test_gpu_memory_reserve_and_availability_rules(self):
        # The sample reports one 24 GB GPU with 14.7 GB in use, so about 8.7 GiB is free.
        with self.assertRaisesRegex(ValueError, "No registered machine"):
            self.place_gpu(12)
        row = next(r for r in compute_api.candidates(self.research, "lab", True, gpu_memory_gb=12) if r["id"] == self.id)
        self.assertIn("Needs 12 GB free on one GPU; 8.7 GB is free", row["reason"])
        self.assertEqual(self.place_gpu(6)["machine"], self.id)
        revision = lambda: next(m["revision"] for m in compute_api.registry(self.research).machines() if m["id"] == self.id)
        self.assertEqual(self.manage({"action": "update", "id": self.id, "revision": revision(), "rules": dict(STUDIES, keep_free_gb=4)})[0], 200)
        with self.assertRaisesRegex(ValueError, "No registered machine"):
            self.place_gpu(6)  # 4 GB stays free for other work on each GPU.
        self.assertEqual(self.manage({"action": "update", "id": self.id, "revision": revision(), "rules": dict(STUDIES, availability="manual")})[0], 200)
        with self.assertRaisesRegex(ValueError, "No registered machine"):
            self.launch("auto")
        self.assertEqual(self.launch(self.id)["remote"]["machine"], self.id)  # Chosen by name.
        night = self.join("Night box", "0.2.0", dict(STUDIES, availability="nights", max_jobs=2))[1]
        with patch.object(compute_api, "in_night_window", return_value=False):
            row = next(r for r in compute_api.candidates(self.research, "lab", False) if r["id"] == night)
            self.assertFalse(row["available"])
            self.assertIn("Available nights and weekends (20:00–08:00)", row["reason"])
        with patch.object(compute_api, "in_night_window", return_value=True):
            row = next(r for r in compute_api.candidates(self.research, "lab", False) if r["id"] == night)
            self.assertTrue(row["auto"])

    def test_night_window_crosses_midnight_and_covers_weekends(self):
        config = {"night_window": {"start_hour": 20, "end_hour": 8, "weekends": True}}
        def at(day, hour):  # 2026-11-30 is a Monday.
            return time.mktime((2026, 11, 30 + day, hour, 30, 0, 0, 0, -1))
        self.assertTrue(compute_api.in_night_window(config, at(0, 22)))
        self.assertTrue(compute_api.in_night_window(config, at(1, 3)))
        self.assertFalse(compute_api.in_night_window(config, at(1, 12)))
        self.assertTrue(compute_api.in_night_window(config, at(5, 12)))  # Saturday.
        config["night_window"]["weekends"] = False
        self.assertFalse(compute_api.in_night_window(config, at(5, 12)))

    @unittest.skipUnless(shutil.which("openssl"), "openssl creates the test certificate authority")
    def test_release_ca_is_served_with_its_fingerprint(self):
        conn = base.HTTPConnection(*self.research.server_address, timeout=4)
        conn.request("GET", "/api/compute/agent/ca.pem")
        self.assertEqual(conn.getresponse().status, 404)  # No release CA in this root yet.
        conn.close()
        (self.root / "configs/project").mkdir(parents=True, exist_ok=True)
        for name in ("ingress.json", "site.json"):
            shutil.copy(CONFIG_DIR / "project" / name, self.root / "configs/project" / name)
        pki = self.root / "var/dozo/private/pki/authority"
        pki.mkdir(parents=True, exist_ok=True)
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=test",
                        "-keyout", str(pki / "root.key"), "-out", str(pki / "root.crt")], check=True, capture_output=True)
        expected = subprocess.run(["openssl", "x509", "-in", str(pki / "root.crt"), "-noout", "-fingerprint", "-sha256"],
                                  check=True, capture_output=True, text=True).stdout.strip().split("=", 1)[1]
        self.assertEqual(compute_api.gateway_ca(self.root)["fingerprint"], expected)
        conn = base.HTTPConnection(*self.research.server_address, timeout=4)
        conn.request("GET", "/api/compute/agent/ca.pem")
        res = conn.getresponse()
        self.assertEqual((res.status, res.read()), (200, (pki / "root.crt").read_bytes()))
        conn.close()
        self.assertEqual(self.manage({"action": "hold", "hold": False})[0], 200)
        status, body, = base.ComputeTest.state(self)
        self.assertEqual(body["ca_fingerprint"], expected)


if __name__ == "__main__":
    unittest.main()
