"""Run one turn of a conversation: the pi agent loop in a Node worker, tools here.

The worker reads one JSON line (the model, instructions, tool definitions and history) and then
writes events as JSON lines. When the model calls a tool the worker writes a request and waits; this
side checks the workspace permission, asks the member if the tool needs approval, runs it as the
member, and writes the result back. The worker never holds a provider key or address: it reaches its
model through the gateway's loopback relay with a per-turn token, sent on stdin only.

Callers: ``web/ra_api.py`` checks ``status`` and then calls ``start`` for ``POST /api/ra/sessions/<id>/turns``,
long-polls ``Turn.updates`` and reads ``Turn.partial`` for ``GET /api/ra/sessions/<id>``, and routes the ``stop``,
``approvals`` and ``delete`` actions to ``Turn.stop``, ``Turn.decide`` and ``remove_if_idle``. Live turns exist only
in the memory of one gateway process; the handler reports a transcript left ``running`` by a restart as interrupted.
"""
from collections import deque
from functools import lru_cache
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import threading
import time

from dozo.core.paths import CONFIG_DIR, PACKAGE_ROOT
from dozo.core.research_components import installed as installed_components

from . import conversations, pi_messages, relay, store, tools
from .node_version import minimum_node, node_supported

_live = {}          # session id -> Turn
_live_lock = threading.Lock()
STREAM_INTERVAL_S = 0.05


class TurnUpdates:
    """Wake the HTTP pollers of one turn, coalescing token deltas.

    ``revision`` is an int that increases on every published wake. A poller
    passes the revision it last observed to ``wait``. Deltas are published at
    most once per ``STREAM_INTERVAL_S`` (0.05 seconds). Messages, tools, the
    end of a turn, approvals, and stop call ``notify(delta=False)`` and wake
    immediately.
    """
    def __init__(self):
        """Start at revision 0 with no pending delta timer.

        ``revision`` is the int pollers pass back to ``wait``. ``next_delta``
        is a ``time.monotonic`` deadline. ``timer`` is the trailing
        ``threading.Timer``, or ``None``.
        """
        self.condition = threading.Condition()
        self.revision = 0
        self.next_delta = 0.0
        self.timer = None

    def _publish(self):
        """Bump ``revision`` and wake every waiter. The next delta may wait 50 ms.

        Returns:
            None. Callers hold ``self.condition``.
        """
        self.next_delta = time.monotonic() + STREAM_INTERVAL_S
        self.revision += 1
        self.condition.notify_all()

    def _flush(self):
        """Timer callback. Publish one trailing wake for a buffered delta.

        Returns:
            None.
        """
        with self.condition:
            self.timer = None
            self._publish()

    def notify(self, *, delta=False):
        """Wake pollers, or schedule that wake when ``delta`` is true.

        Args:
            delta (bool): True for a streamed text or thinking fragment.
                False for a durable event that the operator must see at once.

        Returns:
            None.
        """
        with self.condition:
            if delta:
                if self.timer is not None:
                    return
                delay = self.next_delta - time.monotonic()
                if delay > 0:
                    self.timer = threading.Timer(delay, self._flush)
                    self.timer.daemon = True
                    self.timer.start()
                    return
            self._publish()

    def wait(self, revision, timeout):
        """Block until ``revision`` changes or ``timeout`` elapses.

        Args:
            revision (int): Value last returned to this poller. The wait
                returns immediately when ``self.revision`` is already different.
            timeout (float): Seconds. The HTTP handler caps this at 20.

        Returns:
            None. The caller reads ``revision`` and ``Turn.partial`` after
            returning. ``partial`` is ``{"text": str, "thinking": str}``.
        """
        with self.condition:
            self.condition.wait_for(lambda: self.revision != revision, timeout)


@lru_cache(maxsize=8)
def _node_version(node, modified):
    """Run ``node --version`` and cache it until the binary's mtime changes.

    Args:
        node (str): Absolute path of the Node executable.
        modified (int): ``st_mtime_ns`` of that path. It is part of the cache
            key so replacing the binary drops the cached version.

    Returns:
        str | None: A version such as ``"v22.19.0"``, or ``None`` when the
        process fails or the output is not ``vMAJOR.MINOR.PATCH`` with an
        optional prerelease suffix.
    """
    try:
        result = subprocess.run([node, "--version"], capture_output=True, text=True, timeout=3, check=True)
    except (OSError, subprocess.SubprocessError):
        return None
    value = result.stdout.strip()
    return value if re.fullmatch(r"v[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?", value) else None


