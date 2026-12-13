"""The compute agent's readings, log delivery and gateway sample and hardware cleaning."""
import base64
import fcntl
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import time
import unittest
from unittest.mock import patch

from dozo.compute import agent
from dozo.compute.agent import parse_tegrastats
from dozo.compute.registry import clean_hardware, clean_sample

ORIN = ("12-01-2026 08:15:44 RAM 22400/62841MB (lfb 5x4MB) SWAP 0/31420MB CPU [24%@1984,18%@1984] "
        "GR3D_FREQ 18% cpu@48.1C soc2@46.9C gpu@52.4C VDD_GPU_SOC 3100mW/3050mW VDD_CPU_CV 1240mW/1200mW")


class AgentTest(unittest.TestCase):
    def test_log_boundary_precedes_artifact_hashing(self):
        with TemporaryDirectory() as root:
            runner = agent.Runner("gateway", "key", None, "study-run-" + "a" * 32, Path(root), sys.executable)
            runner.journal = runner.base / "delivery.json"
            out = runner.base / "out"
            out.mkdir(parents=True)
            (out / "result.txt").write_bytes(b"OK")
            state = {"log_limit": 8, "log_tail_reserve": 2, "log_offset": 0}
            log = runner.base / "log.txt"
            with log.open("wb", buffering=0) as helper:
                fcntl.flock(helper, fcntl.LOCK_EX)
                helper.write(b"0123456789")
                digest = agent._digest_file

                def append_during_hash(stream):
                    helper.write(b"XY")
                    return digest(stream)

                with patch.object(agent, "_digest_file", side_effect=append_during_hash):
                    runner._queue_delivery(state, 0, None, None)

            saved = json.loads(runner.journal.read_bytes())
            self.assertEqual((saved["phase"], saved["log_bytes"]), ("snapshot", 10))
            agent._snapshot_log(runner.base, saved)
            self.assertEqual((runner.base / "delivery.log").read_bytes(), b"01234589")
            self.assertEqual(log.read_bytes(), b"0123456789XY")

    def test_inherited_stdout_cannot_change_a_pending_delivery(self):
        for limit, expected in ((8, b"01234589"), (16, b"0123456789")):
            with self.subTest(limit=limit), TemporaryDirectory() as root:
                runner = agent.Runner("gateway", "key", None, "study-run-" + "a" * 32, Path(root), sys.executable, .01)
                runner.base.mkdir(parents=True)
                runner.journal = runner.base / "delivery.json"
                state = dict(server=runner.server, owner=hashlib.sha256(b"key").hexdigest(), log_limit=limit,
                             log_tail_reserve=2, log_offset=0)
                spec = dict(module="recipe", code={"sha256": "0" * 64}, parents={}, study_id="test",
                            phase="test", params={}, seed_note="", needs_gpu=False)
                code = Path(root) / "code"
                code.mkdir()
                (code / "recipe.py").write_text("""
import subprocess, sys
print("0123456789", end="", flush=True)
subprocess.Popen([sys.executable, "helper.py"])
""")
                (code / "helper.py").write_text("""
from pathlib import Path
import time
for _ in range(500):
    if Path("append").exists():
        print("XY", end="", flush=True)
        Path("done").touch()
        break
    time.sleep(.01)
""")
                reports = []

                def gateway(action, body):
                    if action == "report":
                        reports.append(base64.b64decode(body["log_b64"]))
                        if len(reports) == 1:
                            raise ConnectionError("Lost reply")
                        return {"log_offset": body["log_offset"] + len(reports[-1])}
                    self.assertEqual(action, "finish")
                    self.assertEqual((body["exit_code"], body["log_bytes"]), (0, 10))
                    payload = json.dumps(dict(run_id=runner.id, **body), sort_keys=True, separators=(",", ":"))
                    return {"delivery_receipt": hashlib.sha256(payload.encode()).hexdigest()}

                with subprocess.Popen([sys.executable, "-c", "import time; time.sleep(15)"]) as unrelated:
                    try:
                        with (runner.base / "worker.lock").open("a") as lock, patch.object(agent, "_code", return_value=code), \
                                patch.object(runner, "_report", return_value={}):
                            rc, stopped = runner._execute(spec, state, lock)
                        # A failed snapshot must not turn a successful recipe into a supervisor error.
                        with patch.object(agent, "_log_block", side_effect=OSError("Snapshot unavailable")), \
                                self.assertRaisesRegex(OSError, "Snapshot unavailable"):
                            runner._queue_delivery(state, rc, stopped, None)
                            runner._deliver(state)
                        state = json.loads(runner.journal.read_bytes())
                        self.assertEqual((state.get("exit_code"), state.get("log_bytes")), (0, 10))
                        (code / "append").touch()
                        deadline = time.monotonic() + 5
                        while not (code / "done").exists() and time.monotonic() < deadline:
                            time.sleep(.01)
                        self.assertEqual((runner.base / "log.txt").read_bytes(), b"0123456789XY")
                        with patch.object(runner, "_call", side_effect=gateway), self.assertRaises(ConnectionError):
                            runner._deliver(state)
                        snapshot = runner.base / "delivery.log"
                        self.assertEqual(snapshot.read_bytes(), expected)
                        snapshot.write_bytes(expected + b"X")
                        with patch.object(runner, "_call", side_effect=gateway), self.assertRaisesRegex(ValueError, "log size changed"):
                            runner._deliver(json.loads(runner.journal.read_bytes()))
                        snapshot.write_bytes(expected)
                        retry = agent.Runner(runner.server, runner.key, None, runner.id, runner.work, sys.executable)
                        with patch.object(retry, "_call", side_effect=gateway):
                            retry.run()
                        self.assertTrue(retry.result)
                        self.assertEqual(reports[0], reports[1])
                        self.assertEqual(b"".join(reports[1:]), expected)
                        self.assertFalse(runner.base.exists())
                        self.assertEqual((runner.work / "retained-logs" / (runner.id + ".log")).read_bytes(), b"0123456789XY")
                        self.assertIsNone(unrelated.poll())
                    finally:
                        unrelated.terminate()

    def test_archive_failure_keeps_the_only_full_log_after_delivery(self):
        with TemporaryDirectory() as root:
            runner = agent.Runner("gateway", "key", None, "study-run-" + "a" * 32, Path(root), "python")
            runner.base.mkdir(parents=True)
            runner.journal = runner.base / "delivery.json"
            log = runner.base / "log.txt"
            log.write_bytes(b"0123456789")
            state = dict(server=runner.server, owner=hashlib.sha256(b"key").hexdigest(), log_limit=8,
                         log_tail_reserve=2, log_offset=0)
            runner._queue_delivery(state, 0, None, None)

            def gateway(action, body):
                if action == "report":
                    return {"log_offset": body["log_offset"] + len(base64.b64decode(body["log_b64"]))}
                self.assertEqual(action, "finish")
                payload = json.dumps(dict(run_id=runner.id, **body), sort_keys=True, separators=(",", ":"))
                return {"delivery_receipt": hashlib.sha256(payload.encode()).hexdigest()}

            with patch.object(agent, "_retain_log", side_effect=OSError("Archive offline")), \
                    patch.object(runner, "_call", side_effect=gateway):
                runner.run()
            saved = json.loads(runner.journal.read_bytes())
            self.assertEqual(saved["delivery_receipt"], runner.result["delivery_receipt"])
            self.assertIn("Archive offline", saved["blocked"])
            self.assertEqual(log.read_bytes(), b"0123456789")
            self.assertEqual(agent._pending(runner.work, runner.server, runner.key), [])

    def test_changed_log_cannot_spin_or_finish_with_a_stale_tail(self):
        for fault in ("truncate", "append", "lost_reply", "during_finish"):
            with self.subTest(fault=fault), TemporaryDirectory() as root:
                runner = agent.Runner("gateway", "key", None, "study-run-" + "a" * 32, Path(root), "python")
                runner.base.mkdir(parents=True)
                runner.journal = runner.base / "delivery.json"
                log = runner.base / "log.txt"
                archive = runner.work / "retained-logs" / (runner.id + ".log")
                original = b"0123456789"
                log.write_bytes(original)
                state = {"log_limit": 8, "log_tail_reserve": 2, "log_offset": 0}
                runner._queue_delivery(state, 0, None, None)
                offsets = []

                def gateway(action, body):
                    if action == "finish":
                        self.assertEqual(fault, "during_finish")
                        with log.open("ab") as stream:
                            stream.write(b"XY")
                        payload = json.dumps(dict(run_id=runner.id, **body), sort_keys=True, separators=(",", ":"))
                        return {"delivery_receipt": hashlib.sha256(payload.encode()).hexdigest()}
                    self.assertEqual(action, "report")
                    offset = body["log_offset"]
                    self.assertNotIn(offset, offsets, "Repeated a report without advancing the offset")
                    offsets.append(offset)
                    if fault == "truncate" and offset == 0:
                        archive.write_bytes(original[:6])
                    elif fault == "append" and offset == 6:
                        with log.open("ab") as stream:
                            stream.write(b"XY")
                    elif fault == "lost_reply":
                        archive.write_bytes(original + b"XY")
                        raise ConnectionError("Lost first reply")
                    return {"log_offset": offset + len(base64.b64decode(body["log_b64"]))}

                with patch.object(runner, "_call", side_effect=gateway):
                    with self.assertRaises(ConnectionError if fault == "lost_reply" else ValueError):
                        runner._deliver(state)
                    saved = json.loads(runner.journal.read_bytes())
                    self.assertEqual(saved["log_bytes"], len(original))
                    with self.assertRaisesRegex(ValueError, "log size changed"):
                        runner._deliver(saved)
                self.assertEqual(offsets, [0] if fault == "lost_reply" else [0, 6])
                self.assertTrue(archive.samefile(log))

    def test_disk_paths_start_with_the_dozo_root_filesystem_once(self):
        with TemporaryDirectory() as root:
            paths = agent.disk_paths(["/", "/", "/does-not-exist"], root)
            self.assertTrue(os.path.ismount(paths[0]))
            self.assertEqual(os.stat(paths[0]).st_dev, os.stat(root).st_dev)
            self.assertEqual(len({os.stat(p).st_dev for p in paths}), len(paths))
            self.assertNotIn("/does-not-exist", paths)
        self.assertEqual(agent.disk_paths(["/"], "/"), ("/",))

    def test_orin_line(self):
        gpu = parse_tegrastats(ORIN)
        self.assertEqual((gpu["util"], gpu["temperature"], gpu["power"]), (18, 52.4, 3.1))
        self.assertEqual(gpu["memory_used"], 22400 * 2**20)
        self.assertTrue(gpu["shared_memory"])
        self.assertIsNone(parse_tegrastats("RAM 1/2MB without a GPU reading"))

    def test_clean_sample_drops_unbounded_values(self):
        cleaned = clean_sample({"cpu_percent": 101, "gpus": [{"util": float("inf"), "temperature": 66}], "processes": [{"pid": "x"}, {"pid": 7, "label": "a" * 200}],
                                "extra": "ignored"}, 64)
        self.assertIsNone(cleaned["cpu_percent"])
        self.assertIsNone(cleaned["gpus"][0]["util"])
        self.assertEqual(cleaned["gpus"][0]["temperature"], 66)
        self.assertEqual([p["pid"] for p in cleaned["processes"]], [7])
        self.assertEqual(len(cleaned["processes"][0]["label"]), 80)
        self.assertNotIn("extra", cleaned)

    def test_cpu_total_leaves_out_guest_time_already_counted_as_user(self):
        stat = "cpu  100 0 50 800 50 0 0 0 40 0\ncpu0 50 0 25 400 25 0 0 0 20 0\n"
        with patch.object(agent.Path, "read_text", return_value=stat):
            self.assertEqual(agent._cpu_times(), (1000, 850))

    def test_interfaces_name_each_nic_with_its_mac_and_routable_addresses(self):
        ip = json.dumps([
            {"ifname": "lo", "link_type": "loopback", "address": "00:00:00:00:00:00",
             "addr_info": [{"family": "inet", "local": "127.0.0.1", "scope": "host"}]},
            {"ifname": "enp5s0", "link_type": "ether", "address": "a8:a1:59:12:34:56",
             "addr_info": [{"family": "inet", "local": "192.168.1.20", "scope": "global"}, {"family": "inet6", "local": "fe80::1", "scope": "link"}]},
            {"ifname": "tailscale0", "link_type": "none",
             "addr_info": [{"family": "inet", "local": "100.101.102.103", "scope": "global"}, {"family": "inet6", "local": "fd7a:115c:a1e0::1", "scope": "global"}]},
            {"ifname": "docker0", "link_type": "ether", "address": "02:42:ac:11:00:01", "addr_info": [{"family": "inet", "local": "172.17.0.1", "scope": "global"}]},
            {"ifname": "veth12ab", "link_type": "ether", "address": "36:1f:00:00:00:02", "addr_info": []},
            # Unused kernel tunnels, as iproute2 7.0 lists them: no hardware address and no addresses.
            {"ifname": "tunl0", "link_type": "ipip", "address": "0.0.0.0", "addr_info": []},
            {"ifname": "gretap0", "link_type": "ether", "address": "00:00:00:00:00:00", "addr_info": []}])
        with patch.object(agent, "_run", return_value=ip):
            self.assertEqual(agent.interfaces(), [{"name": "enp5s0", "mac": "a8:a1:59:12:34:56", "ips": ["192.168.1.20"]},
                                                  {"name": "tailscale0", "mac": None, "ips": ["100.101.102.103", "fd7a:115c:a1e0::1"]}])
        for missing in (None, "not json"):
            with patch.object(agent, "_run", return_value=missing):
                self.assertEqual(agent.interfaces(), [])

    def test_clean_hardware_keeps_addresses_as_checked_attributes(self):
        entries = [{"name": "eth0", "mac": "A8:A1:59:12:34:56", "ips": ["192.168.1.20", "not an address", 7, "fd7a:115c:a1e0::1"]},
                   {"name": "x" * 40, "mac": "zz", "ips": "1.2.3.4"}, "junk", *({"name": f"e{i}"} for i in range(20))]
        cleaned = clean_hardware({"interfaces": entries})["interfaces"]
        self.assertEqual(cleaned[0], {"name": "eth0", "mac": "a8:a1:59:12:34:56", "ips": ["192.168.1.20", "fd7a:115c:a1e0::1"]})
        self.assertEqual(cleaned[1], {"name": "x" * 16, "mac": None, "ips": []})
        self.assertEqual(len(cleaned), 7)  # The first eight entries are read; one is not an object.
        self.assertEqual(clean_hardware({"interfaces": "eth0"})["interfaces"], [])

    def test_agent_reports_its_hardware_again_every_ten_minutes(self):
        class Stop(Exception):
            pass
        now, steps, sent = [1000.0], iter([2.0, 600.0]), []

        def sleep(_):
            try:
                now[0] += next(steps)
            except StopIteration:
                raise Stop from None
        with TemporaryDirectory() as work:
            key = os.path.join(work, "key.json")
            with open(key, "w") as stream:
                json.dump({"server": "https://lab.example", "machine": "pod-1", "key": "dz_machine_x"}, stream)
            with (patch.object(agent.Sampler, "sample", return_value={}), patch.object(agent, "hardware", return_value={"hostname": "pod"}),
                  patch.object(agent, "_post", side_effect=lambda server, path, body, *a: sent.append("hardware" in body) or {"interval_s": 2}),
                  patch.object(agent.time, "time", lambda: now[0]), patch.object(agent.time, "sleep", sleep), self.assertRaises(Stop)):
                agent.main(["--server", "https://lab.example", "--key-file", key, "--work", work, "--no-jobs"])
        self.assertEqual(sent, [True, False, True])


if __name__ == "__main__":
    unittest.main()
