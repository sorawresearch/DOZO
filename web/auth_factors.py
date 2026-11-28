"""RFC 6238 TOTP with encrypted seeds, replay tracking and one-use recovery codes."""

import base64
import errno
import hashlib
import hmac
import json
import os
import secrets
import stat
import struct
import tempfile
import time
from urllib.parse import quote, urlencode


class FactorRequired(Exception):
    pass


class FactorUnavailable(Exception):
    """The master key or authenticated seed could not be loaded."""


FACTOR_SCHEMA = """
CREATE TABLE IF NOT EXISTS factors(user TEXT PRIMARY KEY REFERENCES accounts, seed BLOB NOT NULL,
 last_step INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS enrollments(user TEXT PRIMARY KEY REFERENCES accounts, session_hash TEXT NOT NULL,
 seed BLOB NOT NULL, expires INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS recovery_codes(user TEXT REFERENCES accounts, digest TEXT NOT NULL,
 PRIMARY KEY(user,digest));
"""


def _cipher(folder, *, create=False):
    try:
        from cryptography.fernet import Fernet
    except ImportError as error:
        raise FactorUnavailable("Authenticator storage is unavailable.") from error

    path = folder / "factor.key"
    if not path.exists():
        if not create:
            raise FactorUnavailable("Authenticator key unavailable. Contact a platform administrator.")
        # Publish a complete key atomically even when two first enrollments arrive together.
        fd, tmp = tempfile.mkstemp(dir=folder, prefix=".factor-key-")
        try:
            with os.fdopen(fd, "wb") as out:
                out.write(Fernet.generate_key())
                out.flush()
                os.fsync(out.fileno())
            try:
                os.link(tmp, path)
            except FileExistsError:
                pass
        finally:
            os.unlink(tmp)
    try:
        return Fernet(path.read_bytes())
    except (OSError, ValueError) as error:
        raise FactorUnavailable("Authenticator key unavailable. Contact a platform administrator.") from error


def _open_seed(folder, value):
    cipher = _cipher(folder)
    from cryptography.fernet import InvalidToken

    try:
        return cipher.decrypt(value)
    except InvalidToken as error:
        raise FactorUnavailable(
            "Authenticator seed unavailable. Contact a platform administrator."
        ) from error


def code_at(seed, step):
    """TOTP uses an eight-byte big-endian counter and HOTP dynamic truncation."""
    digest = hmac.digest(seed, struct.pack(">Q", step), "sha1")
    offset = digest[-1] & 15
    number = int.from_bytes(digest[offset : offset + 4], "big") & 0x7FFFFFFF
    return f"{number % 1000000:06d}"


def _step(seed, code, last):
    if not isinstance(code, str) or len(code) != 6 or not code.isascii() or not code.isdecimal():
        return None
    now = int(time.time()) // 30
    for tick in (now, now - 1, now + 1):
        if tick > last and hmac.compare_digest(code_at(seed, tick), code):
            return tick
    return None


def _code_hash(code):
    return hashlib.sha256(code.upper().replace("-", "").encode("ascii")).hexdigest()


def _enrollment_details(user, seed):
    encoded = base64.b32encode(seed).decode("ascii")
    uri = (
        "otpauth://totp/"
        + quote("DOZO:" + user, safe="")
        + "?"
        + urlencode({"secret": encoded, "issuer": "DOZO", "digits": 6, "period": 30, "algorithm": "SHA1"})
    )
    return {"secret": encoded, "uri": uri}


