"""Verify scoped HTTP access, pinned bytes, cache ownership, cancellation and recovery."""

# ruff: noqa: E402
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
from dozo.hub import provider
from dozo.hub.imports import Imports, has_imports, read_import_json
from dozo.hub.worker import Worker


SHA = "a" * 40
PAYLOAD = b'{"features": [1, 2]}'
BUNDLE = {"kind": "model", "repository": "lab/sample", "revision": "release/v1"}
EDITOR_HEADERS = {"X-Workcell-Action": "hub"}


class Source:
    def __init__(self, data=PAYLOAD):
        self.data = data
        self.calls = []
        self.lfs = b"fixture-weights"
        self.before_bytes = lambda: None

    def open(self, url, timeout):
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
    def ownership_write(self, workspace, owner, actor):
        return nullcontext()


class HubImportTest(unittest.TestCase):
    def setUp(self):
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
        return self.store.submit("lab", "owner", {**BUNDLE, **changes})["id"]

    def state(self, identity):
        return self.store.detail("lab", identity)["import"]["state"]

    def test_commit_pins_data_both_digest_types_cache_references_and_reopen(self):
        first = self.submit()
        self.assertEqual(self.submit(), first)
        self.assertTrue(self.worker.run_one())
        self.assertTrue(has_imports(self.root, "lab"))
        detail = Imports(self.root).detail("lab", first)
        self.assertEqual((detail["import"]["state"], detail["import"]["commit"]), ("ready", SHA))
        self.assertEqual([item["path"] for item in detail["files"]], ["adapter.json", "weights.safetensors"])
        self.assertIn("release%2Fv1", self.source.calls[0])
        value, provenance = read_import_json(self.root, "lab", first, "adapter.json", 4096)
        self.assertEqual(value, {"features": [1, 2]})
        self.assertEqual(provenance["sha256"], hashlib.sha256(PAYLOAD).hexdigest())
        with self.assertRaises(KeyError):
            read_import_json(self.root, "other", first, "adapter.json", 4096)
        with self.assertRaises(ValueError):
            read_import_json(self.root, "lab", first, "adapter.json", 3)
        with self.assertRaises(KeyError):
            self.store.open_file("lab", first, "loader.py")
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

    def test_same_size_weight_damage_is_quarantined_and_repaired_for_all_references(self):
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

    def test_validation_quota_and_integrity_failure_leave_no_partial_artifacts(self):
        for files in (["../x.json"], ["load.py"], ["pickle.bin"], ["file/../x.json"]):
            with self.assertRaises(ValueError):
                self.submit(files=files)
        with self.assertRaises(ValueError):
            self.submit(repository="http://example.invalid/a")
        self.store.limits["workspace_storage_bytes"] = 1
        identity = self.submit()
        self.worker.run_one()
        self.assertEqual(self.state(identity), "failed")
        self.assertEqual(len(self.source.calls), 1)
        self.store.limits["workspace_storage_bytes"] = 4096
        identity = self.submit()
        self.source.before_bytes = lambda: setattr(self.source, "data", b"Z" * len(PAYLOAD))
        self.worker.run_one()
        detail = self.store.detail("lab", identity)
        self.assertIn("verification", detail["import"]["error"])
        self.assertFalse(detail["files"])
        self.assertEqual(list((self.store.base / "staging").iterdir()), [])

    def test_cancel_in_flight_and_recover_interrupted_pinned_revision(self):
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
        legacy = [{"path": "old.json", "size": 3, "sha256": "a" * 64}]
        with self.store.db(True) as db:
            db.execute("DROP TABLE snapshot_files")
            db.execute(
                "UPDATE imports SET manifest=?, file_count=1 WHERE id=?", (json.dumps(legacy), identity)
            )
            db.execute("PRAGMA user_version=0")
        self.assertEqual(Imports(self.root).detail("lab", identity)["files"], legacy)

    def test_adapter_json_refuses_duplicate_fields_non_finite_and_tampering(self):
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
    def setUp(self):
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
        return self.fx.call(self.research, "/api/hub/imports" + suffix, method, **kw)

    def test_web_permissions_range_scope_retirement_and_revocation(self):
        self.assertEqual(self.call()[0], 401)
        self.assertEqual(json.loads(self.call(token=self.token)[2]), {"imports": [], "can_edit": False})
        self.assertEqual(
            self.call(method="POST", token=self.token, data=BUNDLE, headers=EDITOR_HEADERS)[0], 403
        )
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
        with self.assertRaisesRegex(ValueError, "Hub imports"):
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
        file = route + "/file?path=adapter.json"
        code, headers, data = self.call(file, token=self.token, headers={"Range": "bytes=1-3"})
        self.assertEqual((code, data), (206, PAYLOAD[1:4]))
        self.assertEqual(headers["Content-Type"], "application/octet-stream")
        self.assertEqual(self.call(file, "HEAD", token=self.token)[2], b"")
        self.assertEqual(self.call(route + "/file?path=loader.py", token=self.token)[0], 404)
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
