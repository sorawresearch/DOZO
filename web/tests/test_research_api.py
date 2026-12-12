"""Exercise the same HTTP storage and permission boundaries as the workbench."""
from contextlib import closing
from functools import partial
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
import fcntl
import hashlib
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
from unittest.mock import patch
import threading
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from preview_server import Handler
from dozo.core.research_config import research_config


class QuietHandler(Handler):
    def log_message(self, *args):
        pass


class ResearchApiTests(unittest.TestCase):
    run_id = "web-isaac-grasp-0123456789ab"

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        (self.root / "logs").mkdir()
        folder = self.root / "var/runs" / self.run_id
        folder.mkdir(parents=True)
        (folder / "result.json").write_text('{"status":"grasp_passed","model":"fixture"}')
        self.raw = b'{"sim_time":0,"lift_mm":0,"pads":0,"table":true}\n{"sim_time":0.1,"lift_mm":10,"pads":2,"table":false}\n'
        (folder / "trajectory.jsonl").write_bytes(self.raw)
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), partial(QuietHandler, directory=temp.name))
        self.server.allow_unauthenticated_fixture = True
        self.server.launch_root = self.root
        self.server.operators = {"127.0.0.1"}
        threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": .02}, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def test_hashed_browser_asset_get_and_head_agree_on_cache_and_transfer_size(self):
        fixture = self.root / "workbench/assets/entry-hashed.js"
        fixture.parent.mkdir(parents=True)
        fixture.write_bytes(b"export const ready=true")
        for method in ("GET", "HEAD"):
            connection = HTTPConnection("127.0.0.1", self.server.server_port, timeout=3)
            try:
                connection.request(method, "/workbench/assets/entry-hashed.js")
                result = connection.getresponse()
                self.assertEqual(result.status, 200)
                self.assertEqual(result.headers.get_all("Cache-Control"), ["private, max-age=31536000, immutable"])
                self.assertEqual(int(result.getheader("Content-Length")), fixture.stat().st_size)
                self.assertEqual(result.read(), fixture.read_bytes() if method == "GET" else b"")
            finally:
                connection.close()

    def test_browser_license_notice_is_public_and_revalidated(self):
        from access_gateway import is_public_build_file
        from workbench_http import BROWSER_LICENSES

        self.assertTrue(is_public_build_file(BROWSER_LICENSES))
        self.assertFalse(is_public_build_file("/workbench/assets/other.md"))
        notice = self.root / BROWSER_LICENSES.lstrip("/")
        notice.parent.mkdir(parents=True)
        notice.write_bytes(b"Dependency notices")
        with closing(HTTPConnection("127.0.0.1", self.server.server_port, timeout=3)) as conn:
            conn.request("GET", BROWSER_LICENSES)
            response = conn.getresponse()
            self.assertEqual(response.status, 200)
            self.assertEqual(response.read(), notice.read_bytes())
            self.assertIn("must-revalidate", response.getheader("Cache-Control"))
            tag = response.getheader("ETag")
            self.assertTrue(tag)
            conn.request("HEAD", BROWSER_LICENSES, headers={"If-None-Match": tag})
            response = conn.getresponse()
            self.assertEqual(response.status, 304)
            self.assertEqual(response.read(), b"")

    def test_shared_settings_authority_and_peer_guard(self):
        from dozo.core.research_config import CONFIG_PATH
        config = self.root / "workbench.json"
        config.write_bytes(CONFIG_PATH.read_bytes())
        target = "/api/research/config"
        peer = "http://127.0.0.1:18768"
        host = "127.0.0.1:" + str(self.server.server_port)
        def call(method, origin, revision, action="settings", endpoint=target):
            conn = HTTPConnection("127.0.0.1", self.server.server_port)
            headers = {"Origin": origin, "X-Dozo-Config": revision, "X-Workcell-Action": action,
                       "Content-Type": "application/json", "Access-Control-Request-Method": "PUT",
                       "Access-Control-Request-Headers": "content-type,x-workcell-action,x-dozo-config"}
            try:
                conn.request(method, endpoint, json.dumps({"training": {"default_epochs": 18}}), headers)
                reply = conn.getresponse()
                return reply.status, reply.getheader("Access-Control-Allow-Origin"), reply.read()
            finally:
                conn.close()
        with patch("dozo.core.research_config.CONFIG_PATH", config):
            before = research_config()
            self.assertEqual(call("OPTIONS", peer, before.revision)[:2], (405, None))
            self.assertEqual(call("OPTIONS", peer, before.revision, endpoint="/api/training/jobs")[0], 405)
            self.assertEqual(call("PUT", "https://untrusted.example", before.revision)[:2], (403, None))
            self.assertEqual(call("PUT", peer, before.revision, action="train")[0], 403)
            self.server.operators.clear()
            self.assertEqual(call("PUT", peer, before.revision)[0], 403)
            self.server.operators.add("127.0.0.1")
            self.assertEqual(call("PUT", peer, before.revision)[0], 403)
            ok, cors, raw = call("PUT", "http://" + host, before.revision)
            self.assertEqual((ok, cors), (200, None))
            self.assertEqual(json.loads(raw), research_config().public())
            self.assertEqual(research_config().training.default_epochs, 18)
            self.assertEqual(call("PUT", "http://" + host, before.revision)[0], 409)
            self.assertEqual(self.request("/api/research/settings")[1]["config"], json.loads(raw))

    def request(self, path, body=None, action=None, revision="current", vla_revision=None, method=None, cookie=None):
        host = "127.0.0.1:" + str(self.server.server_port)
        headers = {"Origin": "http://" + host, "Content-Type": "application/json"}
        if action:
            headers["X-Workcell-Action"] = action
            if revision is not None:
                headers["X-Dozo-Config"] = research_config().revision if revision == "current" else revision
        if cookie:
            headers["Cookie"] = cookie
        if vla_revision is not None:
            headers["X-Dozo-VLA-Config"] = vla_revision
        conn = HTTPConnection("127.0.0.1", self.server.server_port, timeout=5)
        try:
            conn.request(method or ("GET" if body is None else "POST"), path,
                         json.dumps(body).encode() if body is not None else None, headers)
            reply = conn.getresponse()
            raw = reply.read()
            return reply.status, json.loads(raw) if reply.getheader("Content-Type") == "application/json" else raw
        finally:
            conn.close()

    def test_numerical_requests_are_scoped_and_recover_only_owned_legacy_jobs(self):
        from concurrent.futures import ThreadPoolExecutor
        from contextlib import contextmanager
        from shutil import copytree
        from accounts import Accounts
        from resource_catalog import ResourceCatalog
        from dozo.training import TrainingQueue

        accounts = Accounts(self.root)
        password = "local-test-account-passphrase"
        accounts.bootstrap("admin", password)
        self.server.accounts = accounts
        self.server.gateway_role = "research"
        self.server.allow_unauthenticated_fixture = False
        catalog = ResourceCatalog(self.root, accounts)
        for workspace in ("alpha", "beta"):
            accounts.manage("admin", dict(action="create_workspace", id=workspace, name=workspace))
        for user in ("alice", "bob"):
            accounts.manage("admin", dict(action="create_account", user=user, password=password))

        def login(user, workspace):
            accounts.manage("admin", dict(action="grant_workspace", id=workspace, subject_type="user",
                                          subject=user, role="editor"))
            token = accounts.sign_in(user, password)["token"]
            accounts.select_workspace(token, workspace)
            return "dozo_session=" + token

        alpha = login("alice", "alpha")
        beta = login("alice", "beta")
        teammate = login("bob", "alpha")
        runs = self.root / "var/runs"
        second = self.run_id.replace("0123456789ab", "9876543210ab")
        copytree(runs / self.run_id, runs / second)

        def dataset(workspace, cookie, run_id):
            catalog.record("run", run_id, workspace, "alice")
            status, result = self.request("/api/data/versions", {"name": "Dynamics", "run_ids": [run_id]},
                                          "dataset", cookie=cookie)
            self.assertEqual(status, 201, result)
            return result["id"]

        first_version = dataset("alpha", alpha, self.run_id)
        second_version = dataset("beta", beta, second)
        jobs = "/api/training/jobs"

        def submit(cookie, version, key, *, epochs=1, expected=202):
            status, response = self.request(jobs, dict(version_id=version, epochs=epochs, request_id=key),
                                            "train", cookie=cookie)
            self.assertEqual(status, expected, response)
            if status == 202:
                self.assertEqual(response["request_id"], key)
                return response["id"]

        key = "shared-browser-key"
        committed, replay_waiting, release = threading.Event(), threading.Event(), threading.Event()
        publish = ResourceCatalog.publishing
        reconcile = ResourceCatalog.reconcile_publications

        @contextmanager
        def hold_grant(catalog, *args):
            with publish(catalog, *args):
                yield
                committed.set()
                self.assertTrue(release.wait(5))

        def observe_replay(catalog, *args, **kwargs):
            if kwargs.get("wait"):
                replay_waiting.set()
            return reconcile(catalog, *args, **kwargs)

        with (patch.object(ResourceCatalog, "publishing", hold_grant),
              patch.object(ResourceCatalog, "reconcile_publications", observe_replay),
              ThreadPoolExecutor(max_workers=3) as clients):
            creation = clients.submit(submit, alpha, first_version, key)
            try:
                self.assertTrue(committed.wait(5))
                retries = [clients.submit(submit, alpha, first_version, key) for _ in range(2)]
                self.assertTrue(replay_waiting.wait(5))
            finally:
                release.set()
            first = creation.result()
            self.assertEqual([retry.result() for retry in retries], [first, first])
        second = submit(beta, second_version, key)
        third = submit(teammate, first_version, key)
        self.assertEqual(len({first, second, third}), 3)
        self.assertEqual(submit(alpha, first_version, key), first)
        self.assertEqual(submit(beta, second_version, key), second)
        self.assertEqual(submit(teammate, first_version, key), third)
        submit(alpha, first_version, key, epochs=2, expected=400)
        self.assertEqual(self.request(jobs + "/" + first, cookie=beta)[0], 404)
        self.assertEqual(self.request(jobs + "/" + first, cookie=alpha)[1]["request_id"], key)

        queue = TrainingQueue(self.root)
        old_key = "pre-upgrade-key"
        previous_digest = hashlib.sha256(json.dumps(["alpha", old_key]).encode()).hexdigest()
        old = queue.enqueue(first_version, epochs=1, request_id=previous_digest)["id"]
        catalog.record("training", old, "alpha", "alice")
        self.assertEqual(submit(alpha, first_version, old_key), old)
        other_actor = submit(teammate, first_version, old_key)
        other_workspace = submit(beta, second_version, old_key)
        self.assertEqual(len({old, other_actor, other_workspace}), 3)
        catalog.change("training", old, "archive", user="alice", workspace="alpha")
        submit(alpha, first_version, old_key, expected=404)
        orphan_key = "old-without-owner"
        digest = hashlib.sha256(json.dumps(["alpha", orphan_key]).encode()).hexdigest()
        unassigned = queue.enqueue(first_version, epochs=1, request_id=digest)["id"]
        self.assertNotEqual(submit(alpha, first_version, orphan_key), unassigned)
        self.assertEqual(len(queue.jobs()), 8)

    def test_registry_views_decouple_browsing_from_runtime_discovery(self):
        with (patch("dozo.training.gpu_devices.inventory", side_effect=AssertionError("GPU probe")),
              patch("dozo.training.vla_runs.readiness", side_effect=AssertionError("runtime probe")),
              patch("dozo.training.queue.TrainingQueue._health", side_effect=AssertionError("worker probe"))):
            for collection, keys in (("vla", {"runs", "suites", "metrics", "operator"}), ("jobs", {"recipes", "jobs"})):
                status, result = self.request("/api/training/" + collection + "?view=registry")
                self.assertEqual(status, 200)
                self.assertEqual(set(result), keys)

    def test_vla_readiness_separates_device_and_recipe_requirements_without_host_paths(self):
        from accounts import Accounts
        from dozo.training import vla_runs

        accounts = self.server.accounts = Accounts(self.root)
        password = "temporary lab account passphrase"
        accounts.bootstrap("admin", password)
        self.server.gateway_role = "research"
        self.server.allow_unauthenticated_fixture = False
        accounts.manage("admin", dict(action="create_account", user="member", password=password))
        cookies = {}
        for workspace, role in (("alpha", "editor"), ("beta", "viewer")):
            accounts.manage("admin", dict(action="create_workspace", id=workspace, name=workspace))
            accounts.manage("admin", dict(action="grant_workspace", id=workspace, subject_type="user",
                                          subject="member", role=role))
            token = accounts.sign_in("member", password)["token"]
            accounts.select_workspace(token, workspace)
            cookies[role] = "dozo_session=" + token

        profile, configs, revision = vla_runs.catalog()
        profile["python"] = str(self.root / "private-python")
        for recipe in profile["recipes"]:
            config = configs[recipe["id"]]
            config["checkpoint"] = str(self.root)
            if "dataset_root" in config:
                config["dataset_root"] = str(self.root)
        gpu = dict(index=0, uuid="GPU-fixture", ready=True)

        def read(role="editor"):
            code, result = self.request("/api/training/vla", cookie=cookies[role])
            self.assertEqual(code, 200, result)
            self.assertEqual(result["operator"], role == "editor")
            self.assertNotIn(str(self.root), json.dumps(result))
            return result["readiness"], {r["id"]: r["readiness"] for r in result["recipes"]}

        with (patch.object(vla_runs, "catalog", return_value=(profile, configs, revision)),
              patch.object(vla_runs.gpu_devices, "inventory", return_value=[gpu]) as inventory):
            common = ["interpreter", "weights_manifest"]
            for role in cookies:
                status, recipes = read(role)
                self.assertEqual(status["issues"], common)
                self.assertIn("interpreter", status["message"])
                self.assertNotIn("LIBERO", status["message"])
                self.assertEqual(recipes["openvla-lora"]["issues"], common + ["libero_demos"])
                for key in ("openvla-scene-lora", "openvla-world-lora"):
                    self.assertEqual(recipes[key]["issues"], common)
            with patch.object(vla_runs, "PACKAGE", self.root):
                self.assertIn("trainer", read()[0]["issues"])
            inventory.return_value = []
            self.assertEqual(read()[0]["issues"], ["gpu_undetected", *common])
            inventory.return_value = [gpu]
            profile["python"] = sys.executable
            (self.root / "dozo-source.json").write_text("{}")
            status, recipes = read()
            self.assertTrue(status["ready"] and recipes["openvla-scene-lora"]["ready"])
            self.assertEqual(recipes["openvla-lora"]["issues"], ["libero_demos"])
            for task in configs["openvla-lora"]["tasks"]:
                (self.root / (task + "_demo.hdf5")).touch()
            self.assertTrue(read()[1]["openvla-lora"]["ready"])
            with vla_runs.gpu_devices.reservation(self.root, [gpu["uuid"]]):
                status, recipes = read()
                self.assertEqual(status["issues"], ["gpu_busy"])
                self.assertTrue(recipes["openvla-lora"]["ready"])
            self.assertTrue(read()[0]["ready"])

        # A future failure may carry raw probe details. The gateway only forwards known issues.
        private = {"ready": False, "message": str(self.root), "issues": ["interpreter", str(self.root)]}
        with patch.object(vla_runs, "overview", return_value={"operator": False, "runs": [], "recipes": [], "readiness": private}):
            self.assertEqual(read("viewer")[0]["issues"], ["interpreter"])

    def test_vla_launch_requires_operator_and_both_current_profiles(self):
        url = "/api/training/vla"
        code, index = self.request(url)
        self.assertEqual(code, 200)
        self.assertEqual({s["kind"] for s in index["suites"]}, {"offline", "simulation"})
        self.assertFalse(index["runs"])
        runs = url + "/runs"
        body = {"kind":"finetune", "recipe":"openvla-lora"}
        self.assertEqual(self.request(runs, body)[0], 403)
        self.assertEqual(self.request(runs, body, "train", revision=None)[0], 428)
        self.assertEqual(self.request(runs, body, "train")[0], 428)
        self.assertEqual(self.request(runs, body, "train", vla_revision="outdated")[0], 409)
        self.assertFalse(self.request(url)[1]["runs"])

    def test_live_vla_frame_is_readonly_and_bound_to_active_native_trial(self):
        from dozo.training import vla_runs
        from dozo.robot_learning.evaluation.robot_benchmark import publish_progress
        job_id = "vla-" + "1" * 32
        folder = vla_runs.run_path(self.root, job_id)
        folder.mkdir(parents=True)
        profile, protocols, revision = vla_runs.catalog()
        vla_runs.pin_catalog(self.root, profile, protocols, revision)
        cfg = protocols["libero-spatial-smoke"]
        suite, task = cfg["suite"], cfg["tasks"][0]["id"]
        job = dict(id=job_id, kind="benchmark", state="running", recipe=None, suite=suite,
                   config_revision=revision, config_digest=vla_runs.digest(cfg), has_checkpoint=False)
        vla_runs.write(folder / "job.json", job)
        vla_runs.write(folder / "config.json", cfg)
        detail = "/api/training/vla/runs/" + job_id
        report = dict(suite=suite, kind="simulation", status="running",
                      active_episode=dict(task_id=task, initial_state=49, step=0))
        self.server.operators.clear()
        with (folder / "owner.lock").open("a") as lease:
            fcntl.flock(lease, fcntl.LOCK_EX)
            publish_progress(folder, report)
            self.assertNotIn("frame_url", self.request(detail)[1]["benchmark"]["active_episode"])
            def publish_frame(raw, step):
                sha = hashlib.sha256(raw).hexdigest()
                report["active_episode"].update(frame_sha256=sha, step=step)
                publish_progress(folder, report, raw)
                episode = self.request(detail)[1]["benchmark"]["active_episode"]
                self.assertEqual(episode["frame_sha256"], sha)
                return episode["frame_url"]
            first = publish_frame(b"reset", 0)
            self.assertEqual(self.request(first), (200, b"reset"))
            second = publish_frame(b"new native observation", 5)
            self.assertEqual(self.request(first)[0], 404)
            self.assertEqual(self.request(second.replace("/49/5/", "/48/5/"))[0], 404)
            self.assertEqual(self.request(second.replace(task, "../other"))[0], 404)
            self.assertEqual(self.request(second.replace(job_id, "vla-" + "2" * 32))[0], 404)
            connection = HTTPConnection("127.0.0.1", self.server.server_port)
            try:
                for method in ("GET", "HEAD"):
                    connection.request(method, second)
                    response = connection.getresponse()
                    self.assertEqual((response.status, response.getheader("Cache-Control"), response.getheader("Content-Type")),
                                     (200, "no-store", "image/png"))
                    self.assertEqual(int(response.getheader("Content-Length")), len(b"new native observation"))
                    self.assertEqual(response.read(), b"new native observation" if method == "GET" else b"")
            finally:
                connection.close()
            self.assertFalse(any("live-policy" in name for name in vla_runs.inventory(folder)))
            file, = folder.glob(".live-policy-*.png")
            file.write_bytes(b"changed pixels")
            self.assertEqual(self.request(second)[0], 409)
            file.unlink()
            self.assertEqual(self.request(second)[0], 404)
            file.symlink_to(folder / "job.json")
            self.assertEqual(self.request(second)[0], 404)
            file.unlink()
            file.write_bytes(b"new native observation")
            for changes in ({"state": "cancelled"}, {"state": "completed"}, {"kind": "finetune"}):
                vla_runs.write(folder / "job.json", {**job, **changes})
                self.assertEqual(self.request(second)[0], 404)
            vla_runs.write(folder / "job.json", job)
            vla_runs.write(folder / "benchmark.json", {**report, "kind": "offline"})
            self.assertEqual(self.request(second)[0], 404)
            publish_progress(folder, {**report, "status":"completed", "active_episode":None})
            self.assertEqual(self.request(second)[0], 404)
        self.assertEqual(self.request(detail)[1]["state"], "interrupted")

    def test_downloads_report_integrity_conflict_before_sending_any_data(self):
        _, version = self.request("/api/data/versions", {"name":"Integrity", "run_ids":[self.run_id]}, "dataset")
        base = "/api/data/versions/" + version["id"]
        objects = self.root / "var/dozo/datasets/objects"
        source = version["sources"][0]
        for key, path in (("sha256", "/sources/"+self.run_id+"/native"), ("result_sha256", "/sources/"+self.run_id+"/result"),
                          ("channel_sha256", "/samples"), ("channel_sha256", "/preview")):
            blob = objects / source[key]
            blob.chmod(0o644)
            original = blob.read_bytes()
            blob.write_bytes(original + b" ")
            code, reply = self.request(base + path)
            self.assertEqual(code, 409)
            self.assertIn("SHA-256", reply["error"])
            blob.write_bytes(original)
        self.assertEqual(self.request(base + "/samples")[0], 200)

    def test_damaged_training_archive_only_blocks_that_job_and_its_weights(self):
        from dozo.core.research_config import CONFIG_PATH
        from dozo.training import TrainingQueue
        from dozo.training.worker import run_once
        jobs = "/api/training/jobs"
        datasets = "/api/data/versions"
        _, data = self.request(datasets, {"name": "Source", "run_ids": [self.run_id]}, "dataset")
        submit = {"version_id": data["id"], "epochs": 1}
        _, first = self.request(jobs, submit, "train")
        self.assertTrue(run_once(TrainingQueue(self.root), "worker"))
        config = self.root / "workbench.json"
        settings = json.loads(CONFIG_PATH.read_bytes())
        settings["ui"]["jobs_poll_ms"] += 100
        config.write_text(json.dumps(settings))
        with patch("dozo.core.research_config.CONFIG_PATH", config):
            _, fresh = self.request(datasets, {"name": "Fresh", "run_ids": [self.run_id]}, "dataset")
            _, second = self.request(jobs, {"version_id": fresh["id"], "epochs": 1}, "train")
            self.assertTrue(run_once(TrainingQueue(self.root), "worker"))
            archive = self.root / "var/dozo/config/research" / (first["config_revision"] + ".json")
            archive.chmod(0o600)
            archive.write_bytes(b"{}")
            for path in (jobs, jobs + "?view=registry"):
                status, result = self.request(path)
                self.assertEqual(status, 200, result)
                rows = {j["id"]: j for j in result["jobs"]}
                self.assertIn("SHA-256", rows[first["id"]]["archive_error"])
                self.assertFalse(rows[first["id"]]["has_checkpoint"])
                self.assertTrue(rows[second["id"]]["has_checkpoint"])
            status, result = self.request("/api/training/checkpoints")
            self.assertEqual(status, 200, result)
            rows = {j["id"]: j for j in result["checkpoints"]}
            self.assertEqual(rows[first["id"]]["files"], [])
            self.assertFalse(rows[first["id"]]["inference_available"])
            self.assertIn("SHA-256", rows[first["id"]]["purge_blocked"])
            self.assertTrue(rows[second["id"]]["files"])
            for suffix in ("", "/checkpoint"):
                self.assertEqual(self.request(jobs + "/" + first["id"] + suffix)[0], 409)
                self.assertEqual(self.request(jobs + "/" + second["id"] + suffix)[0], 200)

    def test_checkpoint_http_consistency_and_trash_restore(self):
        from dozo.training import TrainingQueue
        from dozo.training.worker import run_once
        _,version=self.request("/api/data/versions", {"name":"Test", "run_ids":[self.run_id]}, "dataset")
        _,job=self.request("/api/training/jobs", {"version_id":version["id"], "epochs":1}, "train")
        run_once(TrainingQueue(self.root), "test")
        endpoint="/api/training/checkpoints"
        row,=self.request(endpoint)[1]["checkpoints"]
        self.assertTrue(row["inference_available"])
        prediction_url = "/api/training/jobs/" + job["id"] + "/prediction?run_id=" + self.run_id + "&offset="
        code, prediction = self.request(prediction_url + "0")
        self.assertEqual(code, 200)
        self.assertEqual(prediction["checkpoint_sha256"], row["files"][0]["sha256"])
        self.assertEqual(prediction["dataset_digest"], version["digest"])
        self.assertEqual(prediction["sample"]["state"], [0, 0, 1])
        self.assertEqual(prediction["features"], ["lift_mm", "pad_count", "table_contact"])
        self.assertGreater(prediction["prediction"][0], 0)
        self.assertEqual(prediction["error"], [v-y for v,y in zip(prediction["prediction"], [10,2,0])])
        self.assertEqual(self.request(prediction_url + "1")[0], 400)
        self.assertEqual(self.request(prediction_url + "0&offset=2")[0], 400)
        url=endpoint+"/"+row["id"]
        write=lambda body, action="train": self.request(url,body,action,method="PUT")
        change={"revision":0,"digest":row["digest"],"changes":{"tags":["verified"],"starred":True}}
        self.assertEqual(write(change,None)[0],403)
        self.assertEqual(write(change)[0],200)
        self.assertEqual(write(change)[0],409)
        self.assertEqual(write({**change,"revision":1,"changes":{"trashed":True}})[0],200)
        self.assertEqual(self.request("/api/training/jobs/"+job["id"]+"/checkpoint")[0],404)
        self.assertFalse(self.request("/api/training/jobs/"+job["id"])[1]["has_checkpoint"])
        self.assertEqual(self.request(prediction_url + "0")[0], 404)
        self.assertEqual(write({**change,"revision":2,"changes":{"trashed":False}})[0],200)
        again,=self.request(endpoint)[1]["checkpoints"]
        self.assertEqual((again["card"]["tags"],again["digest"],again["bytes"]),(["verified"],row["digest"],row["bytes"]))
        self.assertEqual(self.request("/api/training/jobs/"+job["id"]+"/checkpoint")[0],200)

    def test_pin_export_then_queue_and_cancel(self):
        url = "/api/data/versions"
        source, = self.request("/api/data/sources")[1]["sources"]
        self.assertEqual((source["id"], source["channel"]), (self.run_id, "grasp-telemetry-v1"))
        body = {"name": "Regression", "run_ids": [self.run_id]}
        self.assertEqual(self.request(url, body)[0], 403)
        self.assertEqual(self.request(url, {**body, "run_ids":["../etc"]}, "dataset")[0], 400)
        self.assertEqual(self.request("/api/research/config")[1], research_config().public())
        self.assertEqual(self.request(url, body, "dataset", revision=None)[0], 428)
        self.assertEqual(self.request(url, body, "dataset", revision="stale")[0], 409)
        self.assertFalse(self.request(url)[1]["versions"])
        code, version = self.request(url, body, "dataset")
        self.assertEqual(code, 201)
        self.assertEqual(self.request("/api/research/config/" + version["config_revision"])[1], research_config().public())
        base = url + "/" + version["id"]
        self.assertEqual(len(self.request(base)[1]["preview"]), 1)
        page = self.request(base + "/preview?run_id=" + self.run_id)[1]
        self.assertEqual((len(page["preview"]), page["total"]), (1, 1))
        self.assertEqual(self.request(base + "/preview?offset=1")[1]["preview"], [])
        self.assertEqual(self.request(base + "/preview?limit=1000000")[0], 400)
        self.assertEqual(self.request(base + "/preview?run_id=absent")[0], 404)
        self.assertEqual(self.request(base + "/manifest")[1]["digest"], version["digest"])
        self.assertEqual(self.request(base + "/sources/" + self.run_id + "/native"), (200, self.raw))
        self.assertEqual(json.loads(self.request(base + "/samples")[1])["run_id"], self.run_id)
        self.assertEqual(self.request(url, body, "dataset")[1]["id"], version["id"])
        jobs = "/api/training/jobs"
        status, job = self.request(jobs, {"version_id":version["id"]}, "train")
        self.assertEqual((status,job["state"]), (202,"queued"))
        self.assertEqual(self.request(jobs + "/" + job["id"] + "/cancel", {}, "train")[1]["state"], "cancelled")
        self.server.operators.clear()
        self.assertEqual(self.request(url)[1]["operator"], False)
        self.assertEqual(self.request(jobs, {"version_id":version["id"]}, "train")[0], 403)

    def put(self, path, body, **kw):
        return self.request(path, body, "dataset", method="PUT", **kw)

    def robodojo_run(self, run_id="web-policy-0123456789ab", steps=2):
        folder = self.root / "var/runs" / run_id
        sim = folder / "sim"
        sim.mkdir(parents=True)
        (folder / "result.json").write_text('{"status":"incomplete","task":"build_tower"}')
        (sim / "native_result.json").write_text(json.dumps({"episode_id": "ep", "native_control_steps": steps}))
        (sim / "actions.jsonl").write_text("".join(
            json.dumps(dict(step=i, command=[i / 4] * 14, observation_id="ep:0")) + "\n" for i in range(1, steps + 1)))
        (sim / "video-frames.jsonl").write_text("".join(
            json.dumps(dict(native_control_step=i, simulation_time_s=i * 0.04)) + "\n" for i in range(steps + 1)))
        for step in range(steps + 1):
            d = sim / "observations" / f"{step:06}"
            d.mkdir(parents=True)
            arm = dict(joint_pos=[step / 4] * 6, gripper=1, measured_gripper=0.7)
            (d / "state.json").write_text(json.dumps(dict(step_id=step, episode_id="ep", observation_id=f"ep:{step}",
                                                          instruction="Stack the blocks.", arms={"left": arm, "right": arm})))
            (d / "cam_high.png").write_bytes(b"png-%d" % step)
        return run_id

    def test_episode_media_and_step_frames(self):
        run_id = self.robodojo_run()
        code, version = self.request("/api/data/versions", {"name": "Robot", "run_ids": [run_id]}, "dataset")
        self.assertEqual(code, 201)
        base = "/api/data/versions/" + version["id"]
        episode, = self.request(base + "/episodes")[1]["episodes"]
        self.assertEqual((episode["instruction"], episode["duration_s"], episode["sample_count"]), ("Stack the blocks.", 0.08, 2))
        self.assertEqual(episode["media"], dict(cameras=["cam_high"], step_frames=True, replay=False, still=False, reason=None))
        self.assertIsNone(episode["annotation"])
        self.assertEqual(self.request(base + f"/sources/{run_id}/frames/1/cam_high"), (200, b"png-1"))
        for bad in ("frames/3/cam_high", "frames/1/cam_left_wrist", "frames/1/depth"):
            self.assertEqual(self.request(base + f"/sources/{run_id}/{bad}")[0], 404)
        sources = self.request("/api/data/sources")[1]["sources"]
        self.assertEqual({s["id"]: s["versioned"] for s in sources}, {run_id: True, self.run_id: False})
        trash = self.root / "logs/web-run-trash"
        trash.mkdir()
        (trash / run_id).write_text("")
        episode, = self.request(base + "/episodes")[1]["episodes"]
        self.assertFalse(episode["media"]["step_frames"])
        self.assertIn("Trash", episode["media"]["reason"])
        self.assertEqual(self.request(base + f"/sources/{run_id}/frames/1/cam_high")[0], 404)

    def test_labels_need_operator_current_revision_and_carry_into_next_version(self):
        _, version = self.request("/api/data/versions", {"name": "Grasp", "run_ids": [self.run_id]}, "dataset")
        base = "/api/data/versions/" + version["id"]
        url = base + "/annotations/" + self.run_id
        listing = self.request(base + "/annotations")[1]
        self.assertEqual((listing["items"], listing["schema"]["outcomes"]), ([], ["success", "unsuccessful", "error"]))
        label = {"instruction": "Pick up the yellow cube.", "outcome": "success", "quality": "good",
                 "tags": ["regrasp"], "note": "", "segments": [[0, 1, "reach"]],
                 "boxes": [[1, 0.1, 0.2, 0.3, 0.4, "yellow cube"]], "points": [[0, 0.5, 0.5, "gripper tip"]]}
        body = {"label": label, "status": "labeled", "revision": None}
        self.assertEqual(self.request(url, body, method="PUT")[0], 403)
        self.assertEqual(self.request(url, body, "train", method="PUT")[0], 403)
        self.assertEqual(self.put(url, body, revision=None)[0], 428)
        self.assertEqual(self.put(url, body, revision="stale")[0], 409)
        for bad in ({"boxes": [[1, 0.9, 0.2, 0.3, 0.4, "cube"]]}, {"segments": [[0, 2, "a"]]}, {"outcome": "great"}):
            code, reply = self.put(url, {**body, "label": {**label, **bad}})
            self.assertEqual(code, 400, reply)
        self.assertEqual(self.request(base + "/annotations/web-mujoco-0123456789ab")[0], 404)
        code, saved = self.put(url, body)
        self.assertEqual((code, saved["label"]["note"], saved["status"]), (200, None, "labeled"))
        suggestions = self.request(base + "/annotations")[1]["schema"]
        self.assertEqual(suggestions["object_labels"], ["yellow cube", "gripper", "gripper tip"])
        self.assertEqual(suggestions["tags"].count("regrasp"), 1)
        self.assertEqual(self.put(url, body)[0], 409)  # Another client already saved a first label.
        code, reviewed = self.put(url, {**body, "status": "review", "revision": saved["revision"]})
        self.assertEqual((code, reviewed["status"]), (200, "review"))
        self.assertEqual(self.request(url)[1]["label"], saved["label"])
        self.assertEqual(self.request("/api/data/versions")[1]["versions"][0]["labels"], {"labeled": 0, "review": 1})
        exported = self.request(base + "/annotations/export")[1]
        self.assertEqual([label["run_id"] for label in exported["labels"]], [self.run_id])
        # Pinning the same runs with the labels makes a new version that freezes them.
        code, nxt = self.request("/api/data/versions", {"name": "Grasp", "run_ids": [self.run_id],
                                                        "labels_from": version["id"]}, "dataset")
        self.assertEqual((code, nxt["version"], nxt["annotations"]["count"]), (201, 2, 1))
        carried = self.request("/api/data/versions/" + nxt["id"] + "/annotations/" + self.run_id)[1]
        self.assertEqual(self.request(base + "/pinned-labels.json")[0], 404)
        self.assertEqual(self.request("/api/data/versions/ds-00000000000000000000000000000000/annotations")[0], 404)
        published = "/api/data/versions/" + nxt["id"]
        code, snapshot = self.request(published + "/pinned-labels.json")
        self.assertEqual(code, 200)
        self.assertEqual(snapshot["labels"][self.run_id], {"label": saved["label"], "status": "review"})
        connection = HTTPConnection("127.0.0.1", self.server.server_port)
        with closing(connection):
            connection.request("GET", published + "/pinned-labels.json")
            response = connection.getresponse()
            self.assertEqual(hashlib.sha256(response.read()).hexdigest(), nxt["annotations"]["sha256"])
        # Working labels may continue to change without altering the published snapshot.
        code, _ = self.put(published + "/annotations/" + self.run_id, {
            "label": {"instruction": "Revised working instruction"}, "status": "labeled",
            "revision": carried["revision"]})
        self.assertEqual(code, 200)
        self.assertEqual(self.request(published + "/pinned-labels.json")[1], snapshot)
        self.assertEqual(self.request(published + "/annotations/export")[1]["labels"][0]["label"]["instruction"],
                         "Revised working instruction")
        self.assertEqual((carried["status"], carried["label"]), ("review", saved["label"]))
        self.assertEqual(self.request("/api/data/versions/" + nxt["id"] + "/manifest")[1]["annotations"], nxt["annotations"])
        with closing(sqlite3.connect(self.root / "var/dozo/datasets/catalog.sqlite3")) as db, db:
            db.execute("UPDATE annotations SET label=replace(label,'regrasp','edited')")
        self.assertEqual(self.request(url)[0], 409)

    def test_augmentation_recipe_is_validated_and_recorded_on_queued_jobs(self):
        _, version = self.request("/api/data/versions", {"name": "Aug", "run_ids": [self.run_id]}, "dataset")
        url = "/api/data/versions/" + version["id"] + "/augmentation"
        info = self.request(url)[1]
        self.assertIsNone(info["saved"])
        self.assertEqual((info["training"]["applied"], info["save_as_version"]["available"]), (False, False))
        self.assertIn("mirror", info["unavailable"])
        self.assertIn("action_noise", info["unavailable"])  # Grasp telemetry has no commanded action.
        first_request = {"version_id": version["id"], "request_id": "before-recipe"}
        code, first = self.request("/api/training/jobs", first_request, "train")
        self.assertEqual((code, first["augmentation"], first["augmentation_status"]), (202, None, "none"))
        off = lambda **p: {"enabled": False, **p}
        recipe = {"image": {"crop": {"enabled": True, "min_scale": 0.9}, "color_jitter": off(strength=0.2, hue=0.05),
                            "camera_shift": off(pixels=8), "noise": off(sigma=0.01), "background": off()},
                  "trajectory": {"action_noise": off(sigma=0.02), "temporal_stride": off(max_stride=2), "mirror": off()},
                  "language": {"paraphrase": {"enabled": True, "variants": ["Grasp the yellow block."]}},
                  "copies": 4, "seed": 7}
        mirrored = {**recipe, "trajectory": {**recipe["trajectory"], "mirror": {"enabled": True}}}
        code, reply = self.put(url, {"recipe": mirrored, "revision": None})
        self.assertEqual(code, 400)
        self.assertIn("not symmetric", reply["error"])
        self.assertEqual(self.put(url, {"recipe": {**recipe, "copies": 9}, "revision": None})[0], 400)
        code, saved = self.put(url, {"recipe": recipe, "revision": None})
        self.assertEqual((code, saved["recipe"]["image"]["crop"]["min_scale"]), (200, 0.9))
        self.assertEqual(self.request(url)[1]["saved"]["revision"], saved["revision"])
        # An idempotent retry after a recipe edit must preserve the original explicit absence.
        _, retried = self.request("/api/training/jobs", first_request, "train")
        self.assertEqual((retried["id"], retried["augmentation_status"], retried["augmentation"]), (first["id"], "none", None))
        second_request = {"version_id": version["id"], "request_id": "with-recipe"}
        status, job = self.request("/api/training/jobs", second_request, "train")
        self.assertEqual((status, job["augmentation"]["revision"]), (202, saved["revision"]))
        self.assertEqual(self.put(url, {"recipe": {**recipe, "seed": 8}, "revision": saved["revision"]})[0], 200)
        _, retried = self.request("/api/training/jobs", second_request, "train")
        self.assertEqual((retried["id"], retried["augmentation"]), (job["id"], job["augmentation"]))
        self.assertEqual(self.request("/api/training/jobs/" + job["id"])[1]["augmentation"]["recipe"], saved["recipe"])


if __name__ == "__main__":
    unittest.main()
