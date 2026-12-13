"""Research assistant: settings scopes and revisions, write-only keys, private conversations, and turns
through the real pi agent worker with a scripted model, including approvals and role limits."""
import copy
import json
import multiprocessing
import os
from pathlib import Path
import shutil
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from dozo.assistant import config, conversations, local_servers, registry, routes, runner, store, tools

WORKER = Path(__file__).resolve().parents[1] / "dozo/assistant/runtime/ra-worker.mjs"
SCRIPT = [
    {"when": "LIBERO", "steps": [
        [{"thinking": "Look up the results."}, {"tool": "arena_results", "args": {"model": "pi0.5", "benchmark": "libero"}}],
        [{"tool": "present", "args": {"kind": "chart.bar", "title": "π0.5", "data": {"bars": [{"label": "Long", "value": 92.4}]}}}],
        [{"text": "π0.5 reaches **96.85%**."}]]},
    {"when": "refresh", "steps": [[{"tool": "arena_refresh", "args": {}}], [{"text": "Done."}]]},
    {"when": "bad part", "steps": [[{"tool": "present", "args": {"kind": "table", "data": {"columns": ["a", "b"], "rows": [[1]]}}}], [{"text": "Could not show it."}]]},
]


def start_with_providers_on(test):
    """Start from a workspace that turned on the providers these tests use. Providers now ship off."""
    defaults = store.profile()["workspace_defaults"]["providers"]
    for name in ("anthropic", "openai", "flock", "claude-code", "codex"):
        patcher = patch.dict(defaults[name], {"enabled": True})
        patcher.start()
        test.addCleanup(patcher.stop)


def save_workspace_key(root, workspace, barrier):
    barrier.wait(timeout=15)
    for i in range(6):
        store.set_key(root, "ana", workspace, "anthropic", f"fixture-key-{i}")


