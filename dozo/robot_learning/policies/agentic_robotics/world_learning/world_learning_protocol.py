"""Commit separate random streams for training, development, evaluation and transfer."""

import hashlib
import json
from pathlib import Path


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":"),
                                     allow_nan=False).encode()).hexdigest()


def layouts(profile):
    """Return IDs and independent seeds. The evaluator materializes sealed poses only after model freeze."""
    partitions = {"base": profile["base_examples"], "development": profile["development_layouts"],
                  "control": profile["corrective_examples"], "heldout": profile["heldout_layouts"],
                  "integrated": profile["integrated_layouts"]}
    return {key: [{"id": f"{key}-{i:03}", "seed": int(digest([profile["seed"], key, i])[:8], 16)}
                  for i in range(n)] for key, n in partitions.items()}


def write_once(path, value):
    """Do not overwrite trial identities or alter previously committed evaluation splits."""
    with Path(path).open("x") as stream:
        json.dump(value, stream, indent=2, sort_keys=True, allow_nan=False)
        stream.write("\n")


def prior_procedure(folder):
    """Only verified development procedures and applicability enter the agent context."""
    path = folder / "prior-skill.json"
    if not path.exists():
        return None
    if path.stat().st_size > 24576:
        raise ValueError("Prior skill card exceeds the bounded procedure size.")
    card = json.loads(path.read_text())
    if card.get("schema") != "astra_experience_card_v1" or card.get("status") != "verified":
        raise ValueError("Use a verified upstream-compatible skill card.")
    projection = {"card_id":card.get("id"),"procedure":card.get("finding"),"applicability":card.get("applicability")}
    if any(not isinstance(value,str) or not 1 <= len(value.strip()) <= 3000 for value in projection.values()):
        raise ValueError("Skill card requires a bounded identifier, procedure and applicability.")
    return {"source_sha256":digest(card),**projection}


def commit(profile, source_plan, folder):
    split = layouts(profile)
    record = {"schema": "dozo.world-learning.commitment.v1", "profile": profile, "splits": split,
              "reference_plan_sha256": digest(source_plan),
              "rule": "Fit on base/control/development corrections. Freeze checkpoints before opening either held-out partition. Use the same layout and initial joints for each paired policy."}
    transfer = folder / "transfer-input.json"
    if transfer.is_file():
        record["transfer_input_sha256"] = digest(json.loads(transfer.read_bytes()))
    prior = prior_procedure(folder)
    if prior:
        record["prior_skill"] = {"source_sha256":prior["source_sha256"],"card_id":prior["card_id"]}
    record["sha256"] = digest(record)
    write_once(folder / "commitment.json", record)
    return record
