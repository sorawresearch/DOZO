"""Public, bounded summaries of the upstream policy recorder's recent events."""

import json
from functools import lru_cache
import re

from workbench_native import directory, regular


# Observation records can contain long image descriptions and provider errors can
# contain account details. Read at most one tail per file revision, emitting only
# known labels, validated counters and retry timing.
TAIL_BYTES = 128 * 1024
RATE_LIMIT = re.compile(r"\b(?:https?(?:/[\d.]+)?[\s:=]+429|status(?:\s+code)?[\s:=]+429|429\s+too many requests)\b", re.I)


def bounded_int(value):
    return value if type(value) is int and 0 <= value <= 2**31-1 else None


@lru_cache(maxsize=64)
def _read_tail(path, device, inode, mtime_ns, size):
    # The file identity and timestamp are part of the key, including atomic replacements.
    start = max(0, size - TAIL_BYTES)
    with path.open("rb") as source:
        source.seek(start)
        lines = source.read(size - start).split(b"\n")
    recent = {}
    # Discard a partial start and any unfinished last line from the live writer.
    for line in lines[int(start > 0):-1]:
        try:
            row = json.loads(line)
        except (ValueError, RecursionError):
            continue
        if not isinstance(row, dict):
            continue
        event = row.get("event")
        if event == "execution_result":
            result = row.get("result")
            if not isinstance(result, dict) or not result.get("tool_rejected"):
                continue
            recent["action"] = dict(code="action_rejected", decision_index=bounded_int(row.get("step")),
                                    native_step=bounded_int(result.get("native_step")))
        elif event in ("provider_wait", "provider_recovery"):
            error = row.get("error")
            limited = (row.get("http_status") == 429 or row.get("status_code") == 429
                       or isinstance(error, str) and RATE_LIMIT.search(error))
            delay = bounded_int(row.get("delay_s"))
            scheduled = event == "provider_wait" or row.get("retry_scheduled") is True
            recent["provider"] = dict(code="provider_rate_limited" if limited else "provider_retry",
                                      decision_index=bounded_int(row.get("decision")),
                                      native_step=bounded_int(row.get("native_step")),
                                      attempt=bounded_int(row.get("attempt")),
                                      retry_after_s=delay if scheduled else None,
                                      retry_scheduled=scheduled)
    return list(recent.values())


def policy_diagnostics(folder):
    events = folder / "policy" / "events.jsonl"
    try:
        if not directory(folder / "policy"):
            return []
        info = regular(events)
        return _read_tail(events, info.st_dev, info.st_ino, info.st_mtime_ns, info.st_size) if info else []
    except OSError:
        return []
