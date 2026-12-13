"""The research host is the only writer of DOZO identities, memberships and sessions."""

from contextlib import contextmanager
import getpass
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import secrets
import sqlite3
import time

from account_directory import Directory, FieldError, ID, username
from auth_factors import FACTOR_SCHEMA, FactorRequired, Factors
from security_policy import FACTORY_LOGIN_MODES, read_policy

SESSION = re.compile(r"[A-Za-z0-9_-]{43}\Z")


class PolicyConflict(ValueError):
    pass


class RateLimited(Exception):
    def __init__(self, retry_after):
        super().__init__("Too many sign-in attempts. Try again later.")
        self.retry_after = int(retry_after)


def _hash(password, salt, iterations):
    return hashlib.pbkdf2_hmac("sha256", password.encode(), bytes.fromhex(salt), iterations).hex()


def _login_hash(user, password, salt, iterations):
    value = _hash(password, salt, iterations)
    # Older viewers accept only a bare digest. They cannot authenticate this
    # operator-device credential while two releases overlap.
    return "operator$" + value if user == "admin" and password == "admin" else value


def _digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


SCHEMA = """
CREATE TABLE IF NOT EXISTS accounts(
 user TEXT PRIMARY KEY, salt TEXT NOT NULL, hash TEXT NOT NULL, iterations INTEGER NOT NULL,
 admin INTEGER NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 1, deleted INTEGER NOT NULL DEFAULT 0,
 last_sign_in INTEGER);
CREATE TABLE IF NOT EXISTS teams(id TEXT PRIMARY KEY, name TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS workspaces(id TEXT PRIMARY KEY, name TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS members(team TEXT REFERENCES teams, user TEXT REFERENCES accounts, PRIMARY KEY(team,user));
CREATE TABLE IF NOT EXISTS user_grants(workspace TEXT REFERENCES workspaces, user TEXT REFERENCES accounts,
 role TEXT NOT NULL CHECK(role IN ('viewer','editor')), PRIMARY KEY(workspace,user));
CREATE TABLE IF NOT EXISTS team_grants(workspace TEXT REFERENCES workspaces, team TEXT REFERENCES teams,
 role TEXT NOT NULL CHECK(role IN ('viewer','editor')), PRIMARY KEY(workspace,team));
CREATE INDEX IF NOT EXISTS grants_by_user ON user_grants(user,workspace,role);
CREATE INDEX IF NOT EXISTS teams_by_member ON members(user,team);
CREATE INDEX IF NOT EXISTS grants_by_team ON team_grants(team,workspace,role);
CREATE TABLE IF NOT EXISTS sessions(digest TEXT PRIMARY KEY, user TEXT NOT NULL REFERENCES accounts,
 expires INTEGER NOT NULL, last_seen INTEGER NOT NULL, workspace TEXT);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user);
CREATE TABLE IF NOT EXISTS remote_factory_sessions(
 digest TEXT PRIMARY KEY REFERENCES sessions(digest) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS attempts(id INTEGER PRIMARY KEY, at INTEGER NOT NULL, subject TEXT NOT NULL, client TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS attempts_at ON attempts(at);
CREATE INDEX IF NOT EXISTS attempts_subject ON attempts(subject,at);
CREATE INDEX IF NOT EXISTS attempts_client ON attempts(client,at);
CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY, at INTEGER NOT NULL, actor TEXT NOT NULL,
 action TEXT NOT NULL, target TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS audit_time ON audit(at);
CREATE TABLE IF NOT EXISTS metadata(id TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS factory_policy(
 singleton INTEGER PRIMARY KEY CHECK(singleton=1), mode TEXT NOT NULL, version INTEGER NOT NULL);
"""


