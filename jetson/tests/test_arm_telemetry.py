"""Exercise the real polling loop with a fake clock and exclusive serial transport."""
import json
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
import arm_telemetry as monitor


class ArmTelemetryTests(unittest.TestCase):
    packet = {"T": 1051, **dict.fromkeys(monitor.FIELDS, 0.25)}
    line = json.dumps(packet).encode() + b"\r\n"

    def test_split_frames_and_oversized_lines(self):
        pending = bytearray()
        self.assertIsNone(monitor.feedback_frame(pending, b"x" * monitor.MAX_FRAME_BYTES))
        self.assertIsNone(monitor.feedback_frame(pending, self.line))
        self.assertIsNone(monitor.feedback_frame(pending, self.line[:21]))
        self.assertIsNone(monitor.feedback_frame(pending, b""))
        self.assertEqual(monitor.feedback_frame(pending, self.line[21:]), self.packet)
        self.assertIsNone(monitor.feedback_frame(pending, b'{"T":1051}\n'))

    def test_late_power_on_and_stalled_reads_reopen_only_the_failed_port_once_per_outage(self):
        now = 0
        ports, writes, observations = [], [], []
        line = self.line
        def wait(seconds):
            nonlocal now
            now += seconds
            return now >= 130

        class Port:
            def __init__(self, **settings):
                self.settings = settings
                self.reads = 0
                ports.append(self)

            def open(self):
                self.opened = now
                self.index = len(ports)

            def close(self):
                self.closed = now

            def write(self, data):
                writes.append(data)
                return len(data)

            def read_until(self, separator, size):
                wait(1)
                self.reads += 1
                observations.append(monitor.snapshot()["arm_B"])
                # The first session stalls. B powers up well after the single retry
                # and returns a fragmented frame. A later independent outage can retry again.
                if self.index == 2 and self.reads == 38:
                    return line[:23]
                if self.index == 2 and self.reads == 39:
                    return line[23:]
                if self.index == 3 and self.reads == 30:
                    return line
                return b""

        transport = SimpleNamespace(Serial=Port, SerialException=OSError)
        stop = SimpleNamespace(wait=wait, is_set=lambda: now >= 130)
        clock = SimpleNamespace(time=lambda: now, monotonic=lambda: now)
        # Let the last session reply near the end of the test so only two watchdogs expire.
        profile = {"arms": {"baudrate": 115200, "query_interval_s": .5, "feedback_reopen_s": 18}}
        states = {name: monitor.initial_arm_state() for name in ("arm_A", "arm_B")}
        with patch.dict(sys.modules, serial=transport), patch.object(monitor, "STOP", stop), \
                patch.object(monitor, "time", clock), patch.object(monitor, "ARMS", states), \
                patch.object(monitor, "site", return_value=profile):
            monitor.serial_worker("arm_B", "/fake/left")
        self.assertEqual(len(ports), 3)
        self.assertTrue(all(p.port == "/fake/left" and p.dtr and not p.rts and p.settings["exclusive"] for p in ports))
        self.assertTrue(all(p.closed <= q.opened for p, q in zip(ports, ports[1:])))
        self.assertEqual(set(writes), {b'{"T":105}\n'})
        self.assertEqual(states["arm_A"], monitor.initial_arm_state())
        self.assertEqual(states["arm_B"]["queries_sent"], len(writes))
        self.assertEqual(states["arm_B"]["bytes_received"], 2 * len(line))
        self.assertEqual(states["arm_B"]["silent_reopens"], 2)
        self.assertEqual(states["arm_B"]["packets"], 2)
        self.assertTrue(any(s["online"] for s in observations))
        self.assertTrue(any(not s["online"] and s["received_at"] is not None and s["error"] for s in observations))
