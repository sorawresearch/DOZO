"""Exercise the public archive API against real temp files and inherited-style leases."""

import fcntl
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from functools import partial
import http.client
from http.server import ThreadingHTTPServer
from unittest.mock import patch
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from preview_server import Handler
from simulation_profile import ALTERNATE_MODEL, configured_catalog


class QuietHandler(Handler):
    def log_message(self, *args):
        pass


class RunLibraryTests(unittest.TestCase):
    run_id = "web-mujoco-001122334455"
    failed_id = "web-agentic-c0ffeec0ffee"

    def setUp(self):
        self.enterContext(configured_catalog())
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.logs = self.root / "logs"
        self.logs.mkdir()
        self.folder = self.root / "var/runs" / self.run_id
        self.folder.mkdir(parents=True)
        (self.folder / "result.json").write_text(json.dumps({"status": "grasp_passed"}))
        (self.folder / "replay.mp4").write_bytes(b"original recording")
        (self.folder / "scene.xml").write_bytes(b"original scene")
        self.base = "/api/runs/" + self.run_id
        self.start_server()

    def start_server(self):
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), partial(QuietHandler, directory=str(self.root)))
        self.server.allow_unauthenticated_fixture = True
        self.server.operators = {"127.0.0.1"}
        self.server.launch_root = self.root
        threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def request(self, url, action=None, headers=None, body=None):
        host = "127.0.0.1:" + str(self.server.server_port)
        client = http.client.HTTPConnection(host, timeout=3)
        try:
            supplied = {"Origin": "http://" + host, "X-Workcell-Action": action} if action else {}
            if action == "launch":
                from simulation_catalog import get_catalog
                supplied["X-Dozo-Sim-Config"] = get_catalog()["revision"]
            supplied.update(headers or {})
            client.request("POST" if action else "GET", url, body, supplied)
            reply = client.getresponse()
            payload = reply.read()
            if reply.getheader("Content-Type") == "application/json":
                payload = json.loads(payload)
            return reply.status, payload
        finally:
            client.close()

    def test_sealed_recording_survives_restart_and_rejects_altered_evidence(self):
        import hashlib
        from dozo.simulation.recording import seal
        report = {"id": self.run_id, "preset": "mujoco", "state": "finished",
                  "started_at": 100, "finished_at": 103, "launch_digest": "a" * 64, "outcome": "grasp_passed"}
        (self.folder / "trajectory.jsonl").write_bytes(b'{"step":1}\n')
        seal(report, self.folder)
        (self.logs / (self.run_id + ".json")).write_text(json.dumps(report))
        self.server.shutdown()
        self.start_server()
        status, recording = self.request(self.base + "/recording")
        self.assertEqual(status, 200)
        self.assertEqual(recording["sha256"], report["recording_sha256"])
        replay = recording["manifest"]["artifacts"]["replay"]
        self.assertEqual(replay["sha256"], hashlib.sha256(b"original recording").hexdigest())
        self.assertIn("recording", self.request(self.base + "/status")[1]["artifacts"])
        self.assertEqual(self.request(self.base + "/replay", headers={"Range": "bytes=0-7"}), (206, b"original"))
        (self.folder / "replay.mp4").write_bytes(b"modified recording")
        self.assertEqual(self.request(self.base + "/replay")[0], 409)
        (self.folder / "decision.json").write_text("{}")
        self.assertEqual(self.request(self.base + "/decision")[0], 404)
        (self.folder / "trajectory.jsonl").unlink()
        self.assertEqual(self.request(self.base + "/trajectory")[0], 409)
        (self.folder / "result.json").write_text('{"status":"different"}')
        self.assertEqual(self.request(self.base + "/status")[0], 409)
        _, library = self.request("/api/runs/library")
        self.assertEqual(library["records"][0]["state"], "integrity_error")
        self.assertIsNone(library["records"][0]["outcome"])
        self.assertEqual(self.request(self.base + "/recording")[0], 200)
        report["recording"]["artifacts"]["replay"]["bytes"] = 0
        (self.logs / (self.run_id + ".json")).write_text(json.dumps(report))
        self.assertEqual(self.request(self.base + "/recording")[0], 409)

    def test_authorization_body_and_identifiers(self):
        for headers in ({"Origin": "http://elsewhere.test"}, {"Host": "elsewhere.test", "Origin": "http://elsewhere.test"},
                        {"X-Workcell-Action": "restore"}):
            self.assertEqual(self.request(self.base + "/trash", "trash", headers)[0], 403)
        self.assertEqual(self.request(self.base + "/trash", "trash", body=b'{}')[0], 400)
        for entry in ("../logs/web-simulation", "%2e%2e%2fetc", "web-other-c0ffeec0ffee", "web-preview-ffffffffffff"):
            self.assertEqual(self.request("/api/runs/" + entry + "/trash", "trash")[0], 404)
        self.server.operators.clear()
        self.assertEqual(self.request(self.base + "/trash", "trash", {"X-Forwarded-For": "127.0.0.1"})[0], 403)
        _, library = self.request("/api/runs/library")
        self.assertFalse(library["operator"] or library["records"][0]["can_trash"])
        self.assertFalse((self.logs / "web-run-trash").exists())
        self.server.launch_root = None
        self.assertEqual(self.request(self.base + "/trash", "trash")[0], 404)

    def test_recent_upstream_diagnostics_are_bounded_and_private_on_live_and_archived_runs(self):
        from policy_diagnostics import TAIL_BYTES
        identity = "web-policy-f10ae1c00123"
        folder = self.folder.parent / identity
        recorder = folder / "policy"
        recorder.mkdir(parents=True)
        events = recorder / "events.jsonl"
        old = {"event":"execution_result","step":999,"result":{"native_step":99,"tool_rejected":True}}
        rejected = {"event":"execution_result","step":0,"result":{"native_step":0,"tool_rejected":"private@example.com"}}
        retry = {"event":"provider_recovery","decision":1,"native_step":0,"attempt":2,"retry_scheduled":True,
                 "delay_s":15,"error":"account private@example.com, status: 429, token=private-secret","thread_id":"private-thread"}
        events.write_text(json.dumps(old) + "\n" + "x"*TAIL_BYTES + "\n" + json.dumps(rejected) + "\n" +
                          json.dumps(retry) + "\n" + '{"event":"provider_wait"')
        job = {"id":identity,"preset":"policy","state":"running"}
        (self.logs/"web-simulation.json").write_text(json.dumps(job))
        endpoint = "/api/runs/"+identity+"/status"
        with (self.logs/"web-simulation.lock").open("a") as lease:
            fcntl.flock(lease, fcntl.LOCK_EX)
            status, live = self.request(endpoint)
            self.assertEqual((status,live["state"]), (200,"running"))
            self.assertEqual(live["diagnostics"], [
                {"code":"action_rejected","decision_index":0,"native_step":0},
                {"code":"provider_rate_limited","decision_index":1,"native_step":0,"attempt":2,
                 "retry_scheduled":True,"retry_after_s":15}])
        job.update(state="failed", error="private-secret")
        (self.logs/"web-simulation.json").write_text(json.dumps(job))
        with events.open("a") as stream:
            stream.write('}\n'+json.dumps({**retry,"attempt":3,"retry_scheduled":False})+'\n')
        status, final = self.request(endpoint)
        self.assertEqual((status, final["state"]), (200,"failed"))
        self.assertNotIn("private", json.dumps(final))
        self.assertEqual(final["diagnostics"][1]["attempt"], 3)
        self.assertIsNone(final["diagnostics"][1]["retry_after_s"])
        events.unlink()
        events.symlink_to(self.logs/"web-simulation.json")
        self.assertEqual(self.request(endpoint)[1]["diagnostics"], [])

    def test_archived_grasp_artifacts_and_measured_contacts(self):
        result = {"status": "grasp_passed", "hold_steps": 240, "hold_seconds": 1.0,
                  "table_contact_steps": 0, "bilateral_hold_fraction": 1.0}
        (self.folder / "result.json").write_text(json.dumps(result))
        (self.folder / "trajectory.jsonl").write_bytes(b'{"lift_mm":67}\n')
        (self.folder / "decision.json").symlink_to(self.logs / "private.json")
        (self.logs / "private.json").write_text("{}")
        details = self.request(self.base + "/status")[1]
        self.assertEqual(details["artifacts"], ["result", "trajectory"])
        self.assertEqual(details["table_contact_steps"], 0)
        self.assertEqual(self.request(self.base + "/result"), (200, result))
        self.assertEqual(self.request(self.base + "/trajectory"), (200, b'{"lift_mm":67}\n'))
        self.assertEqual(self.request(self.base + "/decision")[0], 404)
        (self.folder / "result.json").unlink()
        self.assertEqual(self.request(self.base + "/trajectory")[0], 404)

    def test_trash_and_restore_preserve_contents_replay_and_survive_restart(self):
        log = self.logs / (self.run_id + ".log")
        log.write_text("worker output")
        status, library = self.request("/api/runs/library")
        self.assertEqual(status, 200)
        record, = library["records"]
        self.assertEqual((record["id"], record["preset"], record["task"], record["outcome"], record["state"]),
                         (self.run_id, "mujoco", "yellow_cube_grasp", "grasp_passed", "finished"))
        self.assertTrue(record["can_trash"] and record["updated_at"] > 0)
        with ThreadPoolExecutor(max_workers=3) as pool:
            for reply in pool.map(lambda _: self.request(self.base + "/trash", "trash"), range(3)):
                self.assertEqual(reply, (200, {"id": self.run_id, "trashed": True}))
        self.server.shutdown()
        self.start_server()
        self.assertEqual(self.request("/api/runs"), (200, []))
        for resource in ("status", "frame", "replay"):
            self.assertEqual(self.request(self.base + "/" + resource)[0], 404)
        _, library = self.request("/api/runs/library")
        self.assertEqual((library["records"][0]["trashed"], library["records"][0]["can_trash"]), (True, False))
        self.assertEqual(log.read_text(), "worker output")
        self.assertEqual((self.folder / "scene.xml").read_bytes(), b"original scene")
        for _ in range(2):
            self.assertEqual(self.request(self.base + "/restore", "restore"), (200, {"id": self.run_id, "trashed": False}))
        self.assertEqual(self.request(self.base + "/replay"), (200, b"original recording"))
        self.assertTrue(self.request(self.base + "/status")[1]["replay"])

    def test_worker_lease_blocks_starting_running_and_finalizing(self):
        state = self.logs / "web-simulation.json"
        with (self.logs / "web-simulation.lock").open("w") as lease:
            fcntl.flock(lease, fcntl.LOCK_EX)
            for stage in ("starting", "running", "finished"):
                state.write_text(json.dumps({"id": self.run_id, "state": stage}))
                self.assertFalse(self.request("/api/runs/library")[1]["records"][0]["can_trash"])
                self.assertEqual(self.request(self.base + "/trash", "trash")[0], 409)
            state.write_text(json.dumps({"id": self.run_id, "state": "running"}))
        self.assertEqual(self.request(self.base + "/status")[1]["state"], "interrupted")
        with (self.logs / "simulation-preview.lock").open("w") as lease:
            fcntl.flock(lease, fcntl.LOCK_EX)
            self.assertEqual(self.request(self.base + "/trash", "trash")[0], 409)
        self.assertEqual(self.request(self.base + "/trash", "trash")[0], 200)

    def test_log_only_failures_and_previous_native_runs(self):
        (self.logs / (self.failed_id + ".log")).write_text("failed before startup")
        (self.logs / (self.failed_id + ".json")).write_text(json.dumps({
            "id": self.failed_id, "state": "failed", "error": "Camera setup failed.", "task": "organize_table"
        }))
        another = self.folder.parent / "web-policy-111122223333"
        another.mkdir()
        (another / "manifest.json").write_text(json.dumps({"case": {"task": "fold_clothes"}}))
        _, library = self.request("/api/runs/library")
        rows = {row["id"]: row for row in library["records"]}
        self.assertEqual((rows[self.failed_id]["state"], rows[self.failed_id]["outcome"], rows[self.failed_id]["task"]),
                         ("failed", "Camera setup failed.", "organize_table"))
        self.assertEqual((rows[another.name]["task"], rows[another.name]["state"]), ("fold_clothes", "archived"))
        self.assertFalse(self.request("/api/runs/" + self.failed_id + "/status")[1]["replay"])
        self.assertEqual(self.request("/api/runs/" + self.failed_id + "/trash", "trash")[0], 200)

    def test_acceptance_preserves_task_for_interrupted_run_after_next_launch(self):
        with patch.object(Handler, "gpu_status", return_value={"ready": True}), patch("preview_server.subprocess.Popen"):
            status, run = self.request("/api/launch", "launch", body=b'{"preset":"isaac-grasp","task":"yellow_cube_grasp"}')
            self.assertEqual(status, 202)
            self.assertEqual(json.loads((self.logs / (run["id"] + ".json")).read_text()), run)
            self.assertEqual(self.request("/api/launch", "launch", body=b'{"preset":"mujoco"}')[0], 202)
        endpoint = "/api/runs/" + run["id"] + "/configuration"
        code, config = self.request(endpoint)
        self.assertEqual((code, config["task"], config["digest"]), (200, "yellow_cube_grasp", run["launch_digest"]))
        self.assertNotIn("env", config["protocol"])
        (self.logs / (run["id"] + ".launch.json")).write_text("{}")
        self.assertEqual(self.request(endpoint)[0], 409)
        (self.logs / (run["id"] + ".launch.json")).unlink()
        self.assertEqual(self.request(endpoint)[0], 409)
        self.assertEqual(self.request(self.base + "/configuration")[0], 404)
        item = self.request("/api/runs/" + run["id"] + "/status")[1]
        self.assertEqual((item["task"], item["state"]), ("yellow_cube_grasp", "interrupted"))

    def test_launch_rejects_incompatible_choices_and_persists_selection(self):
        with patch.object(Handler, "gpu_status", return_value={"ready": True}), patch("preview_server.subprocess.Popen") as start:
            for body in ({"preset": "preview", "model": ALTERNATE_MODEL},
                         {"preset": "workcell", "method": "open-jaw"},
                         {"preset": "mujoco", "model": "unknown"}):
                self.assertEqual(self.request("/api/launch", "launch", body=json.dumps(body))[0], 400)
            start.assert_not_called()
            body = {"preset": "mujoco", "task": "yellow_cube_grasp", "method": "open-jaw", "model": ALTERNATE_MODEL}
            status, run = self.request("/api/launch", "launch", body=json.dumps(body))
            self.assertEqual(status, 202)
            self.assertEqual(start.call_args.kwargs["env"]["DOZO_SIM_MODEL"], body["model"])
        details = self.request("/api/runs/" + run["id"] + "/status")[1]
        self.assertEqual((details["method"], details["model"]), ("Open-jaw control", body["model"]))

    def test_observations_are_discovered_only_for_status_and_views(self):
        import workbench_runs
        observations = self.folder / "sim/observations"
        observations.mkdir(parents=True)
        for name in ("1", "9", "0010", "11.tmp", "1\u0662"):
            (observations / name).mkdir()
        (observations / "12").write_bytes(b"not a directory")
        (observations / "13").symlink_to(observations / "9")
        (observations / "0010/cam_high.png").write_bytes(b"step ten")
        (observations / "0010/cam_left_wrist.png").write_bytes(b"left")
        (observations / "0010/cam_right_wrist.png").symlink_to(self.logs / "private.png")
        (self.logs / "private.png").write_bytes(b"private")
        with patch("workbench_runs._stat", wraps=workbench_runs._stat) as check:
            status = self.request(self.base + "/status")[1]
            self.assertEqual((status["step"], status["views"]), (10, ["frame", "left-wrist"]))
            self.assertEqual([c.args[0].name for c in check.call_args_list if c.args[0].parent == observations], ["0010"])
        self.assertEqual(self.request(self.base + "/left-wrist"), (200, b"left"))
        self.assertEqual(self.request(self.base + "/right-wrist")[0], 404)
        (observations / "14").mkdir()
        self.assertEqual(self.request(self.base + "/frame")[0], 404)
        (observations / "14/cam_high.png").write_bytes(b"new frame")
        self.assertEqual(self.request(self.base + "/frame"), (200, b"new frame"))
        with patch("workbench_runs._latest_observation", wraps=workbench_runs._latest_observation) as scan:
            self.assertEqual(self.request(self.base + "/replay"), (200, b"original recording"))
            self.assertEqual(self.request(self.base + "/result")[0], 200)
            self.assertEqual(self.request(self.base + "/trajectory")[0], 404)
            self.assertEqual(self.request(self.base + "/configuration")[0], 404)
            scan.assert_not_called()

    def test_observation_replaced_by_a_link_during_scan_is_rejected(self):
        step = self.folder / "sim/observations/0001"
        step.mkdir(parents=True)
        (self.folder / "cam_high.png").write_bytes(b"unrelated")

        @contextmanager
        def replace_step(path):
            with os.scandir(path) as entries:
                yield entries
            if path == step.parent:
                step.rmdir()
                step.symlink_to(self.folder)

        with patch("workbench_runs.os", wraps=os) as filesystem:
            filesystem.scandir = replace_step
            self.assertEqual(self.request(self.base + "/frame")[0], 404)
        self.assertTrue(step.is_symlink())

    def test_nested_cli_metadata_media_and_trash_are_run_scoped(self):
        archive = self.folder.parent
        campaign = archive / "task-smokes"
        case = campaign / "build_tower"
        images = case / "sim/observations/0001"
        images.mkdir(parents=True)
        (images / "cam_high.png").write_bytes(b"tower image")
        (case / "sim/cam_high.mp4").write_bytes(b"tower recording")
        (campaign / "summary.json").write_bytes(b"{}")
        (case / "result.json").write_text(json.dumps({"task": "build_tower", "status": "incomplete",
                                                      "reason": "engineering_smoke", "native_success": False}))
        base = "/api/runs/cli~task-smokes~build_tower"
        _, before = self.request("/api/runs/library")
        cli, = [row for row in before["records"] if row["source"] == "cli"]
        self.assertEqual((cli["name"], cli["task"], cli["simulator"], cli["method"]),
                         ("task-smokes/build_tower", "build_tower", "robodojo", "Engineering smoke test"))
        self.assertEqual(self.request(base + "/status")[1]["method"], "Engineering smoke test")
        self.assertEqual(self.request(base + "/frame"), (200, b"tower image"))
        self.assertEqual(self.request(base + "/trash", "trash")[0], 200)
        self.assertEqual(self.request(base + "/replay")[0], 404)
        self.assertEqual(self.request("/api/runs")[1], [self.run_id])
        self.assertEqual(self.request(base + "/restore", "restore")[0], 200)
        self.assertEqual(self.request(base + "/replay"), (200, b"tower recording"))
        self.assertTrue((campaign / "summary.json").exists())

    def test_cli_aliases_links_and_non_campaign_members_are_rejected(self):
        archive = self.folder.parent
        unrelated = archive / "notes"
        nested = unrelated / "build_tower"
        nested.mkdir(parents=True)
        (nested / "result.json").write_text('{"status":"unused"}')
        (unrelated / "observation.png").write_bytes(b"private document")
        (archive / "alias").symlink_to(self.folder)
        campaign = archive / "campaign"
        campaign.mkdir()
        (campaign / "protocol.json").write_bytes(b"{}")
        (campaign / "alias").symlink_to(self.folder)
        for token in ("cli~alias", "cli~campaign~alias", "cli~notes", "cli~notes~build_tower",
                      "cli~" + self.run_id, "cli~..", "cli~campaign~..", "cli~campaign~alias~extra"):
            endpoint = "/api/runs/" + token
            for resource in ("/frame", "/status"):
                self.assertEqual(self.request(endpoint + resource)[0], 404)
            self.assertEqual(self.request(endpoint + "/trash", "trash")[0], 404)

    def test_unfinalized_cli_protects_recent_writes_and_unlocks_old_history(self):
        folder = self.folder.parent / "cli-experiment"
        (folder / "sim").mkdir(parents=True)
        manifest = folder / "manifest.json"
        manifest.write_text(json.dumps({"case": {"task": "fold_clothes"}}))
        base = "/api/runs/cli~cli-experiment"
        self.assertEqual(self.request(base + "/status")[1]["state"], "unfinalized")
        self.assertEqual(self.request(base + "/trash", "trash")[0], 409)
        for path in (manifest, folder / "sim", folder):
            os.utime(path, (1000, 1000))
        with (self.logs / "simulation-gpu.lock").open("w") as lease:
            fcntl.flock(lease, fcntl.LOCK_EX)
            self.assertEqual(self.request(base + "/trash", "trash")[0], 409)
        self.assertEqual(self.request(base + "/trash", "trash")[0], 200)
        self.assertEqual(self.request(base + "/restore", "restore")[0], 200)
        (folder / "sim/cam_high.mp4").write_bytes(b"native recording")
        self.assertEqual(self.request(base + "/replay")[0], 404)
        (folder / "sim/cleanup.json").write_text('{"process_exited":true}')
        (folder / "sim/native_result.json").write_text('{"reason":"controller_disconnect"}')
        data = self.request(base + "/status")[1]
        self.assertEqual((data["state"], data["outcome"], data["replay"]), ("unfinalized", "controller_disconnect", True))
        self.assertEqual(self.request(base + "/replay"), (200, b"native recording"))

    def test_reject_symlink_targets(self):
        outside = self.root / "external"
        outside.mkdir()
        other = self.folder.parent / "web-mujoco-abcd1234abcd"
        other.symlink_to(outside, target_is_directory=True)
        self.assertEqual(self.request("/api/runs/" + other.name + "/trash", "trash")[0], 404)
        (self.folder / "observation.png").symlink_to(self.logs / "web-run-library.lock")
        self.assertEqual(self.request(self.base + "/frame")[0], 404)
        (self.logs / "web-run-trash").symlink_to(outside, target_is_directory=True)
        self.assertEqual(self.request(self.base + "/trash", "trash")[0], 503)
        self.assertEqual(list(outside.iterdir()), [])
