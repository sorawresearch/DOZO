"""Codex's own app-server, on the operator's ChatGPT plan.

One long-lived ``codex app-server`` child speaks JSON-RPC lines over stdio. DOZO starts one ephemeral, read-only
thread per conversation with Codex's shell, web, file, plugin and MCP features off, and asks for each step as a
structured decision. A follow-up request continues the thread that already holds its earlier turns. Ported from
SovBase ``desktop/src/main/plans/codex.ts`` and the thread reuse in ``bridge.ts``, without computer use.
"""
from collections import OrderedDict
import json
import queue
import shutil
import subprocess
import tempfile
import threading
import time

from .. import registry
from . import protocol

# Codex features that act on the computer or the network. DOZO turns every one off.
FEATURES = ("shell_tool", "unified_exec", "view_image", "browser_use", "browser_use_external", "computer_use", "apps",
            "plugins", "multi_agent", "code_mode", "code_mode_host", "skill_search", "workspace_dependencies", "hooks",
            "memories", "goals")
# The levels Codex may take: every one RA knows except Claude Code's ultracode.
EFFORTS = tuple(level for level in registry.EFFORTS if level != "ultracode")
THREADS = 64
THREAD_AGE_S = 2 * 60 * 60
# How long a JSON-RPC response (not a whole turn) may take.
RPC_TIMEOUT_S = 60
POLL_S = 0.2
STOPPED = "dozo/stopped"
REFUSAL = "DOZO does not grant this from the assistant."


def _error(message):
    """Build the package's PlanError without importing it at module load (the package imports this module)."""
    from . import PlanError
    return PlanError(message)


def overrides():
    """The ``-c`` settings every app-server and thread runs with.

    Returns:
        dict: ``web_search="disabled"``, ``project_doc_max_bytes=0``, ``notify=[]`` and ``features.<name>=false`` for
        every name in ``FEATURES``.
    """
    config = {"web_search": "disabled", "project_doc_max_bytes": 0, "notify": []}
    for name in FEATURES:
        config[f"features.{name}"] = False
    return config


def efforts_of(reported):
    """The levels Codex reports for a model, lowest first.

    Args:
        reported: ``supportedReasoningEfforts``: strings or ``{"reasoningEffort": str}`` objects.

    Returns:
        list[str]: Levels from ``EFFORTS``; ``ultracode`` and unknown values (such as ``"persistent"``) are left out.
    """
    values = []
    for item in reported if isinstance(reported, list) else []:
        values.append(item.get("reasoningEffort") if isinstance(item, dict) else item)
    return [level for level in registry.levels(values) if level in EFFORTS]


class _Waiter:
    """One pending JSON-RPC request."""

    def __init__(self):
        self.done = threading.Event()
        self.result = None
        self.error = None

    def settle(self, result=None, error=None):
        self.result, self.error = result, error
        self.done.set()

    def wait(self, cancelled=None, timeout=RPC_TIMEOUT_S):
        """Wait for the response.

        Returns:
            dict: The result.

        Raises:
            PlanError: Codex refused, stopped, did not answer within ``timeout``, or ``cancelled`` was set.
        """
        deadline = time.monotonic() + timeout
        while not self.done.wait(POLL_S):
            if cancelled is not None and cancelled.is_set():
                raise _error("The run was stopped.")
            if time.monotonic() > deadline:
                raise _error("Codex didn't answer.")
        if self.error is not None:
            raise _error(str(self.error))
        return self.result


