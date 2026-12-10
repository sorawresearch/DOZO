"""Claude Code in print mode, on the operator's Claude plan.

One ``claude -p`` runs per decision with a JSON schema, Claude Code's own tools and MCP servers off, no settings
files loaded and nothing kept in its session history. Each call carries the whole conversation on stdin. Ported from
SovBase ``desktop/src/main/plans/claude.ts``.
"""
import os
import re
import signal
import subprocess
import threading
import time

from . import protocol

# Claude Code's answer is one JSON document; anything longer is refused.
LIMIT = 8 * 1024 * 1024
POLL_S = 0.2
_SIGNED_OUT = re.compile(r"authenticate|log ?in|oauth", re.IGNORECASE)


def _error(message):
    """Build the package's PlanError without importing it at module load (the package imports this module)."""
    from . import PlanError
    return PlanError(message)


def args(model, effort, system, tools):
    """The print-mode arguments.

    Args:
        model (str): Claude Code model id, or ``""`` for Claude Code's own default.
        effort (str | None): A level the model lists (``ultracode`` included), or None for Claude Code's default.
        system (str): RA's system text.
        tools (list[dict]): Return value of ``protocol.tool_specs``.

    Returns:
        list[str]: ``-p --output-format json --json-schema <schema> --tools "" --strict-mcp-config
        --setting-sources "" --no-session-persistence --system-prompt <instructions>``, then ``--model <id>`` and
        ``--effort <level>`` when given.
    """
    out = ["-p", "--output-format", "json", "--json-schema", protocol.dumps(protocol.decision_schema(tools)),
           "--tools", "", "--strict-mcp-config", "--setting-sources", "", "--no-session-persistence",
           "--system-prompt", protocol.instructions(system, tools)]
    if model:
        out += ["--model", model]
    if effort:
        out += ["--effort", effort]
    return out


def env_for(env, effort):
    """The environment Claude Code runs in.

    An inherited ``CLAUDE_CODE_EFFORT_LEVEL`` would silently override the ``--effort`` RA passes, so it goes when an
    effort is passed. ``plans.tool_env`` never passes it in the first place.

    Args:
        env (dict[str, str]): The tool environment.
        effort (str | None): The level passed with ``--effort``.

    Returns:
        dict[str, str]: ``env`` itself, or a copy without ``CLAUDE_CODE_EFFORT_LEVEL``.
    """
    if not effort or "CLAUDE_CODE_EFFORT_LEVEL" not in env:
        return env
    return {key: value for key, value in env.items() if key != "CLAUDE_CODE_EFFORT_LEVEL"}


def _count(usage, key):
    """One token count from Claude Code's usage object; anything but a number is 0."""
    value = usage.get(key)
    return int(value) if isinstance(value, (int, float)) and not isinstance(value, bool) else 0


def result(stdout, tools):
    """The decision in Claude Code's JSON result.

    Args:
        stdout (str): Claude Code's output. Text before the first ``{`` is ignored.
        tools (list[dict]): Return value of ``protocol.tool_specs``.

    Returns:
        tuple[protocol.Decision, dict]: The decision from ``structured_output`` (else ``result``), and usage
        ``{"input": int, "output": int}``. Cache reads and cache writes count as input.

    Raises:
        PlanError: The output is not a JSON result (the message is the output's last line), or Claude Code
        reported an error. A sign-in problem says how to sign in again.
    """
    start = stdout.find("{")
    try:
        data = protocol.loads(stdout[start:]) if start >= 0 else None
    except ValueError:
        data = None
    if not isinstance(data, dict):
        lines = stdout.strip().split("\n")
        raise _error(lines[-1][:300] or "Claude Code didn't answer.")
    if data.get("is_error") is True:
        reason = data["result"][:500] if isinstance(data.get("result"), str) else "Claude Code reported an error."
        if _SIGNED_OUT.search(reason):
            raise _error(f"Claude Code isn't signed in: {reason} "
                         "Sign in again on the Simulation Computer with `claude auth login`.")
        raise _error(reason)
    usage = data.get("usage") if isinstance(data.get("usage"), dict) else {}
    answer = data.get("structured_output")
    if answer is None:
        answer = data.get("result")
    return protocol.parse_decision("" if answer is None else answer, tools), {
        "input": _count(usage, "input_tokens") + _count(usage, "cache_read_input_tokens")
        + _count(usage, "cache_creation_input_tokens"),
        "output": _count(usage, "output_tokens"),
    }


