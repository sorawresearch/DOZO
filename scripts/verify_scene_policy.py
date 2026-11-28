"""Read-only independent verification of an archived DOZO closed-loop OpenVLA test."""

import argparse
import hashlib
from io import BytesIO
import json
from pathlib import Path
import re
import sys
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

# Installed verifiers live in deploy/, with the Python packages in the sibling runtime/.
if __package__ in (None, ""):
    root = Path(__file__).resolve().parents[1]
    sys.path.insert(0, str(root if (root / "dozo").is_dir() else root / "runtime"))

from dozo.scenes.policy_artifacts import verify as verify_artifacts
from dozo.scenes.verification_client import evidence_reader, options


def verify(origin, identity, session_state=None, ca_file=None):
    if not re.fullmatch(r"scene-run-[a-f0-9]{32}", identity):
        raise ValueError("Expected a Scene Studio run ID.")
    prefix = "/api/scenes/runs/" + identity

    read = evidence_reader(origin, session_state, ca_file)

    def fetch(resource):
        if not resource.startswith(prefix) or urlsplit(resource).netloc:
            raise ValueError("Run artifact belongs to another origin or run.")
        return read(resource, timeout=45)

    job = json.loads(fetch(prefix))
    if job.get("state") != "completed" or job["mode"] != "policy":
        raise ValueError("Select a completed scene policy run.")

    def artifact(key):
        raw = fetch(job[key])
        if hashlib.sha256(raw).hexdigest() != job[key + "_sha256"]:
            raise ValueError("Digest mismatch: " + key)
        return raw

    report = json.loads(artifact("report"))
    plan = json.loads(fetch(job["plan"]))
    canonical = json.dumps(
        plan, sort_keys=True, separators=(",", ":"), allow_nan=False
    ).encode()
    if hashlib.sha256(canonical).hexdigest() != job["plan_digest"]:
        raise ValueError("Plan digest mismatch.")
    model = plan["checkpoint"]
    if (
        model != report["checkpoint"]
        or model["id"] != job["checkpoint_id"]
        or model["digest"] != job["checkpoint_digest"]
        or plan["scene"]["id"] != job["scene_id"]
        or report["scene_id"] != job["scene_id"]
    ):
        raise ValueError("Pinned scene or checkpoint mismatch.")
    trace = [json.loads(line) for line in artifact("trace").splitlines()]
    if report["metrics"] != job["metrics"]:
        raise ValueError("Job metrics differ from its native report.")
    with TemporaryDirectory() as directory:
        path = Path(directory) / "replay.mp4"
        path.write_bytes(artifact("replay"))
        checked = verify_artifacts(
            plan, report, trace, BytesIO(artifact("policy_data")), path, strict=False
        )
    return {
        "run_id": identity,
        "scene_id": job["scene_id"],
        "checkpoint_id": model["id"],
        "checkpoint_digest": model["digest"],
        "engine": report["engine"],
        "instruction": model["instruction"],
        **checked,
        "metrics": job["metrics"],
        "verified_digests": {
            k: job[k + "_sha256"] for k in ("report", "trace", "policy_data", "replay")
        },
    }


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("origin", help="Example https://research.example.org:8765")
    p.add_argument("run_id")
    options(p)
    args = p.parse_args()
    print(json.dumps(verify(args.origin, args.run_id, args.session_state, args.ca_file), indent=2))
