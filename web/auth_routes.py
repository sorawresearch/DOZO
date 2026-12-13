"""Same-origin session and directory HTTP routes for the research authority."""

from http.cookies import CookieError, SimpleCookie
import json
import ssl
import time

from access_capabilities import effective_access
from access_gateway import trusted_operator_client
from accounts import PolicyConflict, RateLimited
from auth_factors import FactorRequired, FactorUnavailable
from lab_tls import request_origin

COOKIE = "dozo_session"
MUTATIONS = {
    "/api/auth/login",
    "/api/auth/factory-policy",
    "/api/auth/activity",
    "/api/auth/logout",
    "/api/auth/password",
    "/api/auth/workspace",
    "/api/admin/directory",
    "/api/auth/mfa/start",
    "/api/auth/mfa/confirm",
    "/api/auth/mfa/disable",
}


def session_token(handler):
    raw = handler.headers.get("Cookie", "")
    if len(raw) > 8192:
        return ""
    cookie = SimpleCookie()
    try:
        cookie.load(raw)
    except CookieError:
        return ""
    return cookie[COOKIE].value if COOKIE in cookie else ""


def _secure(handler):
    return isinstance(handler.connection, ssl.SSLSocket)


def same_origin(handler):
    return handler.headers.get("Origin") == request_origin(handler)


def _cookie(handler, token, lifetime=None):
    cookie = SimpleCookie()
    cookie[COOKIE] = token
    val = cookie[COOKIE]
    val["path"] = "/"
    val["httponly"] = True
    val["samesite"] = "Strict"
    if lifetime is not None:
        val["max-age"] = max(0, int(lifetime))
    if _secure(handler):
        val["secure"] = True
    return val.OutputString()


def _reply(handler, status, data, *, cookie=None, retry=None):
    if status == 200 and handler.command in ("GET", "HEAD") and handler.path == "/api/admin/directory":
        # The caller has already checked the current administrator role. Only its
        # directory view shares the ordinary JSON response validator.
        handler.json_reply(status, data)
        return True
    if status == 200 and data.get("required") and data.get("user"):
        limits = handler.server.accounts.policy
        data = {
            **data,
            "access": effective_access(data),
            "password_limits": {"min": limits["password_min_chars"], "max": limits["password_max_chars"]},
        }
    payload = json.dumps(data, separators=(",", ":")).encode()
    handler.send_response(status)
    handler.send_header("Content-Type", "application/json; charset=utf-8")
    handler.send_header("Cache-Control", "no-store")
    handler.send_header("X-Content-Type-Options", "nosniff")
    handler.send_header("Content-Length", str(len(payload)))
    if cookie is not None:
        handler.send_header("Set-Cookie", cookie)
    if retry is not None:
        handler.send_header("Retry-After", str(retry))
    handler.end_headers()
    if handler.command != "HEAD":
        handler.wfile.write(payload)
    return True


def _body(handler):
    if handler.headers.get_content_type() != "application/json":
        raise ValueError("Send a JSON object.")
    length = handler.headers.get("Content-Length", "")
    if not length.isascii() or not length.isdecimal() or len(length) > 6 or not 0 < int(length) <= 8192:
        raise ValueError("Invalid JSON request size.")
    try:
        body = json.loads(handler.rfile.read(int(length)))
    except (UnicodeError, ValueError, RecursionError):
        raise ValueError("Invalid JSON request.") from None
    if not isinstance(body, dict):
        raise ValueError("Send a JSON object.")
    return body


