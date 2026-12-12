"""Serve the browser on the research host and a fixed set of internal workcell routes."""

from functools import lru_cache
from hashlib import sha256
import hmac
import http.client
import json
from ipaddress import IPv6Address, ip_address
import time
import sqlite3
import threading
import re
from pathlib import Path
from urllib.parse import urlencode, urlsplit

from site_config import eligible_operator_address, site
from workbench_http import (
    BROWSER_LICENSES, HANDBOOK_FILE, PUBLISHER_MARK, VENDOR_MODEL, is_document_navigation, send_file, send_http_error as reply,
)
from lab_tls import endpoint, peer_connection, request_origin

APP_ENTRIES = frozenset(("/", "/login", "/workbench", "/workbench/", "/workbench/index.html"))
LEGACY_PREVIEW_PATHS = frozenset((
    "/", "/index.html", "/status.json", "/calibration.json", "/rgb.jpg", "/depth.jpg",
    "/isaac-workcell.json", "/isaac-reference.jpg", "/isaac-render.jpg", "/isaac-real.jpg", "/isaac-hover.jpg",
    "/isaac-grasp-status.json", "/isaac-grasp-replay.mp4", "/mujoco.html", "/mujoco-status.json",
    "/mujoco-live.jpg", "/mujoco-replay.mp4", "/cam_high.jpg", "/cam_left_wrist.jpg", "/cam_right_wrist.jpg",
    "/preview.mp4",
))
# Route families are public knowledge. Their records and operations are resolved after authorization.
RESEARCH_API_FAMILIES = frozenset((
    "access", "admin", "arena", "auth", "calibrations", "compute", "data", "hardware", "home", "hub", "integrations",
    "isaac-grasp", "launch", "mujoco", "notifications", "ra", "research", "rsi", "runs", "scenes", "sim", "studies", "tasks",
    "training", "v1", "workcell", "workcell-controls",
))
# A family of an opt-in research component is unknown, before any session check, while it is not installed.
COMPONENT_FAMILIES = {"rsi": "rsi"}

WORKCELL = frozenset(
    (
        "/api/monitor",
        "/api/calibration",
        "/api/telemetry",
        "/api/hardware/discovery",
        "/api/tasks",
        "/api/table/refit",
        "/api/rgb.jpg",
        "/api/depth.jpg",
        "/api/cloud.ply",
        "/api/depth-sample",
        "/api/remote/rgb.jpg",
        "/api/remote/depth.jpg",
        "/api/isaac-snapshot",
    )
)
WRIST_REQUEST = re.compile(r"/api/workcell-controls/([0-9a-f]{32})/(prepare|cancel|feedback)\Z")
TASK_IMAGE = re.compile(r"/api/tasks/[a-f0-9]{32}/(?:sim|real)\.jpg\Z")
# The robot models and the error-page stills are public so the sign-in page and a session-ended page can draw their scenes.
PUBLIC_BUILD_FILE = re.compile(r"/workbench/(?:index\.html|site\.js|assets/[\w.-]+\.(?:js|css|woff2|glb)|model/(?:roarm\.urdf|(?:base_link|gripper_link|link[1-5])\.stl)|errors/\w+\.webp)\Z")
PASS_HEADERS = ("Range", "If-None-Match", "Accept-Encoding", "X-Workcell-Action")
RESPONSE_HEADERS = {
    "content-type",
    "content-length",
    "content-range",
    "content-encoding",
    "accept-ranges",
    "content-disposition",
    "etag",
    "retry-after",
    "x-depth-width",
    "x-depth-height",
    "x-depth-scale-m",
    "x-depth-time",
}
MUTATIONS = {"POST", "PUT", "DELETE", "PATCH"}


def family_installed(h, family):
    component = COMPONENT_FAMILIES.get(family)
    if component is None:
        return True
    from dozo.core.research_components import enabled
    try:
        return enabled(getattr(h.server, "launch_root", None), component)
    except (OSError, TypeError, ValueError):
        return False  # no installation root or an unreadable receipt switches nothing on


