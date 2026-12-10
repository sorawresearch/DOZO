"""Loopback relay between the per-turn model worker and the one upstream its turn may reach.

The worker never holds a provider key or a provider URL. Each turn opens a ``Route`` and receives a relay base URL on
127.0.0.1 and a random 256-bit token, which the worker sends as its API key. A request is forwarded only when:

* it carries the route's token in ``Authorization: Bearer``, ``x-api-key`` or ``x-goog-api-key``;
* it is the route API's one streaming operation, at the path the pinned SDK uses:

  =======================  =================================================  ==========================================
  API                      Path the worker uses                               Upstream
  =======================  =================================================  ==========================================
  anthropic-messages       ``/v1/messages`` (the SDK adds ``?beta=true``)     ``{base_url}/messages``
  openai-responses         ``/v1/responses``                                  ``{base_url}/responses``
  openai-completions       ``/v1/chat/completions``                           ``{base_url}/chat/completions``
  google-generative-ai     ``/v1beta/models/<model>:streamGenerateContent``   ``{base_url}/models/<model>:streamGenerate
                                                                              Content?alt=sse``
  =======================  =================================================  ==========================================

* it names the route's model (in the body, or in the path for Gemini) and asks for a stream.

The upstream request carries only ``Content-Type``, ``Accept``, a fixed ``User-Agent``, Anthropic's fixed
``anthropic-version`` and its beta list when it has the documented form, and the key in the provider's own header.
Redirects are never followed. An upstream error keeps its status and loses its body: the worker sees
``"<Provider> returned HTTP <status>."``. A plan route answers Chat Completions from the plan bridge instead of an
upstream, as a stream with a heartbeat comment while the plan tool works.
"""
from dataclasses import dataclass, field
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import logging
from pathlib import Path
import re
import secrets
import socket
import ssl
import threading
from urllib.parse import quote, unquote, urlsplit

PATHS = {"anthropic-messages": "/v1/messages", "openai-responses": "/v1/responses",
         "openai-completions": "/v1/chat/completions"}
# Where the worker points each API's SDK, relative to the relay origin.
WORKER_BASES = {"anthropic-messages": "", "openai-responses": "/v1", "openai-completions": "/v1",
                "google-generative-ai": "/v1beta"}
GEMINI_STREAM = re.compile(r"/v1beta/models/([^/:?]+):streamGenerateContent")
ANTHROPIC_VERSION = "2023-06-01"
BETA = re.compile(r"[a-z0-9-]+(,[a-z0-9-]+)*")
ACCEPT = ("application/json", "text/event-stream", "*/*")
USER_AGENT = "DOZO research assistant"
REQUEST_LIMIT = 64 * 1024 * 1024
UPSTREAM_TIMEOUT_S = 900
HEARTBEAT_S = 10


@dataclass
class Route:
    """What one turn's worker may reach.

    Attributes:
        provider (str): Profile provider id, e.g. ``"anthropic"``, ``"local"`` or ``"codex"``.
        label (str): Provider label used in error text, e.g. ``"Anthropic"``.
        api (str): One of ``registry.APIS``.
        model (str): The only model id the route accepts.
        upstream (str | None): Base URL requests go to, e.g. ``"https://api.anthropic.com/v1"``. None for a plan.
        headers (dict[str, str]): The key header for the upstream, from ``registry.key_headers``; empty for a
            keyless local server or a plan.
        plan (str | None): ``"claude-code"`` or ``"codex"`` for a plan route.
        effort (str | None): The level a plan decision runs at; None for the plan tool's own default.
        workdir (pathlib.Path | None): The plan tool's private working directory.
    """

    provider: str
    label: str
    api: str
    model: str
    upstream: str | None
    headers: dict = field(default_factory=dict)
    plan: str | None = None
    effort: str | None = None
    workdir: Path | None = None
    cancelled: threading.Event = field(default_factory=threading.Event, repr=False)
    # Upstream sockets in use, so that closing the route can cut a stream that is still open.
    connections: set = field(default_factory=set, repr=False)


_lock = threading.Lock()
_routes = {}
_server = None


