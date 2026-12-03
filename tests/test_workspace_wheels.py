import base64
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from dozo.data.integrity import digest_json, IntegrityError
from dozo.integrations import catalog, wheels


class WorkspaceWheels(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.files = [
            dict(
                name="demo-1-py3-none-any.whl", data=base64.b64encode(b"bytes").decode()
            )
        ]
        pins = wheels.payload(self.files)
        self.info = dict(
            image="sha256:" + "a" * 64,
            files=pins,
            digest=digest_json(["sha256:" + "a" * 64, pins]),
        )

    def test_immutable_retry_scope_and_removal(self):
        key = self.info["digest"]
        with catalog.store(self.root, True) as db:
            self.assertTrue(wheels.save(db, "a", self.info, self.files))
            self.assertFalse(wheels.save(db, "a", self.info, self.files))
            with self.assertRaises(KeyError):
                wheels.get(db, "b", key)
        self.assertTrue(catalog.has_entries(self.root, "a"))
        with catalog.store(self.root, True) as db:
            self.assertEqual(
                wheels.get(db, "a", key, files=True), (self.info, self.files)
            )
            db.execute(
                """UPDATE wheel_sets SET files=replace(files,'Ynl0ZXM=','eHl6')"""
            )
            with self.assertRaises(IntegrityError):
                wheels.get(db, "a", key, files=True)
            wheels.remove(db, "a", key)
        self.assertFalse(catalog.has_entries(self.root, "a"))

    def test_boot_reply_admits_sixteen_maximal_manifests(self):
        from dozo.integrations import adapters, wheel_worker
        guest = """
import json, sys
size = json.loads(sys.stdin.readline())["limits"]["max_manifest_bytes"]
manifests = [{"pad": "x" * (size - 10)}] * 16  # Each compact manifest is exactly the limit.
print(json.dumps(dict(distribution="demo", version="1", runtimes=["demo"], manifests=manifests), separators=(",", ":")), flush=True)
sys.stdin.read()
"""
        popen = subprocess.Popen
        with patch.object(adapters, "profile", return_value=({"max_manifest_bytes": 1000}, {})), \
             patch.object(wheel_worker.subprocess, "Popen",
                          side_effect=lambda cmd, **kwargs: popen([sys.executable, "-c", guest], **kwargs)):
            with wheel_worker.worker(self.root, "sha256:" + "a" * 64, self.files) as (_, info):
                self.assertEqual(len(info["manifests"]), 16)

    def test_bounded_input(self):
        for bad in (
            [],
            self.files * 2,
            [dict(name="../demo.whl", data="eA==")],
            [dict(name="x.whl", data="bad")],
        ):
            with self.assertRaises(ValueError):
                wheels.payload(bad)

    def test_lower_upload_quota_preserves_installed_release(self):
        with catalog.store(self.root, True) as db:
            wheels.save(db, "a", self.info, self.files)
        with patch.object(wheels, "settings", return_value={"max_bundle_bytes": 1}):
            with self.assertRaisesRegex(ValueError, "size limit"):
                wheels.payload(self.files)
            with catalog.store(self.root) as db:
                self.assertEqual(
                    wheels.get(db, "a", self.info["digest"], files=True),
                    (self.info, self.files),
                )
