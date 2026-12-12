"""Reconcile durable ownership reservations after the creating process exits."""
import fcntl
from pathlib import Path
import os
import subprocess
import sys
import tempfile
import unittest

from web.resource_catalog import ResourceCatalog


class PublicationRecoveryTest(unittest.TestCase):
    def test_writer_holds_reservation_until_its_grant_is_visible(self):
        from unittest.mock import patch
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        catalog = ResourceCatalog(root)
        key = "web-mujoco-" + "c" * 12
        def verify(*_):
            with catalog._publication_lock("run", key) as reader, self.assertRaises(BlockingIOError):
                fcntl.flock(reader, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return True
        with patch("web.resource_catalog.native_published", side_effect=verify):
            with catalog.publishing("run", key, "lab", "ana"):
                self.assertTrue(catalog.entry("run", key)["archived"])
        self.assertFalse(catalog.entry("run", key)["archived"])

    def test_retirement_recovers_scene_and_web_run_without_an_access_request(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        code = """
import os, sys
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import patch
from resource_catalog import ResourceCatalog
from dozo.core.records import write_json
from dozo.scenes import SceneStore
from dozo.scenes.store import publish
root = Path(sys.argv[1])
catalog = ResourceCatalog(root)
library = SceneStore(root).library
logs = root / "logs"
logs.mkdir()

def interrupt(path, value, **options):
    if path == library.path and state == "missing":
        os._exit(0)
    publish(path, value, **options)

with ExitStack() as stack, patch("dozo.scenes.library.publish", interrupt):
    for state in ("saved", "missing"):
        def reserve(key):
            stack.enter_context(catalog.publishing("scene", key, state + "-scene", "alice"))
        key = "web-mujoco-" + ("a" if state == "missing" else "b") * 12
        stack.enter_context(catalog.publishing("run", key, state + "-run", "alice"))
        write_json(logs / (key + ".launch.json"), {"id": key})
        if state == "saved":
            write_json(logs / (key + ".json"), {"id": key, "state": "starting"})
        library.save(dict(name=state, objects=[]), workspace=state + "-scene", on_create=reserve)
    raise AssertionError("Expected interruption before the second scene index commit")
"""
        repo = Path(__file__).resolve().parents[2]
        env = {**os.environ, "PYTHONPATH": os.pathsep.join([str(repo), str(repo / "web")])}
        subprocess.run([sys.executable, "-c", code, str(root)], check=True, env=env)
        catalog = ResourceCatalog(root)
        for kind in ("scene", "run"):
            for state in ("missing", "saved"):
                workspace = state + "-" + kind
                self.assertEqual(catalog.has_resources(workspace), state == "saved")
                [grant] = catalog.entries(workspace, kind).values()
                self.assertEqual(bool(grant["archived"]), state == "missing")
        self.assertEqual(len(catalog.audit()), 2)
        from scripts.check_publications import inspect
        audit = inspect(root)
        self.assertEqual(audit["checked"], 4)
        self.assertEqual({(row["kind"], row["status"]) for row in audit["unresolved"]},
                         {("run", "failed"), ("scene", "failed")})

    def test_loss_on_each_side_of_native_commit(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        code = """
import os, sys
from pathlib import Path
from resource_catalog import ResourceCatalog
from dozo.core.records import write_json
root, identity, write = Path(sys.argv[1]), sys.argv[2], sys.argv[3]
catalog = ResourceCatalog(root)
with catalog.publishing("scene-run", identity, "lab", "alice"):
    assert catalog.entry("scene-run", identity)["publication"] == "preparing"
    if write == "yes":
        folder = root / "var/dozo/scenes/runs" / identity
        folder.mkdir(parents=True)
        write_json(folder / "job.json", {"id": identity})
    os._exit(0)
"""
        repo = Path(__file__).resolve().parents[2]
        env = {**os.environ, "PYTHONPATH": os.pathsep.join([str(repo), str(repo / "web")])}
        catalog = ResourceCatalog(root)
        for write in ("no", "yes"):
            identity = "scene-run-" + ("a" if write == "no" else "b") * 32
            subprocess.run([sys.executable, "-c", code, str(root), identity, write], check=True, env=env)
            self.assertEqual(catalog.has_resources("lab"), write == "yes")
            row = catalog.entry("scene-run", identity)
            self.assertEqual((row["workspace"], row["owner"]), ("lab", "alice"))
            self.assertEqual(bool(row["archived"]), write == "no")
            self.assertEqual(catalog.has_resources("lab"), write == "yes")
            self.assertEqual(catalog.entries("other"), {})
        from scripts.check_publications import inspect
        catalog.record("dataset", "ds-" + "c" * 32, "archive", "bob")
        audit = inspect(root)
        self.assertEqual(audit["checked"], 3)
        self.assertEqual({row["status"] for row in audit["unresolved"]}, {"failed", "missing_native_record"})
        self.assertEqual(sum(e["action"] == "publication_failed" for e in catalog.audit()), 1)
