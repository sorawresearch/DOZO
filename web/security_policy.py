"""Validated authentication and listener policy shared by both lab hosts."""

import json
from pathlib import Path


CONFIG = Path(__file__).resolve().parents[1] / "configs/project/security.json"
FACTORY_LOGIN_MODES = ("operator_device", "operator_or_authenticator")
POLICY_LIMITS = {
    "password_min_chars": (15, 128),
    "password_max_chars": (64, 1024),
    "pbkdf2_iterations": (600000, 5000000),
    "session_lifetime_s": (60, 86400),
    "remember_lifetime_s": (60, 90 * 86400),
    "session_idle_s": (60, 86400),
    "max_sessions_per_account": (1, 64),
    "login_window_s": (60, 86400),
    "login_account_attempts": (1, 100),
    "login_client_attempts": (1, 1000),
    "audit_retention_days": (1, 3650),
    "mfa_enrollment_s": (60, 1800),
    "recovery_code_count": (4, 16),
    "http_max_connections": (8, 512),
    "http_read_timeout_s": (5, 300),
}


def read_policy(path=CONFIG):
    values = json.loads(path.read_text())
    values.setdefault("factory_login_mode", "operator_device")
    if values["factory_login_mode"] not in FACTORY_LOGIN_MODES:
        raise ValueError("Invalid factory administrator login mode.")
    if set(values) != set(POLICY_LIMITS) | {"factory_login_mode"}:
        raise ValueError("Incomplete authentication policy.")
    for key, (lower, upper) in POLICY_LIMITS.items():
        if type(values[key]) is not int or not lower <= values[key] <= upper:
            raise ValueError(f"Invalid authentication policy setting: {key}.")
    if (
        values["password_min_chars"] > values["password_max_chars"]
        or values["session_lifetime_s"] > values["remember_lifetime_s"]
        or values["login_account_attempts"] > values["login_client_attempts"]
    ):
        raise ValueError("Inconsistent authentication policy.")
    return values