class Factors:
    @staticmethod
    def _deployment_managed(db, user):
        return (
            user == "admin"
            and db.execute("SELECT 1 FROM metadata WHERE id='deployment-admin-v2'").fetchone() is not None
        )

    @staticmethod
    def _legacy_managed(db, user):
        return user == "admin" and bool(
            db.execute("SELECT 1 FROM metadata WHERE id='deployment-admin-v1'").fetchone()
        )

    def _issue_recovery_codes(self, db, user):
        codes = [
            "-".join(secrets.token_hex(2).upper() for _ in range(5))
            for _ in range(self.policy["recovery_code_count"])
        ]
        db.execute("DELETE FROM recovery_codes WHERE user=?", (user,))
        db.executemany("INSERT INTO recovery_codes VALUES(?,?)", [(user, _code_hash(c)) for c in codes])
        return codes

    @staticmethod
    def _clear_factors(db, user):
        for table in ("factors", "enrollments", "recovery_codes"):
            db.execute(f"DELETE FROM {table} WHERE user=?", (user,))

    def _read_admin_handoff(self):
        path = self.dir / "deployment-admin-enrollment.json"
        try:
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except OSError as error:
            if error.errno in (errno.ENOENT, errno.ELOOP, errno.EACCES, errno.EISDIR):
                return None
            raise
        try:
            info = os.fstat(fd)
            if (
                not stat.S_ISREG(info.st_mode)
                or info.st_uid != os.getuid()
                or info.st_mode & 0o077
                or not 0 < info.st_size <= 16384
            ):
                return None
            return os.read(fd, 16385)
        finally:
            os.close(fd)

    def _migrate_admin_factor(self, db):
        """Remove a v1 deployment-issued factor only when its handoff proves which seed was issued."""
        db.execute("DELETE FROM metadata WHERE id='deployment-admin-v1'")
        db.execute("DROP TRIGGER IF EXISTS preserve_deployment_admin_factor")
        pending = None
        if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='admin_handoff'").fetchone():
            pending = db.execute("SELECT sealed FROM admin_handoff WHERE id=1").fetchone()
            db.execute("DELETE FROM admin_handoff WHERE id=1")
        active = self._active_factor(db, "admin")
        if not active:
            return
        try:
            seed = _open_seed(self.dir, active["seed"])
        except FactorUnavailable:
            # Unknown provenance preserves the active factor and its recovery options.
            return
        try:
            outbox = _open_seed(self.dir, pending["sealed"]) if pending else None
        except FactorUnavailable:
            outbox = None
        expected = _enrollment_details("admin", seed)
        confirmed = False
        for from_file, payload in ((True, self._read_admin_handoff()), (False, outbox)):
            if not payload:
                continue
            try:
                handoff = json.loads(payload)
            except (ValueError, UnicodeError):
                continue
            if not isinstance(handoff, dict) or handoff.get("user") != "admin":
                continue
            if handoff.get("secret") != expected["secret"] or handoff.get("uri") != expected["uri"]:
                continue
            confirmed = True
            if from_file:
                # Stage only the file digest. After the SQLite commit, deletion is resumable.
                digest = hashlib.sha256(payload).hexdigest()
                db.execute("INSERT OR IGNORE INTO metadata VALUES(?)", ("retire-admin-handoff:" + digest,))
        if confirmed:
            self._clear_factors(db, "admin")
            self._audit(db, "local-console", "retire_deployment_factor", "admin")

    def _retire_admin_handoff(self):
        with self.transaction() as db:
            marker = db.execute("SELECT id FROM metadata WHERE id GLOB 'retire-admin-handoff:*'").fetchone()
            if not marker:
                return
            data = self._read_admin_handoff()
            if data and hashlib.sha256(data).hexdigest() == marker["id"].split(":", 1)[1]:
                (self.dir / "deployment-admin-enrollment.json").unlink()
            db.execute("DELETE FROM metadata WHERE id=?", (marker["id"],))

    def _active_factor(self, db, user):
        return db.execute("SELECT seed,last_step FROM factors WHERE user=?", (user,)).fetchone()

    def _check_factor(self, db, user, code):
        row = self._active_factor(db, user)
        if row is None:
            # Until v1 reconciliation commits, its original requirement still applies.
            return not self._legacy_managed(db, user)
        if not code:
            raise FactorRequired("Enter your authenticator or recovery code.")
        if not isinstance(code, str) or not code.isascii() or len(code) > 64:
            return False
        if len(code) == 6:
            step = _step(_open_seed(self.dir, row["seed"]), code, row["last_step"])
            if step is None:
                return False
            db.execute("UPDATE factors SET last_step=? WHERE user=?", (step, user))
            return True
        return bool(
            db.execute(
                "DELETE FROM recovery_codes WHERE user=? AND digest=?", (user, _code_hash(code))
            ).rowcount
        )

    def _reauthenticate(self, token, current, client):
        p = self.principal(token)
        if not p:
            raise PermissionError("Sign in again.")
        if not isinstance(current, str) or len(current) > self.policy["password_max_chars"]:
            raise ValueError("Invalid current password.")
        attempt, record = self._attempt(p["user"], client)
        from accounts import _login_hash

        if not record or not hmac.compare_digest(
            _login_hash(p["user"], current, record["salt"], record["iterations"]), record["hash"]
        ):
            raise PermissionError("The current password is incorrect.")
        return attempt

    def begin_factor(self, token, current, client):
        from accounts import _digest

        attempt = self._reauthenticate(token, current, client)
        with self.transaction() as db:
            p = self._principal(db, token, touch=False)
            if not p or p["mfa_enabled"]:
                raise PermissionError("A current session without an enrolled authenticator is required.")
            db.execute("DELETE FROM attempts WHERE id=?", (attempt,))
            secret = secrets.token_bytes(20)
            expires = int(time.time()) + self.policy["mfa_enrollment_s"]
            db.execute("DELETE FROM enrollments WHERE expires<=?", (int(time.time()),))
            occupied = db.execute(
                "SELECT EXISTS(SELECT 1 FROM factors) OR EXISTS(SELECT 1 FROM enrollments)"
            ).fetchone()[0]
            cipher = _cipher(self.dir, create=not occupied)
            db.execute(
                """INSERT OR REPLACE INTO enrollments(user,session_hash,seed,expires,attempts)
                       VALUES(?,?,?,?,0)""",
                (p["user"], _digest(token), cipher.encrypt(secret), expires),
            )
            self._audit(db, p["user"], "mfa_enrollment_started", p["user"])
            return {**_enrollment_details(p["user"], secret), "expires": expires}

    def confirm_factor(self, token, code):
        from accounts import _digest

        success = False
        with self.transaction() as db:
            p = self._principal(db, token, touch=False)
            if not p or p["mfa_enabled"]:
                raise PermissionError("Start enrollment from a current session.")
            user = p["user"]
            row = db.execute(
                "SELECT * FROM enrollments WHERE user=? AND session_hash=? AND expires>?",
                (user, _digest(token), int(time.time())),
            ).fetchone()
            if not row:
                raise PermissionError("Enrollment expired. Start again.")
            step = _step(_open_seed(self.dir, row["seed"]), code, -1)
            if step is None:
                if row["attempts"] + 1 >= self.policy["login_account_attempts"]:
                    db.execute("DELETE FROM enrollments WHERE user=?", (user,))
                else:
                    db.execute("UPDATE enrollments SET attempts=attempts+1 WHERE user=?", (user,))
            else:
                recovery = self._issue_recovery_codes(db, user)
                db.execute("INSERT INTO factors VALUES(?,?,?)", (user, row["seed"], step))
                db.execute("DELETE FROM enrollments WHERE user=?", (user,))
                db.execute("DELETE FROM sessions WHERE user=?", (user,))
                self._audit(db, user, "mfa_enabled", user)
                success = True
        if not success:
            raise PermissionError("The authenticator code is incorrect.")
        return {"mfa_enabled": True, "recovery_codes": recovery, "signed_out": True}

    def remove_factor(self, token, current, code, client, target=None):
        attempt = self._reauthenticate(token, current, client)
        with self.transaction() as db:
            p = self._principal(db, token, touch=False)
            if not p:
                raise PermissionError("The session has ended.")
            user = p["user"]
            if target is not None:
                self._require_admin(db, user)
            if not self._check_factor(db, user, code):
                raise PermissionError("Invalid authenticator or recovery code.")
            owner = user if target is None else target
            if not isinstance(owner, str) or self._active_factor(db, owner) is None:
                raise ValueError("No authenticator is enrolled for that account.")
            self._clear_factors(db, owner)
            db.execute("DELETE FROM sessions WHERE user=?", (owner,))
            db.execute("DELETE FROM attempts WHERE id=?", (attempt,))
            self._audit(db, user, "mfa_disabled" if target is None else "admin_reset_mfa", owner)
            return {"signed_out": True} if target is None else self._directory(db)
