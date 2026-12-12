"""Authenticated provider directories, cache isolation, and admission after workspace changes."""
from copy import deepcopy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
import threading
import unittest
from unittest.mock import patch

from dozo.assistant import model_catalog, routes, store


def start_with_providers_on(test):
    """Start from a workspace that turned on the providers these tests use. Providers now ship off."""
    defaults = store.profile()["workspace_defaults"]["providers"]
    for name in ("anthropic", "openai", "flock", "claude-code", "codex"):
        patcher = patch.dict(defaults[name], {"enabled": True})
        patcher.start()
        test.addCleanup(patcher.stop)


class ProviderAPITest(unittest.TestCase):
    def test_fixed_endpoints_credentials_and_pages(self):
        profile = store.profile()
        for provider, endpoint, auth in (
            ("anthropic", "https://api.anthropic.com/v1/models", "x-api-key"),
            ("google", "https://generativelanguage.googleapis.com/v1beta/models", "x-goog-api-key"),
            ("openai", "https://api.openai.com/v1/models", "Authorization"),
            ("flock", "https://api.flock.io/v1/models", "x-litellm-api-key"),
            ("openrouter", "https://openrouter.ai/api/v1/models/user", "Authorization"),
        ):
            with self.subTest(provider=provider):
                if provider == "google":
                    pages = [{"models": [{"name": "models/new-a", "supportedGenerationMethods": ["generateContent"]},
                                         {"name": "models/embedding", "supportedGenerationMethods": ["embedContent"]}],
                              "nextPageToken": "cursor+1"},
                             {"models": [{"name": "models/new-b", "supportedGenerationMethods": ["generateContent"]}]}]
                else:
                    pages = [{"data": [{"id": "new-b"}, {"id": "new-a"}, {"id": "new-a"}]}]
                    if provider == "anthropic":
                        pages = [{"data": [], "has_more": True, "last_id": "cursor+1"}, *pages]
                with patch.object(model_catalog, "_page", side_effect=pages) as get:
                    self.assertEqual(model_catalog.fetch(provider, "test-key", profile), ["new-a", "new-b"])
                self.assertEqual(get.call_count, len(pages))
                for call in get.call_args_list:
                    url, headers, _timeout = call.args
                    self.assertEqual(url.split("?")[0], endpoint)
                    self.assertNotIn("test-key", url)
                    self.assertEqual(headers[auth], ("Bearer " if auth == "Authorization" else "") + "test-key")
                    self.assertEqual(sum("test-key" in value for value in headers.values()), 1)
                if len(pages) > 1:
                    self.assertIn("cursor%2B1", get.call_args.args[0])

    def test_official_details_from_anthropic_and_openrouter_lists(self):
        profile = store.profile()
        anthropic = {"data": [
            {"id": "claude-opus-5-5", "display_name": "Claude Opus 5.5", "max_input_tokens": 1000000,
             "capabilities": {"effort": {"supported": True, "low": {"supported": True}, "xhigh": {"supported": True},
                                         "max": {"supported": True}, "medium": {"supported": False}}}},
            {"id": "claude-opus-4-5", "capabilities": {"thinking": {"types": {"adaptive": {"supported": False}}},
                                                       "effort": {"low": {"supported": True}}}},
            {"id": "claude-old", "lifecycle": "retired"},
            {"id": "claude-going", "lifecycle": "deprecated", "max_input_tokens": "big"},
            {"id": "claude-plain"}]}
        details = {}
        with patch.object(model_catalog, "_page", return_value=anthropic):
            models = model_catalog.fetch("anthropic", "test-key", profile, details)
        self.assertEqual(models, ["claude-going", "claude-opus-4-5", "claude-opus-5-5", "claude-plain"])
        self.assertEqual(details, {
            "claude-opus-5-5": {"name": "Claude Opus 5.5", "window": 1000000, "efforts": ["low", "xhigh", "max"]},
            "claude-opus-4-5": {"efforts": []},
            "claude-going": {"status": "deprecated"}})
        openrouter = {"data": [
            {"id": "a/listed", "context_length": 200000,
             "reasoning": {"supported_efforts": ["high", "none", "low", "turbo"], "default_effort": "low"}},
            {"id": "a/any", "top_provider": {"context_length": 64000}, "reasoning": {"supported_efforts": None}},
            {"id": "a/mandatory", "reasoning": {"supported_efforts": ["none", "medium"], "mandatory": True,
                                                "default_effort": "none"}},
            {"id": "a/plain"}]}
        details = {}
        with patch.object(model_catalog, "_page", return_value=openrouter):
            model_catalog.fetch("openrouter", "test-key", profile, details)
        self.assertEqual(details, {
            "a/listed": {"window": 200000, "efforts": ["none", "low", "high"], "effort_default": "low"},
            "a/any": {"window": 64000, "efforts": list(model_catalog.GATEWAY_LEVELS), "effort_default": None},
            "a/mandatory": {"efforts": ["medium"], "effort_default": None}})

    def test_explicit_catalog_format_and_custom_bearer_catalog(self):
        profile = deepcopy(store.profile())
        profile["providers"]["google"].pop("catalog_format", None)
        profile["providers"]["extra"] = {"models_url": "https://fixture.invalid/models", "catalog_format": "bearer"}
        with self.assertRaisesRegex(model_catalog.CatalogError, "format"):
            model_catalog.fetch("google", "fixture-key", profile)
        with patch.object(model_catalog, "_page", return_value={"data": []}) as page:
            self.assertEqual(model_catalog.fetch("extra", "fixture-key", profile), [])
            self.assertIn("Authorization", page.call_args.args[1])

    def test_invalid_responses_redirect_and_credential_redaction(self):
        requests = []
        class Origin(BaseHTTPRequestHandler):
            def do_GET(self):
                requests.append(self.path)
                if self.path == "/redirect":
                    self.send_response(302)
                    self.send_header("Location", "/other")
                else:
                    self.send_response(403)
                self.end_headers()
                self.wfile.write(b"fixture-private-key")
            def log_message(self, *args):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Origin)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        profile = deepcopy(store.profile())
        for path, status in (("/redirect", 302), ("/denied", 403)):
            profile["providers"]["flock"]["models_url"] = f"http://127.0.0.1:{server.server_port}" + path
            with self.assertRaisesRegex(model_catalog.CatalogError, f"HTTP {status}") as error:
                model_catalog.fetch("flock", "fixture-private-key", profile)
            self.assertNotIn("private", str(error.exception))
        self.assertEqual(requests, ["/redirect", "/denied"])
        with patch.object(model_catalog, "_page", return_value={"data": {}}), self.assertRaises(model_catalog.CatalogError):
            model_catalog.fetch("flock", "fake", profile)
        with patch.object(model_catalog, "_page", return_value={"data": [], "has_more": True, "last_id": "again"}):
            with self.assertRaises(model_catalog.CatalogError):
                model_catalog.fetch("anthropic", "fake", profile)


