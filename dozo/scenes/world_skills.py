"""Recall a reviewed skill through the pinned World transfer library.

The card schema and the ranking library are adapted from Real2Worlds2Real.
The operator workflow that records the skill is World transfer.

Callers: ``dozo.scenes.world_studies`` builds a card with ``experience`` when it publishes a
study; the assistant's world skill recall (``web/ra_resources.py``) ranks cards with ``recall``;
``web/world_study_api.py`` serves ``matched_effect`` for
``GET /api/scenes/worlds/studies/<study>/compare/<study>``.
"""
import hashlib
import json
from pathlib import Path
import subprocess

from dozo.scenes.astra import environment, settings


def experience(receipt):
    """Return the experience card a published study receipt records, or None without a skill.

    The skill's development pass count, total and checkpoint digest must match the receipt's
    frozen development rollouts of the improved model; raises ValueError otherwise. The card ID
    derives from the study commitment and the procedure text. The card is "verified" only when
    the skill is marked qualified and at least one development rollout exists, else "candidate".
    """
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
            "limitations":"Qualified on development layouts with one fixed camera and a stationary target. Card effect needs an independent matched study.",
            "status":"verified" if skill.get("qualified") and development else "candidate"}


def recall(cards, tags, *, home=None):
    """Rank cards with the borrowed station library, inside its own Python runtime.

    The validator and ranking come from the Real2Worlds2Real station package.
    DOZO supplies the cards and the tags. The library does not see the workspace.

    ``tags`` holds optional ``scene`` and ``robot`` strings and ``phases`` and ``objects`` lists.
    ``home`` overrides the configured tool directory. The library runs in the pinned release's own
    interpreter with a 20 s timeout and a throwaway store. Returns its ranked result. Raises
    ValueError when the tools are not installed, and ``subprocess.CalledProcessError`` or
    ``subprocess.TimeoutExpired`` when the library fails.
    """
    if not cards:
        return []
    config = settings()
    release = Path(home or config["tool_directory"]) / config["revision"]
    marker = release / "runtime"
    if not marker.is_file():
        raise ValueError("Install the pinned World transfer tools on this Simulation Computer.")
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


def matched_effect(with_card, without_card, with_plan, without_plan, with_freeze, without_freeze):
    """Compare frozen independent layouts. A development qualification alone yields no effect.

    The ``*_card`` arguments are study records, ``*_plan`` their committed plans and ``*_freeze``
    their frozen model manifests. The with-card study must have committed a prior skill card and
    the control none; everything else in the two plans, the base expert dataset and the
    demonstration budget must match. Each planned held-out layout and repetition needs exactly one
    boolean verdict from the with-card improved model, the control's improved model and the
    control's random control. Returns per-layout success rates, their with-minus-without
    ``delta``, and the mean delta as ``paired_success_difference``. Raises ValueError otherwise.
    """
    if not with_plan.get("prior_skill") or without_plan.get("prior_skill"):
        raise ValueError("Choose a study with a committed prior card and a control with no prior card.")
    def controls(plan):
        return {k:v for k,v in plan.items() if k not in ("sha256", "prior_skill")}
    if controls(with_plan) != controls(without_plan):
        raise ValueError("The two studies need matching layouts, seeds, training settings and reference inputs.")
    if with_freeze["models"]["baseline"]["dataset_sha256"] != without_freeze["models"]["baseline"]["dataset_sha256"]:
        raise ValueError("Base expert demonstrations differ.")
    arms = ((with_card, with_freeze, "improved"), (without_card, without_freeze, "improved"),
            (without_card, without_freeze, "random_control"))
    budgets = [len(freeze["models"][model]["expert_trials"]) for _,freeze,model in arms]
    if not budgets[0] or len(set(budgets)) != 1:
        raise ValueError("Compared methods need the same recorded demonstration budget.")
    runs = []
    for study, _, model in arms:
        observed = {}
        for row in study["trials"]:
            if row["partition"] == "heldout" and row["model"] == model:
                key = (row["world"], row["repetition"])
                value = row["metrics"]["task_success"]
                if key in observed or type(value) is not bool:
                    raise ValueError("Each planned held-out cell needs one scored verdict.")
                observed[key] = int(value)
        runs.append(observed)
    expected = {(w["id"], rep) for w in with_plan["splits"]["heldout"] for rep in range(with_plan["profile"]["repetitions"])}
    if not expected or any(set(observed) != expected for observed in runs):
        raise ValueError("Held-out verdicts are incomplete or unpaired.")
    rows = []
    for world in sorted({pair[0] for pair in expected}):
        keys = [k for k in expected if k[0] == world]
        rates = [sum(observed[k] for k in keys) / len(keys) for observed in runs]
        rows.append(dict(world=world, resets=len(keys), with_card=rates[0], without_card=rates[1],
                         random_control=rates[2], delta=rates[0]-rates[1]))
    return {"prior_card": with_plan["prior_skill"], "with_card_study": with_card["id"], "without_card_study":without_card["id"],
            "partition":"heldout", "layouts":rows, "demonstrations_per_arm":budgets[0],
            "paired_success_difference":sum(r["delta"] for r in rows) / len(rows)}
