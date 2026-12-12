"""The per-account Home layout: revision check, validation and isolation between accounts."""

import json
from pathlib import Path
import sys
import threading
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_workcell_entry as fixtures

ACTION = {"X-Workcell-Action": "home"}
PASSWORD = "portable member secret"
URL = "/api/home/layout"


def section(identity="a", title="Alpha", widgets=(("runs", "M"),)):
    return {"id": identity, "title": title, "widgets": [{"id": w, "size": s} for w, s in widgets]}


class HomeLayoutTest(unittest.TestCase):
    call = fixtures.WorkcellEntryTest.call

    def setUp(self):
        fixtures.WorkcellEntryTest.setUp(self)
        a = self.research.accounts
        for workspace in ("lab", "other"):
            a.manage("admin", {"action": "create_workspace", "id": workspace, "name": workspace.title()})
        self.tokens = {}
        for user, workspace, role in (("viewer", "lab", "viewer"), ("editor", "lab", "editor"), ("outsider", "other", "editor")):
            a.manage("admin", {"action": "create_account", "user": user, "password": PASSWORD})
            a.manage("admin", {"action": "grant_workspace", "id": workspace, "subject_type": "user", "subject": user, "role": role})
            self.tokens[user] = a.sign_in(user, PASSWORD)["token"]
            a.select_workspace(self.tokens[user], workspace)
        self.tokens["admin"] = self.admin

    def get(self, user):
        status, _, body = self.call(self.research, URL, token=self.tokens[user])
        return status, json.loads(body)

    def post(self, user, body, headers=ACTION, method="POST"):
        status, _, data = self.call(self.research, URL, method, token=self.tokens[user], data=body, headers=headers)
        return status, json.loads(data)

    def test_default_then_round_trip(self):
        self.assertEqual(self.get("viewer"), (200, {"layout": None, "revision": 0}))
        layout = {"sections": [section("a", "  Alpha  "), section("b", "Beta", (("data", "S"), ("models", "L")))]}
        status, saved = self.post("viewer", {"layout": layout, "revision": 0})
        self.assertEqual((status, saved["revision"]), (200, 1))
        layout["sections"][0]["title"] = "Alpha"
        self.assertEqual(self.get("viewer"), (200, {"layout": layout, "revision": 1}))

    def test_excessive_nesting_is_a_bad_request(self):
        from unittest.mock import patch
        # The decoder's recursion threshold depends on the Python build and thread stack.
        with patch("json_request.json") as decoder:
            decoder.loads.side_effect = RecursionError
            status, result = self.post("viewer", {"layout": None, "revision": 0})
        self.assertEqual(status, 400)
        self.assertIn("nested too deeply", result["error"])
        self.assertEqual(self.get("viewer")[1]["revision"], 0)

    def test_stale_revision_conflicts(self):
        layout = {"sections": [section()]}
        self.assertEqual(self.post("viewer", {"layout": layout, "revision": 0})[0], 200)
        status, body = self.post("viewer", {"layout": layout, "revision": 0})
        self.assertEqual((status, body["error"]), (409, "Home changed in another window. Reload it before saving."))
        status, body = self.post("viewer", {"layout": layout, "revision": 1})
        self.assertEqual((status, body["revision"]), (200, 2))

    def test_concurrent_saves_one_wins(self):
        results = []
        body = {"layout": {"sections": [section()]}, "revision": 0}
        threads = [threading.Thread(target=lambda: results.append(self.post("viewer", body)[0])) for _ in range(2)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(sorted(results), [200, 409])

    def test_reset_advances_revision(self):
        self.post("viewer", {"layout": {"sections": [section()]}, "revision": 0})
        self.assertEqual(self.post("viewer", {"layout": None, "revision": 1}), (200, {"layout": None, "revision": 2}))
        self.assertEqual(self.get("viewer"), (200, {"layout": None, "revision": 2}))

    def test_validation(self):
        def layout(*sections):
            return {"layout": {"sections": list(sections)}, "revision": 0}

        bad = {
            "size": layout(section(widgets=(("runs", "XL"),))),
            "widget in two sections": layout(section("a"), section("b", "Beta")),
            "duplicate section id": layout(section("a", widgets=(("runs", "S"),)), section("a", "Beta", (("data", "S"),))),
            "13 sections": layout(*[section(f"s{i}", f"T{i}", ((f"w{i}", "S"),)) for i in range(13)]),
            "long title": layout(section(title="x" * 41)),
            "blank title": layout(section(title="  ")),
            "control character": layout(section(title="a\nb")),
            "widget id": layout(section(widgets=(("Runs", "S"),))),
            "extra key": layout({**section(), "columns": 2}),
            "revision type": {"layout": None, "revision": "1"},
            "missing revision": {"layout": None},
            "too large": layout(section(title="x" * 20000)),
        }
        for name, body in bad.items():
            with self.subTest(name):
                self.assertEqual(self.post("viewer", body)[0], 400)
        self.assertEqual(self.get("viewer")[1]["revision"], 0)

    def test_each_account_has_its_own(self):
        self.assertEqual(self.post("viewer", {"layout": {"sections": [section()]}, "revision": 0})[0], 200)
        for user in ("editor", "admin", "outsider"):
            self.assertEqual(self.get(user), (200, {"layout": None, "revision": 0}))

    def test_action_header_and_session(self):
        self.assertEqual(self.post("viewer", {"layout": None, "revision": 0}, headers={})[0], 403)
        self.assertEqual(self.call(self.research, URL)[0], 401)
        self.assertEqual(self.post("viewer", {"layout": None, "revision": 0}, method="PUT")[0], 405)


if __name__ == "__main__":
    unittest.main()