def is_public_build_file(path):
    return path == BROWSER_LICENSES or PUBLIC_BUILD_FILE.fullmatch(path) is not None or PUBLISHER_MARK.fullmatch(path) is not None


def _serve_entry(h):
    send_file(h, h.server.launch_root / "workbench/index.html")
    return False


@lru_cache(maxsize=1)
def _upload_limit():
    config = Path(__file__).resolve().parents[1] / "configs/project/resource-access.json"
    return json.loads(config.read_text())["max_upload_bytes"]


def peer(h, role):
    node = getattr(h.server, "gateway_nodes", None) or site()["network"]
    return node[role]["host"], node[role]["port"]


def research_can_edit(handler, *, admin_only=False):
    """Use the active workspace resolved from the authenticated request."""
    scope = getattr(handler, "resource_scope", None)
    if scope is not None:
        return scope.admin if admin_only else scope.editor
    # Local integration fixtures can exercise writable and read-only transports without accounts.
    return (getattr(handler.server, "allow_unauthenticated_fixture", False)
            and handler.server.server_address[0] == "127.0.0.1"
            and getattr(handler.server, "accounts", None) is None
            and handler.client_address[0] in handler.server.operators)


def browser_origin(h):
    return request_origin(h)


def valid_host(h, role):
    approved = getattr(h.server, "approved_tls_origins", None)
    if approved is not None:
        return request_origin(h).lower() in approved
    value = h.headers.get("Host", "")
    # On a wildcard listener, the accepted socket names the interface used by this request.
    address, port = h.connection.getsockname()[:2]
    local_ip = ip_address(address)
    local_host = (local_ip.ipv4_mapped or f"[{local_ip}]") if isinstance(local_ip, IPv6Address) else local_ip
    if value == f"{local_host}:{port}" or re.fullmatch(r"(?:localhost|127\.0\.0\.1):[0-9]{1,5}", value):
        return True
    if role is None:
        return False
    host, port = peer(h, role)
    if getattr(h.server, "gateway_role", None) == "preview":
        port = h.server.server_port
    tls_host = endpoint(role, getattr(h.server, "gateway_nodes", None)).netloc
    if value in (f"{host}:{port}", tls_host):
        return True
    if role != "research":
        return False
    # A TCP port forward preserves the browser's authority and the connection's scheme.
    nodes = getattr(h.server, "gateway_nodes", None) or site()["network"]
    return request_origin(h).lower() in nodes["research"].get("browser_origins", ())


def principal(h):
    from auth_routes import session_token

    token = session_token(h)
    return h.server.accounts.principal(token) if token else None


def _service_key(root):
    try:
        key = (root / "var/dozo/private/snapshot.key").read_bytes().strip()
    except OSError:
        return b""
    return key if re.fullmatch(b"[a-f0-9]{64}", key) else b""


def _workcell_signature(key, method, path, scope, stamp):
    # The native snapshot credential is never sent on a browser-initiated request.
    message = f"DOZO workcell request v1\n{method}\n{path}\n{scope}\n{stamp}".encode()
    return hmac.digest(key, message, "sha256").hex()