class AppServer:
    """One ``codex app-server`` child and the threads it holds.

    Restarted when the child exits or the command changes. ``generation`` grows on every start, so a thread from an
    earlier child is never continued.
    """

    def __init__(self):
        self._lock = threading.RLock()  # Child, pending requests, listeners and the thread table.
        self._start = threading.Lock()  # One start at a time.
        self._write = threading.Lock()
        self._child = None
        self._command = None
        self._cwd = None
        self._next = 0
        self._pending = {}
        self._listeners = set()
        self._stderr = ""
        self._plugins = []
        self._servers = []
        self._threads = OrderedDict()
        self.generation = 0

    # ----- process -----

    def ensure(self, command, env):
        """Start the app-server if it is not running with ``command``.

        Args:
            command (str): Absolute path of the ``codex`` command.
            env (dict[str, str]): Environment from ``plans.tool_env``.

        Raises:
            PlanError: Codex could not start or did not initialize.
        """
        with self._start:
            with self._lock:
                if self._child is not None and self._command == command:
                    return
            self.close()
            try:
                self._launch(command, env)
            except BaseException:
                self.close()
                raise

    def _launch(self, command, env):
        """Spawn the child, initialize the protocol and learn the MCP server and plugin names to switch off."""
        cwd = tempfile.mkdtemp(prefix="dozo-ra-codex-")
        argv = [command]
        for key, value in overrides().items():
            argv += ["-c", f"{key}={protocol.dumps(value)}"]
        argv.append("app-server")
        try:
            child = subprocess.Popen(argv, cwd=cwd, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=subprocess.PIPE)
        except OSError as error:
            shutil.rmtree(cwd, ignore_errors=True)
            raise _error(f"Codex couldn't start: {error.strerror or 'the command failed'}.") from None
        with self._lock:
            self._child, self._command, self._cwd = child, command, cwd
            self.generation += 1
            self._stderr = ""
        errors = threading.Thread(target=self._read_errors, args=(child,), daemon=True)
        errors.start()
        threading.Thread(target=self._read, args=(child, errors), daemon=True).start()
        self._call("initialize", {"clientInfo": {"name": "dozo", "version": _version()}, "capabilities": None}).wait()
        self._send({"method": "initialized", "params": {}})
        try:
            effective = self._call("config/read", {"includeLayers": False}).wait()
        except Exception:
            effective = {}
        config = effective.get("config") if isinstance(effective.get("config"), dict) else {}
        servers, plugins = config.get("mcp_servers"), config.get("plugins")
        with self._lock:
            self._servers = list(servers) if isinstance(servers, dict) else []
            self._plugins = list(plugins) if isinstance(plugins, dict) else []

    def _read(self, child, errors):
        """Dispatch the child's stdout lines until it closes, then fail what waits on it and reap it."""
        for line in child.stdout:
            self._receive(line)
        errors.join(0.5)  # Let the last stderr line arrive for the stop message.
        with self._lock:
            current = self._child is child
            tail = self._stderr.strip().split("\n")[-1][:300] if self._stderr.strip() else ""
        if current:
            self._fail(_error("Codex stopped." + (f" {tail}" if tail else "")))
        try:
            with self._write:
                child.stdin.close()
        except (OSError, ValueError):
            pass
        try:
            child.wait(timeout=5)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()
        child.stdout.close()

    def _read_errors(self, child):
        """Keep the last 2000 characters of the child's stderr for the stop message."""
        for line in child.stderr:
            with self._lock:
                if self._child is child:
                    self._stderr = (self._stderr + line.decode("utf-8", "replace"))[-2000:]
        child.stderr.close()

    def _fail(self, error):
        """Fail every pending request and running turn, and forget the child."""
        with self._lock:
            pending, self._pending = self._pending, {}
            listeners = list(self._listeners)
            self._child = None
        for waiter in pending.values():
            waiter.settle(error=error)
        for listener in listeners:
            listener({"method": STOPPED, "params": {"message": str(error)}})

    def _receive(self, line):
        """Handle one line: a response, a request from Codex (always refused) or a notification."""
        try:
            message = json.loads(line)
        except ValueError:
            return
        if not isinstance(message, dict):
            return
        ident = message.get("id")
        if type(ident) is int and "method" not in message:
            with self._lock:
                waiter = self._pending.pop(ident, None)
            if waiter is None:
                return
            error = message.get("error")
            if error is not None:
                text = error.get("message") if isinstance(error, dict) else None
                waiter.settle(error=_error(text[:500] if isinstance(text, str) else "Codex refused the request."))
            else:
                result = message.get("result")
                waiter.settle(result=result if isinstance(result, dict) else {})
            return
        if ident is not None and isinstance(message.get("method"), str):
            # Approvals, questions and tool calls Codex asks the client for: DOZO grants none of them.
            self._send({"id": ident, "error": {"code": -32601, "message": REFUSAL}})
            return
        with self._lock:
            listeners = list(self._listeners)
        for listener in listeners:
            listener(message)

    def _send(self, message):
        """Write one JSON-RPC line; a closed pipe is reported by the reader when the child exits."""
        with self._lock:
            child = self._child
        if child is None:
            return
        data = (protocol.dumps(message) + "\n").encode()
        with self._write:
            try:
                child.stdin.write(data)
                child.stdin.flush()
            except (OSError, ValueError):
                pass

    def _call(self, method, params):
        """Send a request and return its waiter.

        Raises:
            PlanError: The app-server is not running.
        """
        waiter = _Waiter()
        with self._lock:
            if self._child is None:
                raise _error("Codex isn't running.")
            self._next += 1
            ident = self._next
            self._pending[ident] = waiter
        self._send({"id": ident, "method": method, "params": params})
        return waiter

    def close(self):
        """Stop the child, fail whatever waits on it and remove its working directory."""
        with self._lock:
            child, cwd = self._child, self._cwd
            self._cwd = None
        if child is not None:
            self._fail(_error("Codex was restarted."))
            try:
                with self._write:
                    child.stdin.close()
            except (OSError, ValueError):
                pass
            if child.poll() is None:
                child.terminate()
                try:
                    child.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait(timeout=2)
        if cwd:
            shutil.rmtree(cwd, ignore_errors=True)

    # ----- models -----

    def models(self, command, env):
        """The picker-visible models as Codex's live list reports them.

        Args:
            command (str): Absolute path of the ``codex`` command.
            env (dict[str, str]): Environment from ``plans.tool_env``.

        Returns:
            list[dict]: ``{"id", "name", "efforts", "effort_default", "default"}`` for each model that is not
            hidden. ``efforts`` come from ``supportedReasoningEfforts`` (see :func:`efforts_of`),
            ``effort_default`` is ``defaultReasoningEffort`` when it is one of them, else None.

        Raises:
            PlanError: Codex could not start or refused the request.
        """
        self.ensure(command, env)
        data = self._call("model/list", {}).wait().get("data")
        listed = []
        for model in data if isinstance(data, list) else []:
            if not isinstance(model, dict) or not isinstance(model.get("id"), str) or model.get("hidden") is True:
                continue
            efforts = efforts_of(model.get("supportedReasoningEfforts"))
            name = model.get("displayName")
            default = model.get("defaultReasoningEffort")
            listed.append({"id": model["id"], "name": name if isinstance(name, str) and name else model["id"],
                           "efforts": efforts, "effort_default": default if default in efforts else None,
                           "default": model.get("isDefault") is True})
        return listed

    # ----- turns -----

    def decide(self, command, env, workdir, *, model, effort, system, tools, turns, cancelled, timeout):
        """One decision, continuing the thread that already holds the longest earlier part of the conversation.

        Args:
            command (str): Absolute path of the ``codex`` command.
            env (dict[str, str]): Environment from ``plans.tool_env``.
            workdir (str | os.PathLike): Private, empty working directory for a new thread.
            model (str): Codex model id.
            effort (str | None): Level for ``turn/start``, already checked against the model.
            system (str): RA's system text.
            tools (list[dict]): Return value of ``protocol.tool_specs``.
            turns (list[dict]): The whole conversation without system messages.
            cancelled (threading.Event): Set to interrupt the turn.
            timeout (float): Seconds before the turn is interrupted.

        Returns:
            tuple[protocol.Decision, dict | None]: The decision and usage ``{"input", "output"}`` (None when Codex
            reported none).

        Raises:
            PlanError: Codex could not start, refused, stopped, was interrupted or took longer than ``timeout``.
        """
        if cancelled.is_set():
            raise _error("The run was stopped.")
        self.ensure(command, env)
        seed = protocol.dumps(["codex", model, system, tools])
        keys = protocol.prefix_keys(seed, turns)
        now = time.monotonic()
        thread, start = None, 0
        with self._lock:
            for k in range(len(turns) - 1, 0, -1):
                known = self._threads.get(keys[k - 1])
                if known and known[1] == self.generation and now - known[2] < THREAD_AGE_S:
                    # The thread moves on with this turn, so its earlier key no longer describes it.
                    del self._threads[keys[k - 1]]
                    thread, start = known[0], k
                    break
        decision, usage, kept, generation = self._turn(
            model=model, effort=effort, system=system, tools=tools, messages=turns[start:], earlier=turns[:start],
            thread=thread, cancelled=cancelled, timeout=timeout, workdir=workdir)
        if kept:
            key = protocol.prefix_keys(seed, [*turns, protocol.echoed(decision)])[-1]
            with self._lock:
                self._threads[key] = (kept, generation, now)
                while len(self._threads) > THREADS:
                    self._threads.popitem(last=False)
        return decision, usage

    def _turn(self, *, model, effort, system, tools, messages, earlier, thread, cancelled, timeout, workdir):
        """Run one turn in ``thread``, or in a new thread when it is None.

        Returns:
            tuple: ``(decision, usage, thread or None, generation)``. The thread is None when the app-server
            restarted during the turn.
        """
        with self._lock:
            generation = self.generation
            servers, plugins = list(self._servers), list(self._plugins)
        if not thread:
            config = overrides()
            for name in servers:
                config[f"mcp_servers.{name}.enabled"] = False
            started = self._call("thread/start", {
                "model": model, "cwd": str(workdir), "approvalPolicy": "never", "sandbox": "read-only",
                "ephemeral": True, "serviceName": "dozo", "baseInstructions": protocol.instructions(system, tools),
                "config": config,
            }).wait(cancelled)
            info = started.get("thread")
            ident = info.get("id") if isinstance(info, dict) else None
            thread = "" if ident is None else str(ident)
            if not thread:
                raise _error("Codex didn't start a conversation.")
        events = queue.Queue()
        with self._lock:
            self._listeners.add(events.put)
        turn_id = None
        try:
            params = {
                "threadId": thread,
                "input": [{"type": "text", "text": f"{protocol.transcript(messages, earlier)}\n\n{protocol.REMINDER}",
                           "text_elements": []}],
                "outputSchema": protocol.decision_schema(tools),
                "model": model,
            }
            if effort:
                params["effort"] = effort
            params["disabledPluginIds"] = plugins
            waiter = self._call("turn/start", params)
            try:
                started = waiter.wait(cancelled)
            except Exception:
                if cancelled.is_set() and waiter.done.wait(1) and waiter.error is None:
                    self._interrupt(thread, _turn_id(waiter.result))
                raise
            turn_id = _turn_id(started)
            answer, usage = None, None
            deadline = time.monotonic() + timeout
            while True:
                if cancelled.is_set():
                    self._interrupt(thread, turn_id)
                    raise _error("The run was stopped.")
                if time.monotonic() > deadline:
                    self._interrupt(thread, turn_id)
                    raise _error("Codex took too long to answer.")
                try:
                    message = events.get(timeout=POLL_S)
                except queue.Empty:
                    continue
                method = message.get("method")
                params = message.get("params") if isinstance(message.get("params"), dict) else {}
                if method == STOPPED:
                    raise _error(str(params.get("message") or "Codex stopped."))
                if params.get("threadId") != thread:
                    continue
                if method == "thread/tokenUsage/updated" and params.get("turnId") == turn_id:
                    usage = _usage(params.get("tokenUsage")) or usage
                elif method == "item/completed" and params.get("turnId") == turn_id:
                    item = params.get("item") if isinstance(params.get("item"), dict) else {}
                    if (item.get("type") == "agentMessage" and isinstance(item.get("text"), str)
                            and item.get("phase") in (None, "final_answer")):
                        answer = item["text"]
                elif method == "turn/completed":
                    turn = params.get("turn") if isinstance(params.get("turn"), dict) else {}
                    if turn.get("id") != turn_id:
                        continue
                    if turn.get("status") != "completed":
                        error = turn.get("error") if isinstance(turn.get("error"), dict) else {}
                        reason = error.get("message")
                        reason = reason[:500] if isinstance(reason, str) else f"the turn ended as {turn.get('status')}"
                        raise _error(f"Codex couldn't finish: {reason}")
                    if answer is None:
                        raise _error("Codex finished without an answer.")
                    with self._lock:
                        same = self.generation == generation
                    return protocol.parse_decision(answer, tools), usage, thread if same else None, generation
        finally:
            with self._lock:
                self._listeners.discard(events.put)

    def _interrupt(self, thread, turn_id):
        """Ask Codex to interrupt a turn without waiting for the answer."""
        if not turn_id:
            return
        try:
            self._call("turn/interrupt", {"threadId": thread, "turnId": turn_id})
        except Exception:
            pass  # The app-server already stopped, which ends the turn too.


