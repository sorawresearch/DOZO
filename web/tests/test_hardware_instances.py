"""A/B sharing a model and new instruments through the normal gateway with isolated inputs."""

import json
from pathlib import Path
import sys
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_workcell_entry as fixtures
from accounts import Accounts
from hardware_instances import STATUS, USB, collect
from site_config import arm_feedback_window, site


class HardwareInstanceTest(unittest.TestCase):
    call = fixtures.WorkcellEntryTest.call
    save_monitoring = fixtures.WorkcellEntryTest.save_monitoring
    setUp = fixtures.WorkcellEntryTest.setUp

    def request(self, path, body=None, token="admin"):
        code, _, result = self.call(self.research, path, "POST" if body else "GET", data=body,
                                    token=self.admin if token == "admin" else token)
        return code, json.loads(result)

    def manage(self, **body):
        code, result = self.request("/api/admin/hardware", body)
        self.assertEqual(code, 200, result)
        return result

    def register(self, unit, source, model, **kwargs):
        return self.manage(action="save_device", id=unit, name=unit, interface="USB", role="instrument",
                           identifier="test-" + unit, model_id=model, observation=source, revision=None, **kwargs)

    def instances(self):
        status, body = self.request("/api/hardware/instances")
        self.assertEqual(status, 200, body)
        return {row["id"]:row for row in body["instances"]}

    def test_shared_model_independent_flags_observations_and_restart(self):
        self.save_monitoring(arm_A=False, arm_B=False)
        for name, category in (("roarm", "Robot arm"), ("sensor", "Sensor")):
            self.manage(action="save_model", revision=None, id=name, name=name, category=category, manufacturer="Lab")
        self.register("right", "arm_A", "roarm")
        self.register("left", "arm_B", "roarm")
        placement = {"frame":"workcell", "position_m":[0.1,0.2,0.3], "quaternion_xyzw":[0,0,0,1]}
        self.register("imu", "external:imu", "sensor", placement=placement)
        initial = self.instances()
        self.assertEqual(set(initial), {"right","left","imu"})
        self.assertTrue(all(row["state"] == "excluded" for row in initial.values()))
        self.assertEqual(initial["imu"]["placement"], placement)
        self.assertEqual(initial["right"]["model_id"], initial["left"]["model_id"])
        self.assertEqual(initial["imu"]["key"], "instance:imu")
        reads = []
        def retrieve(_, path):
            reads.append(path)
            stamp = time.time()
            return {"devices": {arm:{"state":"online", "observed_at":stamp, "last_seen":stamp}
                                for arm in ("arm_A","arm_B")}}
        collect(self.research,retrieve)
        self.assertEqual(reads, [])
        code, _, raw = self.call(self.research, "/api/workcell/admission", "POST", token=self.admin,
                                 headers={"X-Workcell-Action":"device-admission"},
                                 data={"revision":self.request("/api/workcell/admission")[1]["revision"],
                                       "changes":{"arm_A":True,"instance:imu":True}})
        self.assertEqual(code,200,raw)
        events = self.research.accounts.directory("admin")["audit"]
        self.assertTrue(any("instance:imu" in event["target"] for event in events
                            if event["action"] == "workcell_device_admission"))
        collect(self.research,retrieve)
        self.assertEqual(reads,[STATUS])
        valid = self.instances()["right"]
        self.assertEqual(valid["state"], "fresh")
        later = valid["last_seen"] + arm_feedback_window(site()) + 0.1
        with patch("hardware_instances.time.time", return_value=later):
            collect(self.research, lambda *_: {"devices":{"arm_A":{
                "state":"online", "observed_at":later, "last_seen":valid["last_seen"]}}})
            retained = self.instances()["right"]
            self.assertEqual((retained["state"], retained["last_seen"]), ("stale", valid["last_seen"]))
        self.save_monitoring(arm_A=False)
        self.save_monitoring(arm_A=True)
        # A new gateway heartbeat alone cannot revalidate old joint feedback.
        old = time.time() - 10
        collect(self.research, lambda *_: {"devices":{"arm_A":{
            "state":"online", "observed_at":time.time(), "last_seen":old}}})
        self.assertEqual(self.instances()["right"]["state"], "awaiting")
        self.assertIsNone(self.instances()["left"]["sampled_at"])
        payload = {"source":"external:imu", "sampled_at":time.time(), "ttl_s":5, "frame":"workcell",
                   "measurements":{"position_m":{"unit":"m", "value":[0.1,0.2,0.3]}}}
        self.assertEqual(self.request("/api/hardware/observations/imu", payload)[0],200)
        self.assertEqual(self.instances()["imu"]["state"],"fresh")
        with patch("hardware_instances.time.time", return_value=payload["sampled_at"]+6):
            expired = self.instances()["imu"]
            self.assertEqual((expired["state"],expired["last_seen"]), ("stale",payload["sampled_at"]))
        self.save_monitoring(arm_A=False, **{"instance:imu":False})
        self.assertEqual(self.request("/api/hardware/observations/imu", payload)[0],409)
        self.assertEqual(self.request("/api/hardware/observations/imu")[1]["state"],"excluded")
        self.research.accounts = Accounts(self.root)
        after = self.instances()
        self.assertEqual(after["imu"]["sample"],payload)
        self.assertEqual(after["imu"]["state"],"excluded")
        self.save_monitoring(**{"instance:imu":True})
        self.assertEqual(self.request("/api/hardware/observations/imu", payload)[0],409)
        self.assertEqual(self.instances()["imu"]["state"],"awaiting")
        self.assertEqual(self.request("/api/hardware/observations/imu", {**payload,"sampled_at":time.time()})[0],200)
        self.assertEqual(self.instances()["imu"]["state"],"fresh")
        self.assertEqual(self.request("/api/hardware/instances",token=None)[0],401)

    def test_usb_acquisition_discards_changed_selection_and_retains_last_seen(self):
        self.manage(action="save_model", revision=None, id="imu", name="USB sensor", category="Sensor", manufacturer="Lab")
        source = "usb:" + "3"*64
        self.register("usb-sensor", source, "imu")
        self.save_monitoring(**{"instance:usb-sensor":True})
        def unplug(_, route):
            self.assertEqual(route, USB)
            packet = {"observed_at":time.time(), "usb":[{"source":source}]}
            self.save_monitoring(**{"instance:usb-sensor":False})
            self.save_monitoring(**{"instance:usb-sensor":True})
            return packet
        collect(self.research,unplug)
        self.assertEqual(self.instances()["usb-sensor"]["state"],"awaiting")
        stamp = time.time()
        with patch("usb_discovery.discover", return_value={"observed_at":stamp,"usb":[{"source":source}]}):
            collect(self.research)
        self.assertEqual(self.instances()["usb-sensor"]["state"], "fresh")
        collect(self.research,lambda *_: {"observed_at":time.time(),"usb":[]})
        row = self.instances()["usb-sensor"]
        self.assertEqual((row["state"],row["last_seen"]), ("absent",stamp))
        self.save_monitoring(workcell=False)
        with patch("usb_discovery.discover") as discovery:
            collect(self.research)
            discovery.assert_not_called()
        self.assertEqual(self.instances()["usb-sensor"]["state"],"excluded")

    def test_existing_policy_migrates_and_inventory_edits_invalidate_client_revisions(self):
        self.save_monitoring(arm_A=False, arm_B=False)
        authority = self.research.accounts
        # Simulate existing registrations from before instance-policy rows existed.
        with authority.transaction() as db:
            db.execute("INSERT INTO hardware_models VALUES('probe','Probe','Lab','Sensor','oldmodel')")
            db.execute("INSERT INTO hardware_devices VALUES('meter','Meter','probe','Sensor','USB','','external:scale','oldmeter')")
            db.execute("INSERT INTO hardware_devices VALUES('left','Left','probe','Left arm','USB','','arm_B','oldarm')")
        self.research.accounts = Accounts(self.root)
        old = self.request("/api/workcell/admission")[1]
        self.assertTrue(old["devices"]["instance:meter"])
        self.assertFalse(old["devices"]["arm_B"])
        renamed = self.manage(action="save_model", revision="oldmodel", id="probe", name="Probe II",
                              category="Sensor", manufacturer="Lab")
        self.assertEqual(renamed["models"][0]["name"],"Probe II")
        self.assertGreater(self.request("/api/workcell/admission")[1]["revision"],old["revision"])
        status, _, _ = self.call(self.research, "/api/workcell/admission","POST",token=self.admin,
                                 headers={"X-Workcell-Action":"device-admission"},
                                 data={"revision":old["revision"],"devices":old["devices"]})
        self.assertEqual(status,409)
        self.manage(action="remove_device",revision="oldarm",id="left",confirmation="left")
        self.assertNotIn("left",self.instances())
        self.assertFalse(self.request("/api/workcell/admission")[1]["devices"]["arm_B"])

    def test_releasing_a_shared_stream_never_enables_it(self):
        self.manage(action="save_model", revision=None, id="d405", name="D405", category="Camera", manufacturer="Intel")
        flags = lambda: self.request("/api/workcell/admission")[1]["devices"]
        revision = lambda inventory, unit: next(d["revision"] for d in inventory["devices"] if d["id"] == unit)
        for included, current in ((True, False), (False, True), (True, True), (False, False)):
            self.save_monitoring(camera=included)
            inventory = self.register("wrist", "camera", "d405")
            # The unit shares the camera's switch. Registering it changes nothing about monitoring.
            self.assertEqual(flags()["camera"], included)
            self.save_monitoring(camera=current)
            self.manage(action="remove_device", id="wrist", revision=revision(inventory, "wrist"), confirmation="wrist")
            self.assertEqual(flags()["camera"], included and current)
        # Rebinding releases the first stream and holds the new one off until an administrator includes it.
        self.save_monitoring(camera=True, arm_A=True)
        inventory = self.register("probe", "camera", "d405")
        self.save_monitoring(camera=False)
        inventory = self.manage(action="save_device", id="probe", name="probe", interface="USB", role="instrument",
                                identifier="test-probe", model_id="d405", observation="arm_A", revision=revision(inventory, "probe"))
        self.assertEqual((flags()["camera"], flags()["arm_A"]), (False, False))
        self.manage(action="remove_device", id="probe", revision=revision(inventory, "probe"), confirmation="probe")
        self.assertEqual((flags()["camera"], flags()["arm_A"]), (False, False))

    def test_legacy_registered_unit_before_first_admission_write(self):
        with self.research.accounts.transaction() as db:
            db.execute("INSERT INTO hardware_models VALUES('legacy','Legacy arm','Lab','Robot arm','m0')")
            db.execute("INSERT INTO hardware_devices VALUES('arm','Legacy arm','legacy','Arm','USB','','arm_A','d0')")
        self.research.accounts = Accounts(self.root)
        self.assertEqual(self.request("/api/workcell/admission")[1]["revision"], 0)
        now = time.time()
        collect(self.research, lambda *_: {"devices":{"arm_A":{"state":"online","observed_at":now,"last_seen":now}}})
        self.assertEqual(self.instances()["arm"]["state"], "fresh")
        self.manage(action="remove_device", id="arm", revision="d0", confirmation="arm")
        after = self.request("/api/workcell/admission")[1]
        self.assertEqual(after["revision"], 1)
        self.assertFalse(after["devices"]["arm_A"])

    def test_view_roles_and_invalid_placement(self):
        self.manage(action="save_model", revision=None, id="sensor", name="Sensor", category="Sensor", manufacturer="Lab")
        data = dict(action="save_device",revision=None,id="probe",model_id="sensor",role="Probe",
                    name="Probe",interface="USB",identifier="test-serial",observation="external:probe")
        for placement in ({"frame":"fake","position_m":[0,0,0],"quaternion_xyzw":[0,0,0,1]},
                          {"frame":"workcell","position_m":[0,0,0],"quaternion_xyzw":[0,0,0,0]}):
            self.assertEqual(self.request("/api/admin/hardware",{**data,"placement":placement})[0],400)
        self.assertEqual(self.instances(),{})
        self.manage(**data)
        auth = self.research.accounts
        auth.manage("admin",{"action":"create_account","user":"viewer","password":"a long test password"})
        for workspace in ("workcell", "other"):
            auth.manage("admin",{"action":"create_workspace","id":workspace,"name":workspace})
            auth.manage("admin",{"action":"grant_workspace","id":workspace,"subject_type":"user","subject":"viewer","role":"viewer"})
        viewer = auth.sign_in("viewer","a long test password")["token"]
        auth.select_workspace(viewer,"workcell")
        code, view = self.request("/api/hardware/instances", token=viewer)
        self.assertEqual(code,200)
        self.assertNotIn("test-serial",json.dumps(view))
        auth.select_workspace(viewer,"other")
        self.assertEqual(self.request("/api/hardware/instances",token=viewer)[0],403)