class _Refused(Exception):
    """A request the relay answers with ``status`` and ``message`` without contacting anyone."""

    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def _token(headers):
    """The credential the worker sent, from whichever header its SDK uses."""
    authorization = headers.get("Authorization", "")
    if authorization.startswith("Bearer "):
        return authorization[7:].strip()
    return headers.get("x-api-key") or headers.get("x-goog-api-key") or ""


def _upstream_headers(route, request_headers):
    """The complete header set sent upstream: fixed values, a vetted beta list and the provider key."""
    accept = request_headers.get("Accept", "")
    out = {"Content-Type": "application/json", "Accept": accept if accept in ACCEPT else "*/*",
           "User-Agent": USER_AGENT, **route.headers}
    if route.api == "anthropic-messages":
        out["anthropic-version"] = ANTHROPIC_VERSION
        beta = request_headers.get("anthropic-beta", "").replace(" ", "")
        if beta and BETA.fullmatch(beta):
            out["anthropic-beta"] = beta
    return out


def _check(route, method_path, body):
    """Return the upstream path for an accepted request.

    Args:
        route (Route): The token's route.
        method_path (str): The request target, path and query.
        body (dict): The parsed request body.

    Returns:
        str: The path and query to append to ``route.upstream``.

    Raises:
        _Refused: Wrong operation, wrong model, or not a stream.
    """
    parts = urlsplit(method_path)
    if route.api == "google-generative-ai":
        match = GEMINI_STREAM.fullmatch(parts.path)
        if not match or parts.query not in ("", "alt=sse"):
            raise _Refused(404, "RA's relay serves only the turn's own model operation.")
        if unquote(match[1]) != route.model:
            raise _Refused(403, "This turn may use only the model it started with.")
        return f"/models/{quote(route.model, safe='')}:streamGenerateContent?alt=sse"
    if parts.path != PATHS[route.api] or parts.query not in ("", "beta=true" if route.api == "anthropic-messages" else ""):
        raise _Refused(404, "RA's relay serves only the turn's own model operation.")
    if body.get("model") != route.model:
        raise _Refused(403, "This turn may use only the model it started with.")
    if body.get("stream") is not True:
        raise _Refused(400, "RA's relay serves only streaming requests.")
    return parts.path.removeprefix("/v1")


def _connect(url):
    """Open an HTTP(S) connection to ``url``'s host without sending anything; redirects are never followed."""
    parts = urlsplit(url)
    if parts.scheme == "https":
        return http.client.HTTPSConnection(parts.hostname, parts.port, timeout=UPSTREAM_TIMEOUT_S,
                                           context=ssl.create_default_context())
    if parts.scheme == "http":
        return http.client.HTTPConnection(parts.hostname, parts.port, timeout=UPSTREAM_TIMEOUT_S)
    raise _Refused(502, "The model server address is not supported.")


