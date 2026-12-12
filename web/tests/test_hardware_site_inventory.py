"""Binding the existing workcell preserves exclusions and operator-owned records."""
import sys
import json
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "web"), str(ROOT)]
from accounts import Accounts
from hardware_registry import admission_snapshot
from hardware_site_inventory import bind_site


class SiteInventoryTest(unittest.TestCase):
    @patch("hardware_registry.initial_admission", return_value=dict(workcell=True, camera=True, arm_A=True, arm_B=True))
    def test_bind_once_without_enabling_arms_or_guessing_placement(self, _site):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            accounts = Accounts(root)
            profile = ROOT / "configs/project/hardware-inventory.example.json"
            with accounts.transaction() as db:
                db.execute("INSERT INTO workcell_admission VALUES(1,1,1,1,1,1)")
            with self.assertRaisesRegex(ValueError, "Exclude the selected"):
                bind_site(root, profile)
            model = root / "workbench/model"
            model.mkdir(parents=True)
            (model / "roarm.urdf").write_text('<robot name="fixture"><link name="base"/></robot>')
            shutil.copytree(ROOT / "workbench/public/hardware-models", root / "workbench/hardware-models")
            with accounts.transaction() as db:
                db.execute("UPDATE workcell_admission SET arm_A=0, arm_B=0")
            first = bind_site(root, profile)
            self.assertEqual(first["selection"], {"workcell":True, "camera":True, "arm_A":False, "arm_B":False})
            self.assertEqual(bind_site(root, profile)["status"], "already applied")
            with accounts.transaction(write=False) as db:
                devices = admission_snapshot(db)["instances"]
            arms = [d for d in devices if d["key"] in ("arm_A", "arm_B")]
            self.assertEqual(len(arms), 2)
            self.assertTrue(arms[0]["package"])
            self.assertEqual(arms[0]["package"], arms[1]["package"])
            self.assertTrue(all(d["placement"] is None for d in devices))
            self.assertNotEqual(next(d["package"] for d in devices if d["key"] == "camera"), arms[0]["package"])

    def test_custom_external_sensor_is_registered_without_collecting_or_a_model_asset(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            profile = root / "inventory.json"
            profile.write_text(json.dumps({
                "models": [{"id": "optical-sensor", "name": "Optical sensor", "manufacturer": "Example", "category": "Sensor"}],
                "devices": [{"id": "optics-03", "name": "Optics shelf", "model_id": "optical-sensor", "role": "Measurement",
                             "interface": "Ethernet", "observation": "external:optics", "identifier": "synthetic-03"}],
            }))
            result = bind_site(root, profile)
            self.assertFalse(result["selection"]["instance:optics-03"])
            with Accounts(root).transaction(write=False) as db:
                self.assertEqual(db.execute("SELECT identifier FROM hardware_devices WHERE id='optics-03'").fetchone()[0],
                                 "synthetic-03")
