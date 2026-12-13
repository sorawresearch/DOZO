"""Verify scoped HTTP access, pinned bytes, cache ownership, cancellation and recovery.

Covers Hugging Face imports (Integrations, ``/api/hub/imports``): ``dozo.hub.imports.Imports`` (the
catalog and content-addressed snapshot cache), ``dozo.hub.worker.Worker`` (the download queue) and
``web/hub_api.py``. ``HubImportTest`` drives the store and worker directly over a temporary root, with
``Source`` standing in for the Hugging Face API and file downloads, so no test touches the network.
``HubImportHttpTest`` reuses the loopback research gateway from ``test_workcell_entry`` with a ``demo``
workspace and a second account, ``alex``, whose role each test changes.
"""

# ruff: noqa: E402
from concurrent.futures import ThreadPoolExecutor
from contextlib import nullcontext
import hashlib
from io import BytesIO
import json
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT), str(ROOT / "web"), str(Path(__file__).parent)]
import test_workcell_entry as http_fixture
from dozo.hub import imports, provider
from dozo.hub.imports import Imports, has_imports, read_import_json
from dozo.hub.worker import Worker


SHA = "a" * 40
PAYLOAD = b'{"features": [1, 2]}'
BUNDLE = {"kind": "model", "repository": "lab/sample", "revision": "release/v1"}
EDITOR_HEADERS = {"X-Workcell-Action": "hub"}


class Source:
    """A fake Hugging Face endpoint: metadata pins ``SHA`` and lists two allowed and two refused files.

    ``data`` is the ``adapter.json`` payload (with its git blob ID), ``lfs`` the weight bytes (with their
    SHA-256). ``calls`` records every URL; ``before_bytes`` runs before each file download so a test can
    cancel, swap content or block mid-transfer.
    """

    def __init__(self, data=PAYLOAD):
        self.data = data
        self.calls = []
        self.lfs = b"fixture-weights"
        self.before_bytes = lambda: None

    def open(self, url, timeout):
        """Answer a metadata URL with the listing, or a file URL with its bytes; a file URL must name the pinned commit."""
        self.calls.append(url)
        if "/api/" in url:
            sha = hashlib.sha1(f"blob {len(self.data)}\0".encode() + self.data).hexdigest()
            return BytesIO(
                json.dumps(
                    {
                        "sha": SHA,
                        "siblings": [
                            {"rfilename": "adapter.json", "blobId": sha, "size": len(self.data)},
                            {
                                "rfilename": "weights.safetensors",
                                "lfs": {"sha256": hashlib.sha256(self.lfs).hexdigest()},
                                "size": len(self.lfs),
                            },
                            {"rfilename": "loader.py", "blobId": sha, "size": 100},
                            {"rfilename": "pickle.bin", "blobId": sha, "size": 100},
                        ],
                    }
                ).encode()
            )
        self.before_bytes()
        if "/resolve/" + SHA + "/" not in url:
            raise AssertionError(f"Snapshot URL lacks its pinned commit: {url}")
        return BytesIO(self.data if url.endswith("adapter.json") else self.lfs)


class Authority:
    """An account authority that always lets the owner publish."""

    def ownership_write(self, workspace, owner, actor):
        """Allow the write; returns a no-op context manager instead of taking the ownership lock."""
        return nullcontext()


