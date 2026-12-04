"""Research assistant: settings scopes and revisions, write-only keys, private conversations, and turns
through the real pi agent worker with a scripted model, including approvals and role limits."""
import json
import os
from pathlib import Path
import shutil
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from dozo.assistant import conversations, runner, store, tools

WORKER = Path(__file__).resolve().parents[1] / "dozo/assistant/runtime/ra-worker.mjs"
SCRIPT = [
    {"when": "LIBERO", "steps": [
        [{"thinking": "Look up the results."}, {"tool": "arena_results", "args": {"model": "pi0.5", "benchmark": "libero"}}],
        [{"tool": "present", "args": {"kind": "chart.bar", "title": "π0.5", "data": {"bars": [{"label": "Long", "value": 92.4}]}}}],
        [{"text": "π0.5 reaches **96.85%**."}]]},
    {"when": "refresh", "steps": [[{"tool": "arena_refresh", "args": {}}], [{"text": "Done."}]]},
    {"when": "bad part", "steps": [[{"tool": "present", "args": {"kind": "table", "data": {"columns": ["a", "b"], "rows": [[1]]}}}], [{"text": "Could not show it."}]]},
]


class SettingsTest(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)

    def test_launcher_figure_requires_complete_scoped_settings(self):
        values = store.personal_settings(self.root, "alex", "lab")["values"]
        self.assertEqual(values["launcher"].pop("mark"), "arm")
        with self.assertRaisesRegex(ValueError, "launcher"):
            store.save_batch(self.root, "alex", "lab", {"account": {"values": values, "revision": 0}})
        values["launcher"]["mark"] = "antenna"
        saved = store.save_batch(self.root, "alex", "lab", {"account": {"values": values, "revision": 0}})["personal"]
        self.assertEqual(saved["values"]["launcher"]["mark"], "antenna")
        for user, workspace in (("ana", "lab"), ("alex", "other")):
            self.assertEqual(store.personal_settings(self.root, user, workspace)["values"]["launcher"]["mark"], "arm")
        values["launcher"]["mark"] = "unregistered"
        with self.assertRaises(ValueError):
            store.save_batch(self.root, "alex", "lab", {"account": {"values": values, "revision": 1}})
        self.assertEqual(store.personal_settings(self.root, "alex", "lab")["revision"], 1)

    def test_scopes_revisions_and_validation(self):
        first = store.settings(self.root, "alex", "lab")
        self.assertEqual(first["workspace"]["revision"], 0)
        values = {**first["personal"]["values"], "thinking": "high"}
        saved = store.save_batch(self.root, "alex", "lab", {"account": {"values": values, "revision": 0}})
        self.assertEqual(saved["personal"]["values"]["thinking"], "high")
        self.assertEqual(store.settings(self.root, "ana", "lab")["personal"]["values"]["thinking"], "medium")
        with self.assertRaises(RuntimeError):
            store.save_batch(self.root, "alex", "lab", {"account": {"values": values, "revision": 0}})
        team = {**first["workspace"]["values"], "tools": {**first["workspace"]["values"]["tools"], "web_fetch": "off"}}
        store.save_batch(self.root, "ana", "lab", {"workspace": {"values": team, "revision": 0}})
        self.assertEqual(store.settings(self.root, "alex", "lab")["workspace"]["values"]["tools"]["web_fetch"], "off")
        self.assertEqual(store.settings(self.root, "alex", "other")["workspace"]["values"]["tools"]["web_fetch"], "ask")
        for bad in ({"thinking": "max"}, {"surprise": 1}, {"models": {"chat": {"provider": "nobody", "model": "x"}}},
                    {"launcher": {"visible": "yes", "side": "right", "selection": True}}):
            with self.assertRaises(ValueError):
                store.save_batch(self.root, "alex", "lab", {"account": {"values": {**values, **bad}, "revision": 1}})
        team["providers"]["local"] = {"enabled": True, "base_url": "file:///etc"}
        with self.assertRaises(ValueError):
            store.save_batch(self.root, "ana", "lab", {"workspace": {"values": team, "revision": 1}})

    def test_keys_are_write_only_and_per_workspace(self):
        status = store.set_key(self.root, "ana", "lab", "anthropic", "sk-ant-secret-3f9a")
        self.assertEqual(status["anthropic"], {**status["anthropic"], "set": True, "hint": "3f9a"})
        self.assertNotIn("secret", json.dumps(status))
        self.assertEqual(store.provider_key(self.root, "lab", "anthropic"), "sk-ant-secret-3f9a")
        self.assertIsNone(store.provider_key(self.root, "other", "anthropic"))
        self.assertEqual(oct((store.home(self.root) / "keys.json").stat().st_mode & 0o777), "0o600")
        store.set_key(self.root, "ana", "lab", "anthropic", None)
        self.assertFalse(store.key_status(self.root, "lab")["anthropic"]["set"])
        with self.assertRaises(ValueError):
            store.set_key(self.root, "ana", "lab", "anthropic", "two words")

    def test_provider_settings_require_all_providers_and_restrict_endpoint_overrides(self):
        team = store.settings(self.root, "alex", "lab")["workspace"]["values"]
        flock = team["providers"].pop("flock")
        with self.assertRaisesRegex(ValueError, "every provider"):
            store.save_batch(self.root, "alex", "lab", {"workspace": {"values": team, "revision": 0}})
        team["providers"]["flock"] = {**flock, "base_url": "https://example.invalid/v1"}
        with self.assertRaisesRegex(ValueError, "workspace server URL"):
            store.save_batch(self.root, "alex", "lab", {"workspace": {"values": team, "revision": 0}})

    def test_listing_uses_small_private_summaries_after_restart_and_append(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            session = conversations.create(root, "user", "workspace", "Trial", "page")
            sid = session["id"]
            args = root, "user", "workspace"
            conversations.append(*args, sid, [{"type": "user", "text": "x" * 2_000_000}])
            with patch.object(conversations, "_read_summary", side_effect=AssertionError("Transcript was reopened")):
                self.assertEqual(conversations.sessions(*args, 0)[0]["messages"], 1)
                conversations.append(*args, sid, [{"type": "assistant", "model": "test"}])
                self.assertEqual(conversations.sessions(*args, 0)[0]["model"], "test")
                with patch.object(conversations, "read", side_effect=AssertionError("Whole transcript was read")), \
                        patch.object(conversations, "_tail", wraps=conversations._tail) as tail:
                    self.assertEqual(conversations.events_since(*args, sid, 2)[1], [])
                    self.assertEqual(tail.call_count, 0)
                    summary, delta = conversations.events_since(*args, sid, 1)
                    self.assertEqual([event["seq"] for event in delta], [2])
                    self.assertEqual(summary["cursor"], 2)
                    self.assertEqual(tail.call_count, 1)
            # Rebuild an externally changed receipt, then reuse the verified summary.
            path = conversations._file(*args, sid)
            with path.open("ab") as out:
                out.write(b'{"type":"user","text":"another message","at":10,"seq":3}\n')
            with patch.object(conversations, "_read_summary", wraps=conversations._read_summary) as reread:
                self.assertEqual(conversations.sessions(*args, 0)[0]["messages"], 2)
                self.assertEqual(conversations.sessions(*args, 0)[0]["messages"], 2)
                self.assertEqual(reread.call_count, 1)
            self.assertEqual(conversations.sessions(root, "viewer", "workspace", 0), [])
            self.assertEqual(conversations.sessions(root, "user", "other", 0), [])
            self.assertEqual(conversations.sessions(*args, 1), [])
            self.assertFalse(path.exists())

    def test_conversations_are_private_and_branch(self):
        mine = conversations.create(self.root, "alex", "lab", "Mine", "page")
        with self.assertRaises(KeyError):
            conversations.read(self.root, "ana", "lab", mine["id"])
        with self.assertRaises(KeyError):
            conversations.read(self.root, "alex", "other", mine["id"])
        with self.assertRaises(KeyError):
            conversations.read(self.root, "alex", "lab", "../../keys")
        stored = conversations.append(self.root, "alex", "lab", mine["id"], [{"type": "user", "text": "first"}, {"type": "turn", "state": "done"},
                                                                    {"type": "user", "text": "second"}])
        self.assertEqual([e["seq"] for e in stored], [1, 2, 3])
        branch, message = conversations.fork(self.root, "alex", "lab", mine["id"], 3)
        self.assertEqual(message["text"], "second")
        self.assertEqual([e["text"] for e in conversations.read(self.root, "alex", "lab", branch["id"])[1] if e["type"] == "user"], ["first"])
        self.assertEqual({s["id"] for s in conversations.sessions(self.root, "alex", "lab", 180)}, {mine["id"], branch["id"]})
        self.assertEqual(conversations.sessions(self.root, "ana", "lab", 180), [])


@unittest.skipUnless(shutil.which("node") and runner.source_dependencies_ready(WORKER.parent), "Node.js and the assistant runtime packages are required")
class TurnTest(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        script = self.root / "script.json"
        script.write_text(json.dumps(SCRIPT))
        env = patch.dict(os.environ, {"DOZO_RA_FAUX": str(script), "DOZO_RA_WORKER": str(WORKER)})
        env.start()
        self.addCleanup(env.stop)
        current = store.settings(self.root, "alex", "lab")
        self.team, self.personal = current["workspace"]["values"], current["personal"]["values"]

    def turn(self, text, editor=True, team=None, answer=None):
        sid = conversations.create(self.root, "alex", "lab", "Test", "page")["id"]
        turn = runner.start(tools.Caller(self.root, "alex", "lab", editor, None), sid, team or self.team, self.personal,
                            "chat", text, {"label": "Model arena", "items": []}, None)
        if answer:
            for _ in range(200):
                if turn.approvals:
                    break
                turn.join(0.05)
            turn.decide(next(iter(turn.approvals)), answer)
        turn.join(60)
        self.assertFalse(turn.is_alive())
        return [e for e in conversations.read(self.root, "alex", "lab", sid)[1] if e["type"] != "agent"]

    def test_tools_parts_and_answer(self):
        events = self.turn("How does pi0.5 do on LIBERO?")
        self.assertEqual(events[-1], {**events[-1], "type": "turn", "state": "done"})
        parts = [e["kind"] for e in events if e["type"] == "part"]
        self.assertEqual(parts, ["table", "chart.bar"])
        table = next(e for e in events if e["type"] == "part")
        self.assertIn("openpi", json.dumps(table["data"]))
        self.assertEqual([e["state"] for e in events if e["type"] == "tool"], ["running", "done", "running", "done"])
        self.assertEqual([e["text"] for e in events if e["type"] == "assistant"][-1], "π0.5 reaches **96.85%**.")
        self.assertEqual(events[0]["context"]["label"], "Model arena")

    def test_actions_wait_for_approval_and_respect_roles(self):
        with patch("dozo.model_arena.leaderboards.start_pull", return_value={"id": "pull-1", "state": "running"}) as pull:
            events = self.turn("Please refresh the arena", answer="deny")
            self.assertEqual([e["state"] for e in events if e["type"] == "approval"], ["waiting", "denied"])
            pull.assert_not_called()
            events = self.turn("Please refresh the arena", answer="approve")
            self.assertEqual([e["state"] for e in events if e["type"] == "approval"], ["waiting", "approved"])
            pull.assert_called_once()
            viewer = self.turn("Please refresh the arena", editor=False)
            self.assertEqual(next(e for e in viewer if e["type"] == "tool")["summary"], "needs editor access")
            # A tool that is off is not offered to the model at all; pi refuses the call before it reaches DOZO.
            off = self.turn("Please refresh the arena", team={**self.team, "tools": {**self.team["tools"], "arena_refresh": "off"}})
            self.assertFalse([e for e in off if e["type"] in ("tool", "approval")])
            pull.assert_called_once()

    def test_malformed_parts_are_refused(self):
        events = self.turn("Show a bad part")
        tool = [e for e in events if e["type"] == "tool"][-1]
        self.assertEqual(tool["state"], "failed")
        self.assertFalse([e for e in events if e["type"] == "part"])


if __name__ == "__main__":
    unittest.main()
