"""Admission and replay evidence for user-composed native adapter tasks."""
import copy
import json
from pathlib import Path
import tempfile
import unittest

from dozo.core.paths import CONFIG_DIR
from dozo.core.research_config import ConfigChanged
from dozo.data.integrity import IntegrityError
from dozo.integrations import adapters, catalog
from dozo.scenes import SceneStore, adapter_binding as binding, runtime, templates


class AdapterPairTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        obj = dict(id="arm", asset_id="roarm-m3", position_m=[0, 0, 0], rotation_deg=[0, 0, 0], scale=[1, 1, 1])
        scene = SceneStore(self.root).save(dict(name="Test bench", objects=[obj]))
        self.pair = dict(steps=2, pass_at=0.5)
        for role, output in binding.OUTPUTS.items():
            size = next(iter(output.values()))["shape"][0]
            m = dict(schema_version=1, id=role, version="1.0.0", name=role, kind="algorithm", adapter="dense_numpy_v1",
                     inputs={"joints": binding.JOINT_SPEC}, outputs=output, parameters={"layers": [
                         dict(weights=[[0.0]*6 for _ in range(size)], bias=[0]*size, activation="identity")]})
            with catalog.store(self.root, True) as db:
                entry, _ = catalog.register(db, dict(workspace="a", user="editor"), m, adapters.validated(m).release, None)
            self.pair[role] = {k: entry[k] for k in ("id", "version", "digest")}
        self.body = dict(scene_id=scene["id"], mode="adapter", engine="mujoco", robot_id="arm", adapter_pair=self.pair)

    def test_workspace_pins_and_runtime_contract(self):
        plan = runtime.plan_run(self.root, self.body, workspace="a")
        self.assertEqual(templates.compose(self.root, self.body, None, workspace="a")["adapter_pair"], plan["adapter_pair"])
        with self.assertRaises(FileNotFoundError):
            runtime.plan_run(self.root, self.body, workspace="b")
        for change in ({"engine":"isaac"}, {"mode":"preview"}, {"task_id":"custom"}, {"robot_id":None}):
            with self.assertRaises(ValueError):
                runtime.plan_run(self.root, {**self.body, **change}, workspace="a")
        for update in (dict(steps=True), dict(steps=257), dict(pass_at=float("nan")), dict(object_id="unused"),
                       dict(controller=self.pair["scorer"])):
            with self.assertRaises(ValueError):
                runtime.plan_run(self.root, {**self.body, "adapter_pair": {**self.pair, **update}}, workspace="a")
        wrong = copy.deepcopy(self.pair)
        wrong["scorer"]["digest"] = "0"*64
        with self.assertRaises(ConfigChanged):
            runtime.plan_run(self.root, {**self.body, "adapter_pair": wrong}, workspace="a")
        pin = copy.deepcopy(plan["adapter_pair"]["scorer"])
        pin["manifest"]["parameters"]["layers"][0]["bias"][0] = 1
        with self.assertRaises(IntegrityError):
            binding.prepare_pin(pin)

    def test_tcp_and_box_observations_use_world_positions(self):
        m = json.loads((CONFIG_DIR/"integrations/tcp-height-score.json").read_bytes())
        sample = adapters.prepare(m, adapters.validated(m).release)
        state = dict(tcp_world_m=[1,2,.25], body_centers_m={"parcel":[3,4,.5]})
        self.assertEqual(sample({"tcp": binding.observation({"manifest":m}, state, "arm", None)}), {"score":[.25]})
        m["inputs"] = {"object": binding.POSITION_SPEC}
        with catalog.store(self.root, True) as db:
            row, _ = catalog.register(db, dict(workspace="a", user="editor"), m, adapters.validated(m).release, None)
        pair = {**self.pair, "scorer":{k:row[k] for k in ("id","version","digest")}}
        scene = dict(objects=[dict(id="parcel", asset_id="cube")], assets={"cube":{"kind":"box"}})
        for bad in (None, "missing"):
            with self.assertRaises(ValueError):
                binding.pin(self.root, "a", {**pair,"object_id":bad}, scene)
        pinned = binding.pin(self.root, "a", {**pair,"object_id":"parcel"}, scene)["scorer"]
        values = binding.observation(pinned, state, "arm", "parcel")
        self.assertEqual(binding.prepare_pin(pinned)({"object":values}), {"score":[.5]})

    def test_trace_threshold_and_native_limits(self):
        plan = runtime.plan_run(self.root, self.body, workspace="a")
        state = dict(joints_rad={"arm":[0]*6})
        row = dict(frame=0, state=state, observation=[0]*6, requested_joints_rad=[3]*6, target_joints_rad=[1]*6)
        report = dict(object_state_initial=state, object_state_final=state, frames=2, terminal_observation=[0]*6,
                      joint_bounds_rad=[[-1,1]]*6, result=dict(score=.5, pass_at=.5, passed=True))
        trace = self.root / "trace.jsonl"
        trace.write_text(json.dumps(row)+"\n"+json.dumps({**row, "frame":1})+"\n")
        binding.verify(self.root, plan, report)
        for update in (dict(terminal_observation=[1]*6), dict(frames=1),
                       dict(result=dict(score=.49, pass_at=.5, passed=True))):
            with self.assertRaises(IntegrityError):
                binding.verify(self.root, plan, {**report, **update})
