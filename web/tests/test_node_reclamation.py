import tempfile
import unittest
from pathlib import Path

from dozo.core.research_config import research_config
from research_api import NODE_POLICY, serve_research, write_action
from test_workspace_scope import Request, actor
from workspace_scope import authorize


class ReclamationSettings(unittest.TestCase):
    def test_node_owner_edits_and_workspace_editors_cannot(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            def call(user, body=None):
                req = Request(root, NODE_POLICY, "GET" if body is None else "PUT", body if body else b"")
                req.headers["X-Dozo-Config"] = research_config().revision
                if authorize(req,NODE_POLICY,user,user["workspace"]):
                    serve_research(req,NODE_POLICY,writing=body is not None)
                return req
            admin = actor("admin", "alpha", admin=True)
            original = call(admin).body
            self.assertEqual(original["values"], {"cpu_keep_warm_s":4,"studio_idle_s":60})
            body = dict(expected=original["revision"], values={"cpu_keep_warm_s":0,"studio_idle_s":2})
            self.assertEqual(write_action(NODE_POLICY,"PUT"),"settings")
            self.assertEqual(call(actor(),body).status,403)
            for value in (False,-1,86401):
                self.assertEqual(call(admin,dict(body,values=dict(body["values"], cpu_keep_warm_s=value))).status,400)
            self.assertEqual(call(admin,body).body["values"],body["values"])
            self.assertEqual(call(admin,body).status,409)
            self.assertEqual(call(actor("admin","beta",admin=True)).body["values"], body["values"])
            self.assertEqual((root/"var/node-reclamation.json").stat().st_mode & 0o777, 0o644)