class Accounts(Directory, Factors):
    def __init__(self, root):
        self.policy = read_policy()
        self.root = Path(root)
        self.dir = self.root / "var/dozo/auth"
        self.dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.dir.chmod(0o700)
        self.db_path = self.dir / "accounts.sqlite3"
        # Set permissions before SQLite writes anything, including on a shared installation.
        fd = os.open(self.db_path, os.O_CREAT | os.O_WRONLY, 0o600)
        os.close(fd)
        self.db_path.chmod(0o600)
        from hardware_registry import SCHEMA as HARDWARE_SCHEMA
        db = self._connection()
        try:
            db.executescript(SCHEMA + FACTOR_SCHEMA + HARDWARE_SCHEMA)
        finally:
            db.close()
        with self.transaction() as db:
            if "last_sign_in" not in {r["name"] for r in db.execute("PRAGMA table_info(accounts)")}:
                # An older directory starts from the sign-ins its audit still retains.
                db.execute("ALTER TABLE accounts ADD COLUMN last_sign_in INTEGER")
                db.execute("""UPDATE accounts SET last_sign_in=
                              (SELECT max(at) FROM audit WHERE actor=accounts.user AND action='sign_in')""")
            self._migrate(db)

    def _connection(self):
        db = sqlite3.connect(self.db_path, timeout=10, isolation_level=None)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys=ON")
        return db

    @contextmanager
    def transaction(self, write=True):
        db = self._connection()
        try:
            db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
            yield db
            db.commit()
        except BaseException:
            db.rollback()
            raise
        finally:
            db.close()

    def _migrate(self, db):
        if db.execute("SELECT 1 FROM metadata WHERE id='legacy-users-v1'").fetchone():
            return
        path = self.dir / "users.json"
        if path.exists():
            # An older build installed a predictable default. Reserve that ID for local bootstrap.
            for user, r in json.loads(path.read_text()).items():
                salt, digest, rounds = r["salt"], r["hash"], r["iterations"]
                if (
                    not isinstance(user, str)
                    or not isinstance(salt, str)
                    or not re.fullmatch(r"[0-9a-fA-F]{32}", salt)
                    or not isinstance(digest, str)
                    or not re.fullmatch(r"[0-9a-fA-F]{64}", digest)
                    or type(rounds) is not int
                    or not 1000 <= rounds <= 5000000
                ):
                    raise ValueError("Unrecognized legacy account record.")
                weak_default = user == "admin" and hmac.compare_digest(_hash("admin", salt, rounds), digest.lower())
                db.execute(
                    "INSERT INTO accounts(user,salt,hash,iterations,admin,enabled) VALUES(?,?,?,?,?,?)",
                    (user, salt, digest.lower(), rounds, user == "admin", not weak_default),
                )
        db.execute("INSERT INTO metadata VALUES('legacy-users-v1')")

    def _credentials(self, user, password):
        low, high = self.policy["password_min_chars"], self.policy["password_max_chars"]
        if (
            not isinstance(password, str)
            or not low <= len(password) <= high
            or not password.strip()
            or user.casefold() == password.casefold()
            or len(set(password)) < 3
        ):
            raise FieldError(
                "password", f"Use a passphrase of {low} to {high} characters with more than two distinct characters."
            )
        salt = secrets.token_hex(16)
        return salt, _hash(password, salt, self.policy["pbkdf2_iterations"]), self.policy["pbkdf2_iterations"]

    def _audit(self, db, actor, action, target):
        at = int(time.time())
        db.execute("INSERT INTO audit(at,actor,action,target) VALUES(?,?,?,?)", (at, actor, action, target))
        db.execute("DELETE FROM audit WHERE at < ?", (at - self.policy["audit_retention_days"] * 86400,))

    def bootstrap(self, user, password):
        user = username(user)
        credentials = self._credentials(user, password)
        with self.transaction() as db:
            if db.execute("SELECT 1 FROM accounts WHERE admin=1 AND enabled=1 AND deleted=0").fetchone():
                raise ValueError("An administrator already exists.")
            existing = db.execute("SELECT admin,deleted FROM accounts WHERE user=?", (user,)).fetchone()
            if existing and (not existing["admin"] or existing["deleted"]):
                raise ValueError("That account ID is already in use.")
            db.execute(
                """INSERT INTO accounts(user,salt,hash,iterations,admin) VALUES(?,?,?,?,1)
                ON CONFLICT(user) DO UPDATE SET salt=excluded.salt,hash=excluded.hash,
                iterations=excluded.iterations,admin=1,enabled=1""",
                (user, *credentials),
            )
            self._audit(db, "local-console", "bootstrap", user)

    def provision_deployment_admin(self):
        """Reserve the administrator ID on first install and preserve established credentials on upgrade."""
        with self.transaction() as db:
            row = db.execute("SELECT * FROM accounts WHERE user='admin'").fetchone()
            managed = self._deployment_managed(db, "admin")
            legacy = self._legacy_managed(db, "admin")
            active = bool(row and row["admin"] and row["enabled"] and not row["deleted"])
            # Only a genuine administrator may carry credentials into the reserved account.
            # A disabled established administrator can be recovered; a previous member or
            # retired identity must never inherit elevated access using its old password.
            established = active or bool(
                row and (managed or legacy) and row["admin"] and not row["deleted"]
            )
            retain_credentials = False
            if established:
                default_digest = _hash("admin", row["salt"], row["iterations"])
                if re.fullmatch(r"[0-9a-f]{64}", row["hash"]):
                    retain_credentials = not hmac.compare_digest(row["hash"], default_digest)
                elif hmac.compare_digest(row["hash"], "operator$" + default_digest):
                    retain_credentials = row["iterations"] >= self.policy["pbkdf2_iterations"]
                else:
                    raise ValueError("Unrecognized administrator password record. Restore the account directory or use local password recovery.")
            changed = not (managed and active and retain_credentials and not legacy)
            if changed:
                if legacy:
                    self._migrate_admin_factor(db)
                if row and not established:
                    self._clear_factors(db, "admin")
                if retain_credentials:
                    db.execute("UPDATE accounts SET admin=1,enabled=1 WHERE user='admin'")
                else:
                    salt = secrets.token_hex(16)
                    rounds = self.policy["pbkdf2_iterations"]
                    # Only an established legacy administrator may keep the old device-bound credential.
                    # A fresh or recycled ID has no usable login until the local operator sets a password.
                    password = "admin" if established else secrets.token_urlsafe(32)
                    db.execute(
                        """INSERT INTO accounts(user,salt,hash,iterations,admin) VALUES('admin',?,?,?,1)
                        ON CONFLICT(user) DO UPDATE SET salt=excluded.salt,hash=excluded.hash,
                        iterations=excluded.iterations,admin=1,enabled=1,deleted=0""",
                        (salt, _login_hash("admin", password, salt, rounds), rounds),
                    )
                db.execute("INSERT OR IGNORE INTO metadata VALUES('deployment-admin-v2')")
                db.execute("DELETE FROM sessions WHERE user='admin'")
                self._audit(db, "local-console", "provision_admin", "admin")
        self._retire_admin_handoff()
        return changed

    def set_password(self, user, password):
        """Local administrative recovery updates an existing enabled or disabled account."""
        credentials = self._credentials(user, password)
        with self.transaction() as db:
            if not db.execute(
                "UPDATE accounts SET salt=?,hash=?,iterations=? WHERE user=? AND deleted=0",
                (*credentials, user),
            ).rowcount:
                raise ValueError("Unknown account.")
            db.execute("DELETE FROM sessions WHERE user=?", (user,))
            db.execute("DELETE FROM attempts WHERE subject=?", (_digest(user),))
            self._audit(db, "local-console", "set_password", user)

    def _attempt(self, user, client):
        now = int(time.time())
        window = self.policy["login_window_s"]
        subject, client = _digest(user), _digest(client)
        with self.transaction() as db:
            db.execute("DELETE FROM attempts WHERE at<=?", (now - window,))
            for column, value, limit in (
                ("client", client, self.policy["login_client_attempts"]),
                ("subject", subject, self.policy["login_account_attempts"]),
            ):
                count, oldest = db.execute(
                    f"SELECT count(*),min(at) FROM attempts WHERE {column}=?", (value,)
                ).fetchone()
                if count >= limit:
                    raise RateLimited(max(1, oldest + window - now))
            attempt = db.execute(
                "INSERT INTO attempts(at,subject,client) VALUES(?,?,?)", (now, subject, client)
            ).lastrowid
            record = db.execute(
                "SELECT * FROM accounts WHERE user=? AND enabled=1 AND deleted=0", (user,)
            ).fetchone()
            return attempt, record

    @contextmanager
    def _sign_in_transaction(self, attempt):
        with self.transaction() as db:
            try:
                yield db
                return
            except FactorRequired as prompt:
                # The password was accepted. Keep this request in the client limit
                # and release only its account reservation before returning the challenge.
                db.execute("UPDATE attempts SET subject='' WHERE id=?", (attempt,))
                challenge = prompt
        raise challenge

    def _factory_policy(self, db):
        row = db.execute("SELECT mode,version FROM factory_policy WHERE singleton=1").fetchone()
        mode, version = tuple(row) if row else (self.policy["factory_login_mode"], 0)
        return {"mode": mode, "revision": f"{version}/{mode}"}

    def factory_policy(self, token, changes=None):
        with self.transaction(write=changes is not None) as db:
            actor = self._principal(db, token, touch=False)
            if not actor or not actor["admin"]:
                raise PermissionError("Platform administrator access required.")
            state = self._factory_policy(db)
            if changes is not None:
                if set(changes) != {"mode", "revision"} or changes["mode"] not in FACTORY_LOGIN_MODES:
                    raise ValueError("Select a supported factory login policy and include its revision.")
                if changes["revision"] != state["revision"]:
                    raise PolicyConflict("The sign-in policy has changed. Reload it before saving.")
                if state["mode"] != changes["mode"]:
                    db.execute("""INSERT INTO factory_policy VALUES(1,?,1)
                                  ON CONFLICT(singleton) DO UPDATE SET mode=excluded.mode,version=version+1""",
                               (changes["mode"],))
                    if changes["mode"] == "operator_device":
                        db.execute("DELETE FROM sessions WHERE digest IN (SELECT digest FROM remote_factory_sessions)")
                    self._audit(db, actor["user"], "factory_login_policy", changes["mode"])
                    state = self._factory_policy(db)
            return state

    def sign_in(self, user, password, remember=False, client="local", code=None, *, trusted_operator=False):
        if (
            not isinstance(user, str)
            or len(user) > 128
            or not isinstance(password, str)
            or not 0 < len(password) <= self.policy["password_max_chars"]
            or not isinstance(client, str)
        ):
            return None
        # Reserve a slot before the expensive hash; concurrent failures cannot all pass a pre-check.
        attempt, record = self._attempt(user, client)
        rounds = record["iterations"] if record else self.policy["pbkdf2_iterations"]
        calculated = _login_hash(user, password, record["salt"] if record else "00" * 16, rounds)
        with self._sign_in_transaction(attempt) as db:
            account = db.execute(
                "SELECT * FROM accounts WHERE user=? AND enabled=1 AND deleted=0", (user,)
            ).fetchone()
            if not record or not account or not hmac.compare_digest(calculated, account["hash"]):
                self._audit(db, user if ID.fullmatch(user) else "unknown", "sign_in_denied", "")
                return None
            managed = self._deployment_managed(db, user)
            fixed_password = user == "admin" and password == "admin"
            trusted = managed and trusted_operator is True
            if fixed_password and not trusted:
                remote_factor = (managed and self._factory_policy(db)["mode"] == "operator_or_authenticator"
                                 and self._active_factor(db, user) is not None)
                if not remote_factor:
                    self._audit(db, user, "sign_in_denied", "")
                    return None
            if not self._check_factor(db, user, code):
                self._audit(db, user, "sign_in_denied", "")
                return None
            db.execute("DELETE FROM attempts WHERE id=?", (attempt,))
            if rounds < self.policy["pbkdf2_iterations"]:
                salt = secrets.token_hex(16)
                db.execute(
                    "UPDATE accounts SET salt=?,hash=?,iterations=? WHERE user=?",
                    (
                        salt,
                        _login_hash(user, password, salt, self.policy["pbkdf2_iterations"]),
                        self.policy["pbkdf2_iterations"],
                        user,
                    ),
                )
            now = int(time.time())
            expires = now + self.policy["remember_lifetime_s" if remember is True else "session_lifetime_s"]
            db.execute(
                "DELETE FROM sessions WHERE expires<=? OR last_seen<=?",
                (now, now - self.policy["session_idle_s"]),
            )
            db.execute(
                """DELETE FROM sessions WHERE user=? AND digest NOT IN
                (SELECT digest FROM sessions WHERE user=? ORDER BY last_seen DESC,rowid DESC LIMIT ?)""",
                (user, user, self.policy["max_sessions_per_account"] - 1),
            )
            scopes = self._workspaces(db, user, bool(account["admin"]))
            active = "legacy" if account["admin"] else (scopes[0]["id"] if scopes else None)
            token = secrets.token_urlsafe(32)
            db.execute("INSERT INTO sessions VALUES(?,?,?,?,?)", (_digest(token), user, expires, now, active))
            db.execute("UPDATE accounts SET last_sign_in=? WHERE user=?", (now, user))
            if fixed_password and not trusted:
                db.execute("INSERT INTO remote_factory_sessions VALUES(?)", (_digest(token),))
            self._audit(db, user, "sign_in", "")
            return dict(
                token=token,
                user=user,
                admin=bool(account["admin"]),
                deployment_managed=managed,
                expires=expires,
                idle_expires=min(expires, now + self.policy["session_idle_s"]),
                workspace=active,
                workspaces=scopes,
                mfa_enabled=self._active_factor(db, user) is not None,
            )

    def _principal(self, db, token, *, touch=True):
        if not isinstance(token, str) or not SESSION.fullmatch(token):
            return None
        digest, now = _digest(token), int(time.time())
        row = db.execute(
            """SELECT s.*, a.admin FROM sessions s JOIN accounts a ON a.user=s.user
            WHERE s.digest=? AND a.enabled=1 AND a.deleted=0 AND s.expires>? AND s.last_seen>?""",
            (digest, now, now - self.policy["session_idle_s"]),
        ).fetchone()
        if row is None:
            return None
        managed = self._deployment_managed(db, row["user"])
        enrolled = self._active_factor(db, row["user"]) is not None
        if not enrolled and self._legacy_managed(db, row["user"]):
            return None
        scopes = self._workspaces(db, row["user"], bool(row["admin"]))
        active = row["workspace"] if any(w["id"] == row["workspace"] for w in scopes) else None
        if touch:
            db.execute("UPDATE sessions SET last_seen=?,workspace=? WHERE digest=?", (now, active, digest))
        return dict(
            user=row["user"],
            admin=bool(row["admin"]),
            workspace=active,
            workspaces=scopes,
            expires=row["expires"],
            idle_expires=min(
                row["expires"], (now if touch else row["last_seen"]) + self.policy["session_idle_s"]
            ),
            mfa_enabled=enrolled,
            deployment_managed=managed,
        )

    def principal(self, token):
        # Sensor polling and passive media reads must not extend an unattended session.
        with self.transaction(write=False) as db:
            return self._principal(db, token, touch=False)

    def activity(self, token):
        with self.transaction() as db:
            return self._principal(db, token, touch=True)

    def verify(self, token):
        principal = self.principal(token)
        return principal["user"] if principal else None

    def sign_out(self, token):
        if isinstance(token, str) and SESSION.fullmatch(token):
            with self.transaction() as db:
                p = self._principal(db, token, touch=False)
                db.execute("DELETE FROM sessions WHERE digest=?", (_digest(token),))
                if p:
                    self._audit(db, p["user"], "sign_out", "")

    def change_password(self, token, current, new, client="local"):
        p = self.principal(token)
        if not p:
            raise PermissionError("Sign in again.")
        if current == new:
            raise ValueError("Choose a different new password.")
        credentials = self._credentials(p["user"], new)
        attempt = self._reauthenticate(token, current, client)
        with self.transaction() as db:
            if not self._principal(db, token, touch=False):
                raise PermissionError("The session has ended.")
            db.execute("DELETE FROM attempts WHERE id=?", (attempt,))
            db.execute(
                "UPDATE accounts SET salt=?,hash=?,iterations=? WHERE user=?", (*credentials, p["user"])
            )
            db.execute("DELETE FROM sessions WHERE user=?", (p["user"],))
            self._audit(db, p["user"], "change_password", p["user"])

    def local_reset_mfa(self, user):
        """Recover an enrolled account after loss of both authenticator and recovery codes."""
        with self.transaction() as db:
            if self._active_factor(db, user) is None:
                raise ValueError("No authenticator is enrolled for that account.")
            self._clear_factors(db, user)
            db.execute("DELETE FROM sessions WHERE user=?", (user,))
            self._audit(db, "local-console", "local_reset_mfa", user)

    def select_workspace(self, token, workspace):
        with self.transaction() as db:
            p = self._principal(db, token)
            if not p or not any(w["id"] == workspace for w in p["workspaces"]):
                raise PermissionError("Workspace access denied.")
            db.execute("UPDATE sessions SET workspace=? WHERE digest=?", (workspace, _digest(token)))
            return {**p, "workspace": workspace}