def _internal_workcell_request(h, path):
    if h.client_address[0] != peer(h, "research")[0]:
        return reply(h, 403, "Use the research workbench to access this resource.")
    key = _service_key(h.server.workcell_root)
    if not key:
        return reply(h, 503, "Workcell service credential unavailable.")
    if path == "/api/isaac-snapshot":
        supplied = h.headers.get("X-Dozo-Snapshot-Key", "")
        if h.command == "GET" and re.fullmatch(r"[a-f0-9]{64}", supplied) and hmac.compare_digest(key, supplied.encode()):
            return True
        return reply(h, 403, "Reserved for the simulation worker.")
    proof = re.fullmatch(r"(admin|editor|member):([0-9]{1,12}):([a-f0-9]{64})", h.headers.get("X-Dozo-Workcell-Request", ""))
    if proof and abs(time.time() - int(proof[2])) <= 30:
        expected = _workcell_signature(key, h.command, h.path, proof[1], proof[2])
        if hmac.compare_digest(expected, proof[3]):
            if TASK_IMAGE.fullmatch(path) and proof[1] != "admin":
                return reply(h, 403, "Archived hardware recordings require administrator access.")
            if path == "/api/table/refit" and proof[1] not in ("admin", "editor"):
                return reply(h, 403, "Workcell editor access is required.")
            h.actor = {"admin": proof[1] == "admin"}
            return True
    return reply(h, 403, "A request from the research gateway is required.")


def trusted_operator_client(client):
    """Only a directly connected, explicitly configured operator on a private network qualifies."""
    network = site()["network"]
    if client not in network["operator_clients"]:
        return False
    # A local process, SSH tunnel, or unsigned gateway request cannot identify the operator's device.
    return eligible_operator_address(client, network)


class _MonitorReader:
    """A concurrent wave of authorized consumers shares one upstream sample at the display cadence."""

    def __init__(self):
        self.lock = threading.Lock()
        self.revision = None
        self.expires = 0
        self.result = None

    def get(self, revision, read):
        with self.lock:
            if self.revision != revision or time.monotonic() >= self.expires:
                self.result = read()
                self.revision = revision
                self.expires = time.monotonic() + site()["ui"]["monitor_poll_ms"] / 1000
            return self.result


@lru_cache(maxsize=8)
def _monitor_reader(server, actor_scope):
    # Isolate peer addresses, credentials and authorization scopes, including independent test servers.
    return _MonitorReader()


def _json_result(h, status, value, *, etag=False, peer_date=None):
    body = json.dumps(value, allow_nan=False, separators=(",", ":")).encode()
    tag = '"' + sha256(body).hexdigest() + '"' if etag and status == 200 else None
    not_modified = tag and h.headers.get("If-None-Match") == tag
    h.send_response(304 if not_modified else status)
    h.send_header("Cache-Control", "private, no-cache" if tag else "no-store")
    if peer_date:
        h.send_header("X-Dozo-Workcell-Date", peer_date)
    if tag:
        h.send_header("ETag", tag)
    if not not_modified:
        h.send_header("Content-Type", "application/json")
        h.send_header("Content-Length", str(len(body)))
    h.end_headers()
    if not not_modified and h.command != "HEAD":
        try:
            h.wfile.write(body)
        except OSError:
            pass
    return False


def _policy(h):
    from hardware_registry import read_admission
    try:
        return read_admission(h.server.accounts, builtins_only=True)
    except (OSError, sqlite3.Error, ValueError):
        reply(h, 503, "Workcell monitoring settings are unavailable.")
        return None


def _disabled_reply(h, device, admission):
    return _json_result(h, 409, {"error": "Monitoring is disabled for this selection.",
                                 "code": "monitoring_disabled", "device": device, "admission": admission})


def _workcell_json(nodes, path, headers, method="GET"):
    conn = None
    try:
        conn = peer_connection("workcell", nodes, timeout=site()["ui"]["request_timeout_ms"] / 1000)
        conn.request(method, path, headers=headers)
        response = conn.getresponse()
        if response.status != 200:
            try:
                message = json.loads(response.read()).get("error")
            except (ValueError, AttributeError):
                message = None
            return response.status, {"error": message or "The workcell could not serve this observation."}, None
        # The archive bounds its own page size. Browser cache budgets do not limit valid history.
        packet = json.load(response)
        if not isinstance(packet, dict):
            raise ValueError("Invalid workcell observation")
        return 200, packet, response.getheader("Date")
    except (OSError, ValueError, http.client.HTTPException):
        return 502, {"error": "The workcell observation is unavailable."}, None
    finally:
        if conn is not None:
            conn.close()


