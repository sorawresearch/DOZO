"""Exercise registration, reproducible vector inference, Hub lineage and workspace boundaries."""

import copy
import hashlib
from io import BytesIO
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import numpy as np
import test_workcell_entry as fixture

from dozo.hub.imports import Imports
from dozo.hub.worker import Worker
from dozo.integrations import adapters
from dozo.core.paths import CONFIG_DIR
from adapter_api import BASE

SAMPLE = json.loads((CONFIG_DIR / "integrations/cartesian-gain.json").read_bytes())
RESOURCE = "/cartesian-gain/1.0.0"


class RegistryTests(unittest.TestCase):
    setUp = fixture.WorkcellEntryTest.setUp
    call = fixture.WorkcellEntryTest.call

    def api(self, suffix="", method="GET", body=None, *, token=None, workspace="legacy", **headers):
        status, _, raw = self.call(
            self.research,
            BASE + suffix,
            method,
            token=self.admin if token is None else token,
            headers={"X-Workcell-Action": "adapter", "X-Dozo-Workspace": workspace, **headers},
            data=body,
        )
        return status, json.loads(raw)

    def test_wheel_upload_requires_editor_and_commits_manifest_batch_atomically(self):
        from contextlib import contextmanager
        from dozo.integrations import wheel_worker
        import base64
        files=[dict(name="demo-1-py3-none-any.whl",data=base64.b64encode(b"fixture").decode())]
        upload={"files":files,"register_manifests":True}
        self.assertEqual(self.api("/wheels","POST",upload,token="")[0],401)
        self.assertEqual(self.api("/wheels","POST",upload,**{"X-Workcell-Action":"wrong"})[0],403)
        self.assertEqual(self.api("/wheels")[1]["installations"],[])
        manifests=[{**SAMPLE,"adapter":"example_v1"}]
        @contextmanager
        def worker(*args):
            yield None,dict(distribution="demo",version="1.0",runtimes=["example_v1"],manifests=manifests)
        with patch.object(wheel_worker,"image_id",return_value="sha256:"+"a"*64), \
             patch.object(wheel_worker,"worker",worker),patch.object(wheel_worker,"select"):
            self.assertEqual(self.api("", "POST", SAMPLE)[0],201)
            self.assertEqual(self.api("/wheels","POST",upload)[0],409)
            self.assertEqual(self.api("/wheels")[1]["installations"],[])
            manifests[0]["id"]="workspace-example"
            status,result=self.api("/wheels","POST",upload)
            self.assertEqual(status,201,result)
            key=result["installation"]["digest"]
            self.assertEqual(self.api("/wheels","POST",upload)[0],200)
            self.assertEqual(self.api("/wheels/"+key+"/delete","POST",{"digest":key})[0],409)
            self.assertEqual(self.api("", "POST", {"manifest":manifests[0],"wheel_digest":"0"*64})[0],404)

    def test_scene_holds_wheel_after_adapter_deletion_until_worker_exit(self):
        from contextlib import nullcontext
        import os
        import subprocess
        import sys
        from dozo.core.research_config import ConfigChanged
        from dozo.integrations import wheel_worker, wheels, catalog
        from dozo.scenes import SceneStore, runtime
        from dozo.scenes.adapter_binding import JOINT_SPEC, OUTPUTS

        files = [dict(name="demo-1-py3-none-any.whl", data="eA==")]
        manifests = [
            {**SAMPLE, "id": role, "adapter": "example_v1", "inputs": {"joints": JOINT_SPEC}, "outputs": outputs}
            for role, outputs in OUTPUTS.items()
        ]
        metadata = dict(distribution="demo", version="1.0", runtimes=["example_v1"], manifests=manifests)
        with (patch.object(wheel_worker, "image_id", return_value="sha256:" + "a" * 64),
              patch.object(wheel_worker, "worker", return_value=nullcontext((None, metadata))),
              patch.object(wheel_worker, "select")):
            status, upload = self.api("/wheels", "POST", {"files": files, "register_manifests": True})
        self.assertEqual(status, 201, upload)
        key = upload["installation"]["digest"]
        delete = "/wheels/" + key + "/delete"
        robot = dict(id="arm", asset_id="roarm-m3", position_m=[0, 0, 0], rotation_deg=[0, 0, 0], scale=[1, 1, 1])
        scene = SceneStore(self.root).save(dict(name="Wheel test", objects=[robot]))
        pair = {entry["id"]: {k: entry[k] for k in ("id", "version", "digest")} for entry in upload["entries"]}
        body = dict(scene_id=scene["id"], mode="adapter", engine="mujoco", robot_id="arm",
                    adapter_pair=dict(steps=2, pass_at=0.5, **pair))
        plan = runtime.plan_run(self.root, body)
        popen = subprocess.Popen
        workers = []

        def launch_guard(*args, **kwargs):
            # Retain the actual descriptors across exec, without needing a native simulator.
            child = popen([sys.executable, "-c", "import sys; sys.stdin.read()"],
                          stdin=subprocess.PIPE, pass_fds=kwargs["pass_fds"])
            workers.append(child)
            return child

        with patch.dict(os.environ, MUJOCO_GL="osmesa"), patch.object(runtime.subprocess, "Popen", launch_guard):
            try:
                job = runtime.launch(self.root, body, None)
                self.assertEqual(job["state"], "starting")
                for entry in upload["entries"]:
                    path = "/" + entry["id"] + "/" + entry["version"]
                    self.assertEqual(self.api(path + "/archive", "POST", {})[0], 200)
                    self.assertEqual(self.api(path + "/delete", "POST", {"digest": entry["digest"]})[0], 200)
                self.assertEqual(self.api(delete, "POST", {"digest": key})[0], 409)
                with catalog.store(self.root, True) as db:
                    self.assertEqual(wheels.get(db, "legacy", key, files=True)[1], files)
                    wheels.save(db, "other", upload["installation"], files)
                    wheels.remove(db, "other", key)
            finally:
                for child in workers:
                    child.stdin.close()
                    child.wait(timeout=3)
            self.assertEqual(self.api(delete, "POST", {"digest": key})[0], 200)
            # If deletion wins after planning, admission must fail before creating a job.
            with patch.object(runtime, "plan_run", return_value=plan), self.assertRaises(ConfigChanged):
                runtime.launch(self.root, body, None)

    def test_scene_choices_require_registered_compatible_active_versions(self):
        from dozo.scenes.adapter_binding import JOINT_SPEC, OUTPUTS
        controller = {**copy.deepcopy(SAMPLE), "inputs": {"joints": JOINT_SPEC}, "outputs": OUTPUTS["controller"]}
        controller["parameters"]["layers"] = [
            {"weights": np.eye(6).tolist(), "bias": [0] * 6, "activation": "identity"}]
        self.assertEqual(self.api("?view=scene")[1], {"adapters": []})
        entry = self.api("", "POST", controller)[1]["entry"]
        choice, = self.api("?view=scene")[1]["adapters"]
        self.assertEqual((choice["digest"], choice["role"], choice["observation"]),
                         (entry["digest"], "controller", "joints"))
        other = {**controller, "id": "other", "inputs": {"joints": {**JOINT_SPEC, "frame": "world"}}}
        self.assertEqual(self.api("", "POST", other)[0], 201)
        self.assertEqual(self.api("?view=scene")[1]["adapters"], [choice])
        self.assertEqual(self.api(RESOURCE + "/archive", "POST", {})[0], 200)
        self.assertEqual(self.api("?view=scene")[1], {"adapters": []})

    def test_lifecycle_and_semantic_integrity(self):
        self.assertEqual(self.api(token="")[0], 401)
        status, inventory = self.api()
        self.assertEqual((status, inventory["entries"], inventory["example"]), (200, [], SAMPLE))
        self.assertTrue(inventory["runtimes"][0]["available"])
        status, saved = self.api("", "POST", SAMPLE)
        self.assertEqual(status, 201, saved)
        digest = saved["entry"]["digest"]
        self.assertEqual(self.api("", "POST", SAMPLE), (200, saved))
        changed = copy.deepcopy(SAMPLE)
        changed["parameters"]["layers"][0]["bias"][0] = 0.02
        self.assertEqual(self.api("", "POST", changed)[0], 409)
        self.assertEqual(self.api(RESOURCE)[1]["manifest"], SAMPLE)
        request = {"inputs": {"state": [0.04, -0.02]}}
        status, prediction = self.api(RESOURCE + "/predict", "POST", request)
        self.assertEqual((status, prediction["digest"]), (200, digest))
        np.testing.assert_allclose(prediction["outputs"]["action"], [0.02, -0.01], rtol=1e-6)
        for values in ([True, 0], ["1", 2], [0], [1e100, 1], [float("nan"), 1]):
            self.assertEqual(self.api(RESOURCE + "/predict", "POST", {"inputs": {"state": values}})[0], 400)
        self.assertEqual(self.api(RESOURCE + "/predict", "POST", {"inputs": {"another": [0, 0]}})[0], 400)
        self.assertEqual(self.api(RESOURCE + "/delete", "POST", {"digest": digest})[0], 409)
        self.assertTrue(self.api(RESOURCE + "/archive", "POST", {})[1]["entry"]["archived"])
        self.assertEqual(self.api(RESOURCE + "/predict", "POST", request)[0], 409)
        self.assertFalse(self.api(RESOURCE + "/restore", "POST", {})[1]["entry"]["archived"])
        self.assertEqual(self.api(RESOURCE + "/archive", "POST", {})[0], 200)
        self.assertEqual(self.api(RESOURCE + "/delete", "POST", {"digest": "wrong"})[0], 409)
        self.assertEqual(
            self.api(RESOURCE + "/delete", "POST", {"digest": digest}), (200, {"deleted": True})
        )
        self.assertEqual(self.api(RESOURCE)[0], 404)

    def test_owned_workspaces_and_revoked_grants(self):
        account = self.research.accounts

        def manage(action, **body):
            return account.manage("admin", {"action": action, **body})

        manage("create_account", user="alex", password="adapter test password")
        for name, role in (("lab1", "editor"), ("lab2", "viewer")):
            manage("create_workspace", id=name, name=name)
            manage("grant_workspace", id=name, subject_type="user", subject="alex", role=role)
        token = account.sign_in("alex", "adapter test password")["token"]
        account.select_workspace(token, "lab1")

        def send(path="", method="GET", body=None, workspace="lab1"):
            return self.api(path, method, body, token=token, workspace=workspace)

        self.assertEqual(send("", "POST", SAMPLE, "lab2")[0], 409)
        self.assertEqual(send("", "POST", SAMPLE)[0], 201)
        self.assertEqual(send(RESOURCE + "/delete", "POST", {})[0], 403)
        self.assertEqual(self.api(RESOURCE)[0], 404)
        with self.assertRaisesRegex(ValueError, "owns integrations"):
            manage("delete_workspace", id="lab1")
        account.select_workspace(token, "lab2")
        self.assertFalse(send(workspace="lab2")[1]["can_edit"])
        self.assertEqual(send(RESOURCE, workspace="lab2")[0], 404)
        self.assertEqual(send("", "POST", SAMPLE, "lab2")[0], 403)
        self.assertEqual(send(RESOURCE + "/predict", "POST", {"inputs": {"state": [0, 0]}}, "lab2")[0], 403)
        account.select_workspace(token, "lab1")
        old_actor = account.principal(token)
        account.sign_out(token)
        with patch("access_gateway.principal", return_value=old_actor):
            self.assertEqual(send("", "POST", {**SAMPLE, "version": "1.0.1"})[0], 403)
            self.assertEqual(send()[0], 403)
        account.select_workspace(self.admin, "lab1")
        self.assertEqual(len(self.api(workspace="lab1")[1]["entries"]), 1)
        self.assertEqual(self.api(RESOURCE + "/archive", "POST", {}, workspace="lab1")[0], 200)
        digest = self.api(RESOURCE, workspace="lab1")[1]["entry"]["digest"]
        self.api(RESOURCE + "/delete", "POST", {"digest": digest}, workspace="lab1")
        manage("delete_workspace", id="lab1")

    def test_verified_import_is_snapshotted(self):
        # Exercise the real import worker and SHA verification using deterministic Hub responses.
        hub = Imports(self.root)
        source = hub.submit(
            "legacy",
            "admin",
            {"kind": "model", "repository": "lab/example", "revision": "main", "files": ["adapter.json"]},
        )
        ref = {"import_id": source["id"], "path": "adapter.json"}
        self.assertEqual(self.api("", "POST", ref)[0], 400)
        raw = json.dumps(SAMPLE, indent=2).encode()
        sha = hashlib.sha256(raw).hexdigest()
        commit = "a" * 40
        provider_metadata = {
            "sha": commit,
            "siblings": [{"rfilename": "adapter.json", "size": len(raw), "lfs": {"sha256": sha}}],
        }

        def response(url, timeout):
            return BytesIO(json.dumps(provider_metadata).encode() if "/api/models/" in url else raw)

        with patch("dozo.hub.provider.open_url", side_effect=response):
            self.assertTrue(Worker(hub, self.research.accounts).run_one())
        ready = hub.detail("legacy", source["id"])["import"]
        self.assertEqual(ready["state"], "ready", ready["error"])
        file = Path(ready["local_path"]) / "adapter.json"
        file.chmod(0o600)
        file.write_bytes(raw.replace(b"Cartesian", b"Xartesian", 1))
        self.assertEqual(self.api("", "POST", ref)[0], 400)
        self.assertEqual(hub.detail("legacy", source["id"])["import"]["state"], "failed")
        repair = hub.submit("legacy", "admin", {
            "kind": "model", "repository": "lab/example", "revision": commit, "files": ["adapter.json"],
        })
        with patch("dozo.hub.provider.open_url", side_effect=response):
            self.assertTrue(Worker(hub, self.research.accounts).run_one())
        self.assertEqual(hub.detail("legacy", repair["id"])["import"]["state"], "ready")
        self.assertEqual(hub.detail("legacy", source["id"])["import"]["state"], "ready")
        self.research.accounts.manage(
            "admin", {"action": "create_workspace", "id": "other", "name": "Other"}
        )
        self.research.accounts.select_workspace(self.admin, "other")
        self.assertEqual(self.api("", "POST", ref, workspace="other")[0], 404)
        self.research.accounts.select_workspace(self.admin, "legacy")
        status, record = self.api("", "POST", ref)
        self.assertEqual(status, 201, record)
        self.assertEqual(
            record["entry"]["source_import"],
            {**ref, "commit": commit, "sha256": sha, "repository": "lab/example", "kind": "model"},
        )
        hub.delete("legacy", source["id"])
        status, response = self.api(RESOURCE + "/predict", "POST", {"inputs": {"state": [2, -2]}})
        self.assertEqual((status, response["outputs"]), (200, {"action": [1, -1]}))

    def test_rejects_invalid_contracts_and_runtime_inputs(self):
        for path, value in [
            (("adapter",), "some_module:load"),
            (("inputs", "state", "units"), ["m"]),
            (("outputs", "action", "features"), ["x", "x"]),
            (("inputs", "state", "shape"), [2, 1]),
            (("parameters", "layers", 0, "weights"), [[1], [2]]),
            (("parameters", "layers", 0, "activation"), "shell"),
            (("version",), "main"),
        ]:
            with self.subTest(path=path):
                doc = copy.deepcopy(SAMPLE)
                node = doc
                for key in path[:-1]:
                    node = node[key]
                node[path[-1]] = value
                self.assertEqual(self.api("", "POST", doc)[0], 400)
        self.assertEqual(self.api("", "POST", SAMPLE, **{"X-Workcell-Action": "wrong"})[0], 403)
        self.assertEqual(self.api("", "POST", SAMPLE, Origin="https://other.invalid")[0], 403)
        self.assertEqual(self.api()[1]["entries"], [])


