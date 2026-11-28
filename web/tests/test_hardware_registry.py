"""Hardware metadata management and read-only USB discovery through the actual gateways."""

import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_workcell_entry as fixtures
from accounts import Accounts
from usb_discovery import discover


class HardwareInventoryTest(unittest.TestCase):
    setUp = fixtures.WorkcellEntryTest.setUp
    call = fixtures.WorkcellEntryTest.call
    route = "/api/admin/hardware"

    def request(self, body=None, **kwargs):
        response = self.call(self.research, self.route, "POST" if body else "GET",
                             data=body, token=kwargs.pop("token", self.admin), **kwargs)
        return response[0], json.loads(response[2])

    def test_model_and_device_management_persists_and_rejects_stale_changes(self):
        self.research.operators.clear()
        model = dict(action="save_model", id="trial-arm", name="Custom M1", manufacturer="Lab",
                     category="Robot arm", revision=None)
        device = dict(action="save_device", id="specimen-1", name="Specimen 1", model_id="trial-arm",
                      role="Right manipulator", interface="USB", identifier="unit 17", observation="", revision=None)
        self.assertEqual(self.request(device)[0], 409)
        status, catalog = self.request(model)
        self.assertEqual(status, 200)
        model_rev = catalog["models"][0]["revision"]
        self.assertEqual(self.request(model)[0], 409)
        self.assertEqual(self.request(dict(model, id="another-id"))[0], 409)
        status, catalog = self.request(device)
        self.assertEqual(status, 200)
        device_rev = catalog["devices"][0]["revision"]
        self.assertIsNone(catalog["devices"][0]["observation"])
        remove_model = dict(action="remove_model", id="trial-arm", revision=model_rev, confirmation="trial-arm")
        self.assertEqual(self.request(remove_model)[0], 409)
        linked = dict(device, revision=device_rev, observation="arm_A")
        self.assertEqual(self.request(dict(linked, observation="https://arbitrary-host"))[0], 400)
        self.assertEqual(self.request(linked)[0], 200)
        self.assertEqual(self.request(dict(device, id="specimen-2", observation="arm_A"))[0], 409)
        self.assertEqual(self.request(linked)[0], 409)
        self.research.accounts = Accounts(self.root)
        row = self.request()[1]["devices"][0]
        self.assertEqual((row["model_id"], row["observation"]), ("trial-arm", "arm_A"))
        remove_device = dict(action="remove_device", id=row["id"], revision=row["revision"], confirmation=row["id"])
        self.assertEqual(self.request(dict(remove_device, confirmation="wrong"))[0], 400)
        self.assertEqual(self.request(remove_device)[0], 200)
        self.assertEqual(self.request(remove_model)[0], 200)
        actions = [r["action"] for r in self.research.accounts.directory("admin")["audit"]]
        self.assertIn("hardware_save_device", actions)
        self.assertIn("hardware_remove_model", actions)

    def test_session_revocation_before_inventory_commit_prevents_publication(self):
        auth = self.research.accounts
        old_actor = auth.principal(self.admin)
        auth.sign_out(self.admin)
        with patch("access_gateway.principal", return_value=old_actor):
            status, _ = self.request(dict(action="save_model", id="probe", name="Probe",
                                             manufacturer="", category="Sensor", revision=None))
        self.assertEqual(status, 403)
        with auth.transaction(write=False) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM hardware_models").fetchone()[0], 0)

    def test_authorization_and_discovery(self):
        a = self.research.accounts
        a.manage("admin", {"action":"create_account","user":"member","password":"portable member secret"})
        member = a.sign_in("member", "portable member secret")["token"]
        model = dict(action="save_model", id="scope", name="Custom", manufacturer="", category="Sensor", revision=None)
        self.assertEqual(self.request(token=None)[0], 401)
        self.assertEqual(self.request(model, token=member)[0], 403)
        self.assertEqual(self.request(model, headers={"Origin":"https://unrelated.example"})[0], 403)
        self.assertEqual(self.call(self.workcell, self.route, token=self.admin)[0], 404)
        path = "/api/hardware/discovery"
        self.assertEqual(self.call(self.research, path, token=member)[0], 403)
        self.assertEqual(self.call(self.workcell, path, token=self.admin)[0], 403)
        self.assertEqual(self.call(self.research, path, "POST", data={}, token=self.admin)[0], 405)
        root = self.root / "usb"
        root.mkdir()
        for port in ("1-2", "1-3", "1-2:1.0", "1-4"):
            device = root / port
            device.mkdir()
            for name, val in {"idVendor":"1234","idProduct":"abcd","product":"Lab sensor",
                              "serial":"SAME","bDeviceClass":"09" if port=="1-4" else "00"}.items():
                (device / name).write_text(val)
        with patch("usb_discovery.discover", side_effect=lambda: discover(root)):
            status, _, body = self.call(self.research, path, token=self.admin)
        self.assertEqual(status, 200)
        sample = json.loads(body)
        self.assertGreater(sample["observed_at"], 0)
        rows = sample["usb"]
        self.assertEqual([r["port"] for r in rows], ["1-2", "1-3"])
        self.assertNotEqual(rows[0]["source"], rows[1]["source"])
        (root / "1-3" / "idVendor").unlink()
        self.assertEqual(discover(root)["usb"][0]["source"], rows[0]["source"])
        with patch("usb_discovery.discover", side_effect=OSError):
            self.assertEqual(self.call(self.research, path, token=self.admin)[0], 503)
