"""Saved workcell participation applies across accounts, restarts and physical observation requests.

Covers the device admission an administrator sets under Hardware (``/api/workcell/admission``): which of
the Onboard Computer (``workcell``), the D455 camera and Arms A and B may take part in recordings. The
setUp borrowed from ``test_workcell_entry.WorkcellEntryTest`` starts a research gateway and a workcell
peer on loopback over a temporary root, with a bootstrapped ``admin`` account and a station commissioned
with all four devices. Run with the other ``web/tests`` suites (``make test-python``).
"""
from concurrent.futures import ThreadPoolExecutor
import json
import shutil
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_workcell_entry as fixtures
from accounts import Accounts
from hardware_registry import workcell_admission, admission_enabled, recording_admission, capture_monitor
from workspace_scope import check_launch, workcell_capture_enabled


class DeviceAdmissionTest(unittest.TestCase):
    """Admission reads and writes over HTTP, and the launch, calibration and recording paths that obey them."""

    setUp = fixtures.WorkcellEntryTest.setUp
    call = fixtures.WorkcellEntryTest.call
    path = "/api/workcell/admission"

    def request(self, body=None, **kwargs):
        """Call the admission route as ``admin`` (POST with a body, else GET) with the operator action
        header; return ``(status, response headers, parsed JSON or None)``."""
        token = kwargs.pop("token", self.admin)
        method = kwargs.pop("method", "POST" if body is not None else "GET")
        headers = {"X-Workcell-Action":"device-admission", **kwargs.pop("headers", {})}
        status, response, raw = self.call(self.research, self.path, method, data=body,
                                          token=token, headers=headers, **kwargs)
        return status, response, json.loads(raw) if raw else None

    def test_atomic_persisted_policy_and_effective_parent(self):
        """A save is revisioned, audited, survives a restart, and a disabled Onboard Computer disables its arms."""
        # The first read is revision 0 with every commissioned device on, and is cacheable by ETag.
        status, headers, initial = self.request()
        self.assertEqual((status, initial), (200, {"scope":"workcell", "revision":0,
                         "devices":{"workcell":True,"camera":True,"arm_A":True,"arm_B":True}}))
        tag = headers["ETag"]
        self.assertTrue(tag)
        self.assertEqual(self.request(headers={"If-None-Match":tag})[0], 304)
        self.assertEqual(self.request(method="HEAD")[2], None)
        # Writes need the operator header and a same-origin request, and malformed bodies are 400.
        body = {"revision":0, "devices":{**initial["devices"], "workcell":False, "arm_B":False}}
        self.assertEqual(self.request(body, headers={"X-Workcell-Action":""})[0], 403)
        self.assertEqual(self.request(body, headers={"Origin":"https://foreign.example"})[0], 403)
        for invalid in ({**body, "revision":True}, {**body, "devices":{"camera":False}},
                        {**body, "devices":{**body["devices"], "camera":0}},
                        {**body, "devices":{**body["devices"], "research":False}}):
            self.assertEqual(self.request(invalid)[0], 400)
        # One save advances the revision; replaying the old revision is a conflict and the ETag changes.
        status, _, saved = self.request(body)
        self.assertEqual((status, saved["revision"]), (200, 1))
        self.assertEqual(self.request(body)[0], 409)
        self.assertEqual(self.request(headers={"If-None-Match":tag})[0], 200)
        # A restarted authority reads the same policy. Arm A stays saved as on but is not effective
        # while its parent, the Onboard Computer, is off; resending the saved state changes nothing.
        self.research.accounts = Accounts(self.root)
        self.assertEqual(self.request()[2], saved)
        self.assertEqual(recording_admission(self.root), saved)
        self.assertFalse(admission_enabled(self.research.accounts, "arm_A"))
        self.assertTrue(saved["devices"]["arm_A"])
        self.assertEqual(self.request(dict(body, revision=1))[2], saved)
        # Re-enabling the parent restores Arm A, and both saves are audited under the administrator.
        enabled = dict(saved["devices"], workcell=True)
        self.assertEqual(self.request({"devices":enabled, "revision":1})[0], 200)
        self.assertTrue(admission_enabled(self.research.accounts, "arm_A"))
        self.assertFalse(admission_enabled(self.research.accounts, "arm_B"))
        events = [row for row in self.research.accounts.directory("admin")["audit"]
                  if row["action"] == "workcell_device_admission"]
        self.assertEqual(len(events), 2)
        self.assertEqual({e["actor"] for e in events}, {"admin"})

    def test_unconfigured_devices_are_masked_refused_and_preserved(self):
        """A device missing from the site profile reads as off, cannot be enabled, and keeps its saved value."""
        # Partial ``changes`` writes advance the revision one at a time.
        status, _, saved = self.request({"revision": 0, "changes": {"arm_A": False}})
        self.assertEqual((status, saved["revision"]), (200, 1))
        status, _, saved = self.request({"revision": 1, "changes": {"arm_A": True}})
        self.assertEqual((status, saved["revision"]), (200, 2))
        # With the camera unconfigured it is masked off everywhere, and enabling it is refused with 409.
        unconfigured = {"workcell": True, "camera": False, "arm_A": True, "arm_B": True}
        with patch("hardware_registry.initial_admission", return_value=unconfigured):
            _, _, effective = self.request()
            self.assertEqual(effective["devices"], unconfigured)
            self.assertFalse(admission_enabled(self.research.accounts, "camera"))
            self.assertFalse(recording_admission(self.root)["devices"]["camera"])
            status, _, refused = self.request({"revision": 2, "changes": {"camera": True}})
            self.assertEqual((status, refused["error"]), (409, "Configure the workcell in the site profile first."))
            status, _, kept = self.request({"revision": 2, "changes": {"arm_B": False}})
            self.assertEqual((status, kept["revision"], kept["devices"]["camera"]), (200, 3, False))
            # Older clients send all four slots, including the masked value of an unconfigured device.
            status, _, full = self.request({"revision": 3, "devices": {**kept["devices"], "arm_B": True}})
            self.assertEqual((status, full["revision"], full["devices"]["camera"]), (200, 4, False))
        # Once the camera is configured again its saved value (on) reappears; the masked writes did not erase it.
        _, _, restored = self.request()
        self.assertEqual(restored["devices"], {"workcell": True, "camera": True, "arm_A": True, "arm_B": True})

    def test_visibility_revocation_and_concurrent_admins(self):
        """Who may read and write the admission, one winner among concurrent saves, and revoked sessions."""
        authority = self.research.accounts
        initial = workcell_admission(authority, self.admin)
        write = {"devices":dict(initial["devices"], arm_A=False, arm_B=False), "revision":0}
        # Signed out is 401; a member reads it only as a workcell editor and may never write it.
        self.assertEqual(self.request(token=None)[0], 401)
        authority.manage("admin", {"action":"create_account","user":"member","password":"portable member secret"})
        token = authority.sign_in("member", "portable member secret")["token"]
        self.assertEqual(self.request(token=token)[0], 403)
        authority.manage("admin", {"action":"create_workspace","id":"workcell","name":"Workcell"})
        authority.manage("admin", {"action":"grant_workspace","id":"workcell","subject_type":"user",
                                   "subject":"member","role":"editor"})
        authority.select_workspace(token, "workcell")
        self.assertEqual(self.request(token=token)[0], 200)
        self.assertEqual(self.request(write, token=token)[0], 403)
        # Two administrators saving the same revision at once: exactly one wins and the other gets 409.
        with ThreadPoolExecutor(max_workers=2) as pool:
            outcomes = list(pool.map(lambda _: self.request(write)[0], range(2)))
        self.assertCountEqual(outcomes, [200,409])
        self.assertEqual(self.request(token=token)[2]["devices"], write["devices"])
        # A signed-out administrator's cached identity cannot write: the authority re-checks the session.
        cached_actor = authority.principal(self.admin)
        authority.sign_out(self.admin)
        with patch("access_gateway.principal", return_value=cached_actor):
            self.assertEqual(self.request(dict(write, revision=1))[0], 403)

    def test_disabled_camera_blocks_camera_launch_and_keeps_unrelated_simulators(self):
        """A disabled camera refuses the workcell preset with 409 but leaves the pure simulators launchable."""
        from types import SimpleNamespace
        replies = []
        handler = SimpleNamespace(server=self.research, json_reply=lambda code, body: replies.append((code, body)))
        initial = workcell_admission(self.research.accounts, self.admin)
        workcell_admission(self.research.accounts, self.admin,
                           {"devices":dict(initial["devices"], camera=False), "revision":0})
        self.assertFalse(workcell_capture_enabled(handler))
        self.assertFalse(check_launch(handler, "workcell"))
        self.assertEqual(replies[-1][0], 409)
        self.assertTrue(check_launch(handler, "isaac-grasp"))
        self.assertTrue(check_launch(handler, "mujoco"))


    def test_calibration_capture_honors_participation_and_discards_inflight_change(self):
        """Calibration capture needs Arm A admitted throughout; a change mid-capture keeps no pose."""
        root = Path(__file__).resolve().parents[2]
        policy = self.root / "configs/project/resource-access.json"
        policy.parent.mkdir(parents=True)
        shutil.copyfile(root / "configs/project/resource-access.json", policy)
        def post(path, body):
            return self.call(self.research, path, "POST", data=body, token=self.admin,
                             headers={"X-Workcell-Action":"calibrate"})
        status, _, raw = post("/api/calibrations", {"title":"Load test", "mode":"reported_tcp"})
        self.assertEqual(status, 201)
        session = json.loads(raw)
        path = "/api/calibrations/" + session["id"]
        dest = self.root / "var/dozo/calibrations" / session["id"]
        initial = workcell_admission(self.research.accounts, self.admin)
        # With Arm A off the capture is refused before any measurement and the session stays readable.
        disabled = {"revision":0, "devices": dict(initial["devices"], arm_A=False)}
        with patch("calibration_api.Collection.capture") as acquire:
            workcell_admission(self.research.accounts, self.admin, disabled)
            payload = {"slot":0, "revision":session["revision"]}
            self.assertEqual(post(path+"/capture", payload)[0], 409)
            acquire.assert_not_called()
        self.assertEqual(self.call(self.research, path, token=self.admin)[0], 200)
        workcell_admission(self.research.accounts, self.admin, {"revision":1, "devices":initial["devices"]})
        # Admission changing while a pose is being staged: 409, and the staged pose is not published.
        def change(collection, slot, *, snapshot):
            (collection.folder / "pose-staged").mkdir()
            workcell_admission(self.research.accounts, self.admin, dict(disabled, revision=2))
        with patch("calibration_api.Collection.capture", change):
            self.assertEqual(post(path+"/capture", payload)[0], 409)
        self.assertFalse(list(dest.glob("pose-*")))

    def test_new_recordings_mask_saved_arm_feedback(self):
        """Recorded monitor feedback keeps everything while all devices are on, and drops a disabled arm's samples."""
        raw = json.dumps({"arms":{"arm_A":{"online":True,"sample":{"b":0.4}}, "arm_B":{"online":True,"sample":{"g":2}}},
                          "camera":{"online":True,"serial":"camera-1"}}).encode()
        policy = workcell_admission(self.research.accounts, self.admin)
        self.assertEqual(capture_monitor(raw, policy), raw)
        muted = workcell_admission(self.research.accounts, self.admin,
                                   {"revision":0, "devices":dict(policy["devices"], arm_B=False)})
        saved = json.loads(capture_monitor(raw, muted))
        self.assertIsNone(saved["arms"]["arm_B"]["sample"])
        self.assertFalse(saved["arms"]["arm_B"]["monitoring_enabled"])
        self.assertEqual(saved["arms"]["arm_A"]["sample"], {"b":0.4})
        self.assertEqual(saved["camera"]["serial"], "camera-1")
        self.assertEqual(saved["admission_revision"], muted["revision"])

    def test_worker_rechecks_before_opening_sensor(self):
        """The workcell run worker refuses to fetch a snapshot when the Onboard Computer is disabled."""
        # These modules are colocated in the research deployment.
        root = Path(__file__).resolve().parents[2]
        with patch.object(sys, "path", [str(root), str(root / "scripts/roarm_observation"), *sys.path]):
            from simulation.deploy import workcell_run
        auth = self.research.accounts
        initial = workcell_admission(auth, self.admin)
        workcell_admission(auth, self.admin, {"revision":0, "devices":dict(initial["devices"], workcell=False)})
        folder = self.root / "capture"
        with patch.object(workcell_run, "ROOT", self.root), patch.object(workcell_run, "peer_connection") as contact:
            with self.assertRaisesRegex(ValueError, "Enable the Onboard Computer"):
                workcell_run.capture(folder)
            contact.assert_not_called()
        self.assertFalse(folder.exists())