def serve_auth(handler, path):
    if not path.startswith("/api/auth/") and path != "/api/admin/directory":
        return False
    method = handler.command
    if path not in MUTATIONS | {"/api/auth/session"}:
        return _reply(handler, 404, {"error": "Unknown account route."})
    if method in ("GET", "HEAD") and path not in {"/api/auth/session", "/api/admin/directory", "/api/auth/factory-policy"}:
        return _reply(handler, 405, {"error": "Use POST for this operation."})
    if method not in ("GET", "HEAD", "POST") or (method == "POST" and path not in MUTATIONS):
        return _reply(handler, 405, {"error": "Unsupported account operation."})
    authority = getattr(handler.server, "accounts", None)
    if authority is None:
        if (
            method in ("GET", "HEAD")
            and path == "/api/auth/session"
            and getattr(handler.server, "auth_fixture_open", False)
        ):
            return _reply(handler, 200, {"required": False})
        return _reply(handler, 503, {"error": "Account authority unavailable."})
    if method == "POST" and not same_origin(handler):
        return _reply(handler, 403, {"error": "A same-origin request is required."})
    token = session_token(handler)
    client = handler.client_address[0]
    try:
        if path == "/api/auth/login":
            body = _body(handler)
            if (
                not isinstance(body.get("user"), str)
                or not isinstance(body.get("password"), str)
                or not isinstance(body.get("remember", False), bool)
            ):
                raise ValueError("Send an account ID and password.")
            remember = body.get("remember", False)
            trusted = trusted_operator_client(client)
            result = authority.sign_in(
                body["user"], body["password"], remember, client, body.get("code"), trusted_operator=trusted
            )
            if not result:
                if body["user"] == "admin" and body["password"] == "admin" and not trusted:
                    return _reply(handler, 403, {"error": "Use your configured admin password. Factory password access depends on the lab sign-in policy."})
                return _reply(handler, 401, {"error": "The account ID or password is incorrect."})
            new_token = result.pop("token")
            if token:
                authority.sign_out(token)
            return _reply(
                handler,
                200,
                {"required": True, **result},
                cookie=_cookie(handler, new_token, result["expires"] - time.time() if remember else None),
            )
        if path == "/api/auth/logout":
            _body(handler)
            authority.sign_out(token)
            return _reply(handler, 200, {"signed_out": True}, cookie=_cookie(handler, "", 0))
        principal = authority.principal(token)
        if not principal:
            if path == "/api/auth/session" and handler.headers.get("X-Dozo-Session-Status") == "1":
                return _reply(handler, 200, {"required": True, "signed_out": True, "user": None})
            return _reply(
                handler,
                401,
                {"required": True, "user": None, "signed_out": True, "error": "Sign in to continue."},
            )
        if path == "/api/auth/factory-policy":
            return _reply(handler, 200, authority.factory_policy(token, _body(handler) if method == "POST" else None))
        if path == "/api/auth/activity":
            _body(handler)
            updated = authority.activity(token)
            if not updated:
                return _reply(handler, 401, {"signed_out": True, "error": "The session has ended."})
            return _reply(handler, 200, {"required": True, **updated})
        if path == "/api/auth/session":
            return _reply(handler, 200, {"required": True, **principal})
        if path.startswith("/api/auth/mfa/"):
            body = _body(handler)
            if path.endswith("/start"):
                return _reply(
                    handler,
                    200,
                    authority.begin_factor(token, body.get("current_password"), client),
                )
            if path.endswith("/confirm"):
                result = authority.confirm_factor(token, body.get("code"))
            else:
                result = authority.remove_factor(
                    token, body.get("current_password"), body.get("code"), client
                )
            return _reply(handler, 200, result, cookie=_cookie(handler, "", 0))
        if path == "/api/auth/password":
            body = _body(handler)
            authority.change_password(
                token, body.get("current_password"), body.get("new_password"), client
            )
            return _reply(handler, 200, {"signed_out": True}, cookie=_cookie(handler, "", 0))
        if path == "/api/auth/workspace":
            result = authority.select_workspace(token, _body(handler).get("workspace"))
            return _reply(handler, 200, {"required": True, **result})
        if not principal["admin"]:
            return _reply(handler, 403, {"error": "Platform administrator access required."})
        if method == "POST":
            body = _body(handler)
            if body.get("action") == "reset_mfa":
                if not isinstance(body.get("user"), str):
                    raise ValueError("Specify an account.")
                result = authority.remove_factor(
                    token,
                    body.get("current_password"),
                    body.get("code"),
                    client,
                    body["user"],
                )
            else:
                result = authority.manage(principal["user"], body)
        else:
            result = authority.directory(principal["user"])
        return _reply(handler, 200, result)
    except PolicyConflict as e:
        return _reply(handler, 409, {"error": str(e)})
    except FactorUnavailable as e:
        return _reply(handler, 503, {"error": str(e)})
    except FactorRequired as e:
        return _reply(handler, 401, {"mfa_required": True, "error": str(e)})
    except RateLimited as e:
        return _reply(handler, 429, {"error": str(e)}, retry=e.retry_after)
    except PermissionError as e:
        return _reply(handler, 403, {"error": str(e)})
    except ValueError as e:
        # A field error names the form field it belongs to.
        field = {"field": e.field} if getattr(e, "field", None) else {}
        return _reply(handler, 400, {"error": str(e), **field})
