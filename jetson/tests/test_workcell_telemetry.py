import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
ROOT=Path(__file__).resolve().parents[2]
sys.path[:0]=[str(ROOT/"web"), str(ROOT/"jetson/src")]
from workcell_telemetry import workcell_sampler


class WorkcellSamplerTests(unittest.TestCase):
    def test_host_collection_survives_stale_monitor_without_synthetic_device_values(self):
        with tempfile.TemporaryDirectory() as tmp, patch("workcell_telemetry.SystemStats") as stats, patch("workcell_telemetry.time.time", return_value=200):
            stats.return_value.read.return_value = {"cpu_percent":0,"gpu_percent":None}
            root=Path(tmp)
            read=workcell_sampler(root)
            path=root/"captures/monitor/monitor-status.json"
            path.parent.mkdir(parents=True)
            status={"updated_unix_s":199.8,"camera":{"online":True,"age_s":.06},
                    "arms":{"arm_A":{"online":True,"received_at":199.7},"arm_B":{"online":False,"received_at":110}},
                    "metrics":{"time":199,"arms":{"arm_B":{"feedback_hz":0,"joints_deg":{"g":0}}},"rates":{"capture":15}}}
            path.write_text(json.dumps(status))
            row,devices=read()
            self.assertEqual(devices["camera"][0],"online")
            self.assertAlmostEqual(devices["camera"][1],199.74)
            self.assertEqual(devices["arm_B"],("offline",110))
            self.assertIsNone(row["arms"]["arm_B"]["feedback_hz"])
            self.assertEqual(row["rates"]["capture"],15)
            status["arms"]["arm_A"]["received_at"] = 150
            path.write_text(json.dumps(status))
            row, devices = read()
            self.assertEqual(devices["arm_A"], ("offline", 150))
            self.assertIsNone(row["arms"]["arm_A"]["voltage_v"])
            status["updated_unix_s"]=150
            path.write_text(json.dumps(status))
            row,devices=read()
            self.assertEqual(devices["workcell"],("online",200))
            self.assertEqual(devices["arm_B"],("unknown",110))
            self.assertEqual(row["system"],{"cpu_percent":0,"gpu_percent":None})
            self.assertIsNone(row["rates"]["capture"])
            path.unlink()
            self.assertEqual(read()[1]["arm_B"],("unknown",None))
