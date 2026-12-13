"""Exercise external sensors through an authenticated 3090 gateway with a temporary inventory."""

import json
from pathlib import Path
import sys
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_workcell_entry as fixtures
from accounts import Accounts
from hardware_observations import BASE


class ExternalSensorTests(unittest.TestCase):
    call = fixtures.WorkcellEntryTest.call
    route = BASE + "/bench"
    save_monitoring = fixtures.WorkcellEntryTest.save_monitoring

    def setUp(self):
        fixtures.WorkcellEntryTest.setUp(self)
        self.model = dict(action="save_model", id="load-cell", name="Load cell", manufacturer="Lab",
                          category="Sensor", revision=None)
        self.device = dict(action="save_device", id="bench", name="Bench", model_id="load-cell", role="Scale",
                           interface="Ethernet", identifier="", observation="external:scale", revision=None)
        self.manage(self.model)
        self.manage(self.device)
        self.save_monitoring(**{"instance:bench":True})
        self.payload = dict(source="external:scale", sampled_at=time.time(), frame="bench", ttl_s=5,
                            measurements={"force":{"value":[0,0,4.12], "unit":"N"}, "mass":{"value":0.42, "unit":"kg"}})

    def manage(self, body):
        code, _, data = self.call(self.research, "/api/admin/hardware", "POST", token=self.admin, data=body)
        self.assertEqual(code, 200, data)
        return json.loads(data)

    def publish(self, sample, **kwargs):
        status, _, body = self.call(self.research, self.route, "POST", token=kwargs.pop("token",self.admin),
                                    data=sample, **kwargs)
        return status, json.loads(body)

    def test_durable_monotonic_and_scoped_to_current_binding(self):
        self.assertEqual(self.publish(self.payload)[1]["state"], "fresh")
        self.research.accounts = Accounts(self.root)
        saved = self.publish(self.payload)[1]
        self.assertEqual(saved["publisher"], "admin")
        self.assertEqual(saved["sample"], self.payload)
        self.assertEqual(self.publish(dict(self.payload, sampled_at=self.payload["sampled_at"]-.1))[0], 409)
        self.assertEqual(self.publish(dict(self.payload, frame="arm", sampled_at=time.time()))[0], 409)
        self.assertEqual(self.publish(dict(self.payload, source="external:other"))[0], 409)
        with patch("hardware_observations.time.time", return_value=time.time()+6):
            listing = json.loads(self.call(self.research, BASE, token=self.admin)[2])
        self.assertEqual(listing["observations"][0]["state"], "stale")
        self.assertEqual(listing["observations"][0]["received_at"], saved["received_at"])
        catalog = json.loads(self.call(self.research, "/api/admin/hardware", token=self.admin)[2])
        rebound = self.manage({**self.device, "observation":"arm_A", "revision":catalog["devices"][0]["revision"]})
        self.assertEqual(self.publish(self.payload)[0], 404)
        self.manage({**self.device, "revision":rebound["devices"][0]["revision"]})
        state = json.loads(self.call(self.research, self.route, token=self.admin)[2])
        self.assertEqual((state["state"],state["sample"]), ("excluded",None))
        self.save_monitoring(**{"instance:bench":True})
        state = json.loads(self.call(self.research, self.route, token=self.admin)[2])
        self.assertEqual((state["state"],state["sample"]), ("awaiting",None))

    def test_binding_capacity_and_sample_schema_are_enforced(self):
        with patch("hardware_registry.observation_limits", return_value={"max_sources":1}):
            body = {**self.device, "id":"another", "observation":"external:other"}
            self.assertEqual(self.call(self.research, "/api/admin/hardware", "POST", token=self.admin, data=body)[0],409)
        self.assertEqual(self.publish(self.payload)[0],200)
        for unit, value in (("lbf",[0,0,4.12]), ("N",4.12), ("N",[4.12])):
            changed = {**self.payload, "sampled_at":time.time(),
                       "measurements":{**self.payload["measurements"], "force":{"unit":unit,"value":value}}}
            self.assertEqual(self.publish(changed)[0],409)
        actor = self.research.accounts.principal(self.admin)
        self.research.accounts.sign_out(self.admin)
        with patch("access_gateway.principal", return_value=actor):
            self.assertEqual(self.publish(self.payload)[0],403)

    def test_validation_scope_and_concurrent_updates(self):
        for body in (dict(self.payload,run="go"), dict(self.payload,ttl_s=0), dict(self.payload,ttl_s=301),
                     dict(self.payload,sampled_at=time.time()+10), dict(self.payload,sampled_at=time.time()-30),
                     dict(self.payload,measurements={}), dict(self.payload,frame=""), dict(self.payload,source="arm_B")):
            self.assertEqual(self.publish(body)[0], 400, body)
        for value in (False, [1,float("nan")], [[1]], [], [1]*65):
            self.assertEqual(self.publish(dict(self.payload,measurements={"force":{"value":value,"unit":"N"}}))[0],400)
        auth = self.research.accounts
        auth.manage("admin", {"action":"create_account","user":"scientist","password":"working lab sample"})
        auth.manage("admin", {"action":"create_workspace","id":"workcell","name":"Bench"})
        auth.manage("admin", {"action":"create_workspace","id":"other","name":"Other"})
        for workspace in ("workcell","other"):
            auth.manage("admin", {"action":"grant_workspace","id":workspace,"subject_type":"user","subject":"scientist","role":"viewer"})
        token = auth.sign_in("scientist","working lab sample")["token"]
        auth.select_workspace(token, "other")
        self.assertEqual(self.call(self.research, BASE, token=token)[0],403)
        auth.select_workspace(token, "workcell")
        self.assertEqual(self.call(self.research, BASE, token=token)[0],200)
        self.assertEqual(self.publish(self.payload,token=token)[0],403)
        auth.manage("admin", {"action":"grant_workspace","id":"workcell","subject_type":"user","subject":"scientist","role":"editor"})
        self.assertEqual(self.publish(self.payload,token=token,headers={"Origin":"https://unrelated.example"})[0],403)
        self.assertEqual(self.publish(self.payload,token=token,headers={"X-Dozo-Workspace":"other"})[0],409)
        self.assertEqual(self.publish(self.payload,token=token)[0],200)
        # Concurrent samples must be newer than the payload accepted above and never in the future (both are 409/400),
        # so they start just after it once enough time has passed, however fast the steps above ran.
        start = self.payload["sampled_at"]
        time.sleep(max(0, start + .06 - time.time()))
        samples = [{**self.payload,"sampled_at":start+.01+i*.005} for i in range(10)]
        with ThreadPoolExecutor(max_workers=3) as pool:
            statuses = list(pool.map(lambda item: self.publish(item,token=token)[0], samples))
        self.assertEqual(statuses[-1],200)
        self.assertLessEqual(set(statuses),{200,409})
        with auth.transaction(write=False) as db:
            count, latest = db.execute("SELECT count(*),max(sampled) FROM hardware_observations").fetchone()
        self.assertEqual((count, latest), (1,samples[-1]["sampled_at"]))
        self.assertEqual(self.call(self.workcell, self.route, token=self.admin)[0],404)
        self.assertEqual(self.call(self.research, BASE)[0],401)
