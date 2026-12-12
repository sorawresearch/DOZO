"""Serve only the workbench build and named sensor files on the private lab network."""

import json
import logging
import mimetypes
import os
import re
import shutil
import socket
import ssl
import time
from http.client import responses
from http.server import ThreadingHTTPServer
from ipaddress import IPv6Address
from threading import BoundedSemaphore, Event, Lock, Thread

from security_policy import read_policy

PUBLISHER_MARK = re.compile(r"/workbench/assets/publishers/[a-z0-9-]+-[0-9a-f]{10}\.webp")
BROWSER_LICENSES = "/workbench/assets/third-party-licenses.md"


VENDOR_MODEL = re.compile(r"/workbench/model/[\w.-]+\.(?:urdf|stl)\Z")
HANDBOOK_FILE = re.compile(r"/workbench/handbook/(?:en|zh-CN)/[a-z][a-z0-9-]*\.json\Z")
PRIVATE_REVALIDATE = "private, no-cache, must-revalidate"


def _accepts_html(handler, explicit=False):
    destination = handler.headers.get("Sec-Fetch-Dest", "")
    if destination not in ("", "document", "iframe", "frame"):
        return False
    accept = handler.headers.get("Accept", "*/*")
    weights = {}
    for media_range in accept.lower().split(","):
        media, *params = media_range.strip().split(";")
        weight = 1.0
        for param in params:
            name, _, value = param.strip().partition("=")
            if name == "q":
                try:
                    weight = float(value)
                except ValueError:
                    weight = 0.0
        weights[media.strip()] = weight if 0 <= weight <= 1 else 0.0
    if explicit and not destination and "text/html" not in weights and handler.headers.get("Sec-Fetch-Mode") != "navigate":
        return False

    def preference(exact, family):
        for specificity, media in ((2, exact), (1, family), (0, "*/*")):
            if media in weights:
                return weights[media], specificity
        return 0.0, 0

    html = preference("text/html", "text/*")
    return html[0] > 0 and html >= preference("application/json", "application/*")


def is_document_navigation(handler):
    """Distinguish an explicit browser navigation from a release probe or an ordinary fetch."""
    return _accepts_html(handler, explicit=True)


def wants_error_page(handler):
    """Only document requests get the application. API and asset clients always get JSON."""
    path = handler.path.partition("?")[0]
    if path == "/api" or path.startswith(("/api/", "/workbench/assets/", "/workbench/model/",
                                          "/workbench/errors/", "/workbench/handbook/", "/docs/assets/",
                                          "/docs/examples/")):
        return False
    mime, encoding = mimetypes.guess_type(path)
    return not encoding and mime in (None, "text/html", "application/xhtml+xml") and _accepts_html(handler)


def _error_document(handler, status, updating):
    # Reuse the sealed entry's absolute bundle links. Never interpolate request or exception text.
    head = b'<!doctype html><html lang="en"><head><meta charset="utf-8"><title>DOZO</title>'
    root = getattr(handler.server, "launch_root", None)
    if root is not None:
        try:
            entry = (root / "workbench/index.html").read_bytes()
            prefix, end, _ = entry.partition(b"</head>")
            if end:
                head = prefix
        except OSError:
            pass
    title = "DOZO is updating" if updating else responses.get(status, "Request failed")
    marker = f'<meta name="dozo-http-status" content="{int(status)}">'
    if updating:
        marker += '<meta name="dozo-updating" content="true">'
    return head + (marker + '</head><body><div id="root"><main class="auth-wait">'
                   f'<strong>DOZO</strong><h1>{int(status)} · {title}</h1>'
                   '<a href="/workbench/">Open workbench</a></main></div></body></html>').encode()


def send_http_error(handler, status, message=None, *, updating=False, response_headers=()):
    """Keep the status and recovery UI at the requested URL, including for signed-out visitors."""
    # BaseHTTPRequestHandler may reject the request before setting its path or parsing headers.
    if not hasattr(handler, "headers"):
        handler.headers = handler.MessageClass()
    if not hasattr(handler, "path"):
        handler.path = ""
    status = int(status)
    if wants_error_page(handler):
        body = _error_document(handler, status, updating)
        content_type = "text/html; charset=utf-8"
        handler.workbench_error_document = True
    else:
        body = json.dumps({"error": message or responses.get(status, "Request failed")}).encode()
        content_type = "application/json"
    handler.send_response(status)
    handler.send_header("Content-Type", content_type)
    handler.send_header("Content-Length", str(len(body)))
    handler.send_header("Vary", "Accept, Sec-Fetch-Dest")
    handler.send_header("Cache-Control", "private, no-store")
    for name, value in response_headers:
        handler.send_header(name, value)
    if status == 405 and content_type.startswith("text/html"):
        handler.send_header("Allow", "GET, HEAD")
    handler.end_headers()
    if handler.command != "HEAD":
        try:
            handler.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            handler.response_outcome = "disconnected"
    return False