def _relay_observation(h, nodes, path, scope, key, admission):
    from workcell_admission import blocked_device, control_history, historical, project_archive, project_monitor, project_tasks

    def read():
        stamp = str(int(time.time()))
        method = "POST" if h.command == "POST" else "GET"
        signature = _workcell_signature(key, method, h.path, scope, stamp)
        headers = {"X-Dozo-Workcell-Request": f"{scope}:{stamp}:{signature}"}
        if method == "POST":
            headers.update({"Origin": endpoint("workcell", nodes).geturl(),
                            "X-Workcell-Action": h.headers["X-Workcell-Action"]})
        return _workcell_json(nodes, h.path, headers, method)

    if path == "/api/monitor":
        result = _monitor_reader(h.server, scope).get(admission["revision"], read)
    else:
        result = read()
    status, value, date = result
    if status != 200:
        return _json_result(h, status, value)
    current = _policy(h)
    if current is None:
        return False
    query = urlsplit(h.path).query
    blocked = blocked_device(path, query, current)
    # A completed withdrawal/preparation is already committed. Return its record even if
    # participation changed while the peer handled it, suppressing previous live capabilities.
    mutation = h.command == "POST"
    if blocked and not mutation:
        return _disabled_reply(h, blocked, current)
    if current["revision"] != admission["revision"] and not mutation:
        return _json_result(h, 409, {"error": "Monitoring selection changed during this read.",
                                    "code": "monitoring_changed", "admission": current})
    try:
        if path == "/api/monitor":
            data = project_monitor(value, current)
        elif path == "/api/telemetry":
            data = project_archive(value, current, historical(query))
        elif path.startswith("/api/workcell-controls"):
            record_only = (control_history(path, query) or current["revision"] != admission["revision"]
                           or blocked_device("/api/workcell-controls", "", current) is not None)
            data = dict(value, admission_revision=current["revision"])
            if record_only:
                data.update(arm_online=False, supervisor_armed=False, history_only=True)
        else:
            data = project_tasks(value, current)
        return _json_result(h, 200, data, etag=path == "/api/monitor",
                            peer_date=date if path == "/api/monitor" else None)
    except (ValueError, KeyError, TypeError):
        return reply(h, 502, "The workcell observation is incomplete.")


