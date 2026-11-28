"""Research-only operator settings and live HTTP listener changes."""
import errno
import fcntl
import hashlib
from ipaddress import ip_address
import json
import os
from pathlib import Path
import socket
import ssl
from tempfile import NamedTemporaryFile
from threading import Event

from site_config import listen_address, read_site
from workbench_http import WorkbenchHTTPServer


class RevisionChanged(Exception):
    pass


class BindFailed(Exception):
    pass


def _configured(root):
    folder = Path(root) / "configs/project"
    site_path = folder / "site.json"
    profile = read_site(site_path) if site_path.exists() else read_site()
    default = profile["network"]["research"]["listen_host"]
    try:
        override = json.loads((folder / "listener.local.json").read_bytes())
    except FileNotFoundError:
        return default, default, "default"
    if not isinstance(override, dict) or set(override) != {"listen_host"}:
        raise ValueError("listener.local.json must contain exactly the listen_host setting.")
    return listen_address(override["listen_host"]), default, "local"


def configured_host(root):
    return _configured(root)[0]


def _state(server):
    host, default, source = _configured(server.launch_root)
    control = getattr(server, "listener_control", None)
    active = control.active_host if control else getattr(server, "active_listen_host", server.server_address[0])
    revision = hashlib.sha256(json.dumps([host, default, source]).encode()).hexdigest()
    return dict(role="research", listen_host=host, active_listen_host=active,
                default_listen_host=default, source=source, port=server.server_port,
                revision=revision, restart_required=host != active, apply_supported=control is not None)


def _check_local(host):
    try:
        # The current HTTP listener still owns its port. Probe only the address.
        with WorkbenchHTTPServer((host, 0), None, bind_and_activate=False) as probe:
            probe.server_bind()
    except (OSError, ValueError) as error:
        raise ValueError("This research host cannot bind the selected address.") from error


def _store(path, host, default):
    if host == default:
        path.unlink(missing_ok=True)
    else:
        with NamedTemporaryFile(dir=path.parent, delete=False) as stream:
            temporary = Path(stream.name)
            try:
                stream.write((json.dumps({"listen_host": host}) + "\n").encode())
                stream.flush()
                os.fsync(stream.fileno())
                os.replace(temporary, path)
            finally:
                temporary.unlink(missing_ok=True)
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def _change(server, expected, body, apply):
    if apply:
        if body:
            raise ValueError("Apply takes an empty JSON object.")
    elif set(body) != {"listen_host"}:
        raise ValueError("Specify exactly one listen_host.")
    folder = Path(server.launch_root) / "configs/project"
    folder.mkdir(parents=True, exist_ok=True)
    with (folder / ".listener.local.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        state = _state(server)
        if expected != state["revision"]:
            raise RevisionChanged("The saved listener changed. Reload its current address before continuing.")
        host = state["listen_host"] if apply else listen_address(body["listen_host"])
        _check_local(host)
        if apply:
            if state["restart_required"]:
                server.listener_control.apply(host)
        elif host != state["listen_host"] or (state["source"] == "local" and host == state["default_listen_host"]):
            _store(folder / "listener.local.json", host, state["default_listen_host"])
        return _state(server)


def serve_listener(handler, path):
    from auth_routes import _body
    server = handler.server
    apply = path.endswith("/apply")
    if handler.command in ("GET", "HEAD") and not apply:
        try:
            state = _state(server)
        except (ValueError, OSError):
            return handler.json_reply(503, {"error": "Unable to read the research listener configuration."})
        return handler.json_reply(200, state)
    if handler.command != "POST":
        return handler.json_reply(405, {"error": "Use POST for this operation."})
    if apply and not getattr(server, "listener_control", None):
        return handler.json_reply(503, {"error": "Start the research site service to apply a saved address."})
    revision = handler.headers.get("X-Dozo-Config")
    if not revision:
        return handler.json_reply(428, {"error": "Submit the current listener revision in X-Dozo-Config."})
    try:
        state = _change(server, revision, _body(handler), apply)
    except RevisionChanged as error:
        return handler.json_reply(409, {"error": str(error)})
    except ValueError as error:
        return handler.json_reply(400, {"error": str(error)})
    except BindFailed as error:
        return handler.json_reply(422, {"error": str(error)})
    except OSError:
        return handler.json_reply(503, {"error": "Unable to access the research listener configuration."})
    return handler.json_reply(200, state)


class ListenerControl:
    """Pause accepting connections while switching sockets. Accepted connections stay open."""

    def __init__(self, server, active_host):
        self.server = server
        self.active_host = active_host
        self.tls = server.socket.context if isinstance(server.socket, ssl.SSLSocket) else None
        self.pause = None

    def serve_forever(self):
        while True:
            self.server.serve_forever()
            if self.pause is None:  # Ordinary service shutdown.
                return
            paused, resume = self.pause
            self.pause = None
            paused.set()
            resume.wait()

    def _open(self, host):
        # Take the new socket only. The original server owns the accounts,
        # telemetry sampler, worker limit and all existing request handlers.
        old = self.server
        new = WorkbenchHTTPServer((host, old.server_port), old.RequestHandlerClass)
        try:
            if self.tls:
                new.socket = self.tls.wrap_socket(new.socket, server_side=True, do_handshake_on_connect=False)
        except BaseException:
            new.server_close()
            raise
        old.socket.close()
        old.socket, old.dual_stack, old.address_family = new.socket, new.dual_stack, new.address_family
        old.server_address, old.server_name = new.server_address, new.server_name
        self.active_host = host

    def _overlaps(self, host):
        if self.server.dual_stack or (host == "*" and socket.has_dualstack_ipv6()):
            return True
        active = ip_address(self.server.server_address[0])
        proposed = ip_address("0.0.0.0" if host == "*" else host)
        return active.version == proposed.version and (active.is_unspecified or proposed.is_unspecified or active == proposed)

    def apply(self, host):
        # Caller serializes settings changes with the same lock as saves.
        paused, resume = Event(), Event()
        self.pause = paused, resume
        self.server.shutdown()
        paused.wait()
        try:
            try:
                self._open(host)
            except OSError as error:
                if error.errno != errno.EADDRINUSE or not self._overlaps(host):
                    raise
                # A wildcard and a single interface can cover the same port.
                previous = self.active_host
                self.server.socket.close()
                try:
                    self._open(host)
                except OSError:
                    self._open(previous)
                    raise
        except OSError as error:
            raise BindFailed(f"Cannot listen on {host} port {self.server.server_port}: {error.strerror}.") from error
        finally:
            resume.set()