class WorkbenchHTTPServer(ThreadingHTTPServer):
    # Several tabs can reconnect camera feeds, geometry files and telemetry together.
    request_queue_size = 64

    def __init__(self, server_address, RequestHandlerClass, bind_and_activate=True):
        policy = read_policy()
        self.read_timeout = policy["http_read_timeout_s"]
        self.worker_slots = BoundedSemaphore(policy["http_max_connections"])
        self._pollers = []
        self._poll_lock = Lock()
        self._closing = Event()
        self.research_tls_context = None
        host = server_address[0]
        self.dual_stack = host == "*" and socket.has_dualstack_ipv6()
        if host == "*":
            host = "::" if self.dual_stack else "0.0.0.0"
            server_address = (host, server_address[1])
        if ":" in host:
            self.address_family = socket.AF_INET6
        super().__init__(server_address, RequestHandlerClass, bind_and_activate)

    def start_poller(self, name, poll, interval):
        """Keep polling across listener rebinds and stop on final server close."""
        def loop():
            while not self._closing.is_set():
                poll()
                if self._closing.wait(interval()):
                    break

        with self._poll_lock:
            if self._closing.is_set():
                return None
            thread = Thread(target=loop, daemon=True, name=name)
            thread.start()
            self._pollers.append(thread)
            return thread

    def server_close(self):
        with self._poll_lock:
            self._closing.set()
        super().server_close()
        for thread in self._pollers:
            thread.join()

    def server_bind(self):
        if self.address_family == socket.AF_INET6:
            self.socket.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, int(not self.dual_stack))
        super().server_bind()

    def get_request(self):
        connection, client = super().get_request()
        connection.settimeout(self.read_timeout)
        if self.dual_stack:
            mapped = IPv6Address(client[0]).ipv4_mapped
            if mapped is not None:
                client = (str(mapped), client[1])
        return connection, client

    def process_request(self, request, client_address):
        if not self.worker_slots.acquire(blocking=False):
            logging.getLogger("dozo.http").warning("Connection limit reached")
            try:
                if self.research_tls_context is None and not isinstance(request, ssl.SSLSocket):
                    request.setblocking(False)
                    request.send(b"HTTP/1.0 503 Service Unavailable\r\nRetry-After: 1\r\nContent-Length: 0\r\n\r\n")
            except OSError:
                pass
            finally:
                self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except BaseException:
            self.worker_slots.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            try:
                if self.research_tls_context is not None:
                    # Both protocols share this port. Only a completed TLS handshake can reach the app.
                    deadline = time.monotonic() + self.read_timeout
                    first = request.recv(1, socket.MSG_PEEK)
                    if first != b"\x16":  # Initial TLS handshake record (ClientHello).
                        if first.isalpha():
                            from http_upgrade import redirect_plain_http
                            redirect_plain_http(request, self.approved_tls_origins, deadline)
                        self.shutdown_request(request)
                        return
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        self.shutdown_request(request)
                        return
                    request.settimeout(remaining)
                    request = self.research_tls_context.wrap_socket(request, server_side=True, do_handshake_on_connect=False)
                if isinstance(request, ssl.SSLSocket):
                    request.do_handshake()
                    request.settimeout(self.read_timeout)
            except OSError as exc:
                logging.getLogger("dozo.http").warning("Connection setup failed (%s)", type(exc).__name__)
                self.shutdown_request(request)
                return
            super().process_request_thread(request, client_address)
        finally:
            self.worker_slots.release()


def send_file(handler, path, mime=None, immutable=False, compressed=False, verified_stream=None, allow_ranges=False, etag=None, cache_control=None):
    try:
        encoded = (
            compressed
            and "gzip" in handler.headers.get("Accept-Encoding", "")
            and path.with_suffix(path.suffix + ".gz").is_file()
        )
        stream = verified_stream if verified_stream is not None else (path.with_suffix(path.suffix + ".gz") if encoded else path).open("rb")
    except OSError:
        handler.send_error(404)
        return
    with stream:
        size = os.fstat(stream.fileno()).st_size
        start, end = 0, size - 1
        partial = False
        ranged = allow_ranges or path.suffix == ".mp4"
        if ranged and handler.headers.get("Range"):
            interval = re.fullmatch(r"bytes=(\d*)-(\d*)", handler.headers["Range"])
            if interval and any(interval.groups()):
                left, right = interval.groups()
                start = int(left) if left else max(0, size - int(right))
                end = min(int(right), size - 1) if left and right else size - 1
                partial = True
            if not partial or not 0 <= start <= end < size:
                handler.send_response(416)
                handler.send_header("Content-Range", f"bytes */{size}")
                handler.end_headers()
                return
        handler.send_response(206 if partial else 200)
        if ranged:
            handler.send_header("Accept-Ranges", "bytes")
        if partial:
            handler.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        if encoded:
            handler.send_header("Content-Encoding", "gzip")
        if compressed:
            handler.send_header("Vary", "Accept-Encoding")
        handler.send_header(
            "Content-Type",
            mime or mimetypes.guess_type(path.name)[0] or "application/octet-stream",
        )
        handler.send_header("Content-Length", str(end - start + 1))
        if etag:
            handler.send_header("ETag", etag)
        handler.send_header(
            "Cache-Control",
            cache_control or ("private, max-age=31536000, immutable" if immutable else "no-store"),
        )
        handler.end_headers()
        if handler.command != "HEAD":
            try:
                if partial:
                    stream.seek(start)
                    remaining = end - start + 1
                    while remaining:
                        block = stream.read(min(remaining, 65536))
                        if not block:
                            break
                        handler.wfile.write(block)
                        remaining -= len(block)
                else:
                    shutil.copyfileobj(stream, handler.wfile)
            except (BrokenPipeError, ConnectionResetError):
                handler.response_outcome = "disconnected"


