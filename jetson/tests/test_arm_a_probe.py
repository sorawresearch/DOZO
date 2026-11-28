import math
from pathlib import Path
import sys
import time
import unittest

import numpy as np

repo = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(repo / "jetson/src"), str(repo / "scripts/roarm_observation")]
from arm_a_probe import FIELDS, STEP, TOOL, execute, preview  # noqa: E402
from arm_a_calibration import fit  # noqa: E402


class ProbeTests(unittest.TestCase):
    def setUp(self):
        self.packet = dict.fromkeys(FIELDS, 0.0)
        self.packet["T"] = 1051
        self.ticket = preview(
            TOOL,
            dict(online=True, age_s=0.03, received_at=time.time(), sample=self.packet),
        )
        self.commands = []

    def write(self, command):
        self.commands.append(command)
        self.packet["r"] = command["rad"]

    def run_probe(self):
        return execute(self.ticket, lambda: self.packet, self.write, lambda: True)

    def test_complete_and_return(self):
        result = self.run_probe()
        self.assertEqual(result["measured_rad"], [STEP, 0.0])
        self.assertEqual([cmd["joint"] for cmd in self.commands], [5, 5])
        self.assertTrue(
            all(
                cmd["T"] == 101 and cmd["spd"] == 32 and cmd["acc"] == 1
                for cmd in self.commands
            )
        )

    def test_stable_undertravel_records_both_phases_without_claiming_success(self):
        from unittest.mock import patch
        events = []
        def partial(command):
            self.write(command)
            self.packet["r"] = min(command["rad"], math.radians(0.53))
        with patch("arm_a_probe.SETTLE_TIMEOUT_S", 0.11), patch("arm_a_probe.SAMPLE_PAUSE_S", 0.005):
            result = execute(self.ticket, lambda: dict(self.packet), partial, lambda: True,
                             lambda event, **fields: events.append((event, fields)))
        self.assertFalse(result["ok"])
        self.assertFalse(result["outbound_reached"])
        self.assertTrue(result["return_reached"])
        self.assertEqual(result["measured_rad"], [math.radians(0.53), 0])
        sent = [row["phase"] for event, row in events if event == "command_written"]
        self.assertEqual(sent, ["outbound", "return"])
        for phase in sent:
            feedback = [r["packet"] for e, r in events if e == "feedback" and r["phase"] == phase]
            self.assertGreaterEqual(len(feedback), 3)
            self.assertTrue(all(all(k in row for k in FIELDS) for row in feedback))

    def test_offline_and_invalid_feedback(self):
        for changes in [
            dict(online=False),
            dict(age_s=2),
            dict(sample={**self.packet, "r": float("nan")}),
        ]:
            state = dict(
                online=True, age_s=0.1, received_at=time.time(), sample=self.packet
            )
            with self.assertRaises(ValueError):
                preview(TOOL, {**state, **changes})

    def test_wrong_arm_expired_or_pose_change(self):
        for patch in [
            dict(arm="arm_B"),
            dict(received_at=time.time() - 120),
            dict(joints_rad=[1.0] * 6),
        ]:
            with self.assertRaises(ValueError):
                execute(
                    {**self.ticket, **patch},
                    lambda: self.packet,
                    self.write,
                    lambda: True,
                )
        self.assertFalse(self.commands)

    def test_unexpected_joint_motion_stops_sequence(self):
        def bad_write(cmd):
            self.write(cmd)
            self.packet["e"] += math.radians(2)

        with self.assertRaises(ValueError):
            execute(self.ticket, lambda: self.packet, bad_write, lambda: True)
        self.assertEqual(len(self.commands), 1)

    @unittest.skipUnless(
        sys.platform.startswith("linux"), "Linux AF_UNIX seqpacket transport"
    )
    def test_operator_transport_and_replay_with_fake_serial(self):
        import json
        import socket
        import tempfile
        from arm_a_probe import serve_once

        outer = self

        class SyntheticSerial:
            def reset_input_buffer(self):
                self.remaining = b""

            def write(self, wire):
                command = json.loads(wire)
                if command["T"] == 101:
                    outer.write(command)
                elif command != {"T": 105}:
                    raise AssertionError(command)

            def read_until(self, *args, **kwargs):
                if self.remaining:
                    chunk, self.remaining = self.remaining, b""
                    return chunk
                wire = json.dumps(outer.packet).encode() + b"\n"
                self.remaining = wire[12:]
                return wire[:12]

        published = []
        with tempfile.TemporaryDirectory() as folder, socket.socket(
            socket.AF_UNIX, socket.SOCK_SEQPACKET
        ) as listener:
            path = str(Path(folder) / "test.sock")
            listener.bind(path)
            listener.listen(1)
            last = 0.0
            for success in (True, False):
                with socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET) as client:
                    client.connect(path)
                    client.send(json.dumps(self.ticket).encode())
                    last = serve_once(
                        listener, SyntheticSerial(), published.append, last, trace_dir=folder
                    )
                    reply = json.loads(client.recv(4096))
                    self.assertEqual(reply["ok"], success)
                    if success:
                        trace = [json.loads(line) for line in Path(reply["trace_file"]).read_text().splitlines()]
                        self.assertEqual(trace[-1]["event"], "result")
                        self.assertEqual([r["phase"] for r in trace if r["event"] == "phase_end"],
                                         ["outbound", "return"])
                        self.assertEqual([r["packet"] for r in trace if r["event"] == "feedback"], published)
                    else:
                        self.assertNotIn("trace_file", reply)
        self.assertEqual(len(self.commands), 2)
        self.assertGreaterEqual(len(published), 9)