class WorkspaceCatalogTest(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        store.set_key(self.root, "editor", "lab", "flock", "first-fake-key")
        start_with_providers_on(self)

    def refresh(self, models):
        with patch.object(model_catalog, "fetch", side_effect=models if isinstance(models, Exception) else None, return_value=models):
            store.refresh_catalog(self.root, "lab", "flock")
        return store.provider_catalogs(self.root, "lab")["flock"]

    def test_durable_selection_disappearing_models_empty_and_failures(self):
        self.assertEqual(self.refresh(["a", "b"])["models"], ["a", "b"])
        self.assertEqual(store.provider_catalogs(self.root, "other")["flock"]["models"], [])
        current = store.settings(self.root, "reader", "lab")
        team, personal = current["workspace"]["values"], current["personal"]["values"]
        team["enabled_models"] = {"flock": ["a", "b"]}
        personal["models"]["chat"] = {"provider": "flock", "model": "b"}
        store.save_batch(self.root, "reader", "lab", {"account": {"revision": 0, "values": personal},
                                                     "workspace": {"revision": 0, "values": team}})
        self.assertEqual(routes.turn(self.root, "reader", "lab", "chat")[2].key, "first-fake-key")
        team["enabled_models"]["flock"] = ["a"]
        store.save_batch(self.root, "editor", "lab", {"workspace": {"values": team, "revision": 1}})
        with self.assertRaisesRegex(ValueError, "enabled"):
            routes.turn(self.root, "reader", "lab", "chat")
        incomplete = {key: value for key, value in team.items() if key != "enabled_models"}
        with self.assertRaisesRegex(ValueError, "all settings"):
            store.save_batch(self.root, "editor", "lab", {"workspace": {"values": incomplete, "revision": 2}})
        self.assertEqual(store.settings(self.root, "editor", "lab")["workspace"]["revision"], 2)
        latest = self.refresh(["b"])
        failed = self.refresh(model_catalog.CatalogError("The provider is unavailable."))
        self.assertEqual((failed["models"], failed["fetched_at"]), (["b"], latest["fetched_at"]))
        self.assertGreaterEqual(failed["checked_at"], latest["checked_at"])
        self.assertTrue(failed["error"])
        self.assertEqual(self.refresh([])["models"], [])
        with self.assertRaisesRegex(ValueError, "enabled"):
            routes.turn(self.root, "reader", "lab", "chat")
        self.assertEqual(store.settings(self.root, "reader", "lab")["personal"]["values"], personal)
        store.set_key(self.root, "editor", "lab", "flock", "replacement-fake-key")
        self.assertIsNone(self.refresh(model_catalog.CatalogError("Key rejected."))["fetched_at"])

    def test_turn_uses_saved_catalog_and_never_fetches_models(self):
        choice = store.personal_settings(self.root, "reader", "lab")["values"]["models"]["chat"]
        provider = choice["provider"]
        store.set_key(self.root, "editor", "lab", provider, "fixture-workspace-key")
        with patch.object(model_catalog, "fetch", return_value=[choice["model"]]) as fetch:
            with self.assertRaisesRegex(ValueError, "enabled"):
                routes.turn(self.root, "reader", "lab", "chat")
            fetch.assert_not_called()
            store.refresh_catalog(self.root, "lab", provider)
            self.assertEqual(routes.turn(self.root, "reader", "lab", "chat")[2].key, "fixture-workspace-key")
            fetch.assert_called_once()

    def test_background_backfills_enabled_keys_and_backs_off_failed_requests(self):
        for provider in ("local", "google"):
            store.set_key(self.root, "editor", "lab", provider, provider + "-fixture")
        team = store.settings(self.root, "editor", "other")["workspace"]["values"]
        team["providers"]["flock"]["enabled"] = False
        store.save_batch(self.root, "editor", "other", {"workspace": {"values": team, "revision": 0}})
        store.set_key(self.root, "editor", "other", "flock", "disabled-workspace-key")
        store.set_key(self.root, "editor", "second", "anthropic", "another-workspace-key")
        keys = store._read_keys(self.root)
        stop = threading.Event()
        config = store.profile()["worker"]
        with patch.object(store.time, "time") as now, patch.object(model_catalog, "fetch") as fetch:
            now.return_value = 1_000_000
            fetch.side_effect = [["first"], ["second"]]
            store.refresh_due_catalogs(self.root, stop)
            self.assertEqual([call.args[:2] for call in fetch.call_args_list],
                             [("flock", "first-fake-key"), ("anthropic", "another-workspace-key")])
            self.assertEqual(store.provider_catalogs(self.root, "lab")["flock"]["models"], ["first"])
            after = store._read_keys(self.root)
            self.assertEqual(after["lab"]["local"], keys["lab"]["local"])
            self.assertEqual(after["lab"]["google"], keys["lab"]["google"])
            self.assertEqual(after["other"], keys["other"])
            store.refresh_due_catalogs(self.root, stop)
            self.assertEqual(fetch.call_count, 2)
            now.return_value += config["catalog_refresh_s"]
            fetch.side_effect = model_catalog.CatalogError("Offline.")
            store.refresh_due_catalogs(self.root, stop)
            self.assertEqual(fetch.call_count, 4)
            latest = store.provider_catalogs(self.root, "lab")["flock"]
            self.assertEqual((latest["models"], latest["fetched_at"], latest["error"]), (["first"], 1_000_000, "Offline."))
            now.return_value += config["catalog_retry_s"] - 1
            store.refresh_due_catalogs(self.root, stop)
            self.assertEqual(fetch.call_count, 4)
            now.return_value += 1
            store.refresh_due_catalogs(self.root, stop)
            self.assertEqual(fetch.call_count, 6)
            now.return_value += config["catalog_retry_s"]
            store.refresh_due_catalogs(self.root, stop)
            self.assertEqual(fetch.call_count, 6)
            fetch.side_effect = None
            fetch.return_value = []
            store.refresh_catalog(self.root, "lab", "flock")  # Manual refresh bypasses backoff.
            now.return_value += config["catalog_retry_s"]
            store.refresh_due_catalogs(self.root, stop)
            self.assertEqual(fetch.call_count, 8)
            latest = store.provider_catalogs(self.root, "lab")["flock"]
            self.assertEqual((latest["models"], latest["error"]), ([], None))

    def test_startup_worker_shares_an_inflight_request_with_manual_refresh(self):
        entered, finish, joined = threading.Event(), threading.Event(), threading.Event()
        def slow(*args):
            entered.set()
            if not finish.wait(5):
                raise AssertionError("Test did not release catalog response.")
            return ["new-directory"]
        with patch.object(model_catalog, "fetch", side_effect=slow) as fetch:
            stop = store.start_catalog_maintenance(self.root)
            try:
                self.assertTrue(entered.wait(5))
                stop.set()
                store.refresh_due_catalogs(self.root, threading.Event())
                self.assertEqual(store.provider_catalogs(self.root, "lab")["flock"]["models"], [])
                request = store._read_keys(self.root)["lab"]["flock"]["catalog"]["request"]
                active = store._catalog_requests[request]
                original_wait = active.wait
                def wait_for_result(timeout):
                    joined.set()
                    return original_wait(timeout)
                with patch.object(active, "wait", side_effect=wait_for_result):
                    manual = threading.Thread(target=store.refresh_catalog, args=(self.root, "lab", "flock"))
                    manual.start()
                    self.assertTrue(joined.wait(5))
                    finish.set()
                    manual.join(5)
                    self.assertFalse(manual.is_alive())
                self.assertEqual(fetch.call_count, 1)
                self.assertEqual(store.provider_catalogs(self.root, "lab")["flock"]["models"], ["new-directory"])
            finally:
                finish.set()
                stop.set()

    def test_late_refresh_cannot_replace_newer_snapshot_or_removed_key(self):
        def replace_during_fetch(*_):
            store.set_key(self.root, "editor", "lab", "flock", "new-test-key")
            self.refresh(["new-account"])
            return ["old-account"]
        with patch.object(model_catalog, "fetch", side_effect=replace_during_fetch):
            store.refresh_catalog(self.root, "lab", "flock")
        self.assertEqual(store.provider_catalogs(self.root, "lab")["flock"]["models"], ["new-account"])
        def remove_during_fetch(*_):
            store.set_key(self.root, "editor", "lab", "flock", None)
            return ["removed-account"]
        with patch.object(model_catalog, "fetch", side_effect=remove_during_fetch):
            store.refresh_catalog(self.root, "lab", "flock")
        self.assertEqual(store.provider_catalogs(self.root, "lab")["flock"]["models"], [])


if __name__ == "__main__":
    unittest.main()