def _stop(child):
    """End Claude Code and anything it started: SIGTERM to its process group, SIGKILL after one second."""
    def send(sig):
        try:
            if os.name == "posix":
                os.killpg(child.pid, sig)
            else:
                child.kill()
        except OSError:
            pass
    send(signal.SIGTERM)
    try:
        child.wait(timeout=1)
    except subprocess.TimeoutExpired:
        send(getattr(signal, "SIGKILL", signal.SIGTERM))
        try:
            child.wait(timeout=1)
        except subprocess.TimeoutExpired:
            pass


def turn(command, env, workdir, *, model, effort, system, tools, messages, cancelled, timeout):
    """Run one decision with ``claude -p``.

    Args:
        command (str): Absolute path of the ``claude`` command.
        env (dict[str, str]): Environment from ``plans.tool_env``.
        workdir (str | os.PathLike): Private, empty working directory.
        model (str): Model id.
        effort (str | None): Level for ``--effort``, already checked against the model.
        system (str): RA's system text.
        tools (list[dict]): Return value of ``protocol.tool_specs``.
        messages (list[dict]): The whole conversation without system messages.
        cancelled (threading.Event): Set to stop Claude Code. Checked every 0.2 s.
        timeout (float): Seconds before Claude Code is stopped.

    Returns:
        tuple[protocol.Decision, dict]: The decision and usage ``{"input": int, "output": int}``.

    Raises:
        PlanError: Claude Code could not start, was stopped, took longer than ``timeout``, wrote more than 8 MiB, or
        answered with an error.
    """
    if cancelled.is_set():
        raise _error("The run was stopped.")
    try:
        child = subprocess.Popen([command, *args(model, effort, system, tools)], cwd=str(workdir),
                                 env=env_for(env, effort), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                 stderr=subprocess.PIPE, start_new_session=os.name == "posix")
    except OSError as error:
        raise _error(f"Claude Code couldn't start: {error.strerror or 'the command failed'}.") from None
    out, err = bytearray(), bytearray()
    over = threading.Event()

    def read_out():
        while chunk := os.read(child.stdout.fileno(), 65536):
            out.extend(chunk)
            if len(out) > LIMIT:
                over.set()
                return

    def read_err():
        while chunk := os.read(child.stderr.fileno(), 65536):
            err.extend(chunk)
            del err[:-2000]

    def write_in():
        try:
            child.stdin.write(f"{protocol.transcript(messages)}\n\n{protocol.REMINDER}".encode())
            child.stdin.close()
        except OSError:
            pass  # Claude Code exited before reading; its output says why.

    readers = [threading.Thread(target=fn, daemon=True) for fn in (read_out, read_err, write_in)]
    for reader in readers:
        reader.start()
    deadline = time.monotonic() + timeout
    finished = False
    try:
        while child.poll() is None or readers[0].is_alive():
            if cancelled.is_set():
                raise _error("The run was stopped.")
            if over.is_set():
                raise _error("Claude Code's answer was too long.")
            if time.monotonic() > deadline:
                raise _error("Claude Code took too long to answer.")
            if child.poll() is not None:
                readers[0].join(POLL_S)
            else:
                try:
                    child.wait(POLL_S)
                except subprocess.TimeoutExpired:
                    pass
        finished = True
    finally:
        if not finished:
            _stop(child)
        for reader in readers:
            reader.join(1)
        for pipe in (child.stdin, child.stdout, child.stderr):
            try:
                pipe.close()
            except OSError:
                pass
    if over.is_set():
        raise _error("Claude Code's answer was too long.")
    text = bytes(out).decode("utf-8", "replace") or bytes(err).decode("utf-8", "replace")
    return result(text, tools)
