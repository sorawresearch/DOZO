"""Research assistant over the authenticated gateway: members chat, editors set keys and workspace
settings, keys never come back, and conversations stay with their account and workspace."""
import json
import os
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import test_workcell_entry as fixture


def start_with_providers_on(test):
    """Start from a workspace that turned on the providers these tests use. Providers now ship off."""
    from dozo.assistant import store
    defaults = store.profile()["workspace_defaults"]["providers"]
    for name in ("anthropic", "openai", "flock", "claude-code", "codex"):
        patcher = patch.dict(defaults[name], {"enabled": True})
        patcher.start()
        test.addCleanup(patcher.stop)


class AssistantGatewayTest(unittest.TestCase):
    setUp = fixture.WorkcellEntryTest.setUp
    call = fixture.WorkcellEntryTest.call

    def request(self, suffix, token, data=None, workspace="bench", headers=None):
        status, _, body = self.call(self.research, "/api/ra/" + suffix, "GET" if data is None else "POST", token=token, data=data,
                                    headers={"X-Workcell-Action": "assistant", "X-Dozo-Workspace": workspace, **(headers or {})})
        return status, json.loads(body or b"{}")

    def test_roles_keys_and_private_conversations(self):
        start_with_providers_on(self)
        auth = self.research.accounts
        auth.manage("admin", {"action": "create_workspace", "id": "bench", "name": "Benchmark lab"})
        auth.manage("admin", {"action": "create_workspace", "id": "other", "name": "Other lab"})
        tokens = {}
        for user, role in (("reader", "viewer"), ("curator", "editor")):
            auth.manage("admin", {"action": "create_account", "user": user, "password": "temporary test password"})
            auth.manage("admin", {"action": "grant_workspace", "id": "bench", "subject_type": "user", "subject": user, "role": role})
            tokens[user] = auth.sign_in(user, "temporary test password")["token"]
            auth.select_workspace(tokens[user], "bench")
        reader, curator = tokens["reader"], tokens["curator"]

        discovery_patch = patch("dozo.assistant.model_catalog.fetch", return_value=["test-model", "second-model"])
        discovery = discovery_patch.start()
        self.addCleanup(discovery_patch.stop)
        status, settings = self.request("settings", reader)
        discovery.assert_not_called()
        self.assertEqual(status, 200)
        self.assertFalse(settings["editor"])
        team = settings["workspace"]
        self.assertEqual(self.request("settings", reader, {"scope": "account", "values": {}, "revision": 0})[0], 400)
        self.assertEqual(self.request("settings", reader, {"changes": {"workspace": {"values": team["values"], "revision": 0}}})[0], 403)
        self.assertEqual(self.request("keys", reader, {"provider": "anthropic", "key": "sk-ant-reader"})[0], 403)
        with patch("ra_api._public_settings", side_effect=AssertionError("The launcher must not load the full catalog")):
            self.assertEqual(self.request("launcher", reader), (200, settings["personal"]))
            # GET requests use the account’s active workspace even with an unrelated write-intent header.
            self.assertEqual(self.request("launcher", reader, workspace="unassigned"), (200, settings["personal"]))
        mine = json.loads(json.dumps(settings["personal"]["values"]))
        mine["models"]["chat"]["effort"] = "low"
        self.assertEqual(self.request("models/refresh", reader, {"provider": "flock"})[0], 403)
        self.assertEqual(self.request("settings", reader, {"changes": {"account": {"values": mine, "revision": 0}}})[0], 200)
        self.assertEqual(self.request("settings", reader, {"changes": {"account": {"values": mine, "revision": 0}}})[0], 409)
        self.assertEqual(self.request("settings", reader, {"changes": {"account": {"values": mine, "revision": 1}}},
                                      headers={"X-Workcell-Action": ""})[0], 403)

        status, saved = self.request("keys", curator, {"provider": "anthropic", "key": "sk-ant-curator-9z9z"})
        self.assertEqual((status, saved["keys"]["anthropic"]["hint"]), (200, "9z9z"))
        for token in (reader, curator):
            raw = self.call(self.research, "/api/ra/settings", "GET", token=token, headers={"X-Dozo-Workspace": "bench"})[2]
            self.assertNotIn(b"sk-ant-curator", raw)

        status, session = self.request("sessions", reader, {"title": "Reader's question", "origin": "window"})
        self.assertEqual(status, 200)
        turns = "sessions/" + session["id"] + "/turns"
        prompt = {"text": "Hello", "place": "window"}
        with patch.dict(os.environ, {"DOZO_RA_FAUX": ""}), patch("ra_api.runner.start") as start:
            status, error = self.request(turns, reader, prompt)
            self.assertEqual(status, 400)
            self.assertIn("Choose a model enabled", error["error"])
            start.assert_not_called()
            key = "flock-fixture-workspace-key"
            status, saved = self.request("keys", curator, {"provider": "flock", "key": key})
            self.assertEqual((status, saved["keys"]["flock"]["set"]), (200, True))
            self.assertNotIn(key, json.dumps(self.request("settings", reader)[1]))
            self.assertEqual(saved["providers"]["flock"]["models"], ["test-model", "second-model"])
            mine["models"]["window"] = {"provider": "flock", "model": "test-model"}
            self.assertEqual(self.request("settings", reader, {"changes": {"account": {"values": mine, "revision": 1}}})[0], 400)
            team["values"]["enabled_models"] = {"flock": ["test-model", "second-model"]}
            self.assertEqual(self.request("settings", curator, {"changes": {"workspace": {"values": team["values"], "revision": 0}}})[0], 200)
            self.assertEqual(self.request("settings", reader, {"changes": {"account": {"values": mine, "revision": 1}}})[0], 200)
            self.assertEqual(self.request("models/refresh", curator, {"provider": "flock"})[0], 200)
            self.assertEqual(discovery.call_count, 3)
            with patch("ra_api.runner.status", return_value={"ready": True}):
                self.assertEqual(self.request(turns, reader, prompt)[0], 202)
            start.assert_called_once()
            self.assertEqual((start.call_args.args[-1].provider, start.call_args.args[-1].key), ("flock", key))
        self.assertEqual(self.request("sessions/" + session["id"], curator)[0], 404)
        with patch("ra_api.runner.live") as live:
            for action in ("delete", "stop", "approvals"):
                self.assertEqual(self.request("sessions/" + session["id"] + "/" + action, curator, {})[0], 404)
            live.assert_not_called()
        self.assertEqual([s["id"] for s in self.request("sessions", reader)[1]["sessions"]], [session["id"]])
        self.assertEqual(self.request("sessions", curator)[1]["sessions"], [])
        status, events = self.request("sessions/" + session["id"] + "?after=0", reader)
        self.assertEqual((status, events["state"], events["events"]), (200, "idle", []))
        from dozo.assistant.runner import TurnUpdates
        self.assertIsNone(events["active_user_seq"])
        active = SimpleNamespace(active_user_seq=None, updates=TurnUpdates(), partial={"text": "", "thinking": ""})
        with patch("ra_api.runner.live", return_value=active):
            path = "sessions/" + session["id"] + "?after=0"
            self.assertEqual(self.request(path + "&wait=5", reader)[0], 400)
            pending = self.request(path, reader)[1]
            self.assertIsNone(pending["active_user_seq"])
            revision = pending["revision"]
            active.active_user_seq = 7
            active.partial["text"] = "Partial reply"
            active.updates.notify(delta=True)
            with patch.object(active.updates.condition, "wait", side_effect=AssertionError("Missed a token update")):
                status, update = self.request(path + f"&since={revision}&wait=5", reader)
            self.assertEqual(update["active_user_seq"], 7)
            self.assertEqual((status, update["partial"]["text"], update["revision"]), (200, "Partial reply", revision + 1))
        self.assertEqual(self.request("sessions/" + session["id"] + "/turns", reader, {"text": "", "place": "chat"})[0], 400)
        self.assertEqual(self.request("sessions", reader, {"title": "Elsewhere"}, workspace="other")[0], 409)

    def test_local_and_plan_discovery_are_independent(self):
        auth = self.research.accounts
        auth.manage("admin", {"action": "create_workspace", "id": "bench", "name": "Benchmark lab"})
        auth.select_workspace(self.admin, "bench")
        settings = self.request("settings", self.admin)[1]
        self.assertEqual(self.request("plan-access", self.admin, {
            "engine": "codex", "accounts": ["admin"], "revision": settings["plan_access"]["revision"]})[0], 200)
        endpoints = settings["local_endpoints"]
        self.assertEqual(self.request("keys", self.admin, {
            "provider": "local", "key": "test-endpoint-key", "endpoint": endpoints[1]})[0], 200)

        def scan(approved, key_for):
            self.assertEqual(approved, endpoints)
            for endpoint in approved:
                self.assertEqual(key_for(endpoint), "test-endpoint-key" if endpoint == endpoints[1] else None)
            return [{"endpoint": endpoint} for endpoint in approved]

        with patch("ra_api.local_servers.scan", side_effect=scan) as local, \
                patch("ra_api.plans.status", return_value={"installed": False}) as status:
            self.assertEqual(self.request("sources?kind=other", self.admin)[0], 400)
            self.assertEqual(self.request("sources?kind=local", self.admin),
                             (200, {"local": [{"endpoint": endpoint} for endpoint in endpoints]}))
            status.assert_not_called()
            code, answer = self.request("sources?kind=plans", self.admin)
            self.assertEqual((code, set(answer)), (200, {"plans"}))
            self.assertFalse(answer["plans"]["claude-code"]["allowed"])
            self.assertTrue(answer["plans"]["codex"]["allowed"])
            status.assert_called_once_with("codex")
            local.assert_called_once()

    def test_site_administrator_opens_plans_to_accounts(self):
        auth = self.research.accounts
        for workspace in ("bench", "other"):
            auth.manage("admin", {"action": "create_workspace", "id": workspace, "name": workspace})
        tokens = {}
        for user, workspace in (("curator", "bench"), ("outsider", "other")):
            auth.manage("admin", {"action": "create_account", "user": user, "password": "temporary test password"})
            auth.manage("admin", {"action": "grant_workspace", "id": workspace, "subject_type": "user", "subject": user, "role": "editor"})
            tokens[user] = auth.sign_in(user, "temporary test password")["token"]
            auth.select_workspace(tokens[user], workspace)
        auth.select_workspace(self.admin, "bench")
        curator, outsider = tokens["curator"], tokens["outsider"]

        status, mine = self.request("settings", curator)
        self.assertEqual((status, mine["plans"]["codex"], mine["plan_access"]), (200, {"allowed": False}, None))
        status, admin = self.request("settings", self.admin)
        access = admin["plan_access"]
        self.assertEqual((status, access["accounts"], access["profile"]), (200, {"claude-code": [], "codex": []},
                                                                           {"claude-code": [], "codex": []}))
        grant = {"engine": "codex", "accounts": ["curator"], "revision": access["revision"]}
        # Workspace editors, here or in another workspace, cannot open a plan.
        for token, workspace in ((curator, "bench"), (outsider, "other")):
            status, error = self.request("plan-access", token, grant, workspace=workspace)
            self.assertEqual(status, 403)
            self.assertIn("site administrator", error["error"])
        self.assertFalse(self.request("settings", curator)[1]["plans"]["codex"]["allowed"])
        self.assertEqual(self.request("plan-access", self.admin, {**grant, "accounts": ["nobody"]})[0], 400)
        self.assertEqual(self.request("plan-access", self.admin, {**grant, "extra": True})[0], 400)
        self.assertEqual(self.request("plan-access", self.admin, grant, headers={"X-Workcell-Action": ""})[0], 403)
        status, saved = self.request("plan-access", self.admin, grant)
        self.assertEqual((status, saved["plan_access"]["accounts"]["codex"]), (200, ["curator"]))
        self.assertEqual(self.request("plan-access", self.admin, grant)[0], 409)
        self.assertTrue(self.request("settings", curator)[1]["plans"]["codex"]["allowed"])
        self.assertTrue(self.request("sources", curator)[1]["plans"]["codex"]["allowed"])
        self.assertFalse(self.request("settings", curator)[1]["plans"]["claude-code"]["allowed"])
        self.assertFalse(self.request("settings", outsider, workspace="other")[1]["plans"]["codex"]["allowed"])
        self.assertFalse(saved["plans"]["codex"]["allowed"], "the administrator opened it to curator only")
        # The grant belongs to the account, so it follows the account into any workspace it works in.
        revision = saved["plan_access"]["revision"]
        status, saved = self.request("plan-access", self.admin, {"engine": "codex", "accounts": ["curator", "outsider"], "revision": revision})
        self.assertEqual(status, 200)
        self.assertTrue(self.request("settings", outsider, workspace="other")[1]["plans"]["codex"]["allowed"])
        with auth.transaction(write=False) as db:
            actions = [tuple(r) for r in db.execute("SELECT actor,action,target FROM audit WHERE action='assistant_plan_access'")]
        self.assertEqual(actions, [("admin", "assistant_plan_access", "codex"), ("admin", "assistant_plan_access", "codex")])

    def test_plan_access_rechecks_session_and_serializes_account_changes(self):
        import sqlite3
        from contextlib import closing
        from dozo.assistant import store
        from ra_api import _body

        auth = self.research.accounts
        auth.manage("admin", {"action": "create_workspace", "id": "bench", "name": "Benchmark lab"})
        auth.select_workspace(self.admin, "bench")
        before = store.plan_access(self.root)
        grant = {"engine": "codex", "accounts": ["admin"], "revision": before["revision"]}

        def revoke(handler):
            auth.manage("admin", {"action": "revoke_sessions", "user": "admin"})
            return _body(handler)

        with patch("ra_api._body", revoke):
            self.assertEqual(self.request("plan-access", self.admin, grant)[0], 403)
        self.assertEqual(store.plan_access(self.root), before)
        self.assertFalse(any(row["action"] == "assistant_plan_access" for row in auth.directory("admin")["audit"]))

        token = auth.sign_in("admin", "temporary test password")["token"]
        auth.select_workspace(token, "bench")
        save = store.save_plan_access

        def save_while_authorized(*args):
            # A concurrent demotion must wait until the grant has been saved.
            with closing(sqlite3.connect(auth.db_path, timeout=0)) as other:
                with self.assertRaises(sqlite3.OperationalError) as busy:
                    other.execute("BEGIN IMMEDIATE")
                self.assertEqual(busy.exception.sqlite_errorcode, sqlite3.SQLITE_BUSY)
            return save(*args)

        with patch.object(store, "save_plan_access", save_while_authorized):
            status, saved = self.request("plan-access", token, grant)
        self.assertEqual((status, saved["plan_access"]["accounts"]["codex"]), (200, ["admin"]))

    def test_workspace_artifacts_are_audited_and_isolated(self):
        import ra_api
        from ra_resources import workspace_operation
        from workspace_scope import Scope
        auth = self.research.accounts
        actor = "admin"
        for name in ("labone", "labtwo"):
            auth.manage(actor, {"action": "create_workspace", "id": name, "name": name})
        def scoped(workspace):
            return Scope(SimpleNamespace(server=self.research), {"user": actor, "admin": True}, workspace)
        one, two = scoped("labone"), scoped("labtwo")
        first = json.loads(workspace_operation(one, "workspace_write_text", name="summarize.py", content="print(1)\n")["text"])
        second = json.loads(workspace_operation(one, "workspace_write_text", name="summarize.py", content="print(2)\n",
                                                source_file_id=first["id"], expected_sha256=first["sha256"])["text"])
        self.assertNotEqual(first["id"], second["id"])
        self.assertEqual(second["source_file_id"], first["id"])
        self.assertEqual(json.loads(workspace_operation(one, "workspace_read_text", file_id=first["id"])["text"])["content"], "print(1)\n")
        with self.assertRaisesRegex(ValueError, "digest"):
            workspace_operation(one, "workspace_write_text", name="bad.py", content="", source_file_id=first["id"], expected_sha256="bad")
        with self.assertRaises(PermissionError):
            workspace_operation(two, "workspace_read_text", file_id=first["id"])
        with self.assertRaises(PermissionError):
            workspace_operation(two, "workspace_manage_file", file_id=first["id"], action="archive")
        self.assertEqual(json.loads(workspace_operation(two, "workspace_resources")["text"]), [])
        workspace_operation(one, "workspace_manage_file", file_id=second["id"], action="rename", name="analysis.py")
        workspace_operation(one, "workspace_manage_file", file_id=second["id"], action="archive")
        with self.assertRaises(PermissionError):
            workspace_operation(one, "workspace_read_text", file_id=second["id"])
        workspace_operation(one, "workspace_manage_file", file_id=second["id"], action="restore")
        self.assertEqual(json.loads(workspace_operation(one, "workspace_read_text", file_id=second["id"])["text"])["name"], "analysis.py")
        self.assertEqual([r["action"] for r in one.catalog.audit() if r["object_id"] == second["id"]], ["restore", "archive", "rename", "upload"])
        options = {"enabled": True, "tables": False, "selection": False}
        captured = ra_api._context({"label": "Model arena", "items": [], "selection": "private", "tables": [{}], "url": "?key=private"}, options)
        self.assertEqual(captured, {"label": "Model arena", "items": []})


if __name__ == "__main__":
    unittest.main()
