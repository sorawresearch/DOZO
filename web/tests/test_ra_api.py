"""Research assistant over the authenticated gateway: members chat, editors set keys and workspace
settings, keys never come back, and conversations stay with their account and workspace."""
import json
import os
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import test_workcell_entry as fixture


class AssistantGatewayTest(unittest.TestCase):
    setUp = fixture.WorkcellEntryTest.setUp
    call = fixture.WorkcellEntryTest.call

    def request(self, suffix, token, data=None, workspace="bench", headers=None):
        status, _, body = self.call(self.research, "/api/ra/" + suffix, "GET" if data is None else "POST", token=token, data=data,
                                    headers={"X-Workcell-Action": "assistant", "X-Dozo-Workspace": workspace, **(headers or {})})
        return status, json.loads(body or b"{}")

    def test_roles_keys_and_private_conversations(self):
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
        active = SimpleNamespace(updates=TurnUpdates(), partial={"text": "", "thinking": ""})
        with patch("ra_api.runner.live", return_value=active):
            path = "sessions/" + session["id"] + "?after=0"
            self.assertEqual(self.request(path + "&wait=5", reader)[0], 400)
            revision = self.request(path, reader)[1]["revision"]
            active.partial["text"] = "Partial reply"
            active.updates.notify(delta=True)
            with patch.object(active.updates.condition, "wait", side_effect=AssertionError("Missed a token update")):
                status, update = self.request(path + f"&since={revision}&wait=5", reader)
            self.assertEqual((status, update["partial"]["text"], update["revision"]), (200, "Partial reply", revision + 1))
        self.assertEqual(self.request("sessions/" + session["id"] + "/turns", reader, {"text": "", "place": "chat"})[0], 400)
        self.assertEqual(self.request("sessions", reader, {"title": "Elsewhere"}, workspace="other")[0], 409)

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