def _turn_id(started):
    """The turn id in a ``turn/start`` result, or ``""``."""
    turn = started.get("turn") if isinstance(started, dict) else None
    ident = turn.get("id") if isinstance(turn, dict) else None
    return "" if ident is None else str(ident)


def _usage(token_usage):
    """Usage of the last request in a ``thread/tokenUsage/updated`` notification, or None."""
    last = token_usage.get("last") if isinstance(token_usage, dict) else None
    if not isinstance(last, dict):
        return None
    tokens = last.get("inputTokens"), last.get("outputTokens")
    if not all(isinstance(t, (int, float)) and not isinstance(t, bool) for t in tokens):
        return None
    return {"input": int(tokens[0]), "output": int(tokens[1])}


def _version():
    """DOZO's version for ``clientInfo``."""
    from dozo import __version__
    return __version__


_server = None
_server_lock = threading.Lock()


def server():
    """The gateway's app-server client, created on first use.

    Returns:
        AppServer: The shared client. The child starts on the first request.
    """
    global _server
    with _server_lock:
        if _server is None:
            _server = AppServer()
        return _server


def close():
    """Stop the app-server and forget its threads.

    Returns:
        None.
    """
    global _server
    with _server_lock:
        current, _server = _server, None
    if current is not None:
        current.close()
