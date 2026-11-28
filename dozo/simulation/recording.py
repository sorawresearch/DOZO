"""Identify the exact published evidence left by a finished web simulation."""
import hashlib
import json

from dozo.data.integrity import IntegrityError
from dozo.data.native import open_native, regular
from dozo.core.research_config import research_config
from dozo.simulation.protocols import digest


ARTIFACTS = {
    "result": ("result.json", "application/json"),
    "decision": ("decision.json", "application/json"),
    "trajectory": ("trajectory.jsonl", "application/x-ndjson"),
    "hold": ("hold.jsonl", "application/x-ndjson"),
    "policy-trace": ("turns.jsonl", "application/x-ndjson"),
    "policy-manifest": ("policy_manifest.json", "application/json"),
}


CONDITIONS = ("id", "preset", "task", "method_id", "requested_model", "launch_digest",
              "catalog_revision", "started_at", "finished_at", "state", "outcome", "error")


def replay_name(preset):
    return "sim/cam_high.mp4" if preset in {"agentic", "policy", "preview"} else "replay.mp4"


def outcome(result):
    return result.get("termination_reason") or result.get("status") or result.get("episode_status") or "See result.json"


def seal(report, folder):
    """Run after all writers exit, including failed runs with partial evidence."""
    if folder.is_symlink():
        raise IntegrityError("Invalid simulation recording directory.")
    outputs = {}
    candidates = {key: filename for key, (filename, _) in ARTIFACTS.items()}
    candidates["replay"] = replay_name(report["preset"])
    chunk_size = research_config().api.stream_chunk_bytes
    for name, filename in candidates.items():
        path = folder / filename
        if path.parent != folder and path.parent.is_symlink():
            raise IntegrityError("Invalid recording subdirectory.")
        if not regular(path):
            if path.is_symlink():
                raise IntegrityError(f"Invalid recording file: {filename}")
            continue
        size = 0
        sha = hashlib.sha256()
        with open_native(path) as handle:
            for chunk in iter(lambda: handle.read(chunk_size), b""):
                sha.update(chunk)
                size += len(chunk)
        outputs[name] = {"path": filename, "sha256": sha.hexdigest(), "bytes": size}
    if report["state"] == "finished":
        if "result" not in outputs:
            raise IntegrityError("The finished simulation has no result file.")
        result = verified_result(folder, {"artifacts": outputs})
        if report.get("outcome") != outcome(result):
            raise IntegrityError("The recorded outcome differs from the finalized simulation result.")
    receipt = {key: report.get(key) for key in CONDITIONS}
    receipt.update(schema="dozo.simulation.recording.v1", artifacts=outputs)
    report.update(recording=receipt, recording_sha256=digest(receipt))


def load_receipt(report, run_id):
    """Older reports have no receipt. Never manufacture their hashes on read."""
    if "recording_sha256" not in report and "recording" not in report:
        return None
    receipt = report.get("recording")
    try:
        expected = digest(receipt)
    except (ValueError, TypeError) as exc:
        raise IntegrityError("The simulation recording manifest is invalid.") from exc
    if (not isinstance(receipt, dict) or receipt.get("id") != run_id or
            receipt.get("schema") != "dozo.simulation.recording.v1" or
            any(receipt.get(key) != report.get(key) for key in CONDITIONS) or
            expected != report.get("recording_sha256")):
        raise IntegrityError("The simulation recording manifest failed verification.")
    return receipt


def verified_result(folder, receipt):
    item = receipt["artifacts"].get("result")
    if item is None:
        return {}
    try:
        with open_native(folder / "result.json") as handle:
            raw = handle.read()
        if len(raw) != item["bytes"] or hashlib.sha256(raw).hexdigest() != item["sha256"]:
            raise ValueError
        result = json.loads(raw)
        if not isinstance(result, dict):
            raise ValueError
        return result
    except (OSError, ValueError) as exc:
        raise IntegrityError("The simulation result failed verification.") from exc
