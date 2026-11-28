"""Project one Pi agent message into a DOZO transcript row and a spend amount.

Pi's stored message is replayed verbatim on the next turn. The assistant row
is the operator-visible projection: text, thinking, model, and token counts.
"""


def project(message, priced, redact):
    """Split one Pi message into a replay row, an assistant row, and a cost.

    Args:
        message (dict): Pi message. Expected keys when present:
            ``role`` (str, ``"assistant"`` or another role),
            ``content`` (list of blocks),
            ``errorMessage`` (str),
            ``model`` (str), ``provider`` (str), ``stopReason`` (str),
            ``usage`` (dict with numeric ``input``, ``cacheRead``, ``cacheWrite``,
            ``output``, and ``usage["cost"]["total"]`` as a number of USD).
            A text block is ``{"type": "text", "text": str}``.
            A thinking block is ``{"type": "thinking", "thinking": str}``.
        priced (bool): When false, the assistant row records ``usage["usd"]``
            as ``None`` and the returned cost is still the provider number.
            The caller uses the returned cost only when ``priced`` is true.
        redact (Callable[[str], str]): Applied to ``errorMessage`` before the
            message is stored. Use it to strip an API key.

    Returns:
        tuple[dict, dict | None, float]:
            * Replay row ``{"type": "agent", "message": dict}``. This object
              is what ``history`` sends back to the worker.
            * Assistant row, or ``None`` when ``role`` is not ``"assistant"``::

                {"type": "assistant", "text": str, "thinking": str,
                 "model": str|None, "provider": str|None, "stop": str|None,
                 "error": str|None,
                 "usage": {"input": int, "output": int, "usd": float|None}}

              ``usage["input"]`` is ``input + cacheRead + cacheWrite``.
            * Cost in USD as a float. ``0`` when the message has no cost or
              the role is not assistant.

    Example:
        An assistant message with ``usage.input == 10``, ``cacheRead == 2``,
        ``output == 4``, and ``cost.total == 0.01`` projects to
        ``usage == {"input": 12, "output": 4, "usd": 0.01}`` when ``priced``
        is true, and the third tuple item is ``0.01``.
    """
    if message.get("errorMessage"):
        message = {**message, "errorMessage": redact(message["errorMessage"])}
    replay = {"type": "agent", "message": message}
    if message.get("role") != "assistant":
        return replay, None, 0

    content = message.get("content", [])
    usage = message.get("usage") or {}
    cost = (usage.get("cost") or {}).get("total") or 0
    reply = {
        "type": "assistant",
        "text": "".join(b.get("text", "") for b in content if b.get("type") == "text"),
        "thinking": "".join(b.get("thinking", "") for b in content if b.get("type") == "thinking"),
        "model": message.get("model"), "provider": message.get("provider"),
        "stop": message.get("stopReason"), "error": message.get("errorMessage"),
        "usage": {"input": sum(usage.get(k, 0) for k in ("input", "cacheRead", "cacheWrite")),
                  "output": usage.get("output", 0), "usd": cost if priced else None},
    }
    return replay, reply, cost
