"""The operator's Claude Code and Codex subscriptions as RA model sources.

The relay answers a plan route's OpenAI Chat Completions request with :func:`decide` and streams
``protocol.completion_stream`` back. The installed command-line tool produces one structured decision per request,
a reply or the RA tools to call; its own tools never run.

The deployment operator names the command and the accounts that may use each plan in
``worker.plans.<engine> = {"command": str, "accounts": [str]}`` of the assistant profile. A site administrator can open
a plan to more accounts from the workbench (``store.plan_access``). With both lists empty the plan is off. ``DOZO_RA_TOOL_PATH``, when set (even to ``""``), replaces ``PATH`` in the search for the commands.
"""
import atexit
from concurrent.futures import ThreadPoolExecutor
import copy
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time

from .. import registry, store
from . import claude_code, codex, protocol

ENGINES = ("claude-code", "codex")
APPS = {"claude-code": "Claude Code", "codex": "Codex"}
# Claude Code's documented default model on the Anthropic API and on subscription plans.
CLAUDE_CODE_DEFAULT = "claude-opus-5-5"
MODEL_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}")
TOOL_PATH = "DOZO_RA_TOOL_PATH"
CACHE_S = 60
STATUS_TIMEOUT_S = 10
SIGNED_IN = ("claude", "chatgpt", "api-key")
_INHERITED = ("PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR",
              "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR",
              "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "REQUESTS_CA_BUNDLE",
              "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "ALL_PROXY")
# The only variables a plan tool sees. Provider keys, DOZO secrets and Claude Code session variables are left out.
TOOL_ENV = frozenset(_INHERITED) | {name.lower() for name in _INHERITED} | {
    "CLAUDE_CONFIG_DIR", "CODEX_HOME", "SYSTEMROOT", "APPDATA", "LOCALAPPDATA", "USERPROFILE"}

_lock = threading.Lock()
_status = {}
_codex_models = None


class PlanError(RuntimeError):
    """A plan request failed. The message is safe to show a workspace member."""


def _engine(engine):
    """Raise PlanError unless ``engine`` is one of ``ENGINES``."""
    if engine not in ENGINES:
        raise PlanError("Choose Claude Code or Codex.")


def find(engine):
    """The command that runs a plan.

    Args:
        engine (str): ``"claude-code"`` or ``"codex"``.

    Returns:
        str | None: The profile's ``worker.plans[engine].command`` when it is an absolute path to an executable file,
        else the command found in the absolute directories of ``DOZO_RA_TOOL_PATH`` (when set) or ``PATH``. None when
        it is not found.

    Raises:
        PlanError: ``engine`` is not a plan.
    """
    _engine(engine)
    command = store.profile()["worker"]["plans"][engine]["command"]
    if not isinstance(command, str) or not command:
        return None
    if os.path.isabs(command):
        return command if os.path.isfile(command) and os.access(command, os.X_OK) else None
    if os.path.dirname(command):
        return None  # A relative path would depend on the gateway's working directory.
    search = os.environ[TOOL_PATH] if TOOL_PATH in os.environ else os.environ.get("PATH", os.defpath)
    search = os.pathsep.join(d for d in search.split(os.pathsep) if os.path.isabs(d))
    found = shutil.which(command, path=search) if search else None
    return os.path.abspath(found) if found else None


def tool_env():
    """The environment a plan tool runs in.

    Returns:
        dict[str, str]: The variables of ``os.environ`` named in ``TOOL_ENV``. When ``DOZO_RA_TOOL_PATH`` is set,
        ``PATH`` is that value followed by the inherited ``PATH``.

    Example:
        With ``HOME=/home/researcher`` and ``ANTHROPIC_API_KEY=sk-...`` in the gateway's environment, the result has
        ``HOME`` and no ``ANTHROPIC_API_KEY``.
    """
    env = {key: value for key, value in os.environ.items() if key in TOOL_ENV}
    if TOOL_PATH in os.environ:
        path = os.pathsep.join(part for part in (os.environ[TOOL_PATH], os.environ.get("PATH", "")) if part)
        if path:
            env["PATH"] = path
    return env


def _run(command, args):
    """Run a plan tool briefly in a private directory, without a shell.

    Returns:
        tuple[int, str, str]: Exit code (1 when it could not run or timed out), stdout and stderr.
    """
    with tempfile.TemporaryDirectory(prefix="dozo-ra-plan-") as cwd:
        try:
            done = subprocess.run([command, *args], cwd=cwd, env=tool_env(), stdin=subprocess.DEVNULL,
                                  capture_output=True, timeout=STATUS_TIMEOUT_S)
        except (OSError, subprocess.SubprocessError):
            return 1, "", ""
    return done.returncode, done.stdout.decode("utf-8", "replace"), done.stderr.decode("utf-8", "replace")


def _first_line(text):
    """The first non-blank line, at most 80 characters, or None."""
    return next((line.strip()[:80] for line in text.split("\n") if line.strip()), None)


def _claude_sign_in(out):
    """How Claude Code is signed in, from ``claude auth status`` (JSON with ``loggedIn`` and ``authMethod``)."""
    start = out.find("{")
    try:
        state = protocol.loads(out[start:]) if start >= 0 else None
    except ValueError:
        return None
    if not isinstance(state, dict):
        return None
    if state.get("loggedIn") is not True:
        return "signed-out"
    method = state.get("authMethod")
    return "api-key" if isinstance(method, str) and re.search(r"api.?key|console", method, re.I) else "claude"


def _codex_sign_in(out):
    """How Codex is signed in, from ``codex login status`` (text)."""
    if re.search(r"not logged in|logged out", out, re.I):
        return "signed-out"
    if re.search(r"chatgpt", out, re.I):
        return "chatgpt"
    if re.search(r"api key", out, re.I):
        return "api-key"
    return None


def status(engine):
    """Whether a plan's tool is installed and signed in on the Simulation Computer.

    Runs ``<tool> --version`` and ``claude auth status`` or ``codex login status`` with a 10 s timeout. A signed-in
    result is kept for 60 s per (engine, command path); any other result is checked again on the next call, so a
    sign-in on the host shows at once.

    Args:
        engine (str): ``"claude-code"`` or ``"codex"``.

    Returns:
        dict: ``{"installed": bool, "version": str | None, "sign_in": "claude" | "chatgpt" | "api-key" |
        "signed-out" | None}``. ``sign_in`` is None when the tool's answer was not understood.

    Raises:
        PlanError: ``engine`` is not a plan.
    """
    command = find(engine)
    if command is None:
        return {"installed": False, "version": None, "sign_in": None}
    key = (engine, command)
    with _lock:
        seen = _status.get(key)
    if seen and time.monotonic() - seen[0] < CACHE_S:
        return dict(seen[1])
    check = ["login", "status"] if engine == "codex" else ["auth", "status"]
    with ThreadPoolExecutor(2) as pool:
        version, signed = pool.map(lambda args: _run(command, args), (["--version"], check))
    installed = version[0] == 0
    found = {
        "installed": installed,
        "version": _first_line(f"{version[1]}\n{version[2]}") if installed else None,
        "sign_in": _codex_sign_in(f"{signed[1]}\n{signed[2]}") if engine == "codex" else _claude_sign_in(signed[1]),
    }
    with _lock:
        if installed and found["sign_in"] in SIGNED_IN:
            _status[key] = (time.monotonic(), found)
        else:
            _status.pop(key, None)
    return dict(found)


def clear_cache():
    """Forget cached status results and Codex's model list.

    Returns:
        None.
    """
    global _codex_models
    with _lock:
        _status.clear()
        _codex_models = None


def allowed(root, engine, user):
    """Whether an account may use a plan; the same rule as ``store.plan_allowed``.

    Args:
        root: Research data root, which holds the site administrators' grants.
        engine (str): ``"claude-code"`` or ``"codex"``.
        user (str): Account name.

    Returns:
        bool: True when ``user`` is listed exactly in ``worker.plans[engine].accounts`` or a site administrator
        opened the plan to it. Both lists empty allows nobody.
    """
    return engine in ENGINES and store.plan_allowed(root, engine, user)


def _codex_list(command):
    """Codex's live model list, kept for 60 s per command path.

    Raises:
        PlanError: Codex could not start or refused ``model/list``.
    """
    global _codex_models
    with _lock:
        kept = _codex_models
    if kept and kept[1] == command and time.monotonic() - kept[0] < CACHE_S:
        return copy.deepcopy(kept[2])
    listed = codex.server().models(command, tool_env())
    with _lock:
        _codex_models = (time.monotonic(), command, listed)
    return copy.deepcopy(listed)


def _entry(model, opts, default):
    """One model of :func:`models` from ``registry.options``."""
    return {"id": model, "name": opts["name"], "window": opts["window"], "efforts": opts["efforts"],
            "effort_default": opts["effort_default"], "status": opts["status"], "note": opts["note"],
            "default": default}


def models(engine):
    """A plan's models with their official options.

    Args:
        engine (str): ``"claude-code"`` or ``"codex"``.

    Returns:
        list[dict]: ``{"id", "name", "window", "efforts", "effort_default", "status", "note", "default"}``. Claude
        Code's come from the registry, with ``claude-opus-5-5`` as the default. Codex's come from its live
        ``model/list`` (hidden models left out), with each window from the registry's ``codex_windows`` (None when
        it names none).

    Raises:
        PlanError: ``engine`` is not a plan, its tool is not installed, or Codex failed.
    """
    command = find(engine)
    if command is None:
        raise PlanError(f"{APPS[engine]} isn't installed on the Simulation Computer.")
    spec = store.profile()["providers"][engine]
    if engine == "claude-code":
        return [_entry(m["id"], registry.options(spec, m["id"]), m["id"] == CLAUDE_CODE_DEFAULT)
                for m in spec.get("known", [])]
    return [_entry(m["id"], registry.options(spec, m["id"], {"name": m["name"], "efforts": m["efforts"],
                                                             "effort_default": m["effort_default"]}), m["default"])
            for m in _codex_list(command)]


def effort_for(engine, model, effort):
    """The level a turn passes to the plan tool.

    Args:
        engine (str): ``"claude-code"`` or ``"codex"``.
        model (str): Model id.
        effort (str | None): The level the member chose.

    Returns:
        str | None: ``effort`` when the model lists it: Claude Code's from the registry (a model the registry does
        not describe gets none), Codex's from the live list (a model the list does not show, or a list that cannot
        be read, keeps the level and Codex decides). Otherwise None, so the tool's own default applies. A level is
        never turned into another.

    Raises:
        PlanError: ``engine`` is not a plan.
    """
    _engine(engine)
    if not isinstance(effort, str) or effort not in registry.EFFORTS:
        return None
    spec = store.profile()["providers"][engine]
    if engine == "claude-code":
        if registry.known(spec, model) is None:
            return None
        return effort if effort in registry.options(spec, model)["efforts"] else None
    if effort not in codex.EFFORTS:
        return None
    command = find(engine)
    try:
        listed = _codex_list(command) if command else []
    except PlanError:
        listed = []
    entry = next((m for m in listed if m["id"] == model), None)
    return effort if entry is None or effort in entry["efforts"] else None


def decide(engine, body, effort, cancelled, workdir):
    """One decision for an OpenAI Chat Completions request.

    Args:
        engine (str): ``"claude-code"`` or ``"codex"``.
        body (dict): ``{"model": str, "messages": list[dict], "tools"?: list[dict]}``.
        effort (str | None): The member's level; :func:`effort_for` decides what is passed.
        cancelled (threading.Event): Set to stop the tool or interrupt the turn.
        workdir (pathlib.Path): Private, empty working directory (mode 0700) the caller created.

    Returns:
        tuple[protocol.Decision, dict | None]: The decision and usage ``{"input": int, "output": int}``, or None
        when the tool reported none.

    Raises:
        PlanError: The model id is not valid, the tool is not installed, or the run failed, timed out after
        ``worker.turn_timeout_s`` or was stopped (``"The run was stopped."``).
    """
    _engine(engine)
    body = body if isinstance(body, dict) else {}
    raw = body.get("messages")
    messages = [m for m in raw if isinstance(m, dict)] if isinstance(raw, list) else []
    tools = protocol.tool_specs(body.get("tools"))
    model = body.get("model") if isinstance(body.get("model"), str) else ""
    if not MODEL_ID.fullmatch(model):
        raise PlanError(f"Choose one of {APPS[engine]}'s models.")
    command = find(engine)
    if command is None:
        raise PlanError(f"{APPS[engine]} isn't installed on the Simulation Computer.")
    level = effort_for(engine, model, effort)
    system, turns = protocol.system_text(messages), protocol.conversation(messages)
    timeout = store.profile()["worker"]["turn_timeout_s"]
    if engine == "claude-code":
        return claude_code.turn(command, tool_env(), workdir, model=model, effort=level, system=system, tools=tools,
                                messages=turns, cancelled=cancelled, timeout=timeout)
    return codex.server().decide(command, tool_env(), workdir, model=model, effort=level, system=system, tools=tools,
                                 turns=turns, cancelled=cancelled, timeout=timeout)


def close():
    """Stop the Codex app-server if it is running. Registered with ``atexit``.

    Returns:
        None.
    """
    codex.close()


atexit.register(close)