class ReviewedRuntimeTests(unittest.TestCase):
    def test_version_pinned_package_and_output_contract(self):
        # Read the same module and published entry point as the example distribution.
        import importlib.metadata as metadata
        import sys
        from unittest.mock import patch

        source = Path(__file__).resolve().parents[2] / "examples/adapters/band-controller"
        pin = {"id": "band_controller", "distribution": "dozo-band-controller", "version": "1.0.0"}
        with tempfile.TemporaryDirectory() as folder, patch.object(sys, "path", [folder, *sys.path]):
            path = Path(folder)
            dist = path / "dozo_band_controller-1.0.0.dist-info"
            dist.mkdir()
            (path / "dozo_band_controller.py").write_bytes(
                (source / "dozo_band_controller.py").read_bytes()
            )
            (dist / "METADATA").write_text(
                "Metadata-Version: 2.1\nName: dozo-band-controller\nVersion: 1.0.0\n"
            )
            (dist / "entry_points.txt").write_text(
                "[dozo.inference.v1]\nband_controller = dozo_band_controller:BandController\n"
            )
            self.addCleanup(sys.modules.pop, "dozo_band_controller", None)
            self.assertEqual(metadata.version(pin["distribution"]), pin["version"])
            self.assertIsNone(
                adapters.load_runtimes([{**pin, "version": "2.0.0"}])[pin["id"]].implementation
            )
            cfg, _ = adapters.profile()
            runtimes = adapters.load_runtimes([pin])
            manifest = json.loads((source / "manifest.json").read_text())
            with patch.object(adapters, "profile", return_value=(cfg, runtimes)):
                impl = adapters.validated(manifest)
                self.assertEqual(impl.release, "dozo-band-controller==1.0.0")
                outputs = adapters.predict(manifest, impl.release, {"state": [0.004, -0.3]})
                np.testing.assert_allclose(outputs["action"], [0, -0.01], rtol=1e-6)
                with self.assertRaises(adapters.RuntimeUnavailable):
                    adapters.predict(manifest, "dozo-band-controller==2.0.0", {"state": [0, 0]})
                with patch.object(
                    impl.implementation, "predict", return_value=np.array([1, 2], dtype=np.float64)
                ):
                    with self.assertRaisesRegex(ValueError, "output violates"):
                        adapters.predict(manifest, impl.release, {"state": [0, 0]})