def source_dependencies_ready(directory):
    """Check that the checkout worker's Pi packages match ``package.json``.

    Args:
        directory (pathlib.Path): ``dozo/assistant/runtime``. The function
            reads ``package.json`` and
            ``node_modules/@earendil-works/pi-agent-core/package.json`` plus
            the same path for ``pi-ai``.

    Returns:
        bool: True only when both installed packages have the name and version
        declared in ``devDependencies``. A missing install returns False.
    """
    try:
        manifest = json.loads((directory / "package.json").read_bytes())
        for name in ("@earendil-works/pi-agent-core", "@earendil-works/pi-ai"):
            installed = json.loads((directory / "node_modules" / name / "package.json").read_bytes())
            if (installed["name"], installed["version"]) != (name, manifest["devDependencies"][name]):
                return False
    except (OSError, KeyError, ValueError):
        return False
    return True


def _runtime():
    """Locate Node and the worker script.

    ``DOZO_RA_NODE`` overrides ``worker.node``. ``DOZO_RA_WORKER`` overrides
    ``worker.paths``. The child environment is built later and does not receive
    the API key.

    Returns:
        tuple[list[str] | None, dict]: The command is ``[node, script]`` or
        ``None`` when the runtime is not usable. The dict is::

            {"node_version": str|None, "minimum_node_version": str,
             "ready": bool, "message": str|None}

        ``minimum_node_version`` is ``"major.minor.patch"``. ``message`` is
        the operator-facing reason when ``ready`` is false.
    """
    config = store.profile()["worker"]
    minimum = minimum_node(config)
    if "assistant" not in installed_components(CONFIG_DIR.parent):
        return None, {"ready": False, "node_version": None, "minimum_node_version": ".".join(map(str, minimum)),
                      "message": "The research assistant runtime is disabled on this Simulation Computer."}
    node = shutil.which(os.environ.get("DOZO_RA_NODE", config["node"]))
    version = None
    if node:
        try:
            version = _node_version(node, Path(node).stat().st_mtime_ns)
        except OSError:
            pass
    required = ".".join(map(str, minimum))
    info = {"node_version": version, "minimum_node_version": required}
    if not node_supported(version, minimum):
        reason = f"The assistant requires Node.js {required} or newer on the Simulation Computer (found {version or 'no usable runtime'}). " \
                 "Set DOZO_RA_NODE to the installed Node executable and restart the gateway."
        return None, {**info, "ready": False, "message": reason}
    base = PACKAGE_ROOT
    script = os.environ.get("DOZO_RA_WORKER")
    for candidate in ([script] if script else config["paths"]):
        path = Path(candidate) if Path(candidate).is_absolute() else base / candidate
        if not path.is_file():
            continue
        if path == base / "dozo/assistant/runtime/ra-worker.mjs" and not source_dependencies_ready(path.parent):
            continue
        return [node, str(path)], {**info, "ready": True, "message": None}
    return None, {**info, "ready": False, "message": "Build the assistant worker with npm --prefix dozo/assistant/runtime run build and deploy it."}


def worker_command():
    """Return the Node command line, or the reason it cannot be built.

    Returns:
        tuple[list[str] | None, str | None]: ``(command, message)``. ``message``
        is ``None`` when ``command`` is usable.
    """
    command, info = _runtime()
    return command, info["message"]


def status():
    """Return the worker readiness object embedded in the settings response.

    Returns:
        dict: The second item of ``_runtime()``. The browser reads ``ready``
        and ``message``. The manuals also describe ``node_version`` and
        ``minimum_node_version``.
    """
    return _runtime()[1]


def running(workspace, user):
    """List live turns for one account in one workspace.

    Args:
        workspace (str): Workspace id compared with ``Caller.workspace``.
        user (str): Account id compared with ``Caller.user``.

    Returns:
        list[Turn]: Threads whose ``is_alive()`` is true. Order follows the
        live-turn dict, which is not a public order.
    """
    with _live_lock:
        return [t for t in _live.values() if t.caller.workspace == workspace and t.caller.user == user and t.is_alive()]


