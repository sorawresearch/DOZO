"""Use recorded-shaped exposures and a fake station. No robot or remote model is contacted."""
from copy import deepcopy
import hashlib
import json
import fcntl
import os
from pathlib import Path
import signal
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import Mock, patch

from PIL import Image
from dozo.data.integrity import digest_json
from dozo.hardware.deployment.physical_trial import local_stop_signals, measure_latency, run_trial
from dozo.hardware.deployment.transfer import MessageReader, check_package, checked_action, output, profile, validate_trial


class TransferTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.folder = Path(temp.name) / "trial"
        self.package = {"schema":"dozo.physical.handover.v1", "real_validation":"pending", "device_id":"right",
                        "checkpoint_digest":"c"*64, "limits":profile(), "camera_shape":[3, 4, 3],
                        "execution_blockers":[], "world_id":"reference","scene_id":"scene","run_id":"run","checkpoint_id":"model"}
        from dozo.scenes.action_schema import POLICY_TCP, POLICY_JOINT_NAMES
        identity = [[1,0,0,0],[0,1,0,0],[0,0,1,0],[0,0,0,1]]
        self.package.update(reference_scene_id="scene", policy_tcp=POLICY_TCP, driver_base_frame="base_link",
                            driver_base_from_color=identity, world_from_base=identity, base_registration_sha256="d"*64,
                            policy_initial_state=dict(joint_names=list(POLICY_JOINT_NAMES), joints_rad=[0.0]*6,
                                                      jaw_open_rad=.75, jaw_closed_rad=0.0))
        from fixture_qualified_handover import qualify
        qualify(self.package)
        self.station = Mock()
        self.station.observe.side_effect = lambda: {"rgb":Image.new("RGB",(4,3)), "sample_unix_s":time.time(),
                                                    "joints_rad":[0.0]*6}
        self.station.execute.return_value = [0.01]*6

    def infer(self, request):
        return {**request, "proposal":[0.1,0,0,0,0,-0.1,-1], "package_sha256":self.package["package_sha256"]}

    def test_model_output_and_feedback_remain_distinct(self):
        result = run_trial(self.package, self.station, self.infer, self.folder, 2)
        evidence = validate_trial(result, [self.package])
        self.assertEqual(evidence["steps_completed"], 2)
        self.assertIsNone(evidence["task_success"])
        row = result["steps"][0]
        self.assertEqual(row["proposal"][0], 0.1)
        self.assertEqual(row["approved_action"][0], self.package["limits"]["max_translation_m"])
        self.assertNotEqual(row["before_joints_rad"], row["after_joints_rad"])
        self.assertEqual(hashlib.sha256((self.folder/"rgb-0000.png").read_bytes()).hexdigest(), row["image_sha256"])
        with self.assertRaises(FileExistsError):
            run_trial(self.package, self.station, self.infer, self.folder, 2)

    def test_camera_to_candidate_timing_keeps_expired_and_timed_out_samples_without_motion(self):
        now = [100.]
        def observe():
            now[0] += 1.
            return {"rgb":Image.new("RGB",(4,3)), "sample_unix_s":now[0], "joints_rad":[0.]*6}
        def infer(query):
            if query["step"] == 2:
                raise TimeoutError("Model timed out")
            now[0] += .2 if query["step"] == 0 else 4.
            return self.infer(query)
        self.station.observe.side_effect = observe
        with patch("time.time",side_effect=lambda: now[0]), self.assertRaises(TimeoutError):
            measure_latency(self.package,self.station,infer,self.folder,3)
        record = json.loads((self.folder/"inference-timing.json").read_bytes())
        self.assertEqual([r["state"] for r in record["rows"]],["ready","expired","interrupted"])
        self.assertEqual((record["planned"], record["returned"], record["expired_fraction_of_returned"]), (3,2,.5))
        self.assertEqual(record["state"], "interrupted")
        self.assertEqual(record["rows"][1]["exposure_to_candidate_s"], 4.)
        self.assertFalse((self.folder/"trial.json").exists())
        self.station.execute.assert_not_called()
        self.station.close.assert_called_once()

    def test_observational_recorders_never_infer_or_dispatch_a_command(self):
        for kind in ("human_demonstration", "operator_takeover"):
            result = run_trial(self.package, self.station, None, self.folder.parent/kind, 2, recording_source=kind)
            self.assertEqual(result["capture_source"],kind)
            self.assertEqual((len(result["steps"]),len(result["observations"])),(0,2))
            self.assertIsNotNone(result["terminal_observation"])
            self.assertEqual(validate_trial(result,[self.package])["steps_completed"],0)
        self.station.execute.assert_not_called()
        with self.assertRaisesRegex(ValueError,"Passive recordings"):
            run_trial(self.package,self.station,self.infer,self.folder,1,recording_source="human_demonstration")

    def test_unknown_dispatch_is_retained_without_retry(self):
        self.station.execute.side_effect = TimeoutError("No terminal feedback")
        with self.assertRaises(TimeoutError):
            run_trial(self.package, self.station, self.infer, self.folder, 2)
        self.station.execute.assert_called_once()
        result = json.loads((self.folder/"trial.json").read_bytes())
        self.assertEqual(result["steps"][0]["status"], "requested")
        self.assertEqual(validate_trial(result, [self.package])["steps_completed"], 0)
        self.station.close.assert_called()

    def test_stale_or_cross_frame_proposals_do_not_reach_the_driver(self):
        obs = self.station.observe()
        obs["sample_unix_s"] -= self.package["limits"]["max_observation_age_s"] + 2
        self.station.observe.side_effect = lambda: obs
        with self.assertRaisesRegex(ValueError, "expired"):
            run_trial(self.package, self.station, self.infer, self.folder, 1)
        self.station.execute.assert_not_called()
        obs["sample_unix_s"] = time.time()
        with self.assertRaisesRegex(ValueError, "exposure"):
            run_trial(self.package,self.station,lambda r:{**self.infer(r),"image_sha256":"0"*64},self.folder.parent/"other",1)
        self.station.execute.assert_not_called()

    def test_counterfeit_or_unqualified_handover_rejected(self):
        pkg = deepcopy(self.package)
        pkg["device_id"] = "left"
        with self.assertRaisesRegex(ValueError, "digest"):
            check_package(pkg)
        pkg = {k:v for k,v in self.package.items() if k != "package_sha256"}
        pkg["execution_blockers"] = ["No real calibration"]
        pkg["package_sha256"] = digest_json(pkg)
        with self.assertRaisesRegex(ValueError,"commissioning"):
            check_package(pkg)
        for other in ({"world_id": "variant-001"}, {"reference_scene_id": "another-scene"}):
            pkg = {**self.package, **other}
            pkg.pop("package_sha256")
            pkg["package_sha256"] = digest_json(pkg)
            with self.assertRaisesRegex(ValueError, "reference scene"):
                check_package(pkg)
        for key in ("base_registration_sha256", "driver_base_frame", "policy_tcp", "driver_base_from_color"):
            deficient = {k:v for k,v in self.package.items() if k not in (key, "package_sha256")}
            deficient["package_sha256"] = digest_json(deficient)
            with self.assertRaises(ValueError):
                check_package(deficient)
        with self.assertRaises(ValueError):
            checked_action([float("nan")]*7, profile())

    def test_peer_partial_idle_or_oversize_frames_and_pipelined_reads(self):
        station, remote = socket.socketpair()
        self.addCleanup(station.close)
        self.addCleanup(remote.close)
        reader = MessageReader(station)
        remote.sendall(b'{"one":1}\n{"two":2}\n')
        self.assertEqual(reader.read(15, time.monotonic()+1), {"one":1})
        self.assertEqual(reader.read(15, time.monotonic()+1), {"two":2})
        remote.sendall(b'{"reply":')
        started = time.monotonic()
        with self.assertRaises(TimeoutError):
            reader.read(128, started+0.06)
        self.assertLess(time.monotonic()-started, 1.)
        remote.sendall(b'1}\n')
        self.assertEqual(reader.read(128, time.monotonic()+1), {"reply":1})
        remote.sendall(b"x"*32)
        with self.assertRaisesRegex(ValueError, "Oversized"):
            reader.read(32, time.monotonic()+1)

    def test_stalled_ssh_writer_is_bounded_and_restores_pipe_mode(self):
        station, remote = socket.socketpair()
        self.addCleanup(station.close)
        self.addCleanup(remote.close)
        station.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 4096)
        until = time.monotonic()+.06
        with self.assertRaises(TimeoutError):
            output(station, {"frame":"a"*2_000_000}, until)
        self.assertTrue(os.get_blocking(station.fileno()))

    def test_server_watchdog_releases_an_idle_or_wedged_process_lease(self):
        lock = self.folder.parent / "gpu.lock"
        code = """import fcntl, sys, time
from dozo.hardware.deployment.transfer_model import worker_watchdog
with open(sys.argv[1], 'a') as lease, worker_watchdog(0.1):
    fcntl.flock(lease, fcntl.LOCK_EX)
    print('leased', flush=True)
    time.sleep(10)
"""
        proc = subprocess.run([sys.executable, "-c", code, str(lock)], capture_output=True, timeout=5)
        self.assertEqual(proc.stdout, b"leased\n", proc.stderr)
        self.assertEqual(proc.returncode, -signal.SIGALRM)
        with lock.open("a") as acquired:
            fcntl.flock(acquired, fcntl.LOCK_EX | fcntl.LOCK_NB)

    def test_native_model_logs_cannot_corrupt_stdio_protocol(self):
        code = """import os, time
from dozo.hardware.deployment.transfer_model import protocol_stdout
from dozo.hardware.deployment.transfer import output
with protocol_stdout() as wire:
    os.write(1, b'native log\\n')
    print('python log')
    output(wire, {'ready': True}, time.monotonic()+1)
"""
        proc = subprocess.run([sys.executable, "-c", code], capture_output=True, timeout=5, check=True)
        self.assertEqual(json.loads(proc.stdout), {"ready": True})
        self.assertIn(b"native log", proc.stderr)
        self.assertIn(b"python log", proc.stderr)

    def test_stop_preserves_last_unconfirmed_step_and_closes_once(self):
        self.station.execute.side_effect = lambda *args: os.kill(os.getpid(), signal.SIGTERM)
        previous = signal.getsignal(signal.SIGTERM)
        with local_stop_signals(), self.assertRaises(KeyboardInterrupt):
            run_trial(self.package, self.station, self.infer, self.folder, 1)
        self.assertEqual(previous, signal.getsignal(signal.SIGTERM))
        self.station.close.assert_called_once()
        result = json.loads((self.folder/"trial.json").read_bytes())
        self.assertEqual(result["outcome"], "interrupted")
        self.assertEqual(result["steps"][0]["status"], "requested")
        self.assertEqual(result["reason"], "SIGTERM")

    def test_preparation_failure_also_closes_the_station(self):
        with self.assertRaises(ValueError):
            run_trial(self.package, self.station, self.infer, self.folder, 0)
        self.station.close.assert_called_once()
        self.station.observe.assert_not_called()