class _Handler(BaseHTTPRequestHandler):
    """One worker request. ``protocol_version`` stays HTTP/1.0 so a stream ends when the connection closes."""

    server_version = "DOZO-RA-relay"

    def log_message(self, *_):
        """Keep request lines, which name models, out of the gateway log."""

    def _error(self, status, message):
        """Answer with the OpenAI-style error object every pinned SDK reads a message from."""
        data = json.dumps({"type": "error", "error": {"type": "relay_error", "message": message}}).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        self._error(404, "RA's relay serves only the turn's own model operation.")

    def do_POST(self):
        with _lock:
            route = _routes.get(_token(self.headers))
        if route is None or route.cancelled.is_set():
            return self._error(401, "This turn's relay credential is not valid.")
        try:
            length = int(self.headers.get("Content-Length") or -1)
            if not 0 <= length <= REQUEST_LIMIT:
                raise _Refused(413, "The model request is too large.")
            raw = self.rfile.read(length)
            try:
                body = json.loads(raw)
            except ValueError:
                raise _Refused(400, "The model request is not JSON.") from None
            if not isinstance(body, dict):
                raise _Refused(400, "The model request is not a JSON object.")
            if route.plan:
                if self.path != PATHS["openai-completions"]:
                    raise _Refused(404, "RA's relay serves only the turn's own model operation.")
                if body.get("model") != route.model:
                    raise _Refused(403, "This turn may use only the model it started with.")
                return self._plan(route, body)
            return self._forward(route, _check(route, self.path, body), raw)
        except _Refused as exc:
            return self._error(exc.status, str(exc))

    def _forward(self, route, path, raw):
        """Send the worker's body upstream and stream the answer back unchanged."""
        connection = _connect(route.upstream)
        sock = None
        try:
            target = urlsplit(route.upstream).path.rstrip("/") + path
            try:
                connection.connect()
                sock = connection.sock
                with _lock:
                    route.connections.add(sock)
                if route.cancelled.is_set():
                    raise OSError("stopped")
                connection.request("POST", target, body=raw, headers=_upstream_headers(route, self.headers))
                response = connection.getresponse()
            except (OSError, http.client.HTTPException):
                return self._error(502, f"{route.label} could not be reached." if not route.cancelled.is_set()
                                   else "The run was stopped.")
            if response.status != 200:
                response.read(65536)
                return self._error(response.status, f"{route.label} returned HTTP {response.status}.")
            self.send_response(200)
            self.send_header("Content-Type", response.getheader("Content-Type") or "text/event-stream")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            while not route.cancelled.is_set():
                try:
                    chunk = response.read1(65536)
                except (OSError, http.client.HTTPException):
                    break
                if not chunk:
                    break
                try:
                    self.wfile.write(chunk)
                    self.wfile.flush()
                except OSError:
                    break
        finally:
            with _lock:
                route.connections.discard(sock)
            connection.close()

    def _plan(self, route, body):
        """Answer one Chat Completions request from the plan bridge, as an OpenAI stream."""
        from . import plans
        from .plans import protocol
        result = {}

        def decide():
            try:
                result["value"] = plans.decide(route.plan, body, route.effort, route.cancelled, route.workdir)
            except plans.PlanError as exc:
                result["error"] = str(exc)
            except Exception:  # noqa: BLE001 - a bridge fault must end the stream, never the gateway.
                logging.exception("The %s plan bridge failed.", route.plan)
                result["error"] = f"{route.label} could not complete the request."

        worker = threading.Thread(target=decide, name=f"assistant-plan-{route.plan}", daemon=True)
        worker.start()
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            while True:
                worker.join(HEARTBEAT_S)
                if not worker.is_alive():
                    break
                self.wfile.write(b": working\n\n")
                self.wfile.flush()
            if "error" in result:
                text = protocol.error_event(result["error"])
            else:
                decision, usage = result["value"]
                text = protocol.completion_stream(decision, route.model, usage)
            self.wfile.write(text.encode())
            self.wfile.flush()
        except OSError:
            route.cancelled.set()


def _ensure_server():
    """Start the relay on an ephemeral loopback port, once per gateway process; returns its port."""
    global _server
    with _lock:
        if _server is None:
            server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
            server.daemon_threads = True
            threading.Thread(target=server.serve_forever, name="assistant-relay", daemon=True).start()
            _server = server
        return _server.server_address[1]


def open(route):  # noqa: A001 - the relay's public verb, used as relay.open(route).
    """Admit one turn's route.

    Args:
        route (Route): What the turn may reach.

    Returns:
        tuple[str, str]: ``(base_url, token)``. ``base_url`` is the relay origin plus the API's SDK base, e.g.
        ``"http://127.0.0.1:52101/v1"``; ``token`` is 64 hex characters for the worker to send as its API key.
    """
    port = _ensure_server()
    token = secrets.token_hex(32)
    with _lock:
        _routes[token] = route
    return f"http://127.0.0.1:{port}{WORKER_BASES[route.api]}", token


def close(token):
    """End a route: refuse its token, stop a plan decision and cut any upstream stream still open.

    Args:
        token (str): A token from :func:`open`. An unknown token is ignored.

    Returns:
        None.
    """
    with _lock:
        route = _routes.pop(token, None)
        if route is None:
            return
        route.cancelled.set()
        sockets = list(route.connections)
    for sock in sockets:
        try:
            sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
