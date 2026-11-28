"""Validate telemetry rates, missingness, reset handling, and bounded retention."""
import json
from pathlib import Path
import sys
import unittest
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'src'))
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "web"))
from monitor_metrics import MetricHistory,counter_rate


class MetricsTest(unittest.TestCase):
    def sample(self,h,clock,count=0,online=True):
        arm=dict(online=online,packets=count,age_s=.05,
                 sample=dict(b=0,s=1,e=2,t=0,r=0,g=1,v=1208))
        other=dict(arm,sample={k:v for k,v in arm['sample'].items() if k!='v'})
        return h.sample(100+clock,clock,dict(online=online,frames=count*15,published_frames=count*7,
            depth_frame_number_gaps=count,valid_depth_fraction=.75),dict(arm_A=other,arm_B=arm),
            dict(points=19000),dict(cpu_percent=None,ram_percent=12,temperatures_c={}))

    def test_counter_reset_is_missing_and_initial_sample_has_no_rate(self):
        h=MetricHistory();a=self.sample(h,1,10);b=self.sample(h,3,14)
        self.assertIsNone(a['rates']['capture'])
        self.assertEqual(b['rates']['capture'],30)
        self.assertEqual(b['rates']['arm_B'],2)
        reset=self.sample(h,4,0)
        self.assertIsNone(reset['rates']['capture'])
        self.assertIsNone(counter_rate(5,4,1))

    def test_voltage_units_missing_fields_and_offline_angles(self):
        h=MetricHistory();a=self.sample(h,1)
        self.assertAlmostEqual(a['arms']['arm_B']['voltage_v'],12.08)
        self.assertIsNone(a['arms']['arm_A']['voltage_v'])
        b=self.sample(h,2,online=False)
        self.assertIsNone(b['depth_percent'])
        self.assertIsNone(b['arms']['arm_B']['voltage_v'])
        self.assertTrue(all(v is None for v in b['arms']['arm_B']['joints_deg'].values()))
        json.dumps(b,allow_nan=False)

    def test_retention_is_bounded(self):
        h=MetricHistory(3)
        for n in range(8):self.sample(h,n,n)
        self.assertEqual(len(h.rows),3)
        self.assertEqual(h.rows[0]['time'],105)

if __name__=='__main__':unittest.main()
