"""Exercise the deployment credential, voluntary enrollment and migration from mandatory MFA."""

import base64
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from accounts import Accounts, RateLimited, _hash
from auth_factors import FactorRequired, _cipher, code_at

PASSWORD = "example operator passphrase only"


class DeploymentAdminTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.accounts = Accounts(tmp.name)
        self.handoff = self.accounts.dir / "deployment-admin-enrollment.json"

    def trusted(self, **kwargs):
        return self.accounts.sign_in("admin", "admin", trusted_operator=True, **kwargs)

    def enroll(self, user="admin", password="admin"):
        a = self.accounts
        session = a.sign_in(user, password, trusted_operator=True)
        setup = a.begin_factor(session["token"], password, "test")
        seed = base64.b32decode(setup["secret"])
        result = a.confirm_factor(session["token"], code_at(seed, int(time.time()) // 30))
        self.assertIsNone(a.principal(session["token"]))
        return {
            "user": user,
            "secret": setup["secret"],
            "uri": setup["uri"],
            "recovery_codes": result["recovery_codes"],
        }

    def managed_factory(self):
        """Emulate the verifier and management marker written by a former release."""
        a = self.accounts
        a.bootstrap("admin", PASSWORD)
        with a.transaction() as db:
            salt, rounds = db.execute("SELECT salt,iterations FROM accounts WHERE user='admin'").fetchone()
            db.execute("UPDATE accounts SET hash=? WHERE user='admin'", ("operator$" + _hash("admin", salt, rounds),))
            db.execute("INSERT INTO metadata VALUES('deployment-admin-v2')")
        self.assertFalse(a.provision_deployment_admin())

    def legacy(self):
        """Create the previous release's account, schema and factor in the test directory."""
        a = self.accounts
        a.bootstrap("admin", PASSWORD)
        issued = self.enroll(password=PASSWORD)
        with a.transaction() as db:
            db.execute("INSERT INTO metadata VALUES('deployment-admin-v1')")
            db.execute("CREATE TABLE admin_handoff(id INTEGER PRIMARY KEY, sealed BLOB NOT NULL)")
            db.execute("""CREATE TRIGGER preserve_deployment_admin_factor
                BEFORE DELETE ON factors WHEN OLD.user='admin' AND
                EXISTS(SELECT 1 FROM metadata WHERE id='deployment-admin-v1')
                BEGIN SELECT RAISE(ABORT,'requires MFA'); END""")
            row = db.execute("SELECT * FROM accounts WHERE user='admin'").fetchone()
            db.execute(
                "UPDATE accounts SET hash=? WHERE user='admin'",
                (_hash("admin", row["salt"], row["iterations"]),),
            )
        return issued

    def write_handoff(self, record):
        self.handoff.write_text(json.dumps(record) + "\n")
        self.handoff.chmod(0o600)

    def test_fresh_and_repeat_deploy(self):
        a = self.accounts
        self.assertTrue(a.provision_deployment_admin())
        self.assertIsNone(a.sign_in("admin", "admin"))
        self.assertIsNone(a.sign_in("admin", "admin", trusted_operator="true"))
        self.assertIsNone(self.trusted())
        self.assertFalse(self.handoff.exists())
        with a.transaction(False) as db:
            row = db.execute("SELECT * FROM accounts WHERE user='admin'").fetchone()
            self.assertNotEqual(row["hash"], _hash("admin", row["salt"], row["iterations"]))
            self.assertFalse(row["hash"].startswith("operator$"))
        self.assertFalse(Accounts(a.root).provision_deployment_admin())
        a.set_password("admin", PASSWORD)
        session = a.sign_in("admin", PASSWORD)
        self.assertTrue(session["admin"] and session["deployment_managed"])
        self.assertFalse(session["mfa_enabled"])
        self.assertFalse(Accounts(a.root).provision_deployment_admin())
        self.assertEqual(a.verify(session["token"]), "admin")

    def test_remote_factory_policy_always_checks_an_enrolled_factor(self):
        a = self.accounts
        self.managed_factory()
        session = self.trusted()
        current = a.factory_policy(session["token"])
        change = {"mode": "operator_or_authenticator", "revision": current["revision"]}
        self.assertEqual(a.factory_policy(session["token"], change)["mode"], change["mode"])
        with self.assertRaisesRegex(ValueError, "has changed"):
            a.factory_policy(session["token"], change)
        self.assertIsNone(a.sign_in("admin", "admin"))
        codes = self.enroll()["recovery_codes"]
        with self.assertRaises(FactorRequired):
            a.sign_in("admin", "admin")
        remote = a.sign_in("admin", "admin", code=codes[0])
        self.assertTrue(remote["admin"])
        current = a.factory_policy(remote["token"])
        a.factory_policy(remote["token"], {"mode": "operator_device", "revision": current["revision"]})
        self.assertIsNone(a.principal(remote["token"]))
        self.assertIsNone(a.sign_in("admin", "admin", code=codes[1]))

    def test_user_can_enable_disable_and_redeploy(self):
        a = self.accounts
        self.managed_factory()
        codes = self.enroll()["recovery_codes"]
        self.assertFalse(a.provision_deployment_admin())
        with self.assertRaises(FactorRequired):
            self.trusted()
        self.assertIsNone(a.sign_in("admin", "admin", code=codes[0]))
        session = self.trusted(code=codes[0])
        self.assertTrue(session["mfa_enabled"])
        self.assertIsNone(self.trusted(code=codes[0]))
        with self.assertRaises(PermissionError):
            a.remove_factor(session["token"], "admin", "incorrect", "test")
        a.remove_factor(session["token"], "admin", codes[1], "test")
        self.assertIsNone(a.principal(session["token"]))
        self.assertFalse(a.provision_deployment_admin())
        self.assertFalse(self.trusted()["mfa_enabled"])
        self.assertFalse(self.handoff.exists())

    def test_preserve_preexisting_admin_factor_and_other_accounts(self):
        a = self.accounts
        a.bootstrap("admin", PASSWORD)
        a.manage("admin", {"action": "create_account", "user": "operator", "password": PASSWORD})
        codes = self.enroll(password=PASSWORD)["recovery_codes"]
        old = a.sign_in("admin", PASSWORD, code=codes[0])
        operator = a.sign_in("operator", PASSWORD)
        self.assertTrue(a.provision_deployment_admin())
        self.assertFalse(self.handoff.exists())
        self.assertIsNone(a.principal(old["token"]))
        self.assertEqual(a.verify(operator["token"]), "operator")
        self.assertIsNone(a.sign_in("operator", "admin"))
        self.assertIsNone(self.trusted(code=codes[1]))
        with self.assertRaises(FactorRequired):
            a.sign_in("admin", PASSWORD)
        self.assertTrue(a.sign_in("admin", PASSWORD, code=codes[1])["mfa_enabled"])
        with self.assertRaises(ValueError):
            a.set_password("operator", "admin")
        rotated_password = PASSWORD + " changed"
        a.set_password("admin", rotated_password)
        before = a.sign_in("admin", rotated_password, code=codes[2])
        self.assertFalse(Accounts(a.root).provision_deployment_admin())
        self.assertEqual(a.verify(before["token"]), "admin")
        self.assertIsNone(self.trusted(code=codes[3]))
        self.assertTrue(a.sign_in("admin", rotated_password, code=codes[3])["admin"])

    def test_promotion_removes_former_members_credentials(self):
        a = self.accounts
        a.bootstrap("owner", PASSWORD)
        a.manage("owner", {"action": "create_account", "user": "admin", "password": PASSWORD})
        codes = self.enroll(password=PASSWORD)["recovery_codes"]
        old = a.sign_in("admin", PASSWORD, code=codes[0])
        self.assertFalse(old["admin"])
        a.provision_deployment_admin()
        self.assertIsNone(a.verify(old["token"]))
        self.assertIsNone(a.sign_in("admin", "admin", code=codes[1]))
        self.assertIsNone(self.trusted())
        self.assertIsNone(a.sign_in("admin", PASSWORD, code=codes[1]))
        a.set_password("admin", PASSWORD + " replacement")
        self.assertFalse(a.sign_in("admin", PASSWORD + " replacement")["mfa_enabled"])
        with a.transaction(False) as db:
            self.assertEqual(
                db.execute("SELECT count(*) FROM recovery_codes WHERE user='admin'").fetchone()[0], 0
            )
        for change in ({"action": "delete_account"}, {"action": "update_account", "admin": False},
                       {"action": "update_account", "enabled": False}):
            with self.assertRaisesRegex(ValueError, "must remain enabled"):
                a.manage("owner", {"user": "admin", **change})
        self.assertFalse(a.provision_deployment_admin())
        self.assertTrue(a.sign_in("admin", PASSWORD + " replacement")["admin"])

    def test_matching_v1_handoff_retires_only_generated_factor(self):
        a = self.accounts
        issued = self.legacy()
        self.write_handoff(issued)
        self.assertIsNone(self.trusted(code=issued["recovery_codes"][0]))
        self.assertTrue(a.provision_deployment_admin())
        self.assertFalse(self.handoff.exists())
        self.assertFalse(self.trusted()["mfa_enabled"])
        self.assertIsNone(a.sign_in("admin", "admin", code=issued["recovery_codes"][0]))
        with a.transaction(False) as db:
            self.assertFalse(a._legacy_managed(db, "admin"))
            self.assertTrue(a._deployment_managed(db, "admin"))
            self.assertEqual(
                db.execute("SELECT count(*) FROM recovery_codes WHERE user='admin'").fetchone()[0], 0
            )
            self.assertFalse(
                db.execute(
                    "SELECT 1 FROM sqlite_master WHERE name='preserve_deployment_admin_factor'"
                ).fetchone()
            )
        self.assertFalse(a.provision_deployment_admin())

    def test_pending_encrypted_v1_handoff_proves_generated_seed(self):
        a = self.accounts
        issued = self.legacy()
        sealed = _cipher(a.dir).encrypt(json.dumps(issued).encode())
        with a.transaction() as db:
            db.execute("INSERT INTO admin_handoff VALUES(1,?)", (sealed,))
        self.assertTrue(a.provision_deployment_admin())
        self.assertFalse(self.handoff.exists())
        self.assertFalse(self.trusted()["mfa_enabled"])
        with a.transaction(False) as db:
            self.assertIsNone(db.execute("SELECT sealed FROM admin_handoff").fetchone())

    def test_unmatched_v1_handoff_preserves_user_factor(self):
        a = self.accounts
        issued = self.legacy()
        self.write_handoff({**issued, "secret": "stale-deployment-secret"})
        old_file = self.handoff.read_bytes()
        a.provision_deployment_admin()
        self.assertEqual(self.handoff.read_bytes(), old_file)
        with self.assertRaises(FactorRequired):
            self.trusted()
        self.assertTrue(self.trusted(code=issued["recovery_codes"][0])["mfa_enabled"])
        self.assertFalse(a.provision_deployment_admin())

    def test_untrusted_v1_file_cannot_authorize_factor_removal(self):
        a = self.accounts
        issued = self.legacy()
        other = self.handoff.with_name("other-file")
        other.write_text(json.dumps(issued))
        other.chmod(0o600)
        self.handoff.symlink_to(other)
        a.provision_deployment_admin()
        self.assertTrue(self.handoff.is_symlink())
        with self.assertRaises(FactorRequired):
            self.trusted()

    def test_retry_retiring_private_file_after_interruption(self):
        a = self.accounts
        self.write_handoff(self.legacy())
        with patch("pathlib.Path.unlink", side_effect=OSError("Busy handoff path")):
            with self.assertRaises(OSError):
                a.provision_deployment_admin()
        self.assertFalse(self.trusted()["mfa_enabled"])
        self.assertTrue(self.handoff.exists())
        self.assertFalse(a.provision_deployment_admin())
        self.assertFalse(self.handoff.exists())

    def test_lost_factor_can_be_reset_locally(self):
        a = self.accounts
        self.managed_factory()
        codes = self.enroll()["recovery_codes"]
        session = self.trusted(code=codes[0])
        a.local_reset_mfa("admin")
        self.assertIsNone(a.verify(session["token"]))
        self.assertFalse(a.provision_deployment_admin())
        self.assertFalse(self.trusted()["mfa_enabled"])
        self.assertFalse(self.handoff.exists())

    def test_password_challenges_reserve_only_client_budget(self):
        a = self.accounts
        self.managed_factory()
        recovery = self.enroll()["recovery_codes"]
        a.policy.update(login_account_attempts=2, login_client_attempts=4)
        for _ in range(3):
            with self.assertRaises(FactorRequired):
                self.trusted(client="operator")
        with a.transaction(False) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM sessions").fetchone()[0], 0)
        self.assertTrue(self.trusted(client="operator", code=recovery[0])["admin"])
        with self.assertRaises(FactorRequired):
            self.trusted(client="operator")
        with self.assertRaises(RateLimited):
            self.trusted(client="operator", code=recovery[1])
        self.assertTrue(self.trusted(client="another-client", code=recovery[1])["admin"])

    def test_wrong_factor_remains_an_account_failure(self):
        a = self.accounts
        self.managed_factory()
        code = self.enroll()["recovery_codes"][0]
        a.policy["login_account_attempts"] = 2
        self.assertIsNone(self.trusted(client="first-client", code="invalid"))
        with self.assertRaises(FactorRequired):
            self.trusted(client="first-client")
        self.assertIsNone(self.trusted(client="second-client", code="invalid"))
        with self.assertRaises(RateLimited):
            self.trusted(client="third-client", code=code)

    def test_unreconciled_v1_account_missing_factor_fails_closed(self):
        a = self.accounts
        a.bootstrap("admin", PASSWORD)
        old_session = a.sign_in("admin", PASSWORD)
        with a.transaction() as db:
            db.execute("INSERT INTO metadata VALUES('deployment-admin-v1')")
        self.assertIsNone(a.verify(old_session["token"]))
        self.assertIsNone(a.sign_in("admin", PASSWORD))
        self.assertTrue(a.provision_deployment_admin())
        self.assertIsNone(a.verify(old_session["token"]))
        self.assertIsNone(self.trusted())
        self.assertFalse(a.sign_in("admin", PASSWORD)["mfa_enabled"])

    def test_existing_credentials_survive_adoption_and_restarts(self):
        a = self.accounts
        # A genuine administrator imported from the pre-SQLite directory keeps the exact verifier.
        root = a.root / "old"
        private = root / "var/dozo/auth"
        private.mkdir(parents=True)
        salt, rounds = "82" * 16, 10000
        digest = _hash(PASSWORD, salt, rounds)
        (private / "users.json").write_text(json.dumps({
            "admin": {"salt": salt, "iterations": rounds, "hash": digest.upper()}
        }))
        for first in (True, False, False):
            loaded = Accounts(root)
            self.assertEqual(loaded.provision_deployment_admin(), first)
            with loaded.transaction(False) as db:
                data = db.execute("SELECT salt,iterations,hash FROM accounts WHERE user='admin'").fetchone()
            self.assertEqual(tuple(data), (salt, rounds, digest))
        token = loaded.sign_in("admin", PASSWORD)["token"]
        with loaded.transaction(False) as db:
            upgraded = tuple(db.execute("SELECT salt,iterations,hash FROM accounts WHERE user='admin'").fetchone())
        self.assertEqual(upgraded[1], loaded.policy["pbkdf2_iterations"])
        self.assertFalse(Accounts(root).provision_deployment_admin())
        self.assertTrue(loaded.principal(token)["admin"])
        self.assertIsNone(loaded.sign_in("admin", "admin", trusted_operator=True))

    def test_unrecognized_verifier_is_never_reset_to_the_factory_password(self):
        a = self.accounts
        a.bootstrap("admin", PASSWORD)
        with a.transaction() as db:
            db.execute("UPDATE accounts SET hash='unknown-verifier'")
        with self.assertRaisesRegex(ValueError, "local password recovery"):
            a.provision_deployment_admin()
        with a.transaction(False) as db:
            self.assertEqual(db.execute("SELECT hash FROM accounts").fetchone()[0], "unknown-verifier")

    def test_v1_chosen_password_survives_proven_generated_factor_retirement(self):
        a = self.accounts
        generated = self.legacy()
        self.write_handoff(generated)
        a.set_password("admin", PASSWORD)
        self.assertTrue(Accounts(a.root).provision_deployment_admin())
        self.assertFalse(Accounts(a.root).provision_deployment_admin())
        self.assertIsNone(self.trusted())
        self.assertFalse(a.sign_in("admin", PASSWORD)["mfa_enabled"])
        self.assertFalse(self.handoff.exists())

    def test_admin_grants_revocations_and_prior_disabled_builtin(self):
        a = self.accounts
        a.provision_deployment_admin()
        a.set_password("admin", PASSWORD)
        a.manage("admin", {"action": "create_account", "user": "operator", "password": PASSWORD})
        ordinary = a.sign_in("operator", PASSWORD)
        a.manage("admin", {"action": "update_account", "user": "operator", "admin": True})
        self.assertIsNone(a.verify(ordinary["token"]))
        delegate = a.sign_in("operator", PASSWORD)
        self.assertTrue(delegate["admin"])
        # Simulate an old release that let an administrator disable the reserved ID.
        with a.transaction() as db:
            db.execute("UPDATE accounts SET enabled=0 WHERE user='admin'")
        loaded = Accounts(a.root)
        self.assertTrue(loaded.provision_deployment_admin())
        self.assertFalse(Accounts(a.root).provision_deployment_admin())
        self.assertTrue(loaded.sign_in("admin", PASSWORD)["admin"])
        self.assertIsNone(self.trusted())
        self.assertEqual(loaded.verify(delegate["token"]), "operator")
        loaded.manage("admin", {"action": "update_account", "user": "operator", "admin": False})
        self.assertIsNone(loaded.verify(delegate["token"]))
        self.assertFalse(loaded.sign_in("operator", PASSWORD)["admin"])
        with self.assertRaises(PermissionError):
            loaded.directory("operator")

    def test_provision_cli_requires_existing_identity_store_after_authenticated_release(self):
        root = self.accounts.root / "release fixture"
        receipt = root / "var/dozo/releases/simulation.json"
        receipt.parent.mkdir(parents=True)
        dbpath = root / "var/dozo/auth/accounts.sqlite3"
        command = [sys.executable, str(Path(__file__).resolve().parents[1] / "accounts.py"),
                   "--root", str(root), "provision-admin", "admin"]

        def run(ok):
            result = subprocess.run(command, capture_output=True, text=True)
            self.assertEqual(result.returncode == 0, ok, result.stderr)
            if not ok:
                self.assertIn("Restore its database and MFA key", result.stderr)

        authenticated = {"role": "simulation", "files": {"deploy/accounts.py": {"sha256": "a" * 64}}}
        fresh = self.accounts.root / "new lab"
        fresh_command = [sys.executable, command[1], "--root", str(fresh), "provision-admin", "admin"]
        subprocess.run(fresh_command, check=True, capture_output=True)
        self.assertIsNone(Accounts(fresh).sign_in("admin", "admin", trusted_operator=True))

        receipt.write_text(json.dumps(authenticated))
        run(False)
        self.assertFalse(dbpath.parent.exists())
        dbpath.parent.mkdir()
        dbpath.touch()
        run(False)
        self.assertEqual(dbpath.stat().st_size, 0)
        Accounts(root)  # Non-empty SQLite file containing an empty directory.
        run(False)
        receipt.write_text(json.dumps({"role": "simulation", "files": {"deploy/preview_server.py": {}}}))
        run(True)
        loaded = Accounts(root)
        loaded.set_password("admin", PASSWORD)
        receipt.write_text(json.dumps(authenticated))
        run(True)
        run(True)
        self.assertTrue(Accounts(root).sign_in("admin", PASSWORD)["admin"])
        self.assertIsNone(loaded.sign_in("admin", "admin", trusted_operator=True))
