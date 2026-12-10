"""How an OpenAI-style chat request becomes one decision by Claude Code or Codex, and back.

The plan tool reads the conversation and RA's tool catalog as text and answers with one structured decision under
a JSON schema: a reply to the researcher, or the RA tools to call next. The tool's own tools never run; DOZO runs
RA's tools with their approvals. Ported from SovBase ``desktop/src/main/plans/protocol.ts``.

Messages are OpenAI Chat Completions messages: ``{"role", "content", "tool_calls"?, "tool_call_id"?, "name"?}``.
A tool spec is ``{"name": str, "description": str, "parameters": dict}``. A decision call is
``{"name": str, "arguments": str}`` where ``arguments`` is a JSON object encoded as a string.
"""
from dataclasses import dataclass, field
import hashlib
import json
import re
import secrets
import time

_TOOL_NAME = re.compile(r"[A-Za-z0-9_.-]{1,64}")
_FENCE = re.compile(r"^```(?:json)?\s*|\s*```$")
IMAGE = "[An image was attached here; it is not passed on.]"

PREAMBLE = """You are the reasoning engine behind DOZO's research assistant (RA). DOZO runs the tools; you only decide.
Each turn, answer with one JSON object that matches the given schema:
- "reply": what to say to the researcher now. Leave it empty when you call tools first.
- "tool_calls": the tools to call now, each with its name and its arguments as a JSON object encoded in a string. \
Use [] to answer.
Never claim to have read, searched or changed anything except through these tools. Quote the evidence the tools \
return; do not invent it."""

REMINDER = "Decide the next step now. Answer only with the JSON object."


@dataclass
class Decision:
    """One step of the conversation as the plan tool decided it.

    Attributes:
        reply (str): Text for the researcher. Empty when the step only calls tools.
        calls (list[dict]): ``{"name": str, "arguments": str}`` in call order. ``arguments`` is a JSON object
            encoded as a string; only names from the request's tools appear.
    """

    reply: str
    calls: list = field(default_factory=list)


def dumps(value):
    """Encode JSON the way JavaScript's ``JSON.stringify`` does: compact, non-ASCII kept.

    Args:
        value: Any JSON-serializable value.

    Returns:
        str: Compact JSON text.
    """
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False)


def _reject_constant(name):
    """Refuse ``NaN`` and ``Infinity``, which JSON does not allow."""
    raise ValueError(f"{name} is not JSON.")


def loads(text):
    """Decode strict JSON text.

    Args:
        text (str): JSON text.

    Returns:
        The decoded value.

    Raises:
        ValueError: The text is not JSON, or uses ``NaN`` or ``Infinity``.
    """
    return json.loads(text, parse_constant=_reject_constant)


def text_of(content):
    """The text of a message's content.

    Args:
        content: A string, or a list of parts such as ``{"type": "text", "text": ...}``.

    Returns:
        str: The string itself, or the text parts joined with newlines. Images are named, not passed on. Any other
        value gives ``""``.
    """
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return ""
    parts = []
    for part in content:
        if not isinstance(part, dict):
            continue
        if isinstance(part.get("text"), str):
            parts.append(part["text"])
        elif part.get("type") in ("image_url", "image"):
            parts.append(IMAGE)
    return "\n".join(text for text in parts if text)


def tool_specs(tools):
    """The usable function tools of a request.

    Args:
        tools: The request's ``tools`` list of ``{"type": "function", "function": {...}}``, or None.

    Returns:
        list[dict]: ``{"name", "description", "parameters"}`` for each tool whose name matches
        ``[A-Za-z0-9_.-]{1,64}``. A missing description is ``""`` and missing parameters are ``{"type": "object"}``.
    """
    specs = []
    for tool in tools if isinstance(tools, list) else []:
        fn = tool.get("function") if isinstance(tool, dict) else None
        if not isinstance(fn, dict) or not isinstance(fn.get("name"), str) or not _TOOL_NAME.fullmatch(fn["name"]):
            continue
        description = fn.get("description")
        parameters = fn.get("parameters")
        specs.append({"name": fn["name"], "description": description if isinstance(description, str) else "",
                      "parameters": {"type": "object"} if parameters is None else parameters})
    return specs


def instructions(system, tools):
    """The standing instructions of a conversation: the preamble, RA's tool catalog and RA's system prompt.

    Args:
        system (str): RA's system and developer text. Blank text uses a short default.
        tools (list[dict]): Return value of :func:`tool_specs`.

    Returns:
        str: The system prompt the plan tool runs with.
    """
    if tools:
        catalog = "\n\n# RA tools\n" + dumps([{"name": t["name"], "description": t["description"],
                                               "parameters": t["parameters"]} for t in tools])
    else:
        catalog = "\n\n# RA tools\nNone in this conversation. Always answer with tool_calls set to []."
    return f"{PREAMBLE}{catalog}\n\n# RA's instructions\n{system.strip() or 'Help the researcher with their DOZO workspace.'}"