class SettingsTest(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)

    def test_providers_ship_off_and_turn_on_only_when_verified(self):
        first = store.settings(self.root, "ana", "lab")["workspace"]
        self.assertFalse(any(p["enabled"] for p in first["values"]["providers"].values()))
        team = json.loads(json.dumps(first["values"]))
        team["providers"]["flock"]["enabled"] = True
        with self.assertRaisesRegex(ValueError, "^Verify FLock before turning it on\\.$"):
            store.save_batch(self.root, "ana", "lab", {"workspace": {"values": team, "revision": 0}})
        with patch("dozo.assistant.model_catalog.fetch", return_value=["lab-flash"]):
            store.set_key(self.root, "ana", "lab", "flock", "flock-key-0001")
            store.refresh_catalog(self.root, "lab", "flock")
        store.save_batch(self.root, "ana", "lab", {"workspace": {"values": team, "revision": 0}})
        # A provider that is already on stays on when its key goes away; other edits still save.
        store.set_key(self.root, "ana", "lab", "flock", None)
        team["tools"]["web_fetch"] = "off"
        kept = store.save_batch(self.root, "ana", "lab", {"workspace": {"values": team, "revision": 1}})
        self.assertTrue(kept["workspace"]["values"]["providers"]["flock"]["enabled"])
        team["providers"]["codex"]["enabled"] = True
        with patch("dozo.assistant.store.plan_allowed", return_value=True), \
             patch("dozo.assistant.plans.status", return_value={"installed": True, "version": "x", "sign_in": "signed-out"}):
            with self.assertRaisesRegex(ValueError, "^Verify Codex"):
                store.save_batch(self.root, "ana", "lab", {"workspace": {"values": team, "revision": 2}})
        with patch("dozo.assistant.store.plan_allowed", return_value=False), \
             patch("dozo.assistant.plans.status", return_value={"installed": True, "version": "x", "sign_in": "chatgpt"}):
            with self.assertRaisesRegex(ValueError, "^Verify Codex"):
                store.save_batch(self.root, "ana", "lab", {"workspace": {"values": team, "revision": 2}})
        with patch("dozo.assistant.store.plan_allowed", return_value=True), \
             patch("dozo.assistant.plans.status", return_value={"installed": True, "version": "x", "sign_in": "chatgpt"}):
            store.save_batch(self.root, "ana", "lab", {"workspace": {"values": team, "revision": 2}})
        team["providers"]["local"]["enabled"] = True
        url = team["providers"]["local"]["base_url"]
        down = [{"endpoint": url, "kind": None, "running": False, "models": [], "error": "Not reachable.", "checked_at": 0}]
        with patch("dozo.assistant.local_servers.scan", return_value=down):
            with self.assertRaisesRegex(ValueError, "^Verify Local"):
                store.save_batch(self.root, "ana", "lab", {"workspace": {"values": team, "revision": 3}})
        with patch("dozo.assistant.local_servers.scan", return_value=[{**down[0], "kind": "openai", "running": True, "error": None}]):
            store.save_batch(self.root, "ana", "lab", {"workspace": {"values": team, "revision": 3}})
        # Turning a provider off never needs verification.
        team["providers"]["flock"]["enabled"] = False
        saved = store.save_batch(self.root, "ana", "lab", {"workspace": {"values": team, "revision": 4}})
        self.assertFalse(saved["workspace"]["values"]["providers"]["flock"]["enabled"])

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
        values = first["personal"]["values"]
        values["models"]["chat"] = {**values["models"]["chat"], "effort": "high", "context_window": 32_000}
        saved = store.save_batch(self.root, "alex", "lab", {"account": {"values": values, "revision": 0}})
        self.assertEqual(saved["personal"]["values"]["models"]["chat"]["effort"], "high")
        self.assertEqual(saved["personal"]["values"]["models"]["chat"]["context_window"], 32_000)
        self.assertNotIn("context_window", saved["personal"]["values"]["models"]["window"])
        self.assertNotIn("context_window", store.settings(self.root, "ana", "lab")["personal"]["values"]["models"]["chat"])
        self.assertNotIn("effort", store.settings(self.root, "ana", "lab")["personal"]["values"]["models"]["chat"])
        with self.assertRaises(RuntimeError):
            store.save_batch(self.root, "alex", "lab", {"account": {"values": values, "revision": 0}})
        team = {**first["workspace"]["values"], "tools": {**first["workspace"]["values"]["tools"], "web_fetch": "off"}}
        store.save_batch(self.root, "ana", "lab", {"workspace": {"values": team, "revision": 0}})
        self.assertEqual(store.settings(self.root, "alex", "lab")["workspace"]["values"]["tools"]["web_fetch"], "off")
        self.assertEqual(store.settings(self.root, "alex", "other")["workspace"]["values"]["tools"]["web_fetch"], "ask")
        chat = values["models"]["chat"]
        for bad in ({"thinking": "high"}, {"surprise": 1}, {"models": {"chat": {"provider": "nobody", "model": "x"}}},
                    {"models": {**values["models"], "chat": {**chat, "effort": "turbo"}}},
                    *({"models": {**values["models"], "chat": {**chat, "context_window": bad_limit}}}
                      for bad_limit in (True, 0, 2.5, -32, "128K", 999_000_000)),
                    {"models": {**values["models"], "chat": {**chat, "endpoint": "http://127.0.0.1:8000/v1"}}},
                    {"models": {**values["models"], "chat": {"provider": "local", "model": "m", "endpoint": "file:///etc"}}},
                    {"launcher": {"visible": "yes", "side": "right", "selection": True}}):
            with self.assertRaises(ValueError):
                store.save_batch(self.root, "alex", "lab", {"account": {"values": {**values, **bad}, "revision": 1}})
        team["providers"]["local"] = {"enabled": True, "base_url": "file:///etc"}
        with self.assertRaises(ValueError):
            store.save_batch(self.root, "ana", "lab", {"workspace": {"values": team, "revision": 1}})

    def test_effort_edit_keeps_preference_if_model_window_shrinks(self):
        values = store.settings(self.root, "alex", "lab")["personal"]["values"]
        chat = values["models"]["chat"]
        chat["context_window"] = 32_000
        store.save_batch(self.root, "alex", "lab", {"account": {"values": values, "revision": 0}})
        original = registry.options
        with patch.object(registry, "options", side_effect=lambda *args: {**original(*args), "window": 16_000}):
            chat["effort"] = "high"
            saved = store.save_batch(self.root, "alex", "lab", {"account": {"values": values, "revision": 1}})
            self.assertEqual(saved["personal"]["values"]["models"]["chat"], chat)
            chat["context_window"] = 24_000
            with self.assertRaisesRegex(ValueError, "exceeds the model limit"):
                store.save_batch(self.root, "alex", "lab", {"account": {"values": values, "revision": 2}})

    def test_settings_saved_before_efforts_are_upgraded_when_read(self):
        start_with_providers_on(self)
        defaults = store.profile()["personal_defaults"]
        old = {**json.loads(json.dumps(defaults)), "thinking": "off"}
        old["models"]["window"]["effort"] = "max"
        team = json.loads(json.dumps(store.profile()["workspace_defaults"]))
        del team["providers"]["codex"], team["tools"]["web_fetch"]
        team["providers"]["retired"] = {"enabled": True}
        with store._db(self.root) as db:
            db.execute("INSERT INTO settings VALUES (?, ?, ?, ?, ?, ?, ?)",
                       ("account", "lab", "alex", json.dumps(old), 4, 1.0, "alex"))
            db.execute("INSERT INTO settings VALUES (?, ?, ?, ?, ?, ?, ?)",
                       ("workspace", "lab", "", json.dumps(team), 2, 1.0, "ana"))
        current = store.settings(self.root, "alex", "lab")
        personal, workspace = current["personal"], current["workspace"]
        self.assertEqual(personal["revision"], 4)
        self.assertNotIn("thinking", personal["values"])
        # Sonnet 4.6 lists no "none", so thinking off becomes its lowest level, not the provider's default.
        self.assertEqual(personal["values"]["models"]["chat"], {**defaults["models"]["chat"], "effort": "low"})
        self.assertEqual(personal["values"]["models"]["window"]["effort"], "max")
        self.assertEqual(workspace["values"]["providers"]["codex"], {"enabled": True})
        self.assertNotIn("retired", workspace["values"]["providers"])
        self.assertEqual(workspace["values"]["tools"]["web_fetch"], "ask")
        saved = store.save_batch(self.root, "alex", "lab", {"account": {"values": personal["values"], "revision": 4}})
        self.assertEqual(saved["personal"]["revision"], 5)

    def test_plans_open_only_to_listed_accounts(self):
        start_with_providers_on(self)
        profile = json.loads(json.dumps(store.profile()))
        profile["worker"]["plans"]["codex"]["accounts"] = ["alex"]
        with patch.object(store, "profile", return_value=profile):
            for user, allowed in (("alex", True), ("ana", False)):
                values = store.personal_settings(self.root, user, "lab")["values"]
                values["models"]["chat"] = {"provider": "codex", "model": "gpt-6.2-sol", "effort": "ultra"}
                change = {"account": {"values": values, "revision": 0}}
                if allowed:
                    saved = store.save_batch(self.root, user, "lab", change)["personal"]["values"]
                    self.assertEqual(saved["models"]["chat"]["effort"], "ultra")
                    route = routes.turn(self.root, user, "lab", "chat")[2]
                    self.assertEqual((route.kind, route.plan, route.effort, route.window, route.key),
                                     ("plan", "codex", "ultra", 500000, None))
                    self.assertEqual(oct(route.workdir.stat().st_mode & 0o777), "0o700")
                else:
                    with self.assertRaisesRegex(ValueError, "not available to your account"):
                        store.save_batch(self.root, user, "lab", change)
            team = store.settings(self.root, "ana", "lab")["workspace"]["values"]
            team["providers"]["codex"]["enabled"] = False
            store.save_batch(self.root, "ana", "lab", {"workspace": {"values": team, "revision": 0}})
            with self.assertRaisesRegex(ValueError, "turned off"):
                routes.turn(self.root, "alex", "lab", "chat")
        with self.assertRaisesRegex(ValueError, "takes no key"):
            store.set_key(self.root, "ana", "lab", "codex", "sk-anything")

    def test_administrator_opens_a_plan_beside_the_shipped_profile(self):
        start_with_providers_on(self)
        override = self.root / "configs/assistant/plans.local.json"
        first = store.plan_access(self.root)
        self.assertEqual(first["accounts"], {"claude-code": [], "codex": []})
        self.assertFalse(store.plan_allowed(self.root, "codex", "alex"))
        opened = store.save_plan_access(self.root, first["revision"], "codex", ["alex", "alex"])
        self.assertEqual(opened["accounts"], {"claude-code": [], "codex": ["alex"]})
        self.assertEqual(json.loads(override.read_text()), {"codex": ["alex"]})
        self.assertNotEqual(opened["revision"], first["revision"])
        self.assertTrue(store.plan_allowed(self.root, "codex", "alex"))
        for user in ("ana", "Alex", "alex ", "", None):
            self.assertFalse(store.plan_allowed(self.root, "codex", user))
        self.assertFalse(store.plan_allowed(self.root, "claude-code", "alex"))
        # The grant admits the account's plan choice and its turn, as a profile listing does.
        values = store.personal_settings(self.root, "alex", "lab")["values"]
        values["models"]["chat"] = {"provider": "codex", "model": "gpt-6.2-sol"}
        store.save_batch(self.root, "alex", "lab", {"account": {"values": values, "revision": 0}})
        self.assertEqual(routes.turn(self.root, "alex", "lab", "chat")[2].plan, "codex")
        # A second administrator who read the earlier revision changes nothing.
        with self.assertRaisesRegex(RuntimeError, "changed plan access"):
            store.save_plan_access(self.root, first["revision"], "codex", [])
        for engine, accounts in (("gemini", []), ("codex", "alex"), ("codex", [7]), ("codex", ["bad name!"])):
            with self.assertRaises(ValueError):
                store.save_plan_access(self.root, opened["revision"], engine, accounts)
        # The shipped list still opens a plan; the grant adds to it.
        profile = json.loads(json.dumps(store.profile()))
        profile["worker"]["plans"]["codex"]["accounts"] = ["ana"]
        with patch.object(store, "profile", return_value=profile):
            self.assertTrue(store.plan_allowed(self.root, "codex", "ana"))
            self.assertTrue(store.plan_allowed(self.root, "codex", "alex"))
        with patch.object(store, "sync_directory", wraps=store.sync_directory) as sync:
            closed = store.save_plan_access(self.root, opened["revision"], "codex", [])
            sync.assert_called_once_with(override.parent)
        self.assertEqual((closed["accounts"]["codex"], closed["revision"]), ([], first["revision"]))
        self.assertFalse(override.exists())
        self.assertFalse(store.plan_allowed(self.root, "codex", "alex"))
        with self.assertRaisesRegex(ValueError, "not available to your account"):
            routes.turn(self.root, "alex", "lab", "chat")
        override.write_text('{"codex": "alex"}')
        with self.assertRaisesRegex(ValueError, "plans.local.json"):
            store.plan_access(self.root)

    def test_hosted_route_resolves_the_documented_effort_and_window(self):
        start_with_providers_on(self)
        store.set_key(self.root, "ana", "lab", "anthropic", "sk-ant-fixture")
        with patch.object(store, "check_model"):
            for choice, effort, window in (
                ({"provider": "anthropic", "model": "claude-opus-5-5", "effort": "max"}, "max", 1000000),
                ({"provider": "anthropic", "model": "claude-opus-5-5"}, "medium", 1000000),
                ({"provider": "anthropic", "model": "claude-opus-4-6", "effort": "xhigh"}, "high", 1000000),
                ({"provider": "anthropic", "model": "claude-haiku-4-5-20251001", "effort": "high"}, None, 200000),
                # Anthropic's documented alias for the same snapshot.
                ({"provider": "anthropic", "model": "claude-haiku-4-5"}, None, 200000),
                ({"provider": "anthropic", "model": "claude-from-the-future", "effort": "high"}, None, None),
            ):
                with self.subTest(choice=choice):
                    current = store.settings(self.root, "alex", "lab")
                    current["personal"]["values"]["models"]["chat"] = choice
                    with patch.object(store, "settings", return_value=current):
                        route = routes.turn(self.root, "alex", "lab", "chat")[2]
                    self.assertEqual((route.api, route.effort, route.window, route.key),
                                     ("anthropic-messages", effort, window, "sk-ant-fixture"))
                    self.assertEqual(route.upstream, "https://api.anthropic.com/v1")

    def test_registry_aliases_name_one_model_only(self):
        profile = config.profile()
        haiku = registry.known(profile["providers"]["anthropic"], "claude-haiku-4-5")
        self.assertEqual(haiku["id"], "claude-haiku-4-5-20251001")
        self.assertIn({"id": "claude-haiku-4-5-20251001", "aliases": ["claude-haiku-4-5"]},
                      [{k: m[k] for k in ("id", "aliases") if k in m} for m in registry.public(profile)["providers"]["anthropic"]["known"]])
        for aliases in (["claude-opus-5-5"], ["claude-haiku-4-5-20251001"], [""], "claude-haiku-4-5", ["a", "a"]):
            with self.subTest(aliases=aliases):
                broken = copy.deepcopy(profile)
                broken["providers"]["anthropic"]["known"][-1]["aliases"] = aliases
                with self.assertRaises(ValueError):
                    registry.check(broken)

    def test_thinking_carries_over_only_where_the_model_lists_a_level(self):
        cases = ((("openai", "gpt-6.1-terra"), "off", "none"), (("anthropic", "claude-sonnet-4-6"), "off", "low"),
                 (("anthropic", "claude-sonnet-4-6"), "high", "high"), (("flock", "kimi-k3"), "off", None),
                 (("local", "qwen3:8b"), "high", None), (("anthropic", "claude-unlisted"), "off", None))
        for (provider, model), thinking, effort in cases:
            with self.subTest(model=model, thinking=thinking):
                self.assertEqual(store._thinking_effort({"provider": provider, "model": model}, thinking), effort)

    def test_moving_the_local_server_keeps_an_earlier_key_with_its_server(self):
        store.set_key(self.root, "ana", "lab", "local", "local-fixture-key")
        stored = store._read_keys(self.root)
        del stored["lab"]["local"]["endpoint"]  # As saved before keys named their server.
        store._write_keys(self.root, stored)
        first = store.settings(self.root, "ana", "lab")["workspace"]
        before = first["values"]["providers"]["local"]["base_url"]
        team = json.loads(json.dumps(first["values"]))
        team["providers"]["local"].update(enabled=True, base_url="http://127.0.0.1:11434/v1")

        def scan(endpoints, key):
            self.assertEqual(endpoints, [team["providers"]["local"]["base_url"]])
            self.assertIsNone(key(endpoints[0]))
            return [{"running": True}]

        with patch.object(local_servers, "scan", side_effect=scan) as probe:
            store.save_batch(self.root, "ana", "lab", {"workspace": {"values": team, "revision": first["revision"]}})
            probe.assert_called_once()
        self.assertEqual(store.key_status(self.root, "lab")["local"]["endpoint"], before)
        self.assertIsNone(store.local_key(self.root, "lab", "http://127.0.0.1:11434/v1", "http://127.0.0.1:11434/v1"))
        self.assertEqual(store.local_key(self.root, "lab", before, "http://127.0.0.1:11434/v1"), "local-fixture-key")

    def test_local_key_goes_only_to_the_server_it_was_saved_for(self):
        store.set_key(self.root, "ana", "lab", "local", "local-fixture-key", "http://127.0.0.1:11434/v1")
        self.assertEqual(store.key_status(self.root, "lab")["local"]["endpoint"], "http://127.0.0.1:11434/v1")
        self.assertNotIn("claude-code", store.key_status(self.root, "lab"))
        with self.assertRaises(ValueError):
            store.set_key(self.root, "ana", "lab", "local", "local-fixture-key", "http://192.0.2.1/v1")
        with self.assertRaises(ValueError):
            store.set_key(self.root, "ana", "lab", "anthropic", "sk-ant-x", "http://127.0.0.1:11434/v1")
        current = store.settings(self.root, "alex", "lab")
        current["workspace"]["values"]["providers"]["local"]["enabled"] = True
        for endpoint, key in (("http://127.0.0.1:11434/v1", "local-fixture-key"), ("http://127.0.0.1:1234/v1", None)):
            current["personal"]["values"]["models"]["chat"] = {"provider": "local", "model": "qwen3:8b", "endpoint": endpoint}
            with patch.object(store, "settings", return_value=current), \
                    patch.object(local_servers, "describe", return_value={"window": 32768, "efforts": ["low", "high"],
                                                                         "effort_default": "high"}) as describe:
                route = routes.turn(self.root, "alex", "lab", "chat")[2]
            describe.assert_called_once_with(endpoint, "qwen3:8b", key)
            self.assertEqual((route.upstream, route.key, route.window, route.effort, route.api),
                             (endpoint, key, 32768, "high", "openai-completions"))

    def test_independent_gateway_processes_preserve_other_workspace_keys(self):
        ctx = multiprocessing.get_context("spawn")
        barrier = ctx.Barrier(4)
        names = [f"lab-{i}" for i in range(4)]
        writers = [ctx.Process(target=save_workspace_key, args=(self.root, name, barrier)) for name in names]
        try:
            for writer in writers:
                writer.start()
            for writer in writers:
                writer.join(30)
                self.assertEqual(writer.exitcode, 0)
        finally:
            for writer in writers:
                if writer.is_alive():
                    writer.kill()
                    writer.join()
        path = store._keys_path(self.root)
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        self.assertEqual(set(store._read_keys(self.root)), set(names))
        for name in names:
            self.assertEqual(store._read_keys(self.root)[name]["anthropic"]["key"], "fixture-key-5")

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
        start_with_providers_on(self)
        current = store.settings(self.root, "alex", "lab")
        self.team, self.personal = current["workspace"]["values"], current["personal"]["values"]

    def turn(self, text, editor=True, team=None, answer=None):
        sid = conversations.create(self.root, "alex", "lab", "Test", "page")["id"]
        turn = runner.start(tools.Caller(self.root, "alex", "lab", editor, None), sid, team or self.team, self.personal,
                            "chat", text, {"label": "Model arena", "items": []},
                            routes.turn(self.root, "alex", "lab", "chat", scripted=True)[2])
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
            # The browser picks a safe default button from the kind: a change defaults to Deny.
            self.assertEqual({e["kind"] for e in events if e["type"] == "approval"}, {"act"})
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