def live(sid):
    """Return the running turn for a session, if any.

    Args:
        sid (str): Session id.

    Returns:
        Turn | None: ``None`` when the id is unknown or the thread has exited.
        A returned turn may still be in ``finally``; ``is_alive()`` was true
        at the check.
    """
    with _live_lock:
        turn = _live.get(sid)
    return turn if turn and turn.is_alive() else None


def history(events):
    """Select the Pi messages earlier turns must replay.

    Args:
        events (list[dict]): Transcript events from ``conversations.read``.

    Returns:
        list[dict]: ``event["message"]`` for each ``type == "agent"`` row, in
        file order. Those objects are Pi messages (``role``, ``content``,
        ``stopReason``, ``usage``) and are sent as ``init.messages``.
    """
    return [e["message"] for e in events if e["type"] == "agent"]


class Turn(threading.Thread):
    """One assistant turn: a daemon thread and one Node process.

    The process receives a single JSON line ``init`` on stdin and writes JSON
    lines ``delta``, ``message``, ``tool``, and ``end`` on stdout. Tool calls
    are answered with ``tool_result`` before the next stdout line is read.
    The relay token is an ``init`` field only. It and the provider key are removed from stored errors.
    """

    def __init__(self, caller, sid, team, personal, place, text, context, route):
        """Store the turn inputs. The thread is not started here.

        Args:
            caller (tools.Caller): Identity, visibility, and tool callbacks.
            sid (str): Session id, ``ra-`` plus 24 hex digits.
            team (dict): Validated workspace settings.
            personal (dict): Validated personal settings.
            place (str): ``"chat"`` or ``"window"``.
            text (str): The user message.
            context (dict | None): Page context already size-capped by the gateway.
            route (routes.ModelRoute): The admitted model route. Its key stays in the gateway's relay.
        """
        super().__init__(daemon=True, name="ra-" + sid)
        self.caller, self.sid, self.team, self.personal = caller, sid, team, personal
        self.place, self.text, self.context, self.route = place, text, context, route
        self.key, self.token = route.key, None
        self.partial = {"text": "", "thinking": ""}
        self.active_user_seq = None
        self.updates = TurnUpdates()
        self.approvals = {}  # approval id -> {"event": Event, "decision": str|None}
        self.stopping = threading.Event()
        self.control = threading.Lock()
        self.writer = threading.Lock()
        self.steps = 0
        self.proc = None
        self.reason = None

    # -- recording -------------------------------------------------------------------------------
    def record(self, *entries):
        """Append transcript events and wake this turn's pollers.

        Args:
            *entries (dict): Event bodies without ``seq`` or ``at``. See
                ``conversations.append``.

        Returns:
            list[dict]: The stored events, including assigned ``seq`` and ``at``.
        """
        stored = conversations.append(self.caller.root, self.caller.user, self.caller.workspace, self.sid, entries)
        if stored and stored[0]["type"] == "user":
            self.active_user_seq = stored[0]["seq"]
        self.updates.notify()
        return stored

    def send(self, message):
        """Write one JSON line to the worker stdin.

        Args:
            message (dict): ``{"t": "init", ...}``, ``{"t": "tool_result",
                "id": str, "text": str, "isError": bool}``, or
                ``{"t": "abort"}``.

        Returns:
            None. A closed pipe is ignored; ``run`` records the turn failure
            when stdout ends.
        """
        try:
            with self.writer:
                self.proc.stdin.write(json.dumps(message) + "\n")
                self.proc.stdin.flush()
        except (BrokenPipeError, ValueError, OSError):
            pass

    def error_text(self, detail, limit=600):
        """Shorten an error and remove the provider key and the relay token.

        Args:
            detail: Any object. ``str(detail)`` is the source text.
            limit (int): Maximum characters returned. Default 600.

        Returns:
            str: Each secret, when one was supplied, is replaced with ``"[redacted]"``.
        """
        text = str(detail)
        for secret in (self.key, self.token):
            if secret:
                text = text.replace(secret, "[redacted]")
        return text[:limit]

    # -- control from HTTP -----------------------------------------------------------------------
    def stop(self, reason="Stopped by you."):
        """Ask the worker to abort, then kill it if it is still alive after 5 seconds.

        Pending approvals are denied. The first call sets ``reason``; a later
        call does not replace it.

        Args:
            reason (str): Stored on the ``turn`` event when the thread records
                ``state == "stopped"``.

        Returns:
            None.
        """
        self.reason = self.reason or reason
        self.stopping.set()
        if self.token:
            relay.close(self.token)  # Cut an upstream stream or a plan decision that is still running.
        self.updates.notify()
        with self.control:
            for item in self.approvals.values():
                item["decision"] = item["decision"] or "deny"
                item["event"].set()
        if self.proc and self.proc.poll() is None:
            proc = self.proc
            # The worker may also be stuck while reading stdin. Arm the kill timer before writing.
            def kill_if_running():
                """Kill the worker if ``abort`` has not exited it within 5 seconds.

                Returns:
                    None. ``ProcessLookupError`` means the process already exited.
                """
                try:
                    if proc.poll() is None:
                        proc.kill()
                except ProcessLookupError:
                    pass
            force = threading.Timer(5, kill_if_running)
            force.daemon = True
            force.start()
            self.send({"t": "abort"})

    def decide(self, approval_id, decision):
        """Record the operator's approval decision and unblock the turn thread.

        Args:
            approval_id (str): ``"ap-"`` plus the tool-call id.
            decision (str): ``"approve"`` or ``"deny"``.

        Returns:
            None.

        Raises:
            KeyError: The id is unknown or already decided.
            ValueError: ``decision`` is neither approve nor deny.
        """
        with self.control:
            item = self.approvals.get(approval_id)
            if item is None or item["decision"] is not None:
                raise KeyError("This approval is no longer waiting.")
            if decision not in ("approve", "deny"):
                raise ValueError("Approve or deny.")
            item["decision"] = decision
            item["event"].set()

    # -- the turn --------------------------------------------------------------------------------
    def run(self):
        """Thread entry. Enforce ``turn_timeout_s`` and always clear the live slot.

        A timeout calls ``stop``. An unexpected exception is stored as
        ``turn.state == "failed"`` with the exception type name. The relay
        route is closed and the secret attributes are set to ``None`` before
        the thread exits.

        Returns:
            None.
        """
        watchdog = threading.Timer(store.profile()["worker"]["turn_timeout_s"], self.stop, args=("Turn time limit reached.",))
        watchdog.daemon = True
        watchdog.start()
        try:
            self._run()
        except Exception as exc:  # The member sees a failure instead of a turn that never ends.
            self.record({"type": "turn", "state": "failed", "error": self.error_text(f"{type(exc).__name__}: {exc}", 400)})
        finally:
            watchdog.cancel()
            proc = self.proc
            if proc:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait()
                for pipe in (proc.stdin, proc.stdout, proc.stderr):
                    pipe.close()
            if self.token:
                relay.close(self.token)
            self.key = self.token = None
            with _live_lock:
                if _live.get(self.sid) is self:
                    _live.pop(self.sid)
            self.updates.notify()

    def _run(self):
        """Spawn the worker, stream one turn, and record ``done``, ``stopped``, or ``failed``.

        The ``init`` object is ``{t, sessionId, model, apiKey, maxTokens,
        system, tools, messages, prompt, faux, contextLimit?, inputLimit?}``. ``model`` is
        ``routes.ModelRoute.worker_model`` with the relay base URL, and
        ``apiKey`` is the route's relay token. ``tools`` is a list of
        ``{name, label, description, parameters}`` for tools that are not ``off``.

        Returns:
            None.
        """
        root, user, workspace = self.caller.root, self.caller.user, self.caller.workspace
        _, events = conversations.read(root, user, workspace, self.sid)
        model = self.personal["models"][self.place]
        self.record({"type": "user", "text": self.text, "context": self.context and {
            "label": self.context.get("label"), "items": self.context.get("items", [])[:8]}},
            {"type": "turn", "state": "running", "model": model})
        command, reason = worker_command()
        if command is None:
            return self.record({"type": "turn", "state": "failed", "error": reason})
        available = [t for t in tools.TOOLS.values()
                     if self.team["tools"].get(t.name, "off") != "off"
                     and (self.caller.resource is not None or t.run is not None)]
        prompt = self.text
        if self.context:
            prompt = ("The user is looking at this page of the DOZO workbench. Use it when the question refers to it.\n"
                      "<page>\n" + json.dumps(self.context, ensure_ascii=False)[:20000] + "\n</page>\n\n" + self.text)
        if self.stopping.is_set():
            return self.record({"type": "turn", "state": "stopped", "error": self.reason})
        # The worker reaches only this route's upstream, through the relay, with a token valid for this turn.
        base_url, self.token = relay.open(self.route.relay_route())
        init = {
            "t": "init", "sessionId": self.sid,
            "model": self.route.worker_model(base_url),
            "apiKey": self.token, "maxTokens": self.personal["max_output_tokens"],
            "system": SYSTEM + ("\n\nWorkspace instructions:\n" + self.team["instructions"] if self.team["instructions"] else ""),
            "tools": [{"name": t.name, "label": t.label, "description": t.description, "parameters": t.parameters} for t in available],
            "messages": history(events), "prompt": prompt, "faux": os.environ.get("DOZO_RA_FAUX"),
        }
        if "context_window" in model:
            # A local server or a refreshed directory may have reduced the window since selection.
            requested = model["context_window"]
            init["contextLimit"] = min(requested, self.route.window or requested)
            if self.route.input_max:
                init["inputLimit"] = self.route.input_max
        if self.stopping.is_set():
            return self.record({"type": "turn", "state": "stopped", "error": self.reason})
        # The worker gets no provider key and no proxy settings: only the relay token on stdin.
        env = {k: v for k, v in os.environ.items() if k in
               {"PATH", "LANG", "LC_ALL", "TZ", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS", "SYSTEMROOT"}}
        self.proc = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                     text=True, bufsize=1, cwd=str(CONFIG_DIR.parent), env=env)
        errors = deque(maxlen=20)
        def drain_errors():
            """Copy worker stderr into a 20-line ring after redacting the API key.

            Returns:
                None. The thread exits when stderr closes.
            """
            for line in self.proc.stderr:
                errors.append(self.error_text(line.rstrip()))
        stderr_thread = threading.Thread(target=drain_errors, daemon=True)
        stderr_thread.start()
        self.send(init)
        final = None
        for line in self.proc.stdout:
            try:
                message = json.loads(line)
            except json.JSONDecodeError:
                continue
            kind = message.get("t")
            if kind == "delta":
                self.partial[message["kind"]] += message["text"]
                self.updates.notify(delta=True)
            elif kind == "message":
                self._message(message["message"], message.get("priced", True))
            elif kind == "tool":
                self._tool(message)  # The worker protocol executes tools sequentially.
            elif kind == "end":
                final = message
                break
        self.proc.wait(timeout=30)
        stderr_thread.join(timeout=1)
        for pipe in (self.proc.stdin, self.proc.stdout):
            try:
                pipe.close()
            except OSError:
                pass
        if self.stopping.is_set():
            return self.record({"type": "turn", "state": "stopped", "error": self.reason})
        if final is None or final.get("error"):
            detail = (final or {}).get("error") or (errors[-1] if errors else "The agent worker stopped unexpectedly.")
            return self.record({"type": "turn", "state": "failed", "error": self.error_text(detail)})
        self.record({"type": "turn", "state": "done"})

    def _message(self, message, priced):
        """Store one completed Pi message and add its price to today's spend.

        Args:
            message (dict): Pi message. See ``pi_messages.project``.
            priced (bool): When true, a positive cost is passed to
                ``store.record_spend``.

        Returns:
            None. Writes an ``agent`` row and, for an assistant role, an
            ``assistant`` row.
        """
        root, user, workspace = self.caller.root, self.caller.user, self.caller.workspace
        replay, reply, cost = pi_messages.project(message, priced, self.error_text)
        if reply is None:
            return self.record(replay)
        store.record_spend(root, user, workspace, cost)
        cap = self.team["limits"]["spend_per_day_usd"]
        if cost and cap and reply["stop"] == "toolUse" and store.spent_today(root, user, workspace) >= cap:
            self.stop("Today's reported spend limit was reached.")
        self.partial = {"text": "", "thinking": ""}
        self.record(replay, reply)

    def _tool(self, request):
        """Run one tool call to completion before reading another stdout line.

        Args:
            request (dict): Worker line ``{"t": "tool", "id": str, "name": str,
                "args": dict}``.

        Returns:
            None. Records a ``tool`` event whose ``state`` is ``running`` and
            then ``done``, ``failed``, ``denied``, or ``blocked``. An ``ask``
            tool waits up to ``approval_timeout_s`` (the profile default is
            1800). Timeout denies the call. The worker receives
            ``{"t": "tool_result", "id": str, "text": str, "isError": bool}``.
        """
        call_id, name, args = request["id"], request["name"], request.get("args") or {}
        tool = tools.TOOLS.get(name)
        def policy():
            """Re-read membership and the tool permission before the call runs.

            Returns:
                tuple[Caller, dict, str]: Current caller, workspace settings
                ``values``, and the permission ``allow``, ``ask``, or ``off``.

            Raises:
                ToolError: The login, workspace, or provider enablement changed.
            """
            caller = self.caller.refresh() if self.caller.refresh else self.caller
            if (caller.user, caller.workspace, caller.root) != (self.caller.user, self.caller.workspace, self.caller.root):
                raise tools.ToolError("The session or current workspace changed. Start a new turn.")
            team = (store.settings(caller.root, caller.user, caller.workspace)["workspace"]["values"]
                    if self.caller.refresh else self.team)
            if not team["providers"][self.personal["models"][self.place]["provider"]]["enabled"]:
                raise tools.ToolError("This provider is turned off in the workspace.")
            return caller, team, team["tools"].get(name, "off")

        base = {"type": "tool", "id": call_id, "name": name, "label": tool.label if tool else name,
                "args": args, "describe": tools.describe(name, args)}
        started = time.time()

        def finish(state, text, summary, parts=(), error=False):
            """Record the tool outcome and answer the worker.

            Args:
                state (str): ``done``, ``failed``, ``denied``, or ``blocked``.
                text (str): ``tool_result.text`` for the model.
                summary (str): Short line stored on the tool event.
                parts: Iterable of part dicts ``{kind, title?, data}``.
                error (bool): Sets ``tool_result.isError``.

            Returns:
                None.
            """
            self.record({**base, "state": state, "summary": summary, "ms": round((time.time() - started) * 1000)},
                        *({"type": "part", "tool": call_id, **p} for p in parts))
            self.send({"t": "tool_result", "id": call_id, "text": text, "isError": error})

        try:
            caller, team, permission = policy()
        except tools.ToolError as exc:
            finish("blocked", str(exc), "workspace access changed", error=True)
            return self.stop(str(exc))
        self.steps += 1
        if self.steps > team["limits"]["max_steps"]:
            finish("blocked", "Step limit reached.", "step limit", error=True)
            return self.stop(f"Stopped after {team['limits']['max_steps']} steps, the limit for one task.")
        if tool is None or permission == "off":
            return finish("blocked", f"The tool {name} is turned off in this workspace.", "turned off", error=True)
        if tool.kind == "act" and not caller.editor:
            return finish("blocked", "This member's role cannot make changes in the workspace.", "needs editor access", error=True)
        self.record({**base, "state": "running"})
        if permission == "ask":
            approval = "ap-" + call_id
            gate = {"event": threading.Event(), "decision": None}
            with self.control:
                if self.stopping.is_set():
                    return finish("blocked", "Turn stopped.", "stopped", error=True)
                self.approvals[approval] = gate
            self.record({"type": "approval", "id": approval, "tool": call_id, "name": name, "label": base["label"],
                         "describe": base["describe"], "kind": tool.kind, "state": "waiting"})
            answered = gate["event"].wait(store.profile()["worker"]["approval_timeout_s"])
            with self.control:
                decision = gate["decision"] if answered else "deny"
                self.approvals.pop(approval, None)
            self.record({"type": "approval", "id": approval, "tool": call_id, "name": name, "label": base["label"],
                         "describe": base["describe"], "kind": tool.kind, "state": "approved" if decision == "approve" else "denied"})
            if decision != "approve":
                return finish("denied", "The user denied this action. Do not retry it; continue without it.", "denied", error=True)
        try:
            caller, _, current = policy()
        except tools.ToolError as exc:
            finish("blocked", str(exc), "workspace access changed", error=True)
            return self.stop(str(exc))
        try:
            if self.stopping.is_set() or current == "off" or (current == "ask" and permission != "ask"):
                return finish("blocked", "The turn or tool permission changed.", "permission changed", error=True)
            if tool.kind == "act" and not caller.editor:
                return finish("blocked", "Editor access is required.", "needs editor access", error=True)
            result = tools.call(caller, name, args)
        except tools.ToolError as exc:
            return finish("failed", str(exc), str(exc)[:160], error=True)
        except Exception as exc:  # A bug in a tool must not leave the agent waiting.
            return finish("failed", f"The tool failed: {type(exc).__name__}", f"{type(exc).__name__}", error=True)
        finish("done", result["text"], result.get("summary", "done"), result.get("parts", ()))


# The system prompt of every turn. ``_run`` appends the workspace instructions when they are set.
SYSTEM = """You are RA, the research assistant inside DOZO, an open platform for physical AI research.
DOZO carries a capture into simulation and training, then back to evaluation and a commissioned station.
Answer with evidence. Every number carries its unit, episodes, protocol and source. Separate a published result from a lab measurement,
and say when two results use different protocols. Prefer a 95% Wilson interval when comparing success rates from few episodes.
Use the tools to look things up instead of guessing. Use `present` for tables, charts, metrics, plans and code the user will compare or reuse,
and keep prose for the explanation. Write in the user's language. Be concise."""


def remove_if_idle(root, user, workspace, sid):
    """Delete a conversation that has no live turn.

    Args:
        root, user, workspace, sid: Passed to ``conversations.remove``.

    Returns:
        None.

    Raises:
        RuntimeError: A turn for ``sid`` is still in the live map. The message
        asks the operator to stop it first.
        KeyError: The transcript is already gone.
    """
    with _live_lock:
        if sid in _live:
            raise RuntimeError("Stop the conversation before removing it.")
        conversations.remove(root, user, workspace, sid)


def start(caller, sid, team, personal, place, text, context, route):
    """Start one turn thread when this session is idle and under the task cap.

    Args:
        caller (tools.Caller): Identity and tool callbacks.
        sid (str): Existing session id. ``conversations.require_session`` runs
            before the thread starts.
        team (dict): Workspace settings. ``team["limits"]["tasks_at_once"]``
            is the cap for this user in this workspace, an int from 1 to 8.
        personal (dict): Personal settings.
        place (str): ``"chat"`` or ``"window"``.
        text (str): User message.
        context (dict | None): Page context.
        route (routes.ModelRoute): The admitted model route from ``routes.turn``.

    Returns:
        Turn: The started daemon thread. The HTTP handler returns 202 and
        polls; it does not wait for this thread.

    Raises:
        RuntimeError: This session is already working, or this user already
        has ``tasks_at_once`` live turns on the same root and workspace.
        KeyError: The session file does not exist.
    """
    if "assistant" not in installed_components(caller.root):
        raise RuntimeError("The research assistant runtime is disabled on this Simulation Computer.")
    with _live_lock:
        if sid in _live and _live[sid].is_alive():
            raise RuntimeError("This conversation is already working. Wait for it or stop it.")
        count = sum(t.caller.root == caller.root and t.caller.workspace == caller.workspace and t.caller.user == caller.user
                    for t in _live.values())
        if count >= team["limits"]["tasks_at_once"]:
            raise RuntimeError(f"You already have {count} tasks running. Wait for one or stop it.")
        conversations.require_session(caller.root, caller.user, caller.workspace, sid)
        turn = Turn(caller, sid, team, personal, place, text, context, route)
        _live[sid] = turn
        try:
            turn.start()
        except RuntimeError:
            _live.pop(sid, None)
            raise
    return turn