def relay_workcell(h, actor):
    """Dispatch an authorized read or table refit to the configured workcell."""
    from workcell_admission import CAMERA_ROUTES, blocked_device

    from hardware_registry import initial_admission

    if not initial_admission()["workcell"]:
        return _json_result(h, 409, {"error": "No Onboard Computer is configured for this installation.",
                                     "code": "workcell_not_configured"})
    url = urlsplit(h.path)
    path = url.path
    admission = _policy(h)
    if admission is None:
        return False
    blocked = blocked_device(path, url.query, admission)
    if blocked:
        return _disabled_reply(h, blocked, admission)
    nodes = getattr(h.server, "gateway_nodes", None)
    key = _service_key(h.server.launch_root)
    if not key:
        return reply(h, 503, "Workcell service credential unavailable.")
    scope = "admin" if actor["admin"] else "member"
    if scope == "member" and h.command == "POST" and urlsplit(h.path).path == "/api/table/refit":
        scope = "editor"  # The gateway verified the active workcell role before dispatch.
    if (path in ("/api/monitor", "/api/tasks", "/api/telemetry", "/api/workcell-controls")
            or path.endswith(("/cancel", "/prepare"))):
        return _relay_observation(h, nodes, path, scope, key, admission)
    stamp = str(int(time.time()))
    signature = _workcell_signature(key, h.command, h.path, scope, stamp)
    headers = {name: h.headers[name] for name in PASS_HEADERS if name in h.headers}
    camera_media = path in CAMERA_ROUTES and h.command in ("GET", "HEAD")
    if camera_media:
        # Frames are transient. A file validator created under an earlier selection is inapplicable.
        headers.pop("If-None-Match", None)
    headers["X-Dozo-Workcell-Request"] = f"{scope}:{stamp}:{signature}"
    if h.command == "POST":
        headers["Origin"] = endpoint("workcell", nodes).geturl()
    started = False
    conn = None
    try:
        conn = peer_connection("workcell", nodes, timeout=30)
        # Table refits take no body. Credentials and browser-controlled routing headers stay on this host.
        conn.request(h.command, h.path, headers=headers)
        result = conn.getresponse()
        # A finite camera transfer may overlap a settings change on another browser.
        if camera_media:
            current = _policy(h)
            if current is None:
                return False
            device = blocked_device(path, url.query, current)
            if device:
                return _disabled_reply(h, device, current)
            if current["revision"] != admission["revision"]:
                return _json_result(h, 409, {"error": "Monitoring selection changed during this read.",
                                            "code": "monitoring_changed", "admission": current})
            check_interval = site()["ui"]["monitor_poll_ms"] / 1000
            next_check = time.monotonic() + check_interval
        if result.status >= 400:
            media_type = result.getheader("Content-Type", "").partition(";")[0].strip().lower()
            if media_type != "application/json" and not media_type.endswith("+json"):
                # Older device services send HTML or an empty body. Retain recovery headers,
                # but their encoding, length and entity tag describe the discarded representation.
                recovery = [(k, v) for k, v in result.getheaders() if k.lower() in ("allow", "content-range", "retry-after")]
                return reply(h, result.status, response_headers=recovery)
        h.send_response(result.status)
        for key, value in result.getheaders():
            if key.lower() in RESPONSE_HEADERS:
                if camera_media and key.lower() == "etag":
                    continue
                h.send_header(key, value)
        if camera_media:
            h.send_header("Cache-Control", "no-store")
        h.end_headers()
        started = True
        if h.command != "HEAD":
            while chunk := result.read1(128 * 1024):
                if camera_media and time.monotonic() >= next_check:
                    from hardware_registry import read_admission
                    try:
                        unchanged = read_admission(h.server.accounts, builtins_only=True)["revision"] == admission["revision"]
                    except (OSError, sqlite3.Error, ValueError):
                        unchanged = False
                    if not unchanged:
                        h.close_connection = True
                        break
                    next_check = time.monotonic() + check_interval
                h.wfile.write(chunk)
    except (OSError, http.client.HTTPException):
        if not started:
            reply(h, 502, "The peer lab service is unavailable.")
    finally:
        if conn is not None:
            conn.close()
    return False


