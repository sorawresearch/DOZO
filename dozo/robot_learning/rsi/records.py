"""Identifiers, replay streams, canonical digests and write-once records for RSI."""

import hashlib
import json
import os
import random
import re
import uuid
from pathlib import Path
from tempfile import NamedTemporaryFile

from dozo.data.integrity import IntegrityError
from dozo.data.native import open_native

REPLAY = "dozo.rsi.replay.v1"
CASE = "dozo.rsi.case.v1"
LINE_ID = re.compile(r"rsi-line-[0-9a-f]{32}")
REVISION_ID = re.compile(r"rsi-rev-[0-9a-f]{32}")

_CASE_KEYS = ("key", "artifact", "decisions", "submitted", "deployment", "evidence")


def new_line_id():
    return "rsi-line-" + uuid.uuid4().hex


def new_revision_id():
    return "rsi-rev-" + uuid.uuid4().hex


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("utf-8")


def digest(value):
    return hashlib.sha256(canonical(value)).hexdigest()


def stream(seed, purpose, stream_key, generation, *parts):
    """Deterministic random stream keyed by the replay identity."""
    text = ":".join(str(p) for p in (seed, purpose, stream_key, generation, *parts))
    return random.Random(int.from_bytes(hashlib.sha256(text.encode()).digest()[:8], "big"))


def unit(seed, purpose, stream_key, generation, *parts):
    return stream(seed, purpose, stream_key, generation, *parts).random()


def check_case(case, *, needs=frozenset()):
    """Validate a case against dozo.rsi.case.v1; `needs` names optional fields a credit rule requires."""
    if not isinstance(case, dict):
        raise ValueError("case must be an object")
    for name in _CASE_KEYS:
        if name not in case:
            raise ValueError(f"case is missing {name!r}")
    decisions = case["decisions"]
    if not isinstance(decisions, list) or not decisions:
        raise ValueError("case needs at least one decision")
    for index, decision in enumerate(decisions):
        where = f"decision {index}"
        if not isinstance(decision, dict):
            raise ValueError(f"{where} must be an object")
        if not isinstance(decision.get("action"), dict):
            raise ValueError(f"{where} needs an action object")
        consulted = decision.get("consulted")
        if not isinstance(consulted, list) or not all(isinstance(r, str) for r in consulted):
            raise ValueError(f"{where} needs consulted as a list of rule names")
        readouts = decision.get("readouts")
        if not isinstance(readouts, list):
            raise ValueError(f"{where} needs a readouts list")
        if "pivotal" in needs:
            pivotal = decision.get("pivotal")
            if not isinstance(pivotal, list) or not all(isinstance(r, str) for r in pivotal):
                raise ValueError(f"{where} needs pivotal as a list of rule names")
        if "forecasts" in needs:
            for readout in readouts:
                if (not isinstance(readout, dict) or "value" not in readout
                        or any(not isinstance(readout.get(side), dict)
                               or not isinstance(readout[side].get("interval"), list) for side in ("chosen", "rival"))):
                    raise ValueError(f"{where} readouts need a value and chosen and rival forecasts with interval lists")
    return case


def write_once(path, value):
    """Publish canonical JSON, or ``bytes`` as given, read-only; refuse to replace an existing file."""
    path = Path(path)
    content = value if isinstance(value, bytes) else canonical(value)
    path.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(dir=path.parent) as staging:
        staging.write(content)
        staging.flush()
        os.fchmod(staging.fileno(), 0o444)
        os.fsync(staging.fileno())
        os.link(staging.name, path)
    fd = os.open(path.parent, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
    try:
        os.fsync(fd)
    finally:
        os.close(fd)
    return hashlib.sha256(content).hexdigest()


def scored_digest(decision, pending):
    """The artifact scored by the gate and expected by the loop after approval."""
    if decision.get("outcome") == "promote":
        scored = (decision.get("proposal") or {}).get("candidate_sha256")
    elif decision.get("outcome") == "rollback":
        scored = (decision.get("rollback") or {}).get("parent_sha256")
    else:
        raise IntegrityError("Only a promotion or rollback can be approved.")
    if not scored or not isinstance(pending, dict) or scored != pending.get("applied_sha256"):
        raise IntegrityError("The decision and carried state disagree on the artifact to approve.")
    return scored


def read_verified(path, sha256):
    path = Path(path)
    with open_native(path) as stream:
        content = stream.read()
    actual = hashlib.sha256(content).hexdigest()
    if actual != sha256:
        raise IntegrityError(f"{path.name} digest {actual} does not match {sha256}")
    return json.loads(content)
