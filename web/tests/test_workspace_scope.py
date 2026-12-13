"""Verify that normal research APIs and managed files apply the same workspace boundary."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import nullcontext
from io import BytesIO
import json
from pathlib import Path
import sys
import tempfile
import unittest
from threading import Barrier
from types import SimpleNamespace
from urllib.parse import urlsplit
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from dozo.scenes import SceneStore
from accounts import Accounts
from resource_catalog import ResourceCatalog, ScopeDenied, limits
import workspace_scope as scope
from scene_api import serve_scenes


def actor(user="alice", workspace="alpha", role="editor", admin=False):
    return dict(
        user=user,
        workspace=workspace,
        admin=admin,
        workspaces=[dict(id=workspace, name=workspace, role=role)],
    )


class Request:
    def __init__(self, root, path, command, body=b""):
        self.path, self.command = path, command
        self.server = SimpleNamespace(
            launch_root=root,
            operators={"127.0.0.1"},
            accounts=SimpleNamespace(
                valid_owner=lambda w, u: (w, u)
                in {("alpha", "alice"), ("beta", "bob"), ("legacy", "admin")},
                ownership_write=lambda *args, **kwargs: nullcontext(),
            ),
        )
        self.client_address = ("127.0.0.1", 1)
        body = body if isinstance(body, bytes) else json.dumps(body).encode()
        self.headers = {"Content-Length": str(len(body))}
        self.rfile, self.wfile = BytesIO(body), BytesIO()
        self.status, self.body, self.response_headers = 0, None, {}

    def json_reply(self, status, data):
        self.status, self.body = status, scope.response(self, status, data)

    def send_response(self, status):
        self.status = status

    def send_header(self, name, value):
        self.response_headers[name] = value

    def end_headers(self):
        pass

    def operator_request(self, action):
        return True


class WorkspaceTests(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.root = Path(root.name)
        (self.root / "logs").mkdir()
        self.catalog = ResourceCatalog(self.root)

    def management(self, p, path, method="GET", body=b""):
        req = Request(self.root, path, method, body)
        scope.serve_management(req, urlsplit(path).path, p, p["workspace"])
        return req

    def scene(self, p, path, method="GET", body=b""):
        req = Request(self.root, path, method, body)
        req.headers["X-Dozo-Config"] = SceneStore(self.root).revision()
        if scope.authorize(req, path, p, p["workspace"]):
            serve_scenes(req, path, writing=method == "POST")
        return req

    def test_native_scene_copies_lists_and_direct_access(self):
        a, b = actor(), actor("bob", "beta")
        raw = dict(name="Workcell", objects=[])
        original = SceneStore(self.root).save(raw)
        a_id = self.scene(a, "/api/scenes", "POST", raw).body["id"]
        b_id = self.scene(b, "/api/scenes", "POST", raw).body["id"]
        self.assertEqual(len({original["id"], a_id, b_id}), 3)
        self.assertEqual([s["id"] for s in self.scene(a, "/api/scenes").body["scenes"]], [a_id])
        revision = self.scene(a, "/api/scenes", "POST", dict(raw, name="Revised", base_scene=a_id))
        revised_id = revision.body["id"]
        self.assertEqual(self.scene(a, "/api/scenes/" + revised_id).status, 200)
        self.assertEqual(self.scene(b, "/api/scenes/" + revised_id + "/definition.json").status, 404)
        self.assertEqual(self.scene(b, "/api/scenes", "POST", dict(raw, copy_from=a_id)).status, 404)
        self.assertEqual(self.scene(a, "/api/scenes/" + original["id"]).status, 404)
        self.assertEqual(
            self.scene(actor("admin", "legacy", admin=True), "/api/scenes/" + original["id"]).status, 200
        )
        self.assertEqual(self.scene(actor(role="viewer"), "/api/scenes", "POST", raw).status, 403)
        self.assertEqual(self.scene(actor("alice", "unassigned"), "/api/scenes/unknown").status, 403)

    def test_resource_pages_follow_workspace_owner_and_native_sort_before_offset(self):
        n = limits()["inventory_page_size"]
        with self.catalog.db(True) as db:
            for i in range(2 * n + 5):
                key = "file-" + format(i, "032x")
                foreign = i < n
                db.execute("INSERT INTO files VALUES(?,?,0,x'')", (key, "A" if foreign else "ß"))
                db.execute("INSERT INTO resources VALUES('file',?,?,?,?)",
                           (key, "beta" if foreign else "alpha", "bob" if foreign else "alice", int(i == n)))
            db.execute("INSERT INTO resources VALUES('file','missing','alpha','alice',0)")
            db.execute("INSERT INTO pending_resources VALUES('file',?,'failed')", ("file-" + format(n+1, "032x"),))
        url = "/api/access/resources?kind=file&owner=alice&q=SS"
        first = self.management(actor(), url).body
        second = self.management(actor(), url + "&offset=" + str(first["next_offset"])).body
        self.assertEqual((first["total"], len(first["resources"]), len(second["resources"])), (n + 4, n, 4))
        rows = first["resources"] + second["resources"]
        self.assertEqual([r["id"] for r in rows], sorted({r["id"] for r in rows}))
        self.assertEqual(rows[0]["state"], "archived")
        self.assertTrue(all(r["workspace"] == "alpha" for r in rows))
        self.assertIsNone(second["next_offset"])
        self.catalog.change("file", rows[0]["id"], "assign", user="bob", workspace="alpha", target="beta", admin=True)
        refreshed = self.management(actor(), url).body
        self.assertEqual(refreshed["total"], n + 3)
        self.assertNotIn(rows[0]["id"], [r["id"] for r in refreshed["resources"]])

    def test_files_quota_membership_archiving_and_audit(self):
        a, b, admin = actor(), actor("bob", "beta"), actor("admin", "legacy", admin=True)
        # The bytes are kept behind an opaque ID. An operator-provided name never becomes a filesystem path.
        self.assertEqual(self.management(a, "/api/access/files?name=a/b", "POST", b"x").status, 400)
        self.assertEqual(
            self.management(a, "/api/access/files?name=r&workspace=beta", "POST", b"x").status, 403
        )
        row = self.management(a, "/api/access/files?name=run%20notes.txt", "POST", b"notes").body["file"]
        self.assertEqual(self.management(a, row["url"]).wfile.getvalue(), b"notes")
        head = self.management(a, row["url"], "HEAD")
        self.assertEqual(head.wfile.getvalue(), b"")
        self.assertEqual(head.response_headers["Content-Length"], "5")
        self.assertEqual(self.management(b, row["url"]).status, 403)
        self.assertEqual(self.management(b, "/api/access/resources?kind=file").body["total"], 0)
        self.assertEqual(
            self.management(admin, "/api/access/resources?owner=alice").body["resources"][0]["id"],
            row["id"],
        )
        body = dict(kind="file", id=row["id"], action="archive")
        self.assertEqual(
            self.management(actor(role="viewer"), "/api/access/resources", "POST", body).status, 403
        )
        self.assertEqual(self.management(a, "/api/access/resources", "POST", body).status, 200)
        self.assertEqual(self.management(a, row["url"]).status, 403)
        body["action"] = "restore"
        self.assertEqual(self.management(a, "/api/access/resources", "POST", body).status, 200)
        body.update(action="rename", name="result.json")
        self.assertEqual(self.management(a, "/api/access/resources", "POST", body).status, 200)
        self.assertIn(
            "result.json", self.management(a, row["url"]).response_headers["Content-Disposition"]
        )
        self.assertEqual(
            [e["action"] for e in self.management(admin, "/api/access/audit").body["events"]][:4],
            ["rename", "restore", "archive", "upload"],
        )

    def test_audit_log_merges_filters_pages_and_exports(self):
        accounts = Accounts(self.root)
        accounts.bootstrap("admin", "test-only passphrase long enough")
        manage = lambda action, **body: accounts.manage("admin", {"action": action, **body})
        manage("create_workspace", id="alpha", name="Alpha lab")
        manage("create_account", user="alice", password="test-only passphrase long enough")
        manage("grant_workspace", id="alpha", subject_type="user", subject="alice", role="editor")
        manage("create_team", id="grasp", name="Grasp team")
        manage("set_team_member", id="grasp", user="alice", member=True)
        a, admin = actor(), actor("admin", "legacy", admin=True)
        for name in ("one", "two"):
            self.management(a, "/api/access/files?name=" + name, "POST", b"x")
        read = lambda query="": self.management(admin, "/api/access/audit" + query)
        everything = read().body
        events = everything["events"]
        self.assertEqual([e["action"] for e in events][:2], ["upload", "upload"])
        by_action = {e["action"]: e for e in events}
        self.assertEqual(by_action["grant_workspace"]["label"], "Changed workspace access")
        self.assertEqual(by_action["grant_workspace"]["target"], "alice as editor in Alpha lab")
        self.assertEqual(by_action["set_team_member"]["target"], "alice added to Grasp team")
        self.assertEqual(by_action["upload"]["workspace_name"], "Alpha lab")
        self.assertIn({"id": "grant_workspace", "label": "Changed workspace access"}, everything["actions"])
        self.assertEqual(self.management(a, "/api/access/audit").status, 404)
        # Filters by account (as actor or subject), workspace, action and time.
        self.assertEqual({e["action"] for e in read("?account=alice").body["events"]},
                         {"create_account", "grant_workspace", "set_team_member", "upload"})
        self.assertEqual(read("?account=added&action=set_team_member").body["events"], [])
        self.assertEqual({e["action"] for e in read("?workspace=alpha").body["events"]},
                         {"create_workspace", "grant_workspace", "upload"})
        self.assertEqual(len(read("?action=upload").body["events"]), 2)
        self.assertEqual(read("?until=1").body["events"], [])
        self.assertEqual(len(read("?since=1&action=create_team").body["events"]), 1)
        for query in ("?since=soon", "?before=x", "?format=pdf", "?who=alice"):
            self.assertEqual(read(query).status, 400, query)
        # Pages follow one cursor across both sources, also through events that share a second.
        with patch("workspace_scope.limits", return_value={**limits(), "inventory_page_size": 2}):
            seen, query = [], ""
            while True:
                body = read(query).body
                seen += body["events"]
                if not body["next"]:
                    break
                query = "?before=" + body["next"]
        self.assertEqual(seen, events)
        export = read("?format=csv&account=alice")
        self.assertEqual(export.response_headers["Content-Type"], "text/csv; charset=utf-8")
        lines = export.wfile.getvalue().decode().splitlines()
        self.assertEqual(lines[0], "time_utc,account,action,action_code,target,workspace")
        self.assertEqual(len(lines), 6)
        self.assertRegex(lines[-1], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ,admin,Created account,create_account,alice,$")

        # Earlier gateways recorded team/account without the added or removed suffix.
        with accounts.transaction() as db:
            accounts._audit(db, "admin", "set_team_member", "grasp/alice")
            accounts._audit(db, "admin", "set_team_member", "grasp/alice2")
        membership = "?account=alice&action=set_team_member"
        self.assertEqual(len(read(membership).body["events"]), 2)
        self.assertEqual(len(read(membership + "&format=csv").wfile.getvalue().splitlines()), 3)

    def test_trashed_scene_is_listed_as_trashed(self):
        a, admin = actor(), actor("admin", "legacy", admin=True)
        scene = self.scene(a, "/api/scenes", "POST", dict(name="Workcell", objects=[])).body
        library = SceneStore(self.root).library
        version = next(f for f in library.list() if f["id"] == scene["id"])["version"]
        library.update(scene["id"], {"action": "trash", "version": version})
        rows = self.management(admin, "/api/access/resources?kind=scene").body["resources"]
        self.assertEqual([(r["id"], r["state"]) for r in rows], [(scene["id"], "trashed")])

    def test_admin_file_transfer_respects_owner_quota_and_download_scope(self):
        a, b, admin = actor(), actor("bob", "beta"), actor("admin", "legacy", admin=True)
        row = self.management(a, "/api/access/files?name=notes", "POST", b"notes").body["file"]
        self.management(b, "/api/access/files?name=weights", "POST", b"weights")
        change = dict(kind="file", id=row["id"], action="assign", workspace="beta", owner="bob")
        with patch("resource_catalog.limits", return_value={**limits(), "workspace_storage_bytes": 8}):
            self.assertEqual(self.management(admin, "/api/access/resources", "POST", change).status, 409)
        self.assertEqual(self.management(a, row["url"]).status, 200)
        self.assertEqual(self.management(b, row["url"]).status, 403)
        self.assertEqual(self.management(admin, "/api/access/resources", "POST", change).status, 200)
        self.assertEqual(self.management(a, row["url"]).status, 403)
        self.assertEqual(self.management(b, row["url"]).wfile.getvalue(), b"notes")

    def test_workspace_retirement_and_publication_share_one_authority_lock(self):
        accounts = Accounts(self.root)
        accounts.bootstrap("chief", "example passphrase for test fixtures only")
        catalog = ResourceCatalog(self.root, accounts)

        def manage(action, id_):
            return accounts.manage("chief", {"action": action, "id": id_, "name": id_})

        manage("create_workspace", "working")
        file = catalog.upload("test", b"a", "working", "chief")
        catalog.change("file", file["id"], "archive", user="chief", workspace="working", admin=True)
        with self.assertRaisesRegex(ValueError, "still owns resources"):
            manage("delete_workspace", "working")
        catalog.change("file", file["id"], "purge", user="chief", workspace="working", admin=True)
        manage("delete_workspace", "working")
        with self.assertRaises(ScopeDenied):
            catalog.record("scene", "late", "working", "chief")
        with self.assertRaises(ScopeDenied):
            catalog.upload("late", b"", "working", "chief")

        # Both requests are valid when they start. Exactly one may commit, whichever owns the writer lock first.
        manage("create_workspace", "racing")
        start = Barrier(2)

        def race(fn):
            start.wait()
            try:
                fn()
            except (ValueError, ScopeDenied):
                return False
            return True

        with ThreadPoolExecutor(max_workers=2) as pool:
            a = pool.submit(race, lambda: catalog.record("run", "native", "racing", "chief"))
            b = pool.submit(race, lambda: manage("delete_workspace", "racing"))
            published, retired = a.result(), b.result()
        self.assertNotEqual(published, retired)
        self.assertEqual(catalog.has_resources("racing"), accounts.valid_owner("racing", "chief"))

    def test_file_capacity_and_admin_purge(self):
        a, admin = actor(), actor("admin", "legacy", admin=True)
        with patch("resource_catalog.limits", return_value={**limits(), "workspace_file_limit": 1}):
            first = self.management(a, "/api/access/files?name=a", "POST", b"test").body["file"]
            second = lambda: self.management(a, "/api/access/files?name=b", "POST", b"x").status
            op = lambda p, action: self.management(
                p, "/api/access/resources", "POST", dict(kind="file", id=first["id"], action=action)
            ).status
            self.assertEqual(second(), 409)
            self.assertEqual(op(admin, "purge"), 403)
            self.assertEqual(op(a, "archive"), 200)
            self.assertEqual(second(), 409)
            self.assertEqual(op(a, "purge"), 403)
            self.assertEqual(op(admin, "purge"), 200)
            self.assertEqual(second(), 201)

    def test_claim_exists_before_native_scene_publication(self):
        store = SceneStore(self.root)
        snapshot = {"name": "Independent", "objects": []}
        observed = []

        def register(identity):
            self.catalog.record("scene", identity, "alpha", "alice")
            observed.append(
                (
                    self.catalog.entry("scene", identity)["owner"],
                    (store.definitions / (identity + ".json")).exists(),
                )
            )

        first, _ = store.library.save(snapshot, workspace="alpha", on_create=register)

        def unexpected(identity):
            self.fail("A duplicate must never reassign the original creator.")

        repeated, _ = store.library.save(snapshot, workspace="alpha", on_create=unexpected)
        self.assertEqual(first, repeated)
        self.assertEqual(observed, [("alice", False)])

    def test_unlisted_scene_snapshot_is_private_until_a_successful_retry(self):
        from dozo.scenes.store import publish
        store = SceneStore(self.root)
        store.library.read()
        body = {"name": "Interrupted", "objects": []}

        def interrupt(path, value, **options):
            if path == store.library.path:
                self.assertTrue(self.catalog.has_resources("alpha"))
                raise OSError("Cannot replace scene index")
            publish(path, value, **options)

        with patch("dozo.scenes.library.publish", interrupt):
            self.assertEqual(self.scene(actor(), "/api/scenes", "POST", body).status, 503)
        identity = next(store.definitions.glob("scene-*.json")).stem
        self.assertFalse(self.catalog.has_resources("alpha"))
        self.assertEqual(self.catalog.entry("scene", identity)["publication"], "failed")
        for user in (actor(), actor("bob", "beta"), actor("admin", "legacy", admin=True)):
            self.assertEqual(self.scene(user, "/api/scenes/" + identity + "/definition.json").status, 404)
        saved = self.scene(actor(), "/api/scenes", "POST", body)
        self.assertEqual((saved.status, saved.body["id"]), (201, identity))
        self.assertTrue(self.catalog.has_resources("alpha"))
        self.assertEqual(self.scene(actor(role="viewer"), "/api/scenes/" + identity).status, 200)
        self.assertEqual(self.scene(actor("bob", "beta"), "/api/scenes/" + identity).status, 404)

    def test_arena_requires_both_the_benchmark_and_its_parent_in_the_workspace(self):
        from preview_server import Handler
        from research_api import serve_research
        ids = ["vla-" + str(i) * 32 for i in range(1, 6)]
        for key, workspace, owner in zip(ids, ("alpha", "alpha", "beta", "beta", "beta"),
                                          ("alice", "alice", "bob", "bob", "bob")):
            self.catalog.record("vla", key, workspace, owner)
        for i, key in enumerate(ids):
            folder = self.root / "var/dozo/vla/runs" / key
            folder.mkdir(parents=True)
            if i in (0, 2):
                job = dict(id=key, kind="finetune", state="completed", recipe="openvla-lora", created_at=i)
            else:
                job = dict(id=key, kind="benchmark", state="completed", suite="libero-spatial-smoke",
                           parent_id=ids[2] if i == 3 else ids[0], updated_at=i)
                (folder / "benchmark.json").write_text(json.dumps({"kind":"native","episodes":2,"metrics":{"success_rate":0}}))
            (folder / "job.json").write_text(json.dumps({**job, "created_at":i, "has_checkpoint":False}))
        for principal, allowed, edit in ((actor(role="viewer"), ids[1], False),
                                         (actor("bob", "beta"), ids[3], True)):
            index_path = "/api/training/vla"
            registry = Request(self.root, index_path + "?view=registry", "GET")
            self.assertTrue(scope.authorize(registry, index_path, principal, principal["workspace"]))
            serve_research(registry, index_path)
            self.assertEqual(registry.status, 200)
            self.assertEqual({r["id"] for r in registry.body["runs"]}, {allowed, ids[2 if edit else 0]})
            req = Request(self.root, "/api/arena", "GET")
            self.assertTrue(scope.authorize(req, req.path, principal, principal["workspace"]))
            Handler.arena_overview(req)
            self.assertEqual(req.status, 200)
            self.assertEqual([r["run_id"] for r in req.body["lab"]], [allowed])
            self.assertEqual(req.body["operator"], edit)
            managed = {row["id"] for row in scope.managed_rows(req.resource_scope, {"vla"})}
            self.assertIn(allowed, managed)
            self.assertNotIn(ids[4], managed)
            other = Request(self.root, "/api/training/vla/runs/" + ids[1 if edit else 3] + "/files/benchmark", "GET")
            self.assertFalse(scope.authorize(other, other.path, principal, principal["workspace"]))
            self.assertEqual(other.status, 404)
            hidden_parent = Request(self.root, "/api/training/vla/runs/" + ids[4] + "/files/benchmark", "GET")
            self.assertFalse(scope.authorize(hidden_parent, hidden_parent.path, principal, principal["workspace"]))
            self.assertEqual(hidden_parent.status, 404)
            if edit:
                cancel = Request(self.root, "/api/training/vla/runs/" + ids[4] + "/cancel", "POST")
                self.assertFalse(scope.authorize(cancel, cancel.path, principal, principal["workspace"]))
                self.assertEqual(cancel.status, 404)

        # Review returns the same scoped snapshot as a read, including the actor's controls.
        decisions = {"decisions": [{"id": "seed:1", "accept": True}]}
        for principal, expected_status in ((actor("chief", admin=True), 200), (actor(), 403)):
            req = Request(self.root, "/api/arena/review", "POST", decisions)
            req.actor = principal
            self.assertTrue(scope.authorize(req, req.path, principal, principal["workspace"]))
            Handler.arena_write(req)
            self.assertEqual(req.status, expected_status)
            if expected_status == 200:
                read = Request(self.root, "/api/arena", "GET")
                self.assertTrue(scope.authorize(read, read.path, principal, principal["workspace"]))
                Handler.arena_overview(read)
                self.assertTrue(req.body["operator"] and req.body["can_review"])
                self.assertEqual(req.body["lab"], read.body["lab"])
                self.assertEqual([c["id"] for c in req.body["checkpoints"]], [ids[0]])
                self.assertEqual([r["run_id"] for r in req.body["lab"]], [ids[1]])

    def test_grants_do_not_leak_across_archives_or_workspaces(self):
        ids = ["train-" + str(i) * 32 for i in range(1, 5)]
        for key, w in zip(ids[:3], ("alpha", "alpha", "beta")):
            self.catalog.record("training", key, w, "alice")
        self.catalog.change("training", ids[1], "archive", user="alice", workspace="alpha")
        for principal, visible in (
            (actor(), [ids[0]]),
            (actor("bob", "beta"), [ids[2]]),
            (actor("admin", "legacy", admin=True), [ids[3]]),
        ):
            req = Request(self.root, "/api/training/jobs", "GET")
            self.assertTrue(scope.authorize(req, req.path, principal, principal["workspace"]))
            items = scope.visible_rows(req, "training", [{"id": i} for i in ids])
            self.assertEqual([r["id"] for r in items], visible)
            inclusive, selected = req.resource_scope.selection("training")
            self.assertEqual([i for i in ids if ((i in selected) == inclusive)], visible)

    def test_job_lists_name_each_visible_row_owner(self):
        mine, theirs, other = ("train-" + str(i) * 32 for i in range(1, 4))
        self.catalog.record("training", mine, "alpha", "alice")
        self.catalog.record("training", theirs, "alpha", "carol")
        self.catalog.record("training", other, "beta", "bob")
        rows = {"jobs": [{"id": i, "state": "running"} for i in (mine, theirs, other)], "recipes": []}
        for principal in (actor(), actor(role="viewer")):
            req = Request(self.root, "/api/training/jobs?view=registry", "GET")
            self.assertTrue(scope.authorize(req, "/api/training/jobs", principal, principal["workspace"]))
            req.json_reply(200, rows)
            self.assertEqual([(r["id"], r["owner"]) for r in req.body["jobs"]], [(mine, "alice"), (theirs, "carol")])
        # Other lists are filtered as before and gain no owner field.
        self.catalog.record("dataset", "ds-" + "1" * 32, "alpha", "alice")
        req = Request(self.root, "/api/data/versions", "GET")
        self.assertTrue(scope.authorize(req, req.path, actor(), "alpha"))
        req.json_reply(200, {"versions": [{"id": "ds-" + "1" * 32}]})
        self.assertEqual(req.body["versions"], [{"id": "ds-" + "1" * 32}])

    def test_legacy_assignment_and_input_scopes(self):
        admin, a, b = actor("admin", "legacy", admin=True), actor(), actor("bob", "beta")
        scene = SceneStore(self.root).save(dict(name="Existing", objects=[]))
        body = dict(action="assign", kind="scene", id=scene["id"], workspace="alpha", owner="alice")
        self.assertEqual(self.management(a, "/api/access/resources", "POST", body).status, 403)
        self.assertEqual(
            self.management(admin, "/api/access/resources", "POST", dict(body, owner="bob")).status, 400
        )
        self.assertEqual(self.management(admin, "/api/access/resources", "POST", body).status, 200)
        self.assertEqual(self.scene(a, "/api/scenes/" + scene["id"]).status, 200)
        self.assertEqual(self.scene(b, "/api/scenes/" + scene["id"]).status, 404)
        b_req = Request(self.root, "/api/scenes/runs", "POST")
        self.assertTrue(scope.authorize(b_req, b_req.path, b, b["workspace"]))
        with self.assertRaises(scope.ScopeDenied):
            scope.dependencies(b_req, b_req.path, {"scene_id": scene["id"]})
        self.assertFalse(scope.check_launch(b_req, "workcell"))
        self.assertEqual(b_req.status, 403)

    def test_file_edits_recheck_revoked_roles_before_commit(self):
        accounts = Accounts(self.root)
        accounts.bootstrap("chief", "example passphrase for test fixtures only")
        accounts.manage("chief", dict(action="create_workspace", id="lab", name="Lab"))
        accounts.manage("chief", dict(action="create_account", user="member", password="temporary member password"))
        grant = dict(action="grant_workspace", id="lab", subject_type="user", subject="member")
        accounts.manage("chief", {**grant, "role": "editor"})
        catalog = ResourceCatalog(self.root, accounts)
        row = catalog.upload("dataset notes.txt", b"notes", "lab", "member")
        accounts.manage("chief", {**grant, "role": "viewer"})
        for action, stale_admin in (("rename", False), ("archive", True)):
            with self.assertRaises(ScopeDenied):
                catalog.change("file", row["id"], action, user="member", workspace="lab",
                               name="changed", admin=stale_admin)
        name, _, data = catalog.download(row["id"], "lab", include_content=True)
        self.assertEqual((name, data), ("dataset notes.txt", b"notes"))

    def test_linked_native_inputs_must_still_be_readable(self):
        from research_api import serve_research, source_media

        a = actor(role="viewer")
        dataset = "ds-" + "1" * 32
        job = "train-" + "2" * 32
        run = "web-mujoco-" + "3" * 12
        self.catalog.record("dataset", dataset, "alpha", "alice")
        self.catalog.record("training", job, "alpha", "alice")
        self.catalog.record("run", run, "beta", "bob")

        frame = f"/api/data/versions/{dataset}/sources/{run}/frames/0/cam_high"
        req = Request(self.root, frame, "GET")
        self.assertTrue(scope.authorize(req, frame, a, "alpha"))
        with patch("research_api.step_frame") as read:
            serve_research(req, frame)
            self.assertEqual(req.status, 404)
            read.assert_not_called()
        media = source_media(self.root, {"run_id": run}, set(), req.resource_scope)
        self.assertFalse(any(media[k] for k in ("step_frames", "still", "replay", "cameras")))

        self.catalog.change("dataset", dataset, "archive", user="alice", workspace="alpha")
        path = f"/api/training/jobs/{job}/prediction"
        req = Request(self.root, path + f"?run_id={run}&offset=0", "GET")
        self.assertTrue(scope.authorize(req, path, a, "alpha"))
        with patch("research_api.TrainingQueue") as queue:
            queue.return_value.get.return_value = {"id": job, "version_id": dataset, "state": "completed"}
            serve_research(req, path)
            self.assertEqual(req.status, 404)
            queue.return_value.checkpoint_bytes.assert_not_called()

        from dozo.core.research_config import research_config
        retry = f"/api/training/jobs/{job}/retry"
        req = Request(self.root, retry, "POST", {})
        req.headers["X-Dozo-Config"] = research_config().revision
        self.assertTrue(scope.authorize(req, retry, actor(), "alpha"))
        with patch("research_api.TrainingQueue") as queue:
            queue.return_value.get.return_value = {"id": job, "version_id": dataset, "state": "failed"}
            serve_research(req, retry, writing=True)
            self.assertEqual(req.status, 404)
            queue.return_value.retry.assert_not_called()

    def test_physical_observations_publish_only_to_private_legacy_or_workcell(self):
        self.enterContext(patch("hardware_registry.initial_admission", return_value=dict(
            workcell=True, camera=True, arm_A=True, arm_B=True)))
        authority = Accounts(self.root)
        for workspace, admin, expected in (("alpha", True, False), ("legacy", True, True),
                                           ("workcell", True, True), ("workcell", False, True)):
            principal = actor("operator", workspace, admin=admin)
            req = Request(self.root, "/api/launch", "POST")
            req.server.accounts = authority
            self.assertTrue(scope.authorize(req, req.path, principal, workspace))
            self.assertEqual(scope.check_launch(req, "workcell"), expected)
            self.assertTrue(scope.check_launch(req, "mujoco"))

    def test_simultaneous_ownership_cannot_mutate_an_existing_grant(self):
        def claim(workspace):
            try:
                self.catalog.record("run", "native-run", workspace, workspace)
                return True
            except scope.ScopeDenied:
                return False

        with ThreadPoolExecutor(max_workers=2) as pool:
            self.assertEqual(sorted(pool.map(claim, ("alpha", "beta"))), [False, True])
        row = self.catalog.entry("run", "native-run")
        self.assertEqual(row["workspace"], row["owner"])


class FoundationRegistrationScopeTests(unittest.TestCase):
    def test_workspace_editors_register_foundation_datasets_and_viewers_cannot(self):
        with tempfile.TemporaryDirectory() as root:
            path = "/api/training/foundation/datasets"
            editor = Request(Path(root), path, "POST", {})
            self.assertTrue(scope.authorize(editor, path, actor(), "alpha"))
            viewer = Request(Path(root), path, "POST", {})
            self.assertFalse(scope.authorize(viewer, path, actor(role="viewer"), "alpha"))
            self.assertEqual(viewer.status, 403)
