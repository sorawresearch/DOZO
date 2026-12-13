"""Research-only operator settings and live HTTP listener changes.

The Simulation Computer's gateway listens on ``network.research.listen_host`` from the site profile unless
``configs/project/listener.local.json`` overrides it. ``access_gateway`` routes, for platform
administrators only:

  GET  /api/admin/listener          saved and active address, source, port and revision
  POST /api/admin/listener {"listen_host"}  save a new address (applies at the next start or on apply)
  POST /api/admin/listener/apply {} move the running listener to the saved address without a restart

Both writes need the loaded revision in ``X-Dozo-Config``. ``preview_server`` reads ``configured_host``
at start and installs ``ListenerControl`` so ``apply`` can switch sockets in place.
"""
import errno
import fcntl
import hashlib
from ipaddress import ip_address
import json
import logging
import os
from pathlib import Path
import socket
import ssl
from tempfile import NamedTemporaryFile
from threading import Event
import time

from site_config import listen_address, read_site
from workbench_http import WorkbenchHTTPServer


log = logging.getLogger(__name__)
# Seconds between attempts to reopen the previous address after a switch left no listening socket.
REOPEN_RETRY_S = 1.0


class RevisionChanged(Exception):
    """The saved listener differs from the revision the operator loaded (409)."""

    pass


class BindFailed(Exception):
    """The running server could not move to the saved address (422).

    It keeps or restores its old socket. When the old address cannot be reopened either, the message says so and the
    service loop keeps retrying the old address until it binds.
    """

    pass


def _configured(root):
    """Return ``(listen_host, default_host, source)``, where ``source`` is ``"local"`` for an override file.

    Raises ValueError for an override file with any other content than one valid ``listen_host``.
    """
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
    """The address the gateway should listen on at start: the local override or the site default."""
    return _configured(root)[0]


def _state(server):
    """The listener view for the settings page. ``revision`` hashes the saved values only, so applying a
    saved address does not invalidate an open form; ``restart_required`` says the saved and active
    addresses differ."""
    host, default, source = _configured(server.launch_root)
    control = getattr(server, "listener_control", None)
    active = control.active_host if control else getattr(server, "active_listen_host", server.server_address[0])
    revision = hashlib.sha256(json.dumps([host, default, source]).encode()).hexdigest()
    return dict(role="research", listen_host=host, active_listen_host=active,
                default_listen_host=default, source=source, port=server.server_port,
                revision=revision, restart_required=host != active, apply_supported=control is not None)


def _check_local(host):
    """Raise ValueError unless this machine can bind ``host`` (probed on an ephemeral port)."""
    try:
        # The current HTTP listener still owns its port. Probe only the address.
        with WorkbenchHTTPServer((host, 0), None, bind_and_activate=False) as probe:
            probe.server_bind()
    except (OSError, ValueError) as error:
        raise ValueError("This Simulation Computer cannot bind the selected address.") from error


def _store(path, host, default):
    """Durably save ``host`` as the override, or remove the override when it equals the default."""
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
    """Save or apply the listener address under the settings lock and return the new view.

    ``expected`` is the revision from ``X-Dozo-Config``. A save validates and stores ``listen_host``;
    an apply (empty body) moves the running listener to the saved address when they differ. Raises
    RevisionChanged, ValueError (bad body or unbindable address) or BindFailed.
    """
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
        # Saving the default address again removes a leftover override file.
        elif host != state["listen_host"] or (state["source"] == "local" and host == state["default_listen_host"]):
            _store(folder / "listener.local.json", host, state["default_listen_host"])
        return _state(server)


def serve_listener(handler, path):
    """Serve the listener routes; the gateway has already required a platform administrator.

    Replies 200 with the listener view, 405 for another method, 428 without a revision, 409 for a stale
    revision, 400 for an invalid address, 422 when the live switch fails and 503 when the settings
    cannot be read or the service was started without live apply support.
    """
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
        """Wrap ``server`` (already bound to ``active_host``) and remember its TLS context for new sockets."""
        self.server = server
        self.active_host = active_host
        self.tls = server.socket.context if isinstance(server.socket, ssl.SSLSocket) else None
        self.pause = None
        # The address to reopen when a switch closed the old socket and could bind neither address.
        self.reopen = None

    def serve_forever(self):
        """Run the server loop; after a pause requested by ``apply``, wait for the switch and serve again.

        A switch that left no open socket is not resumed until the previous address binds again.
        """
        while True:
            self.server.serve_forever()
            if self.pause is None:  # Ordinary service shutdown.
                return
            paused, resume = self.pause
            self.pause = None
            paused.set()
            resume.wait()
            self._recover()

    def _recover(self):
        """Reopen ``self.reopen`` every REOPEN_RETRY_S seconds until it binds; nothing to do when it is None."""
        while self.reopen is not None:
            try:
                self._open(self.reopen)
            except OSError as error:
                log.error("Cannot reopen the research listener on %s port %s (%s). Retrying.",
                          self.reopen, self.server.server_port, error.strerror)
                time.sleep(REOPEN_RETRY_S)
            else:
                log.warning("Reopened the research listener on %s port %s.", self.reopen, self.server.server_port)
                self.reopen = None

    def _open(self, host):
        """Rebind the running server to ``host`` on its current port.

        A throwaway WorkbenchHTTPServer binds (and, with TLS, wraps) the new socket; the socket and its address facts
        then move into the existing server and the old socket closes. Raises OSError when ``host`` cannot be bound, in
        which case the existing socket is left as it was.
        """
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
        """Whether ``host`` and the active address could hold the same port, so the old socket must close first."""
        if self.server.dual_stack or (host == "*" and socket.has_dualstack_ipv6()):
            return True
        active = ip_address(self.server.server_address[0])
        proposed = ip_address("0.0.0.0" if host == "*" else host)
        return active.version == proposed.version and (active.is_unspecified or proposed.is_unspecified or active == proposed)

    def apply(self, host):
        """Move the listening socket to ``host`` on the same port; raises BindFailed when it cannot.

        The accept loop pauses, the new socket opens, then the loop resumes. When the new address
        overlaps the active one, the old socket closes first and is reopened if the new bind fails. If the old
        address cannot be reopened either, BindFailed says so and the loop retries the old address before it
        serves again.
        """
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
                except OSError as second:
                    try:
                        self._open(previous)
                    except OSError as reopen:
                        # No socket is open. Report the original failure and leave the reopen to the service loop.
                        self.reopen = previous
                        log.error("Cannot reopen the research listener on %s port %s after a failed switch to %s (%s).",
                                  previous, self.server.server_port, host, reopen.strerror)
                        raise BindFailed(
                            f"Cannot listen on {host} port {self.server.server_port}: {second.strerror}. "
                            f"The previous address {previous} could not be reopened either ({reopen.strerror}); "
                            "the gateway keeps retrying it.") from second
                    raise
        except OSError as error:
            raise BindFailed(f"Cannot listen on {host} port {self.server.server_port}: {error.strerror}.") from error
        finally:
            resume.set()