class CalibrationTests(unittest.TestCase):
    def setUp(self):
        cam = np.array(
            [
                [0.0, 0.0, 0.4],
                [0.08, 0, 0.4],
                [0, 0.08, 0.4],
                [0, 0, 0.46],
                [0.05, 0.05, 0.44],
                [0.09, 0.07, 0.48],
                [0.03, 0.04, 0.45],
                [0.06, -0.01, 0.46],
            ]
        )
        self.rot = np.array([[0, -1, 0], [1, 0, 0], [0, 0, 1]])
        self.shift = np.array([0.22, 0.11, -0.07])
        base = (cam @ self.rot.T + self.shift) * 1000
        rows = [
            dict(camera_m=a.tolist(), base_mm=b.tolist()) for a, b in zip(cam, base)
        ]
        self.pairs = dict(
            arm="arm_A",
            camera_serial="100000000001",
            tool_point="reported_tcp",
            fit=rows[:6],
            holdout=rows[6:],
        )

    def test_archived_fit_requires_the_independently_identified_camera(self):
        archive_serial = "123456789000"
        pairs = {**self.pairs, "camera_serial": archive_serial}
        with self.assertRaisesRegex(ValueError, "D455"):
            fit(pairs, expected_camera_serial="123456789001")
        matrix = np.array(fit(pairs, expected_camera_serial=archive_serial)["T_arm_A_base_color_optical"])
        np.testing.assert_allclose(matrix[:3, 3], self.shift, atol=1e-10)

    def test_transform_and_heldout(self):
        matrix = np.array(fit(self.pairs, expected_camera_serial="100000000001")["T_arm_A_base_color_optical"])
        np.testing.assert_allclose(matrix[:3, :3], self.rot, atol=1e-10)
        np.testing.assert_allclose(matrix[:3, 3], self.shift, atol=1e-10)

    def test_bad_holdout(self):
        self.pairs["holdout"][0]["base_mm"][0] += 20
        with self.assertRaises(ValueError):
            fit(self.pairs, expected_camera_serial="100000000001")

    def test_measured_marker_must_match_native_tcp_and_offset(self):
        self.pairs["tool_point"] = "gripper_marker"
        for row in self.pairs["fit"] + self.pairs["holdout"]:
            row.update(marker_at_tcp=False, effective_marker_to_tcp_base_mm=[0, 0, 9],
                       tcp_base_mm=(np.asarray(row["base_mm"]) + [0, 0, 9]).tolist())
        np.testing.assert_allclose(np.array(fit(self.pairs, expected_camera_serial="100000000001")["T_arm_A_base_color_optical"])[:3, 3], self.shift)
        self.pairs["holdout"][1]["tcp_base_mm"][2] += 2
        with self.assertRaisesRegex(ValueError, "measured offset"):
            fit(self.pairs, expected_camera_serial="100000000001")

    def test_degenerate_fit(self):
        self.pairs["fit"] = [self.pairs["fit"][0]] * 6
        with self.assertRaises(ValueError):
            fit(self.pairs, expected_camera_serial="100000000001")


if __name__ == "__main__":
    unittest.main()