def bearer(handler):
    from auth_routes import session_token

    return session_token(handler)


def check_provision_storage(root):
    """An installed account service must recover its directory before provisioning again."""
    receipt = root / "var/dozo/releases/simulation.json"
    try:
        record = json.loads(receipt.read_bytes())
    except FileNotFoundError:
        return
    if not isinstance(record, dict) or record.get("role") != "simulation" or not isinstance(record.get("files"), dict):
        raise ValueError("The installed simulation release receipt is invalid. Inspect it before provisioning.")
    if "deploy/accounts.py" not in record["files"]:
        return
    path = root / "var/dozo/auth/accounts.sqlite3"
    error = "The installed release has an account directory. Restore its database and MFA key from backup before provisioning."
    try:
        # Read-only mode avoids creating a new identity store when the runtime volume is missing.
        db = sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)
        try:
            if db.execute("SELECT 1 FROM accounts LIMIT 1").fetchone() is None:
                raise ValueError(error)
        finally:
            db.close()
    except sqlite3.DatabaseError as exc:
        raise ValueError(error) from exc


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(
        description="Bootstrap or recover a DOZO account from the research host."
    )
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("command", choices=["bootstrap", "provision-admin", "set-password", "reset-mfa"])
    parser.add_argument("user")
    args = parser.parse_args()
    try:
        if args.command == "provision-admin":
            check_provision_storage(args.root)
        authority = Accounts(args.root)
        if args.command == "provision-admin":
            if args.user != "admin":
                raise SystemExit("The deployment administrator account ID is admin.")
            authority.provision_deployment_admin()
        elif args.command == "reset-mfa":
            if input("Type the account ID to retire its authenticator and end all sessions: ") != args.user:
                raise SystemExit("Account ID did not match.")
            authority.local_reset_mfa(args.user)
        else:
            password = getpass.getpass("New passphrase: ")
            if not hmac.compare_digest(password.encode(), getpass.getpass("Repeat passphrase: ").encode()):
                raise SystemExit("The passphrases differ.")
            getattr(authority, args.command.replace("-", "_"))(args.user, password)
    except ValueError as e:
        raise SystemExit(str(e))
    print(
        "Administrator identity ready. On a new installation, run set-password admin from the host console to enable sign-in."
        if args.command == "provision-admin"
        else "Account credentials updated."
    )