PUBLIC_GUIDE = re.compile(
    r"/docs/(?:index\.html|(?:en|zh-CN)/(?:[a-z][a-z0-9-]*\.html|search\.json)"
    r"|assets/[A-Za-z0-9_.-]+\.(?:css|js|mjs)|assets/fonts/[a-z0-9-]+\.woff2"
    r"|examples/world-transfer/(?:(?:scene|capture|metadata|sliding-tracks|contact-tracks|pendulum-tracks|charuco-settings|charuco-demo-settings)\.json|(?:rgb|depth|charuco-board)\.png|(?:provenance|pendulum-license)\.txt|charuco-demo\.avi))\Z"
)

def serve_public_guide(handler, url, directory):
    """Serve only the generated publishable guide. Private operator data stays behind the gateway."""
    if url == "/docs":
        handler.send_response(302)
        handler.send_header("Location", "/docs/")
        handler.send_header("Content-Length", "0")
        handler.end_headers()
        return
    url = "/docs/index.html" if url == "/docs/" else url
    if not PUBLIC_GUIDE.fullmatch(url):
        return handler.send_error(404)
    path = directory / url.removeprefix("/")
    return serve_revalidated_file(handler, path, "public, max-age=0, must-revalidate")


def serve_revalidated_file(handler, path, cache_control):
    """Recheck access on every visit. Unchanged shipped files need no response body."""
    try:
        stat = path.stat()
    except OSError:
        return handler.send_error(404)
    # An atomic release can replace the file while preserving its size and mtime.
    tag = f'W/"{stat.st_ino:x}-{stat.st_ctime_ns:x}-{stat.st_size:x}"'
    if handler.headers.get("If-None-Match") == tag:
        handler.send_response(304)
        handler.send_header("ETag", tag)
        handler.send_header("Cache-Control", cache_control)
        handler.send_header("Vary", "Accept-Encoding")
        handler.end_headers()
        return
    send_file(handler, path, compressed=True, etag=tag, cache_control=cache_control)


def serve_build(handler, url, directory):
    if url == "/workbench/site.js":
        from site_config import public_site
        role = "research" if getattr(handler.server, "launch_root", None) is not None else "workcell"
        profile = public_site(role)
        if role == "research":
            from dozo.core.research_components import flags, installed
            profile["research_components"] = flags(installed(handler.server.launch_root))
            from dozo.core.research_config import ConfigError, research_config
            # The research pages poll at these cadences before the workspace defaults answer, so the
            # first answer does not restart their reads. They are site settings; workspaces do not override them.
            try:
                profile["research_ui"] = research_config().public()["ui"]
            except ConfigError:
                pass
        profile["gateway"] = bool(getattr(handler.server, "gateway_role", None))
        body = ("window.dozoSite=" + json.dumps(profile, separators=(",", ":")) + ";").encode()
        handler.send_response(200)
        handler.send_header("Content-Type", "text/javascript; charset=utf-8")
        handler.send_header("Cache-Control", "no-store")
        handler.send_header("Content-Length", str(len(body)))
        handler.end_headers()
        if handler.command != "HEAD":
            handler.wfile.write(body)
    elif url in ("/workbench/", "/workbench/index.html"):
        send_file(handler, directory / "index.html")
    elif url.startswith("/workbench/handbook/"):
        if HANDBOOK_FILE.fullmatch(url):
            send_file(handler, directory / url.removeprefix("/workbench/"), "application/json; charset=utf-8", compressed=True)
        else:
            handler.send_error(404)
    elif url == BROWSER_LICENSES or VENDOR_MODEL.fullmatch(url):
        serve_revalidated_file(handler, directory / url.removeprefix("/workbench/"), PRIVATE_REVALIDATE)
    elif re.fullmatch(r"/workbench/errors/\w+\.webp", url):
        # Error-page stills: shown before sign-in and when WebGL or motion is unavailable.
        serve_revalidated_file(handler, directory / url.removeprefix("/workbench/"), PRIVATE_REVALIDATE)
    elif PUBLISHER_MARK.fullmatch(url) or re.fullmatch(r"/workbench/assets/[\w.-]+\.(?:js|css|woff2|glb)", url):
        send_file(
            handler,
            directory / url[len("/workbench/") :],
            immutable="/assets/" in url,
            compressed=True,
        )
    else:
        return False
    return True
