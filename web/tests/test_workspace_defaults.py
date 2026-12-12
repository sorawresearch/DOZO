from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from test_workspace_scope import Request, actor
from research_api import DEFAULTS, serve_research, write_action
from workspace_scope import authorize
from dozo.core.research_config import research_config


class WorkspaceDefaults(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    def call(self, user, values=None, revision=None):
        req = Request(self.root, DEFAULTS, "GET" if values is None else "PUT",
                      b"" if values is None else {"expected":revision,"overrides":values})
        req.headers["X-Dozo-Config"] = research_config().revision
        if authorize(req, DEFAULTS, user, user["workspace"]):
            serve_research(req, DEFAULTS, writing=values is not None)
        return req

    def test_save_receipt_reports_this_write_and_rechecks_permissions(self):
        from dozo.core.workspace_settings import WorkspaceSettings
        from dozo.core import research_config as config
        original = WorkspaceSettings.save
        def followed_by_edit(store, kind, name, value, expected):
            revision = original(store, kind, name, value, expected)
            original(store, kind, name, {"default_epochs": 11}, revision)
            return revision
        with patch("research_api.ownership_write", side_effect=PermissionError):
            self.assertEqual(self.call(actor(), {"default_epochs": 7}).status, 403)
        before = config._active_defaults()
        changed = (None, unittest.mock.Mock(revision="changed"), None)
        with patch.object(config, "_active_defaults", side_effect=[before, before, changed]):
            self.assertEqual(self.call(actor(), {"default_epochs": 7}).status, 409)
        self.assertEqual(self.call(actor()).body["overrides"], {})
        with patch.object(WorkspaceSettings, "save", followed_by_edit):
            saved = self.call(actor(), {"default_epochs": 7}).body
        current = self.call(actor()).body
        self.assertEqual(saved["training"]["default_epochs"], 7)
        self.assertEqual(current["training"]["default_epochs"], 11)
        self.assertNotEqual(saved["workspace_revision"], current["workspace_revision"])

    def test_defaults_are_scoped_validated_and_removable(self):
        alice, bob, viewer = actor(), actor("bob", "beta"), actor("v", role="viewer")
        self.assertEqual(write_action(DEFAULTS, "PUT"), "train")
        initial = self.call(alice).body
        self.assertEqual(initial["overrides"], {})
        self.assertEqual(self.call(viewer, {"default_epochs":7}).status,403)
        for invalid in ({"default_epochs":True}, {"default_epochs":10**10}, {"default_recipe":"unknown"}, {"workspace":"beta"}):
            self.assertEqual(self.call(alice, invalid).status, 400)
        saved = self.call(alice, {"default_epochs":7}).body
        self.assertEqual(saved["training"]["default_epochs"], 7)
        self.assertEqual(self.call(alice, {}).status,409)
        self.assertEqual(self.call(viewer).body["workspace_revision"], saved["workspace_revision"])
        self.assertEqual(self.call(bob).body["training"], initial["training"])
        self.assertEqual(self.call(alice, {}, saved["workspace_revision"]).body["training"], initial["training"])