def allow(h):
    """Called before each HTTP method, including HEAD, on both application services."""
    role = getattr(h.server, "gateway_role", None)
    h.resource_scope = None
    h.workbench_error_document = False
    fixture = (
        getattr(h.server, "allow_unauthenticated_fixture", False)
        and h.server.server_address[0] == "127.0.0.1"
    )
    secured = getattr(h.server, "accounts", None) is not None
    url = urlsplit(h.path)
    path = url.path
    listener = path in ("/api/admin/listener", "/api/admin/listener/apply")
    if not role and not secured and not fixture:
        return reply(h, 503, "Access control is unavailable.")
    if role and not valid_host(h, "workcell" if role == "preview" else role):
        return reply(h, 400, "Unknown workbench host.")
    navigation = path in APP_ENTRIES
    wrist = WRIST_REQUEST.fullmatch(path)
    controls = path == "/api/workcell-controls" or wrist is not None
    workcell_path = controls or path in WORKCELL or TASK_IMAGE.fullmatch(path) is not None
    if role in ("workcell", "preview"):
        if h.command in ("GET", "HEAD") and (navigation or (role == "preview" and not path.startswith("/api/"))):
            # Without a fragment in Location the browser retains an existing deep link.
            target = "/#depth" if role == "preview" else (path if path in ("/", "/login") else "/workbench/")
            if url.query and role != "preview":
                target += "?" + url.query
            h.send_response(302)
            h.send_header("Location", endpoint("research", getattr(h.server, "gateway_nodes", None)).geturl() + target)
            h.send_header("Content-Length", "0")
            h.end_headers()
            return False
        if role == "preview" or not workcell_path:
            return reply(h, 404, "Unknown workcell route.")
        if not _internal_workcell_request(h, path):
            return False
    if controls:
        writing = wrist is not None and wrist[2] in ("prepare", "cancel")
        if h.command not in (("POST",) if writing else ("GET", "HEAD")):
            return reply(h, 405, "Unsupported workcell control method.")
        if writing and (h.headers.get("X-Workcell-Action") != "wrist-request"
                        or h.headers.get("Content-Length", "0") != "0"):
            return reply(h, 400, "Send the wrist request action with an empty body.")
        if role == "workcell" and not h.actor["admin"]:
            return reply(h, 403, "Platform administrator access required.")
    if workcell_path and not controls:
        if path == "/api/hardware/discovery" and role == "workcell" and not h.actor["admin"]:
            return reply(h, 403, "Platform administrator access required.")
        if path == "/api/isaac-snapshot":
            if role == "workcell":
                return True  # The worker and its native service credential were checked above.
            return reply(h, 403, "Reserved for the simulation worker.")
        methods = ("POST",) if path == "/api/table/refit" else ("GET", "HEAD")
        if h.command not in methods:
            return reply(h, 405, "Unsupported workcell operation.")
        if h.command == "POST" and path == "/api/table/refit":
            if h.headers.get("X-Workcell-Action") != "refit":
                return reply(h, 403, "A table refit request is required.")
            if h.headers.get("Content-Length") != "0":
                return reply(h, 400, "Table refits take no request body.")
    if role == "research" and (path == "/docs" or path.startswith("/docs/")):
        if h.command not in ("GET", "HEAD"):
            return reply(h, 405, "Read-only documentation.")
        from workbench_http import serve_public_guide
        serve_public_guide(h, path, h.server.launch_root / "workbench")
        return False
    # The release verifier reads the public shell bytes; a browser opening a page needs a current session.
    protected_entry = (role == "research" and navigation and path != "/login" and h.command in ("GET", "HEAD")
                       and (secured or not fixture) and is_document_navigation(h))
    if h.command in ("GET", "HEAD") and not protected_entry and (navigation or is_public_build_file(path)):
        if navigation and role == "research":
            return _serve_entry(h)
        return True
    if path.startswith("/api/v1/arena/"):
        from arena_exchange import machine
        machine(h,path)
        return False
    if path == "/api/compute/agent.py" or path.startswith("/api/compute/agent/"):
        # Registered machines report with their own key, before any browser session check.
        from compute_api import serve_agent
        serve_agent(h, path)
        return False
    if h.command in MUTATIONS and (role or secured):
        lengths = h.headers.get_all("Content-Length") or ["0"]
        if (
            len(lengths) != 1
            or not re.fullmatch(r"[0-9]{1,10}", lengths[0])
            or h.headers.get("Transfer-Encoding")
        ):
            return reply(h, 400, "Invalid request framing.")
        if path.startswith("/api/access/files") and int(lengths[0]) > _upload_limit():
            return reply(h, 413, "The file exceeds the configured upload limit.")
        # The hardware library checks its own archive limit before reading the body.
        if not path.startswith(("/api/access/files", "/api/hardware/library/packages")) and int(lengths[0]) > _upload_limit():
            return reply(h, 413, "Request exceeds the site upload limit.")
        if path.startswith(("/api/auth/", "/api/admin/")) and int(lengths[0]) > 8192:
            return reply(h, 413, "Account request too large.")
        if h.headers.get("Origin") != browser_origin(h):
            return reply(h, 403, "Use the workbench origin for changes.")
    if role == "workcell":
        return True
    if role == "research":
        if path == "/api" or path.startswith("/api/"):
            family = path.removeprefix("/api/").partition("/")[0]
            if not workcell_path and (family not in RESEARCH_API_FAMILIES or not family_installed(h, family)):
                return reply(h, 404, "Unknown research route.")
        else:
            if not (navigation or path in LEGACY_PREVIEW_PATHS or is_public_build_file(path)
                    or HANDBOOK_FILE.fullmatch(path) or VENDOR_MODEL.fullmatch(path)):
                return reply(h, 404, "Page or file not found.")
            if h.command not in ("GET", "HEAD"):
                return reply(h, 405, "This resource is read-only.")
    if listener and (role != "research" or not secured):
        return reply(h, 404, "Unknown research route.")
    if path.startswith("/api/auth/") or path == "/api/admin/directory":
        if fixture and not secured:
            if path == "/api/auth/session" and h.command == "GET":
                h.json_reply(200, {"required": False})
                return False
            return reply(h, 404, "No account directory in this test fixture.")
        from auth_routes import serve_auth

        if serve_auth(h, path):
            return False
        return reply(h, 404, "Unknown account operation.")
    if fixture and not secured:
        return True
    if not secured:
        return reply(h, 503, "Session authority unavailable.")
    try:
        actor = principal(h)
    except (OSError, ValueError, http.client.HTTPException, sqlite3.Error):
        return reply(h, 503, "Session authority unavailable.")
    if not actor:
        if protected_entry or (role == "research" and path in LEGACY_PREVIEW_PATHS and path.endswith(".html")):
            destination = ("/workbench/" if protected_entry else path) + ("?" + url.query if url.query else "")
            h.send_response(302)
            h.send_header("Location", "/login?" + urlencode({"next": destination}))
            h.send_header("Cache-Control", "private, no-store")
            h.send_header("Content-Length", "0")
            h.end_headers()
            return False
        return reply(h, 401, "Sign in to access this resource.")
    if protected_entry:
        return _serve_entry(h)
    h.actor = actor
    if (
        h.command in MUTATIONS
        and "X-Dozo-Workspace" in h.headers
        and h.headers["X-Dozo-Workspace"] != (actor.get("workspace") or "")
    ):
        return reply(h, 409, "The active workspace has changed. Refresh this view.")
    if path == "/api/workcell/admission" and role == "research":
        from hardware_registry import serve_admission
        serve_admission(h)
        return False
    if path == "/api/integrations/adapters" or path.startswith("/api/integrations/adapters/"):
        if role != "research":
            return reply(h, 404, "Unknown research route.")
        from adapter_api import serve
        serve(h, path, actor)
        return False
    if path.startswith("/api/compute/"):
        if role != "research":
            return reply(h, 404, "Unknown research route.")
        from compute_api import serve as serve_compute
        serve_compute(h, path, actor)
        return False
    if path == "/api/notifications" or path.startswith("/api/notifications/"):
        if role != "research":
            return reply(h, 404, "Unknown research route.")
        from notification_api import serve as serve_notifications
        serve_notifications(h, path, actor)
        return False
    if path.startswith("/api/home/"):
        if role != "research":
            return reply(h, 404, "Unknown research route.")
        from home_api import serve as serve_home
        serve_home(h, path, actor)
        return False
    if path == "/api/hub/imports" or path.startswith("/api/hub/imports/"):
        if role != "research":
            return reply(h, 404, "Unknown research route.")
        from hub_api import serve_hub
        serve_hub(h, path, actor)
        return False
    if path == "/api/hardware/instances" and role == "research":
        from hardware_instances import serve as serve_instances
        serve_instances(h, actor)
        return False
    if path == "/api/hardware/observations" or path.startswith("/api/hardware/observations/"):
        if role != "research":
            return reply(h, 404, "Unknown research route.")
        from hardware_observations import serve
        serve(h, path, actor)
        return False
    if path == "/api/hardware/library" or path.startswith("/api/hardware/library/"):
        if role != "research":
            return reply(h, 404, "Unknown research route.")
        from hardware_library import serve as serve_library
        serve_library(h, path)
        return False
    if path == "/api/admin/hardware":
        if role != "research" or not actor["admin"]:
            return reply(h, 403, "Platform administrator access required.")
        from hardware_registry import serve_inventory

        serve_inventory(h)
        return False
    if path == "/api/hardware/discovery" and not actor["admin"]:
        return reply(h, 403, "Platform administrator access required.")
    if listener:
        if not actor["admin"]:
            return reply(h, 403, "Platform administrator access required.")
        from listener_settings import serve_listener

        serve_listener(h, path)
        return False
    if path.startswith("/workbench/handbook/"):
        return h.command in ("GET", "HEAD") or reply(h, 405, "Read-only user guide.")
    if path.startswith("/workbench/model/"):
        return h.command in ("GET", "HEAD") or reply(h, 405, "Read-only model.")
    workspace = actor.get("workspace")
    if path == "/api/calibrations" or path.startswith("/api/calibrations/"):
        if role != "research":
            return reply(h, 404, "Unknown research route.")
        from calibration_api import serve_calibrations
        serve_calibrations(h, path, actor)
        return False
    if controls:
        if role != "research" or not actor["admin"]:
            return reply(h, 403, "Platform administrator access required.")
        if h.command == "POST":
            from auth_routes import session_token
            authority = h.server.accounts
            with authority.transaction() as db:
                current = authority._principal(db, session_token(h), touch=False)
                granted = current and current["user"] == actor["user"] and current["admin"]
                if granted and current["workspace"] == workspace:
                    authority._audit(db, current["user"], "wrist_" + wrist[2] + "_request", wrist[1])
            if not granted:
                return reply(h, 403, "Current administrator access is required.")
            if current["workspace"] != workspace:
                return reply(h, 409, "The active workspace changed. Refresh before continuing.")
        return relay_workcell(h, actor)
    if workcell_path:
        if not actor["admin"]:
            grants = {row["id"]: row["role"] for row in actor["workspaces"]}
            if workspace != "workcell" or workspace not in grants:
                return reply(h, 403, "Workcell access is required.")
            if path.startswith("/api/tasks/"):
                return reply(h, 403, "Archived hardware recordings require administrator access.")
            if h.command in MUTATIONS and grants[workspace] != "editor":
                return reply(h, 403, "Editor access is required.")
        return relay_workcell(h, actor)
    from workspace_scope import authorize, serve_management

    if path.startswith("/api/access/"):
        serve_management(h, path, actor, workspace)
        return False
    return authorize(h, path, actor, workspace)


def headers(h):
    if request_origin(h).startswith("https://"):
        h.send_header("Strict-Transport-Security", "max-age=31536000")
    h.send_header("X-Content-Type-Options", "nosniff")
    h.send_header("Referrer-Policy", "same-origin")
    h.send_header("X-Frame-Options", "SAMEORIGIN")
    h.send_header("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
    policy = "frame-ancestors 'self'; base-uri 'self'; object-src 'none'; form-action 'self'"
    path = urlsplit(h.path).path
    if getattr(h.server, "gateway_role", None) == "research" and (
        path in APP_ENTRIES or (path in LEGACY_PREVIEW_PATHS and path.endswith(".html"))
    ):
        h.send_header("Vary", "Cookie, Accept, Sec-Fetch-Mode, Sec-Fetch-Dest")
    if path in APP_ENTRIES or getattr(h, "workbench_error_document", False):
        policy += "; script-src 'self'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'"
    h.send_header("Content-Security-Policy", policy)