class HubImportTest(unittest.TestCase):
    """Store and worker behavior: pinning, verification, sharing, quotas, cancellation and recovery."""

    def setUp(self):
        """Create a disposable import root, a worker with the permissive authority, and route downloads to ``Source``."""
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.store = Imports(self.root)
        self.worker = Worker(self.store, Authority())
        self.source = Source()
        self.network = patch.object(provider, "open_url", self.source.open)
        self.network.start()
        self.addCleanup(self.network.stop)

    def submit(self, **changes):
        """Queue ``BUNDLE`` with ``changes`` for ``owner`` in workspace ``lab``; return the import ID."""
        return self.store.submit("lab", "owner", {**BUNDLE, **changes})["id"]

    def state(self, identity):
        """The import's state (``queued``, ``downloading``, ``ready``, ``failed`` or ``cancelled``)."""
        return self.store.detail("lab", identity)["import"]["state"]

    def test_commit_pins_data_both_digest_types_cache_references_and_reopen(self):
        """A branch resolves to one commit; files are verified by blob ID or SHA-256 and shared by reference."""
        # Resubmitting the same request while it is queued returns the same import.
        first = self.submit()
        self.assertEqual(self.submit(), first)
        self.assertTrue(self.worker.run_one())
        self.assertTrue(has_imports(self.root, "lab"))
        detail = Imports(self.root).detail("lab", first)
        self.assertEqual((detail["import"]["state"], detail["import"]["commit"]), ("ready", SHA))
        self.assertEqual([item["path"] for item in detail["files"]], ["adapter.json", "weights.safetensors"])
        self.assertIn("release%2Fv1", self.source.calls[0])
        # Only allowed files are kept; reads are scoped to the workspace and bounded in size.
        value, provenance = read_import_json(self.root, "lab", first, "adapter.json", 4096)
        self.assertEqual(value, {"features": [1, 2]})
        self.assertEqual(provenance["sha256"], hashlib.sha256(PAYLOAD).hexdigest())
        with self.assertRaises(KeyError):
            read_import_json(self.root, "other", first, "adapter.json", 4096)
        with self.assertRaises(ValueError):
            read_import_json(self.root, "lab", first, "adapter.json", 3)
        with self.assertRaises(KeyError):
            self.store.open_file("lab", first, "loader.py")
        # The pinned commit is the same import; a new branch resolution shares the cached snapshot, which
        # is removed only with its last reference.
        self.assertEqual(self.submit(revision=SHA), first)
        second = self.submit()
        self.worker.run_one()
        self.assertEqual(len(self.source.calls), 4)  # Resolving a branch again needs only metadata.
        self.assertEqual(self.state(second), "ready")
        snapshot = Path(detail["import"]["local_path"])
        self.store.delete("lab", first)
        self.assertTrue(snapshot.exists())
        self.store.delete("lab", second)
        self.assertFalse(snapshot.exists())
        self.assertFalse(has_imports(self.root, "lab"))

    def test_dataset_import_registers_for_training_and_is_kept_while_registered(self):
        """A ready dataset import of the workspace can back a foundation training dataset, which pins it."""
        from types import SimpleNamespace
        from research_api import register_foundation_dataset
        from dozo.data.integrity import IntegrityError
        from dozo.robot_learning.training.publisher import registry
        model_import = self.submit()
        dataset = self.submit(kind="dataset", repository="lab/demos")
        self.worker.run_one()
        self.worker.run_one()
        handler = SimpleNamespace(resource_scope=SimpleNamespace(workspace="lab", user="owner"),
                                  server=SimpleNamespace(accounts=Authority()))
        body = {"model": "pi05", "stage": "finetune", "id": "demos-v1", "label": " Lab demos ", "import_id": dataset,
                "settings": {"tuning": "lora"}}
        checked = []
        adapter = SimpleNamespace(validate=lambda ctx: checked.append((ctx.dataset, ctx.settings)))
        with patch.object(registry, "adapter", lambda model: adapter), \
                patch.object(registry, "options", lambda: {"home": str(self.root / "models")}):
            # Only a ready dataset import of this workspace, and only a folder inside its snapshot, can be registered.
            for change, message in [({"import_id": model_import}, "completed Hugging Face dataset"),
                                    ({"folder": "../.."}, "not in the imported snapshot"),
                                    ({"folder": "/etc"}, "path inside the import"),
                                    ({"import_id": "hub-" + "0" * 32}, "from this workspace")]:
                with self.assertRaisesRegex(ValueError, message):
                    register_foundation_dataset(handler, self.root, {**body, **change})
            with self.assertRaisesRegex(ValueError, "from this workspace"):
                register_foundation_dataset(SimpleNamespace(resource_scope=SimpleNamespace(workspace="other")), self.root, body)
            result = register_foundation_dataset(handler, self.root, body)
            snapshot = Path(self.store.detail("lab", dataset)["import"]["local_path"]).resolve()
            self.assertEqual(checked, [(snapshot, {"tuning": "lora"})])
            stored = registry.read_binding(self.root, "lab", "pi05", "finetune", "demos-v1")
            self.assertEqual((stored["label"], stored["path"], stored["digest"]), ("Lab demos", str(snapshot), result["digest"]))
            # Registering the same thing again is a no-op; the same ID with other settings is a conflict.
            register_foundation_dataset(handler, self.root, body)
            with self.assertRaisesRegex(IntegrityError, "Choose a new ID"):
                register_foundation_dataset(handler, self.root, {**body, "settings": {"tuning": "full"}})
        # The registered snapshot stays until its registration is gone.
        with self.assertRaisesRegex(Exception, "demos-v1 is registered for training"):
            self.store.delete("lab", dataset)
        self.assertTrue(snapshot.exists())
        (registry.binding_directory(self.root, "lab", "pi05", "finetune") / "demos-v1.json").unlink()
        self.store.delete("lab", dataset)
        self.assertFalse(snapshot.exists())

    def test_revoked_editor_cannot_publish_a_validated_binding(self):
        """Editor access is checked after validation, at publication; a revocation meanwhile saves nothing."""
        from types import SimpleNamespace
        from research_api import register_foundation_dataset
        from dozo.robot_learning.training.publisher import registry

        identity = self.submit(kind="dataset")
        self.worker.run_one()
        authority = Authority()
        handler = SimpleNamespace(resource_scope=SimpleNamespace(workspace="lab", user="owner"),
                                  server=SimpleNamespace(accounts=authority))
        body = dict(model="pi05", stage="finetune", id="demos", label="Demos", import_id=identity, settings={})
        with (patch.object(registry, "adapter") as adapter,
              patch.object(registry, "options", return_value={"home": str(self.root)}),
              patch.object(authority, "ownership_write", return_value=nullcontext()) as authorize):
            def revoke(ctx):
                authorize.assert_not_called()
                authorize.side_effect = PermissionError("Role changed")
            adapter.return_value.validate.side_effect = revoke
            with self.assertRaisesRegex(PermissionError, "Role changed"):
                register_foundation_dataset(handler, self.root, body)
            authorize.assert_called_once_with("lab", "owner", "owner")
        with self.assertRaises(KeyError):
            registry.read_binding(self.root, "lab", "pi05", "finetune", "demos")

    def test_foundation_registration_rejects_import_deleted_during_validation(self):
        """Deleting the import during validation fails the registration whether or not its snapshot is shared."""
        from types import SimpleNamespace
        from research_api import register_foundation_dataset
        from dozo.data.integrity import IntegrityError
        from dozo.robot_learning.training.publisher import registry

        handler = SimpleNamespace(resource_scope=SimpleNamespace(workspace="lab", user="owner"),
                                  server=SimpleNamespace(accounts=Authority()))
        first = self.submit(kind="dataset")
        self.worker.run_one()
        second = self.submit(kind="dataset")
        self.worker.run_one()
        snapshot = Path(self.store.detail("lab", first)["import"]["local_path"])
        with (patch.object(registry, "adapter") as adapter,
              patch.object(registry, "options", return_value={"home": str(self.root)})):
            for identity, shared in [(first, True), (second, False)]:
                with self.subTest(shared=shared):
                    body = dict(model="pi05", stage="finetune", id="demos", label="Demos", import_id=identity, settings={})
                    adapter.return_value.validate.side_effect = lambda ctx, key=identity: self.store.delete("lab", key)
                    with self.assertRaisesRegex(IntegrityError, "import changed during registration"):
                        register_foundation_dataset(handler, self.root, body)
                    self.assertEqual(snapshot.exists(), shared)
                    with self.assertRaises(KeyError):
                        registry.read_binding(self.root, "lab", "pi05", "finetune", "demos")

    def test_foundation_registration_matches_the_selected_subtree_to_the_import(self):
        """A registered folder must match the import's manifest exactly; damage fails the import, not the adapter."""
        from types import SimpleNamespace
        from research_api import register_foundation_dataset
        from dozo.robot_learning.training.publisher import registry

        handler = SimpleNamespace(resource_scope=SimpleNamespace(workspace="lab", user="owner"),
                                  server=SimpleNamespace(accounts=Authority()))
        body = dict(model="pi05", stage="finetune", id="episodes", label="Episodes", folder="data/train/", settings={})
        files = {name: (len(data), hashlib.sha256(data).hexdigest()) for name, data in [
            ("data/train/meta/adapter.json", PAYLOAD), ("data/train/examples.parquet", self.source.lfs),
            ("data/train-extra/examples.parquet", self.source.lfs)]}
        with (patch.object(provider, "plan", return_value=(SHA, files)),
              patch.object(registry, "adapter") as adapter,
              patch.object(registry, "options", return_value={"home": str(self.root)})):
            for damage in ("same size", "removed", "extra"):
                with self.subTest(damage=damage):
                    identity = self.submit(kind="dataset")
                    self.worker.run_one()
                    folder = Path(self.store.detail("lab", identity)["import"]["local_path"]) / "data/train"
                    target = folder / "meta/adapter.json"
                    if damage == "same size":
                        target.chmod(0o600)
                        target.write_bytes(b"x" * len(PAYLOAD))
                    elif damage == "removed":
                        target.unlink()
                    else:
                        (folder / "meta/extra.json").write_bytes(PAYLOAD)
                    with self.assertRaisesRegex(ValueError, "verified import"):
                        register_foundation_dataset(handler, self.root, {**body, "import_id": identity})
                    self.assertEqual(self.state(identity), "failed")
                    with self.assertRaises(KeyError):
                        registry.read_binding(self.root, "lab", "pi05", "finetune", "episodes")
            adapter.assert_not_called()
            # A fresh import repairs the snapshot, and the registration then validates the selected folder.
            repaired = self.submit(kind="dataset")
            self.worker.run_one()
            result = register_foundation_dataset(handler, self.root, {**body, "import_id": repaired})
            self.assertEqual(result["digest"], registry.dataset_identity(folder))
            self.assertEqual(adapter.return_value.validate.call_args.args[0].dataset, folder)

    def test_same_size_weight_damage_is_quarantined_and_repaired_for_all_references(self):
        """Same-size corruption is caught on read, fails every import sharing the snapshot, and one repair heals all."""
        first = self.submit()
        self.worker.run_one()
        second = self.submit()
        self.worker.run_one()
        location = Path(self.store.detail("lab", first)["import"]["local_path"]) / "weights.safetensors"
        location.chmod(0o600)
        location.write_bytes(b"x" * len(self.source.lfs))
        with self.assertRaisesRegex(ValueError, "verified import"):
            self.store.open_file("lab", first, location.name)
        self.assertEqual([self.state(i) for i in (first, second)], ["failed", "failed"])
        # A repair import at the pinned commit rewrites the snapshot; a stale damage report for the old
        # directory (matched by device and inode) does not fail the repaired one.
        old_directory = location.parent.stat()
        repair = self.submit(revision=SHA)
        self.worker.run_one()
        self.store.mark_damaged("lab", location.parent.name, (old_directory.st_dev, old_directory.st_ino))
        for identity in (first, second, repair):
            self.assertEqual(self.state(identity), "ready")
            stream, entry, _ = self.store.open_file("lab", identity, location.name)
            with stream:
                self.assertEqual(hashlib.sha256(stream.read()).hexdigest(), entry["sha256"])
        # An unchanged stat fingerprint permits ranges without hashing the whole file again.
        with patch("dozo.hub.imports.hashlib.sha256", side_effect=AssertionError("unexpected rehash")):
            stream, _, _ = self.store.open_file("lab", first, location.name)
            with stream:
                stream.seek(1)
                self.assertEqual(stream.read(2), self.source.lfs[1:3])
        # A pinned resubmission also detects damage before any raw download.
        location.chmod(0o600)
        location.write_bytes(b"y" * len(self.source.lfs))
        another = self.submit(revision=SHA)
        self.assertNotIn(another, (first, second, repair))
        self.assertEqual(self.state(first), "failed")
        self.worker.run_one()
        self.assertEqual(location.read_bytes(), self.source.lfs)

    def quarantine_unusable_file(self, damage):
        """Make a snapshot file unusable with ``damage``; reads and pinned reuse must both fail the import."""
        def spoil(location):
            if damage == "directory":
                location.unlink()
                location.mkdir()
            else:
                location.chmod(0)
                self.addCleanup(lambda: location.exists() and location.chmod(0o644))
        first = self.submit()
        self.worker.run_one()
        location = Path(self.store.detail("lab", first)["import"]["local_path"]) / "weights.safetensors"
        spoil(location)
        with self.assertRaisesRegex(ValueError, "verified import"):
            self.store.open_file("lab", first, location.name)
        self.assertEqual(self.state(first), "failed")
        # A repair at the pinned commit replaces the snapshot.
        self.submit(revision=SHA)
        self.worker.run_one()
        self.assertEqual(self.state(first), "ready")
        self.store.open_file("lab", first, location.name)[0].close()
        # A pinned submission hashes the snapshot before reusing it and finds the same damage.
        spoil(location)
        self.submit(revision=SHA)
        self.assertEqual(self.state(first), "failed")

    def test_snapshot_file_replaced_by_a_directory_is_quarantined(self):
        """A manifest file that became a directory fails like other damage, for reads and reuse."""
        self.quarantine_unusable_file("directory")

    def test_unreadable_snapshot_file_is_quarantined(self):
        """A manifest file the gateway can no longer read fails like other damage, for reads and reuse."""
        self.quarantine_unusable_file("unreadable")

    def test_validation_quota_and_integrity_failure_leave_no_partial_artifacts(self):
        """Unsafe paths and repository URLs are refused; quota and digest failures leave no staged files."""
        for files in (["../x.json"], ["load.py"], ["pickle.bin"], ["file/../x.json"]):
            with self.assertRaises(ValueError):
                self.submit(files=files)
        with self.assertRaises(ValueError):
            self.submit(repository="http://example.invalid/a")
        # Over quota the import fails after the metadata call, before any file download.
        self.store.limits["workspace_storage_bytes"] = 1
        identity = self.submit()
        self.worker.run_one()
        self.assertEqual(self.state(identity), "failed")
        self.assertEqual(len(self.source.calls), 1)
        self.store.limits["workspace_storage_bytes"] = 4096
        identity = self.submit()
        # Bytes that change after metadata fail verification and leave staging empty.
        self.source.before_bytes = lambda: setattr(self.source, "data", b"Z" * len(PAYLOAD))
        self.worker.run_one()
        detail = self.store.detail("lab", identity)
        self.assertIn("verification", detail["import"]["error"])
        self.assertFalse(detail["files"])
        self.assertEqual(list((self.store.base / "staging").iterdir()), [])

    def test_cancel_in_flight_and_recover_interrupted_pinned_revision(self):
        """Cancelling mid-download cleans staging; an interrupted download resumes at its recorded commit."""
        identity = self.submit()
        self.source.before_bytes = lambda: self.store.cancel("lab", identity)
        self.worker.run_one()
        self.assertEqual(self.state(identity), "cancelled")
        self.assertEqual(list((self.store.base / "staging").iterdir()), [])
        self.source.before_bytes = lambda: None
        identity = self.submit()
        with self.store.db(True) as db:
            db.execute(
                "UPDATE imports SET state='downloading',commit_sha=?,downloaded_bytes=7 WHERE id=?",
                (SHA, identity),
            )
        self.worker.recover()
        self.worker.run_one()
        self.assertEqual(self.state(identity), "ready")
        self.assertIn("/revision/" + SHA + "?", self.source.calls[-3])

    def test_worker_handoff_restarts_an_active_transfer_at_the_same_commit(self):
        """A standby worker takes over a stopped worker's transfer and re-resolves the same commit, not the branch."""
        identity = self.submit()
        started, release = threading.Event(), threading.Event()

        def hold():
            started.set()
            if not release.wait(3):
                raise AssertionError("No handoff signal")

        self.source.before_bytes = hold
        self.store.limits["worker_poll_s"] = 0.02
        self.worker.start()
        standby = Worker(self.store, Authority())
        try:
            self.assertTrue(started.wait(2))
            standby.start()
            # HTTP readers can poll while the transfer holds the singleton process lock.
            self.assertEqual(self.state(identity), "downloading")
            self.worker.stop()
            self.source.before_bytes = lambda: None
            release.set()
            self.worker.join(2)
            deadline = time.monotonic() + 3
            while self.state(identity) != "ready" and time.monotonic() < deadline:
                time.sleep(0.01)
            self.assertEqual(self.state(identity), "ready")
            metadata = [url for url in self.source.calls if "/api/" in url]
            self.assertEqual(len(metadata), 2)
            self.assertIn("revision/" + SHA + "?", metadata[1])
        finally:
            release.set()
            self.worker.stop()
            self.worker.join(3)
            standby.stop()
            if standby.is_alive():
                standby.join(3)

    def test_large_index_filtered_page_shared_snapshot_and_legacy_upgrade(self):
        """The file list pages, filters case-insensitively and revalidates; a pre-index catalog still reads."""
        total = self.store.limits["max_import_files"]
        identity = self.submit()
        entries = (
            {"path": f"data/shard-{i:05}.parquet", "size": 1, "sha256": "b" * 64} for i in range(total)
        )
        with self.store.db(True) as db:
            self.store.index_files(db, "lab", "sample", entries)
            db.execute(
                "UPDATE imports SET state='ready', file_count=?, cache='sample' WHERE id=?", (total, identity)
            )
        tag, result = self.store.detail_page("lab", identity, offset=total - 3, limit=30)
        self.assertEqual(len(result["files"]), 3)
        self.assertEqual(result["matched_files"], total)
        self.assertEqual(
            self.store.detail_page("lab", identity, offset=total - 3, limit=30, previous=tag), (tag, None)
        )
        _, filtered = self.store.detail_page("lab", identity, limit=30, search=f"SHARD-{total - 1:05}")
        self.assertEqual(filtered["matched_files"], 1)
        self.assertEqual(len(self.store.list("lab")), 1)
        # A catalog from before the file index (manifest column, user_version 0) upgrades on open.
        legacy = [{"path": "old.json", "size": 3, "sha256": "a" * 64}]
        with self.store.db(True) as db:
            db.execute("DROP TABLE snapshot_files")
            db.execute(
                "UPDATE imports SET manifest=?, file_count=1 WHERE id=?", (json.dumps(legacy), identity)
            )
            db.execute("PRAGMA user_version=0")
        self.assertEqual(Imports(self.root).detail("lab", identity)["files"], legacy)

    def test_adapter_json_refuses_duplicate_fields_non_finite_and_tampering(self):
        """Adapter JSON with duplicate keys or non-finite numbers is refused, and so is a tampered file."""
        for data in (b'{"a":1,"a":2}', b'{"a":NaN}', b'{"a":1e999}'):
            self.source.data = data
            identity = self.submit(files=["adapter.json"])
            self.worker.run_one()
            with self.assertRaises(ValueError):
                read_import_json(self.root, "lab", identity, "adapter.json", 64)
            self.store.delete("lab", identity)
        self.source.data = PAYLOAD
        identity = self.submit(files=["adapter.json"])
        self.worker.run_one()
        location = Path(self.store.detail("lab", identity)["import"]["local_path"]) / "adapter.json"
        location.chmod(0o600)
        location.write_bytes(b"X" * len(PAYLOAD))
        with self.assertRaisesRegex(ValueError, "verified import"):
            read_import_json(self.root, "lab", identity, "adapter.json", 64)


