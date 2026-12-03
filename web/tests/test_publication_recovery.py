"""Reconcile durable ownership reservations after the creating process exits."""
from pathlib import Path
import os
import subprocess
import sys
import tempfile
import unittest

from web.resource_catalog import ResourceCatalog


class PublicationRecoveryTest(unittest.TestCase):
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