def _calls_of(message):
    """The tool calls of an assistant message as ``{"id", "name", "arguments"}`` strings."""
    calls = []
    raw = message.get("tool_calls") if isinstance(message, dict) else None
    for call in raw if isinstance(raw, list) else []:
        call = call if isinstance(call, dict) else {}
        fn = call.get("function") if isinstance(call.get("function"), dict) else {}
        arguments = fn.get("arguments")
        calls.append({
            "id": call["id"] if isinstance(call.get("id"), str) else "",
            "name": fn["name"] if isinstance(fn.get("name"), str) else "",
            "arguments": arguments if isinstance(arguments, str) else dumps({} if arguments is None else arguments),
        })
    return calls


def system_text(messages):
    """The system and developer messages, which become the conversation's instructions.

    Args:
        messages (list[dict]): Chat messages.

    Returns:
        str: Their text, joined with blank lines.
    """
    return "\n\n".join(text_of(m.get("content")) for m in messages if m.get("role") in ("system", "developer"))


def conversation(messages):
    """The turns of a conversation: every message except system and developer messages.

    Args:
        messages (list[dict]): Chat messages.

    Returns:
        list[dict]: The same message objects, in order.
    """
    return [m for m in messages if m.get("role") not in ("system", "developer")]


def transcript(messages, earlier=()):
    """The turns, written out for the model to read.

    Args:
        messages (list[dict]): The turns to write.
        earlier (Iterable[dict]): Turns the tool already holds. They are not written; their calls only name the
            tools that later results answer.

    Returns:
        str: Markdown sections ``## Researcher``, ``## You`` and ``## Result of <tool> (call <id>)``.
    """
    names = {}
    for message in earlier:
        for call in _calls_of(message):
            names[call["id"]] = call["name"]
    parts = []
    for message in messages:
        text = text_of(message.get("content")).strip()
        role = message.get("role")
        if role == "user":
            parts.append(f"## Researcher\n{text}")
        elif role == "assistant":
            calls = _calls_of(message)
            for call in calls:
                names[call["id"]] = call["name"]
            lines = [f"- {c['name']} {c['arguments']} (call {c['id']})" for c in calls]
            parts.append("## You" + (f"\n{text}" if text else "") + ("\nYou called:\n" + "\n".join(lines) if lines else ""))
        elif role == "tool":
            ident = message.get("tool_call_id")
            ident = ident if isinstance(ident, str) else ""
            name = names[ident] if ident in names else message.get("name")
            parts.append(f"## Result of {'a tool' if name is None else name} (call {ident})\n{text}")
    return "\n\n".join(parts)


def decision_schema(tools):
    """The JSON schema of a decision, restricted to this conversation's tools.

    Args:
        tools (list[dict]): Return value of :func:`tool_specs`.

    Returns:
        dict: An object schema with required ``reply`` (string) and ``tool_calls`` (array of ``{name, arguments}``,
        ``maxItems`` 0 when there are no tools).
    """
    call = {
        "type": "object",
        "properties": {"name": {"type": "string", "enum": [t["name"] for t in tools]}, "arguments": {"type": "string"}},
        "required": ["name", "arguments"],
        "additionalProperties": False,
    }
    calls = {"type": "array", "items": call} if tools else {"type": "array", "items": call, "maxItems": 0}
    return {
        "type": "object",
        "properties": {"reply": {"type": "string"}, "tool_calls": calls},
        "required": ["reply", "tool_calls"],
        "additionalProperties": False,
    }


def parse_decision(answer, tools):
    """Read the plan tool's answer.

    Args:
        answer: The structured output (a dict), or answer text that should hold the JSON object, optionally in a
            code fence. Text that is not JSON is taken as a plain reply.
        tools (list[dict]): Return value of :func:`tool_specs`.

    Returns:
        Decision: Calls to tools the request did not offer are dropped. Arguments that are not a JSON object
        become ``"{}"`` so the tool reports what is missing.
    """
    value = answer
    if isinstance(answer, str):
        text = answer.strip()
        try:
            value = loads(_FENCE.sub("", text))
        except ValueError:
            return Decision(text, [])
    record = value if isinstance(value, dict) else {}
    known = {t["name"] for t in tools}
    calls = []
    raw_calls = record.get("tool_calls")
    for raw in raw_calls if isinstance(raw_calls, list) else []:
        if not isinstance(raw, dict) or not isinstance(raw.get("name"), str) or raw["name"] not in known:
            continue
        arguments = "{}"
        try:
            parsed = loads(raw["arguments"]) if isinstance(raw.get("arguments"), str) else raw.get("arguments")
            if isinstance(parsed, dict):
                arguments = dumps(parsed)
        except ValueError:
            pass
        calls.append({"name": raw["name"], "arguments": arguments})
    reply = record.get("reply")
    return Decision(reply if isinstance(reply, str) else "", calls)


