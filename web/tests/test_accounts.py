"""Normal account, session, workspace and second-factor workflows on an isolated research server."""

import base64
from functools import partial
import http.client
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
import tempfile
import threading
import time
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from accounts import Accounts, RateLimited, _hash
from auth_factors import FactorRequired, code_at
from preview_server import Handler

PASSWORD = "test-only passphrase long enough"


class AccountsTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.accounts = Accounts(self.root)
        self.accounts.bootstrap("admin", PASSWORD)
        server = ThreadingHTTPServer(("127.0.0.1", 0), partial(Handler, directory=str(self.root)))
        server.launch_root = self.root
        server.gateway_role = "research"
        server.operators = {"127.0.0.1"}
        server.accounts = self.accounts
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.server = server
        self.origin = f"http://127.0.0.1:{server.server_port}"

    def call(self, method, path, body=None, cookie=None, origin=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=5)
        try:
            headers = {
                "Origin": self.origin if origin is None else origin,
                "Content-Type": "application/json",
            }
            if cookie:
                headers["Cookie"] = cookie
            conn.request(method, path, json.dumps(body) if body is not None else None, headers)
            res = conn.getresponse()
            data = res.read()
            return res.status, json.loads(data) if data else None, res.getheader("Set-Cookie")
        finally:
            conn.close()

    def manage(self, action, **body):
        return self.accounts.manage("admin", {"action": action, **body})

    def test_login_cookie_and_revocation_through_http(self):
        self.assertIsNone(self.accounts.sign_in("admin", "admin"))
        self.assertEqual(self.call("GET", "/api/auth/session")[0], 401)
        self.assertEqual(self.call("GET", "/api/sim/telemetry")[0], 401)
        status, p, cookie = self.call(
            "POST", "/api/auth/login", {"user": "admin", "password": PASSWORD, "remember": True}
        )
        self.assertEqual(status, 200)
        self.assertIs(p["admin"], True)
        self.assertNotIn("token", p)
        for flag in ("HttpOnly", "SameSite=Strict", "Max-Age"):
            self.assertIn(flag, cookie)
        self.assertNotIn("Domain=", cookie)
        pair = cookie.split(";", 1)[0]
        self.assertEqual(self.call("GET", "/api/auth/session", cookie=pair)[1]["workspace"], "legacy")

        class Telemetry:
            def serve(self, handler):
                return handler.json_reply(200, {"source": "test reader"})

        self.server.telemetry = Telemetry()
        self.assertEqual(
            self.call("GET", "/api/sim/telemetry", cookie=pair)[:2], (200, {"source": "test reader"})
        )
        self.assertEqual(
            self.call("POST", "/api/auth/logout", {}, pair, origin="https://example.invalid")[0], 403
        )
        self.assertEqual(self.call("POST", "/api/auth/logout", {}, pair)[0], 200)
        self.assertEqual(self.call("GET", "/api/auth/session", cookie=pair)[0], 401)
        self.assertEqual(self.call("POST", "/api/auth/register", {"user": "new"})[0], 404)
        self.assertEqual(self.accounts.db_path.stat().st_mode & 0o777, 0o600)

    def test_memberships_roles_and_admin_directory(self):
        self.manage("create_account", user="alex", password=PASSWORD)
        self.manage("create_team", id="grasp", name="Grasp")
        self.manage("create_workspace", id="robot", name="Robot")
        self.manage("set_team_member", id="grasp", user="alex", member=True)
        self.manage("grant_workspace", id="robot", subject_type="team", subject="grasp", role="viewer")
        p = self.accounts.sign_in("alex", PASSWORD)
        self.assertEqual(p["workspace"], "robot")
        self.assertTrue(self.accounts.valid_owner("robot", "alex"))
        self.assertFalse(self.accounts.valid_owner("legacy", "alex"))
        endpoint = "/api/admin/directory"
        pair = "dozo_session=" + p["token"]
        self.assertEqual(self.call("GET", endpoint, cookie=pair)[0], 403)
        self.assertEqual(
            self.call(
                "POST", endpoint, {"action": "create_account", "user": "test", "password": PASSWORD}, pair
            )[0],
            403,
        )
        self.manage("grant_workspace", id="robot", subject_type="user", subject="alex", role="editor")
        self.assertEqual(self.accounts.principal(p["token"])["workspaces"][0]["role"], "editor")
        self.manage("grant_workspace", id="robot", subject_type="user", subject="alex", role=None)
        self.assertEqual(self.accounts.principal(p["token"])["workspaces"][0]["role"], "viewer")
        self.manage("delete_team", id="grasp")
        self.assertIsNone(self.accounts.principal(p["token"])["workspace"])
        self.assertFalse(self.accounts.valid_owner("robot", "alex"))
        self.assertEqual(self.call("POST", "/api/auth/workspace", {"workspace": "robot"}, pair)[0], 403)
        self.assertEqual(self.call("POST", "/api/auth/workspace", {"workspace": "legacy"}, pair)[0], 403)
        self.manage("delete_workspace", id="robot")
        with self.assertRaises(ValueError):
            self.manage("create_workspace", id="robot", name="Reserved ID")

    def test_account_lifecycle_and_last_admin(self):
        for fields in (dict(enabled=False), dict(admin=False)):
            with self.assertRaises(ValueError):
                self.manage("update_account", user="admin", **fields)
        with self.assertRaises(ValueError):
            self.manage("delete_account", user="admin")
        self.manage("create_account", user="alex", password=PASSWORD)
        p = self.accounts.sign_in("alex", PASSWORD)
        self.manage("revoke_sessions", user="alex")
        self.assertIsNone(self.accounts.principal(p["token"]))
        p = self.accounts.sign_in("alex", PASSWORD)
        self.manage("update_account", user="alex", enabled=False)
        self.assertIsNone(self.accounts.principal(p["token"]))
        self.assertIsNone(self.accounts.sign_in("alex", PASSWORD))
        self.manage("delete_account", user="alex")
        with self.assertRaises(ValueError):
            self.manage("create_account", user="alex", password=PASSWORD)
        self.assertNotIn(PASSWORD, json.dumps(self.accounts.directory("admin")))

    def test_reactivation_last_sign_in_and_field_errors(self):
        self.manage("create_account", user="alex", password=PASSWORD)
        listed = lambda: {a["user"]: a for a in self.accounts.directory("admin")["accounts"]}
        self.assertIsNone(listed()["alex"]["last_sign_in"])
        before = int(time.time())
        self.accounts.sign_in("alex", PASSWORD)
        self.assertGreaterEqual(listed()["alex"]["last_sign_in"], before)
        # A deactivated account stays listed and signs in again once reactivated.
        self.manage("update_account", user="alex", enabled=False)
        self.assertFalse(listed()["alex"]["enabled"])
        self.manage("update_account", user="alex", enabled=True)
        self.assertIsNotNone(self.accounts.sign_in("alex", PASSWORD))
        # The administrator directory names the field a rejected value belongs to.
        pair = "dozo_session=" + self.accounts.sign_in("admin", PASSWORD)["token"]
        for body, field in (({"action": "create_account", "user": "a b", "password": PASSWORD}, "user"),
                            ({"action": "create_account", "user": "alex", "password": PASSWORD}, "user"),
                            ({"action": "create_account", "user": "sam", "password": "short"}, "password"),
                            ({"action": "create_team", "id": "Team", "name": "Grasp"}, "id"),
                            ({"action": "create_team", "id": "grasp", "name": " "}, "name")):
            status, reply, _ = self.call("POST", "/api/admin/directory", body, pair)
            self.assertEqual((status, reply.get("field")), (400, field), reply)
        status, reply, _ = self.call("POST", "/api/admin/directory", {"action": "update_account", "user": "nobody"}, pair)
        self.assertEqual((status, "field" in reply), (400, False))

    def test_last_sign_in_migrates_from_the_retained_audit(self):
        import sqlite3
        db = sqlite3.connect(self.accounts.db_path)
        with db:
            db.execute("ALTER TABLE accounts DROP COLUMN last_sign_in")
            db.execute("INSERT INTO audit(at,actor,action,target) VALUES(1700000000,'admin','sign_in','')")
        db.close()
        self.assertEqual(Accounts(self.root).directory("admin")["accounts"][0]["last_sign_in"], 1700000000)

    def test_password_change_idle_lifetime_and_throttle(self):
        a = self.accounts
        p = a.sign_in("admin", PASSWORD)
        alt = a.sign_in("admin", PASSWORD)
        a.change_password(p["token"], PASSWORD, PASSWORD + " new")
        self.assertIsNone(a.principal(alt["token"]))
        q = a.sign_in("admin", PASSWORD + " new")
        with patch("accounts.time.time", return_value=time.time() + a.policy["session_idle_s"] + 2):
            self.assertIsNone(a.principal(q["token"]))
        a.policy["login_account_attempts"] = 2
        self.assertIsNone(a.sign_in("somebody", "wrong", client="workcell"))
        self.assertIsNone(a.sign_in("somebody", "wrong", client="laptop"))
        with self.assertRaises(RateLimited):
            a.sign_in("somebody", "wrong", client="third")
        with patch("accounts.time.time", return_value=time.time() + a.policy["login_window_s"] + 2):
            self.assertIsNone(a.sign_in("somebody", "wrong", client="third"))

    def test_operator_activity_and_unattended_polls(self):
        authority = self.accounts
        passive = authority.sign_in("admin", PASSWORD)
        active = authority.sign_in("admin", PASSWORD)

        def get_session(token):
            return self.call("GET", "/api/auth/session", cookie="dozo_session=" + token)

        with patch("accounts.time.time", return_value=passive["idle_expires"] - 30):
            self.assertEqual(get_session(passive["token"])[1]["idle_expires"], passive["idle_expires"])
            status, touched, _ = self.call(
                "POST", "/api/auth/activity", {}, "dozo_session=" + active["token"]
            )
            self.assertEqual(status, 200)
            self.assertGreater(touched["idle_expires"], active["idle_expires"])
        with patch("accounts.time.time", return_value=passive["idle_expires"] + 2):
            self.assertEqual(get_session(passive["token"])[0], 401)
            self.assertEqual(get_session(active["token"])[0], 200)

    def test_legacy_migration_and_secure_bootstrap(self):
        other = self.root / "old"
        folder = other / "var/dozo/auth"
        folder.mkdir(parents=True)
        salt = "11" * 16
        data = {
            u: {"salt": salt, "iterations": 200000, "hash": _hash(p, salt, 200000)}
            for u, p in [("admin", "admin"), ("alice", PASSWORD)]
        }
        (folder / "users.json").write_text(json.dumps(data))
        a = Accounts(other)
        self.assertIsNone(a.sign_in("admin", "admin"))
        a.bootstrap("admin", PASSWORD)
        self.assertFalse(a.sign_in("alice", PASSWORD)["admin"])
        with a.transaction(False) as db:
            self.assertEqual(
                db.execute("SELECT iterations FROM accounts WHERE user='alice'").fetchone()[0], 600000
            )
        self.assertEqual(Accounts(other).sign_in("admin", PASSWORD)["workspace"], "legacy")
        with self.assertRaises(ValueError):
            a.bootstrap("second", PASSWORD)
        with self.assertRaises(ValueError):
            a.set_password("missing", PASSWORD)

    def test_totp_and_one_use_recovery(self):
        a = self.accounts
        p = a.sign_in("admin", PASSWORD)
        other = a.sign_in("admin", PASSWORD)
        info = a.begin_factor(p["token"], PASSWORD, "test")
        seed = base64.b32decode(info["secret"])
        at = time.time()
        code = code_at(seed, int(at) // 30)
        self.assertIn("otpauth://", info["uri"])
        with self.assertRaises(PermissionError):
            a.confirm_factor(other["token"], code)
        with self.assertRaises(PermissionError):
            a.confirm_factor(p["token"], "")
        result = a.confirm_factor(p["token"], code)
        self.assertEqual(len(result["recovery_codes"]), a.policy["recovery_code_count"])
        self.assertIsNone(a.verify(other["token"]))
        self.assertEqual((a.dir / "factor.key").stat().st_mode & 0o777, 0o600)
        self.assertNotIn(seed, a.db_path.read_bytes())
        self.assertNotIn(result["recovery_codes"][0].encode(), a.db_path.read_bytes())
        with self.assertRaises(FactorRequired):
            a.sign_in("admin", PASSWORD)
        self.assertIsNone(a.sign_in("admin", PASSWORD, code=code))
        with patch("accounts.time.time", return_value=at + 30):
            newcode = code_at(seed, int(at) // 30 + 1)
            self.assertTrue(a.sign_in("admin", PASSWORD, code=newcode)["mfa_enabled"])
            self.assertIsNone(a.sign_in("admin", PASSWORD, code=newcode))
        recovered = a.sign_in("admin", PASSWORD, code=result["recovery_codes"][0])
        self.assertTrue(recovered["mfa_enabled"])
        self.assertIsNone(a.sign_in("admin", PASSWORD, code=result["recovery_codes"][0]))
        a.remove_factor(recovered["token"], PASSWORD, result["recovery_codes"][1], "test")
        self.assertIsNone(a.verify(recovered["token"]))
        self.assertFalse(a.sign_in("admin", PASSWORD)["mfa_enabled"])


if __name__ == "__main__":
    unittest.main()