class HubImportHttpTest(unittest.TestCase):
    """The HTTP routes: roles, origin, workspace scope, paging, ranges, and checks repeated at commit time."""

    def setUp(self):
        """Start the gateway fixture with workspace ``demo``, sign ``alex`` in as its viewer, and stub the worker launch."""
        self.fx = http_fixture.WorkcellEntryTest()
        self.fx.setUp()
        self.addCleanup(self.fx.doCleanups)
        self.research = self.fx.research
        self.auth = self.research.accounts
        self.auth.manage("admin", {"action": "create_workspace", "id": "demo", "name": "Demo"})
        self.auth.manage(
            "admin", {"action": "create_account", "user": "alex", "password": "test fixture password"}
        )
        self.role("viewer")
        self.token = self.auth.sign_in("alex", "test fixture password")["token"]
        self.auth.select_workspace(self.token, "demo")
        self.auth.select_workspace(self.fx.admin, "demo")
        self.store = Imports(self.fx.root)
        mock = patch("hub_api.ensure_worker")
        mock.start()
        self.addCleanup(mock.stop)

    def role(self, value):
        """Set ``alex``'s role in ``demo`` (``viewer``, ``editor`` or None to withdraw)."""
        self.auth.manage(
            "admin",
            {
                "action": "grant_workspace",
                "id": "demo",
                "subject_type": "user",
                "subject": "alex",
                "role": value,
            },
        )

    def call(self, suffix="", method="GET", **kw):
        """Request ``/api/hub/imports`` plus ``suffix``; return ``(status, headers, body bytes)``."""
        return self.fx.call(self.research, "/api/hub/imports" + suffix, method, **kw)

    def completed_import(self):
        """Make ``alex`` an editor and complete one import of ``BUNDLE`` in ``demo``; return its catalog row."""
        self.role("editor")
        row = self.store.submit("demo", "alex", BUNDLE)
        with patch.object(provider, "open_url", Source().open):
            Worker(self.store, self.auth).run_one()
        return self.store.detail("demo", row["id"])["import"]

    def check_concurrent_import(self, pending, revoke):
        """Run ``pending`` while file verification is held, prove the account database is not locked meanwhile
        (an administrator's import in another workspace answers 202), apply ``revoke``, and expect 403."""
        self.auth.select_workspace(self.fx.admin, "legacy")
        started, resume = threading.Event(), threading.Event()
        verify = imports.verified_file

        def slow_verify(folder, item):
            started.set()
            if not resume.wait(5):
                raise AssertionError("Verification was never released")
            return verify(folder, item)

        with patch.object(imports, "verified_file", slow_verify), ThreadPoolExecutor(max_workers=2) as pool:
            request = pool.submit(pending)
            try:
                self.assertTrue(started.wait(2))
                other = pool.submit(self.call, method="POST", token=self.fx.admin, data=BUNDLE, headers=EDITOR_HEADERS)
                self.assertEqual(other.result(timeout=2)[0], 202)
                revoke()
            finally:
                resume.set()
            self.assertEqual(request.result(timeout=2)[0], 403)

    def test_download_verification_releases_accounts_and_rechecks_session_before_sending(self):
        """A download whose session ends during verification is refused before any byte is sent."""
        original = self.completed_import()
        path = "/" + original["id"] + "/file?path=adapter.json"
        self.check_concurrent_import(lambda: self.call(path, token=self.token), lambda: self.auth.sign_out(self.token))

    def test_pinned_verification_releases_accounts_and_rechecks_editor_before_writing(self):
        """A pinned resubmission whose editor role is withdrawn during verification records and audits nothing."""
        original = self.completed_import()
        self.check_concurrent_import(
            lambda: self.call(method="POST", token=self.token, data={**BUNDLE, "revision": SHA}, headers=EDITOR_HEADERS),
            lambda: self.role("viewer"),
        )
        self.assertEqual(self.store.list("demo"), [original])
        with self.auth.transaction(write=False) as db:
            self.assertIsNone(db.execute("SELECT 1 FROM audit WHERE actor='alex' AND action='hub_import'").fetchone())

    def test_download_rejects_a_replaced_file_after_verification(self):
        """A file swapped after verification is detected and the download answers 409."""
        original = self.completed_import()
        verify = imports.verified_file

        def replace_after_read(base, item):
            stream = verify(base, item)
            path = base / item["path"]
            path.rename(path.with_name("previous.json"))
            path.write_bytes(PAYLOAD)
            return stream

        with patch.object(imports, "verified_file", replace_after_read):
            status, _, _ = self.call("/" + original["id"] + "/file?path=adapter.json", token=self.token)
        self.assertEqual(status, 409)

    def test_pinned_submission_rejects_a_replaced_snapshot_after_verification(self):
        """A snapshot folder swapped after verification fails a pinned resubmission with 409 and adds nothing."""
        original = self.completed_import()
        folder = Path(original["local_path"])
        verify = imports.verified_file

        def replace_after_read(base, item):
            stream = verify(base, item)
            if item["path"] == "weights.safetensors":
                with self.store.db(True):
                    folder.rename(folder.with_name("previous"))
                    folder.mkdir()
            return stream

        with patch.object(imports, "verified_file", replace_after_read):
            status, _, _ = self.call(method="POST", token=self.token, data={**BUNDLE, "revision": SHA},
                                     headers=EDITOR_HEADERS)
        self.assertEqual(status, 409)
        self.assertEqual(self.store.list("demo"), [original])

    def test_web_permissions_range_scope_retirement_and_revocation(self):
        """The whole HTTP contract for a viewer, an editor and an administrator in another workspace."""
        # Signed out is 401; a viewer lists (``can_edit`` false) but cannot import.
        self.assertEqual(self.call()[0], 401)
        self.assertEqual(json.loads(self.call(token=self.token)[2]), {"imports": [], "can_edit": False})
        self.assertEqual(
            self.call(method="POST", token=self.token, data=BUNDLE, headers=EDITOR_HEADERS)[0], 403
        )
        # An editor still needs the operator header, the same origin and the selected workspace.
        self.role("editor")
        self.assertEqual(self.call(method="POST", token=self.token, data=BUNDLE)[0], 403)
        self.assertEqual(
            self.call(
                method="POST",
                token=self.token,
                data=BUNDLE,
                headers={**EDITOR_HEADERS, "Origin": "https://example.invalid"},
            )[0],
            403,
        )
        self.assertEqual(
            self.call(
                method="POST",
                token=self.token,
                data=BUNDLE,
                headers={**EDITOR_HEADERS, "X-Dozo-Workspace": "legacy"},
            )[0],
            409,
        )
        code, _, body = self.call(method="POST", token=self.token, data=BUNDLE, headers=EDITOR_HEADERS)
        self.assertEqual(code, 202)
        identity = json.loads(body)["import"]["id"]
        route = "/" + identity
        # A workspace that owns imports cannot be retired, and a queued import whose owner lost editor
        # access fails in the worker without any download.
        with self.assertRaisesRegex(ValueError, "Hugging Face imports"):
            self.auth.manage("admin", {"action": "delete_workspace", "id": "demo"})
        self.role("viewer")
        with patch.object(provider, "open_url") as network:
            Worker(self.store, self.auth).run_one()
            network.assert_not_called()
            self.assertIn("editor", self.store.detail("demo", identity)["import"]["error"])
        self.role("editor")
        _, _, body = self.call(method="POST", token=self.token, data=BUNDLE, headers=EDITOR_HEADERS)
        identity = json.loads(body)["import"]["id"]
        route = "/" + identity
        with patch.object(provider, "open_url", Source().open):
            Worker(self.store, self.auth).run_one()
        # A viewer cannot delete, but can page and search the file list with ETag revalidation.
        self.role("viewer")
        self.assertEqual(
            self.call(route + "/delete", "POST", token=self.token, data={}, headers=EDITOR_HEADERS)[0], 403
        )
        page = route + "?limit=1&offset=0&q=safe"
        status, page_headers, payload = self.call(page, token=self.token)
        self.assertEqual((status, json.loads(payload)["matched_files"]), (200, 1))
        self.assertEqual(json.loads(payload)["files"][0]["path"], "weights.safetensors")
        conditional = {"If-None-Match": page_headers["ETag"]}
        self.assertEqual(self.call(page, token=self.token, headers=conditional)[::2], (304, b""))
        self.assertEqual(
            self.call(route + "?limit=1&offset=0&q=adapter", token=self.token, headers=conditional)[0], 200
        )
        _, list_headers, _ = self.call(token=self.token)
        self.assertEqual(self.call(token=self.token, headers={"If-None-Match": list_headers["ETag"]})[0], 304)
        self.assertEqual(self.call(route + "?limit=300", token=self.token)[0], 400)
        # File downloads honor byte ranges and HEAD, and refused files are not served.
        file = route + "/file?path=adapter.json"
        code, headers, data = self.call(file, token=self.token, headers={"Range": "bytes=1-3"})
        self.assertEqual((code, data), (206, PAYLOAD[1:4]))
        self.assertEqual(headers["Content-Type"], "application/octet-stream")
        self.assertEqual(self.call(file, "HEAD", token=self.token)[2], b"")
        self.assertEqual(self.call(route + "/file?path=loader.py", token=self.token)[0], 404)
        # From another workspace even an administrator sees 404, and deletes only after switching to ``demo``.
        self.auth.select_workspace(self.fx.admin, "legacy")
        for suffix in (file, route, page):
            self.assertEqual(self.call(suffix, token=self.fx.admin, headers=conditional)[0], 404)
        self.assertEqual(
            self.call(route + "/delete", "POST", token=self.fx.admin, data={}, headers=EDITOR_HEADERS)[0], 404
        )
        self.auth.select_workspace(self.fx.admin, "demo")
        self.assertEqual(
            self.call(route + "/delete", "POST", token=self.fx.admin, data={}, headers=EDITOR_HEADERS)[0], 200
        )
