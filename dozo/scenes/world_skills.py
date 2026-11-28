"""Recall a reviewed skill through the pinned World transfer library.

The card schema and the ranking library are adapted from Real2Worlds2Real.
The operator workflow that records the skill is World transfer.
"""
import hashlib
import json
from pathlib import Path
import subprocess

from dozo.scenes.astra import environment, settings


def experience(receipt):
    skill = receipt.get("skill") or {}
    procedure = skill.get("description")
    if not isinstance(procedure, str) or not procedure.strip():
        return None
    development = [t for t in receipt["trials"] if t["partition"] == "development" and t["model"] == "improved"]
    successes = sum(t["metrics"]["task_success"] is True for t in development)
    if (skill.get("development_passed") != successes or skill.get("development_total") != len(development)
            or skill.get("checkpoint_sha256") != receipt["models"]["improved"]["sha256"]):
        raise ValueError("Skill validation differs from the frozen development rollouts.")
    identity = hashlib.sha256((receipt["commitment_sha256"]+procedure).encode()).hexdigest()
    return {"schema":"astra_experience_card_v1","id":"roarm-"+identity, "title":"Correct a failed table-top grasp",
            "tags":{"scene":"tabletop","objects":["cuboid"],"phases":["approach","closure","lift","hold"],
                    "methods":["imitation","corrective-demonstrations"],"robot":"RoArm-M3","domain":["sim"]},
            "finding":procedure, "applicability":skill["applicability"],
            "evidence":[f"{successes}/{len(development)} native development rollouts passed",
                        "frozen checkpoint "+skill["checkpoint_sha256"]],
            "source":"Workspace native development replays and the reviewing vision agent",
            "limitations":"Single fixed camera and a stationary target. Physical transfer remains untested.",
            "status":"verified" if skill.get("qualified") and development else "candidate"}


def recall(cards, tags, *, home=None):
    """Rank cards with the borrowed station library, inside its own Python runtime.

    The validator and ranking come from the Real2Worlds2Real station package.
    DOZO supplies the cards and the tags. The library does not see the workspace.
    """
    if not cards:
        return []
    config = settings()
    release = Path(home or config["tool_directory"]) / config["revision"]
    marker = release / "runtime"
    if not marker.is_file():
        raise ValueError("Install the pinned World transfer tools on this research host.")
    code = """import json,sys,tempfile
from astra_station.memory import Library
cards,tags=json.load(sys.stdin)
with tempfile.TemporaryDirectory() as directory:
    lib=Library(directory)
    for card in cards: lib.record(card)
    filters = {key: value for key, value in tags.items() if value}
    # An empty text filter browses the supplied cards. An empty tag query alone has no matches.
    print(json.dumps(lib.retrieve(tags, filters=filters or {"text": ""})))
"""
    result = subprocess.run([str(release / marker.read_text().strip() / "bin/python"), "-c", code],
                            input=json.dumps([cards,tags]), text=True, capture_output=True, check=True,
                            timeout=20, env=environment(release/"source",config))
    return json.loads(result.stdout)