def completion_stream(decision, model, usage):
    """The decision as an OpenAI Chat Completions stream.

    Args:
        decision (Decision): The decision to send.
        model (str): Model id echoed in every chunk.
        usage (dict | None): ``{"input": int, "output": int}``, or None to send no usage chunk.

    Returns:
        str: Server-sent events: a role chunk, the reply, one chunk per tool call, a finish chunk
        (``"tool_calls"`` or ``"stop"``), the usage chunk when given, then ``data: [DONE]``.
    """
    ident = "chatcmpl-" + secrets.token_hex(9)
    created = int(time.time())

    def chunk(choices, **extra):
        return "data: " + dumps({"id": ident, "object": "chat.completion.chunk", "created": created, "model": model,
                                 "choices": choices, **extra}) + "\n\n"

    out = [chunk([{"index": 0, "delta": {"role": "assistant", "content": ""}, "finish_reason": None}])]
    if decision.reply:
        out.append(chunk([{"index": 0, "delta": {"content": decision.reply}, "finish_reason": None}]))
    for index, call in enumerate(decision.calls):
        delta = {"tool_calls": [{"index": index, "id": "call_" + secrets.token_hex(9), "type": "function",
                                 "function": {"name": call["name"], "arguments": call["arguments"]}}]}
        out.append(chunk([{"index": 0, "delta": delta, "finish_reason": None}]))
    out.append(chunk([{"index": 0, "delta": {}, "finish_reason": "tool_calls" if decision.calls else "stop"}]))
    if usage:
        out.append(chunk([], usage={"prompt_tokens": usage["input"], "completion_tokens": usage["output"],
                                    "total_tokens": usage["input"] + usage["output"]}))
    out.append("data: [DONE]\n\n")
    return "".join(out)


def error_event(message):
    """A stream that ends the turn with an error RA shows the researcher.

    Args:
        message (str): Text safe to show a workspace member.

    Returns:
        str: ``data: {"error": {"message": ..., "type": "plan_error"}}`` followed by ``data: [DONE]``.
    """
    return "data: " + dumps({"error": {"message": message, "type": "plan_error"}}) + "\n\ndata: [DONE]\n\n"


def _number(text):
    """Decode a JSON float the way JavaScript holds it: an integral value is the same number as the integer."""
    value = float(text)
    return int(value) if value.is_integer() and abs(value) < 2 ** 53 else value


def _normal_args(arguments):
    """Arguments in one canonical spelling, so whitespace and ``1.0`` versus ``1`` do not change a prefix key."""
    try:
        return dumps(json.loads(arguments, parse_float=_number, parse_constant=_reject_constant))
    except ValueError:
        return arguments


def prefix_keys(seed, messages):
    """Fingerprints of a conversation's prefixes.

    A follow-up request can then continue the thread that already holds its earlier turns instead of starting
    over. Tool-call ids are left out of assistant messages: the client echoes them, but they say nothing about the
    content.

    Args:
        seed (str): What the thread depends on besides the turns (engine, model, instructions, tools).
        messages (list[dict]): The turns.

    Returns:
        list[str]: One SHA-256 hex digest per message; entry ``k`` covers ``messages[:k + 1]``.
    """
    keys = []
    digest = hashlib.sha256(seed.encode()).hexdigest()
    for message in messages:
        role = message.get("role")
        call_id = message.get("tool_call_id")
        canonical = dumps([role, text_of(message.get("content")).strip(),
                           [[c["name"], _normal_args(c["arguments"])] for c in _calls_of(message)],
                           ("" if call_id is None else call_id) if role == "tool" else ""])
        digest = hashlib.sha256((digest + canonical).encode()).hexdigest()
        keys.append(digest)
    return keys


def echoed(decision):
    """The assistant message the worker will send back for a decision, for the next prefix key.

    Args:
        decision (Decision): The decision that was streamed.

    Returns:
        dict: An assistant chat message with ``content`` and ``tool_calls``.
    """
    return {"role": "assistant", "content": decision.reply,
            "tool_calls": [{"type": "function", "function": {"name": c["name"], "arguments": c["arguments"]}}
                           for c in decision.calls]}
