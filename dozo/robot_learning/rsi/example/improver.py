"""Example plug-in, improver side: a rule-table supervisor that repairs a tilted lift.

A key's robot lifted its box from the original side and the box came up tilted. The supervisor explains
the tilt as ``payload`` (shift the grasp on this box, frame ``object``) or ``tool`` (shift in the gripper
frame, which flips with the side). From the original side both explanations predict the same readings, so
only a lift from the other side tells them apart. The supervisor spends at most ``BUDGET`` lifts, then
submits a correction or abstains. Units and the target are described in :mod:`.target`.

The artifact (``rule_table_v1``) is one option per rule plus a review priority over rule names::

    {"kind": "rule_table_v1", "rules": {rule: option}, "priority": [rule, ...]}

==========================  ==================================  ================================================
rule                        options                             consulted
==========================  ==================================  ================================================
``preferred_explanation``   payload, tool                       always: the explanation before evidence
``check_other_side``        skip, check, check_if_large         once the original side is level or given up:
                                                                lift from the other side before submitting
                                                                (``check_if_large``: only when the failed
                                                                reading exceeds ``LARGE_MM``)
``on_miss``                 keep, switch, posterior             a lift from the other side missed: keep the
                                                                explanation, switch it, or take the one whose
                                                                fit leaves the smaller residual
``local_retest``            once, until_level                   the original-side lift missed: move on or retry
``submit_rule``             submit, abstain_after_miss          at the end: submit, or abstain when the last
                                                                lift missed
==========================  ==================================  ================================================

The initial artifact rescues locally under the payload explanation and submits without checking the other
side. Under it, cases fail whenever the hidden explanation is ``tool``.

The offset under an explanation is the least-squares fit of every reading seen so far. Before every lift
the supervisor commits the chosen and the rival forecast: the bins its current and the other explanation
predict with at least ``PREDICTION_SET_MASS`` probability under its own model (``ASSUMED_NOISE_MM``, equal
prior). It knows neither the target's noise nor its explanation shares. Cases carry no ``pivotal``
field, so a credit rule that needs it refuses this plug-in.

A submission also commits forecasts for the later deployment from both sides. ``deploy`` runs that
episode, and ``Environment.attach_deployment`` adds its readings as ``deployment`` readouts of the
submitting decision. From the original side both explanations agree, so under the initial artifact the
forecast misses that ``forecast_miss`` credit sees come from deployment lifts on the other side.

The predictor is closed form and uses no random draw. For a stored case it weighs the two explanations by
the likelihood of every reading the case holds (failure, lifts, deployment) and fits each one's offset.
In each explanation it replays the artifact on the stored failure with noise-free readings, then scores
the submitted correction by the model probability that it lifts level from both sides. A case's predicted
success is the weighted sum, and a gain is the mean paired difference over the library.

Boundary: nothing here imports the evaluator module or the gates. The target is reached only through
:func:`target.execute`, which returns readings.
"""

import copy
import math
import statistics

from .. import records
from . import target

ARTIFACT_KIND = "rule_table_v1"
CREDIT = ("outcome", "forecast_miss", "random")
PROPOSERS = ("single_rule", "search")
EVALUATOR = "dozo.robot_learning.rsi.example.evaluator"

RULES = (
    ("preferred_explanation", ("payload", "tool")),
    ("check_other_side", ("skip", "check", "check_if_large")),
    ("on_miss", ("keep", "switch", "posterior")),
    ("local_retest", ("once", "until_level")),
    ("submit_rule", ("submit", "abstain_after_miss")),
)
NAMES = tuple(name for name, _ in RULES)
OPTIONS = dict(RULES)
INITIAL = {"preferred_explanation": "payload", "check_other_side": "skip", "on_miss": "switch",
           "local_retest": "once", "submit_rule": "submit"}
BUDGET = 3
LARGE_MM = 9.0
ASSUMED_NOISE_MM = 1.0
PRIOR = {"payload": 0.5, "tool": 0.5}
PREDICTION_SET_MASS = 0.9
EXPLANATIONS = ("payload", "tool")
FRAME = {"payload": "object", "tool": "tool"}
OTHER = {"payload": "tool", "tool": "payload"}


# Artifact.

def _artifact(rules, priority):
    return {"kind": ARTIFACT_KIND, "rules": {name: rules[name] for name in NAMES}, "priority": list(priority)}


def _check(artifact):
    if not isinstance(artifact, dict) or artifact.get("kind") != ARTIFACT_KIND:
        raise ValueError(f"not a {ARTIFACT_KIND} artifact")
    rules = artifact.get("rules")
    if not isinstance(rules, dict) or set(rules) != set(NAMES):
        raise ValueError(f"a {ARTIFACT_KIND} artifact sets exactly the rules {', '.join(NAMES)}")
    for name, option in rules.items():
        if option not in OPTIONS[name]:
            raise ValueError(f"unknown option {option!r} for {name}")
    priority = artifact.get("priority")
    if not isinstance(priority, list) or sorted(priority) != sorted(NAMES):
        raise ValueError("the review priority orders every rule once")
    return artifact


def initial(params):
    target.check_params(params)
    return _artifact(INITIAL, NAMES)


def grammar(artifact):
    rules = _check(artifact)["rules"]
    return {name: [option for option in options if option != rules[name]] for name, options in RULES}


def apply(artifact, rule, option):
    _check(artifact)
    if rule not in OPTIONS or option not in OPTIONS[rule]:
        raise ValueError(f"unknown edit {rule}={option!r}")
    return _artifact({**artifact["rules"], rule: option}, artifact["priority"])


def priority(artifact):
    return tuple(_check(artifact)["priority"])


def label(artifact):
    rules = _check(artifact)["rules"]
    return "/".join(rules[name] for name in NAMES)


def after_reject(incumbent, candidate):
    """The incumbent with the rules the rejected candidate changed moved to the back of its review
    priority, in their current order. None when that leaves the incumbent unchanged."""
    _check(incumbent)
    _check(candidate)
    changed = [name for name in incumbent["priority"] if incumbent["rules"][name] != candidate["rules"][name]]
    order = [name for name in incumbent["priority"] if name not in changed] + changed
    if order == incumbent["priority"]:
        return None
    return _artifact(incumbent["rules"], order)


# The supervisor's model of a lift.

def command(correction, side):
    """Commanded grasp for the installed box. An object-frame shift stays; a tool-frame shift flips."""
    if correction is None:
        return 0.0
    return correction["shift_mm"] if correction["frame"] == "object" else correction["shift_mm"] * side


def reference_command(correction, side):
    """Commanded grasp for another, uniform box on the same robot. Only a tool-frame shift follows."""
    if correction is None or correction["frame"] == "object":
        return 0.0
    return correction["shift_mm"] * side


def _sign(explanation, side):
    return 1.0 if explanation == "payload" else float(side)


def fit(explanation, packets):
    """``(offset_mm, residual sum of squares)`` of the readings in ``packets`` under ``explanation``."""
    implied = [_sign(explanation, p["side"]) * (p["reading_mm"] + p["command_mm"]) for p in packets]
    offset = sum(implied) / len(implied)
    return offset, sum((value - offset) ** 2 for value in implied)


def _phi(value):
    return 0.5 * (1.0 + math.erf(value / math.sqrt(2.0)))


def _level(mean, sd):
    return _phi((target.LEVEL_MM - mean) / sd) - _phi((-target.LEVEL_MM - mean) / sd)


def _sd(count):
    return ASSUMED_NOISE_MM * math.sqrt(1.0 + 1.0 / count)


def forecast(explanation, packets, side, command_mm):
    """The bins ``explanation`` predicts for one lift with at least PREDICTION_SET_MASS probability."""
    offset, _ = fit(explanation, packets)
    mean, sd = _sign(explanation, side) * offset - command_mm, _sd(len(packets))
    low = _phi((-target.LEVEL_MM - mean) / sd)
    high = 1.0 - _phi((target.LEVEL_MM - mean) / sd)
    probability = {"low": low, "level": 1.0 - low - high, "high": high}
    chosen, mass = set(), 0.0
    for name in sorted(target.BINS, key=lambda b: (-probability[b], target.BINS.index(b))):
        chosen.add(name)
        mass += probability[name]
        if mass >= PREDICTION_SET_MASS:
            break
    return {"interval": [name for name in target.BINS if name in chosen]}


# The supervisor.

class _Reader:
    def __init__(self, rules):
        self._rules = rules
        self.consulted = []

    def get(self, name):
        if name not in self.consulted:
            self.consulted.append(name)
        return self._rules[name]


def _belief(reader, evidence):
    current = reader.get("preferred_explanation")
    for index in range(1, len(evidence)):
        if evidence[index]["side"] == -1 and evidence[index]["bin"] != "level":
            rule = reader.get("on_miss")
            if rule == "switch":
                current = OTHER[current]
            elif rule == "posterior":
                residual = {name: fit(name, evidence[:index + 1])[1] for name in EXPLANATIONS}
                if abs(residual["payload"] - residual["tool"]) > 1e-9:
                    current = min(EXPLANATIONS, key=residual.get)
    return current


def _checks_other_side(rule, failure):
    if rule == "check_if_large":
        return abs(failure["reading_mm"]) > LARGE_MM
    return rule == "check"


def next_action(rules, evidence, budget_left):
    """``(action, consulted, belief, correction)`` for the evidence so far; ``evidence[0]`` is the failure."""
    reader = _Reader(rules)
    belief = _belief(reader, evidence)
    correction = {"frame": FRAME[belief], "shift_mm": round(fit(belief, evidence)[0], 4)}
    attempts = evidence[1:]

    def attempt(side):
        return {"kind": "attempt", "side": side, "command_mm": round(command(correction, side), 4)}

    if budget_left > 0:
        local = [packet for packet in attempts if packet["side"] == 1]
        if not local or (local[-1]["bin"] != "level" and reader.get("local_retest") == "until_level"):
            return attempt(1), reader.consulted, belief, correction
        if _checks_other_side(reader.get("check_other_side"), evidence[0]):
            other = [packet for packet in attempts if packet["side"] == -1]
            if not other or other[-1]["bin"] != "level":
                return attempt(-1), reader.consulted, belief, correction
    if reader.get("submit_rule") == "abstain_after_miss" and attempts and attempts[-1]["bin"] != "level":
        return {"kind": "abstain"}, reader.consulted, belief, correction
    return {"kind": "submit", **correction}, reader.consulted, belief, correction


def run_case(artifact, failure, execute, trace=True):
    """Handle one failure. ``execute(index, side, command_mm)`` runs lift number ``index`` and returns its
    packet. ``trace`` False skips the forecasts, for replays that only need the correction."""
    rules = _check(artifact)["rules"]
    evidence, decisions, used = [failure], [], 0
    while True:
        action, consulted, belief, correction = next_action(rules, evidence, BUDGET - used)
        decision = {"action": action, "consulted": list(consulted), "belief": belief, "readouts": []}
        decisions.append(decision)
        if action["kind"] != "attempt":
            break
        if trace:
            chosen = forecast(belief, evidence, action["side"], action["command_mm"])
            rival = forecast(OTHER[belief], evidence, action["side"], action["command_mm"])
        packet = execute(used, action["side"], action["command_mm"])
        used += 1
        if trace:
            decision["readouts"].append({"stage": "attempt", "value": packet["bin"],
                                         "reading_mm": packet["reading_mm"], "chosen": chosen, "rival": rival})
        evidence.append(packet)
    submitted = action["kind"] == "submit"
    return {"decisions": decisions, "evidence": evidence, "belief": belief,
            "correction": correction if submitted else None, "attempts": used}


# Environment.

class Environment:
    """Failures and deployments on the target. Every draw comes from the streams passed to a call."""

    def __init__(self, params):
        target.check_params(params)
        self.params = dict(params or {})

    def _lift(self, key, streams, side, command_mm, draw):
        return target.execute(self.params, key, streams, side, command_mm, draw)

    def handle(self, artifact, key, streams):
        """The uncorrected robot lifts from the original side; when that fails, ``artifact`` handles it."""
        failure = self._lift(key, streams, 1, 0.0, ("failure",))
        if failure["bin"] == "level":
            return None
        run = run_case(artifact, failure,
                       lambda index, side, command_mm: self._lift(key, streams, side, command_mm, ("attempt", index)))
        correction, belief, evidence = run["correction"], run["belief"], run["evidence"]
        planned = []
        if correction is not None:
            for side in (1, -1):
                command_mm = round(command(correction, side), 4)
                planned.append({"side": side, "command_mm": command_mm,
                                "chosen": forecast(belief, evidence, side, command_mm),
                                "rival": forecast(OTHER[belief], evidence, side, command_mm)})
        return {"key": key, "artifact": records.digest(artifact), "decisions": run["decisions"],
                "submitted": correction is not None, "deployment": None,
                "evidence": {"failure": failure, "attempts": evidence[1:], "belief": belief,
                             "correction": correction, "planned": planned}}

    def deploy(self, artifact, case, key, streams):
        """A later two-stage episode with the submitted correction: lift from the original side, then, if
        level, from the other side. Each reading carries the forecasts committed at submission."""
        readings = []
        for stage, plan in enumerate(case["evidence"]["planned"]):
            packet = self._lift(key, streams, plan["side"], plan["command_mm"], ("deployment", stage))
            readings.append({"stage": "deployment", "side": plan["side"], "command_mm": plan["command_mm"],
                             "reading_mm": packet["reading_mm"], "value": packet["bin"],
                             "chosen": plan["chosen"], "rival": plan["rival"]})
            if packet["bin"] != "level":
                return {"success": False, "readings": readings}
        return {"success": bool(readings), "readings": readings}

    def attach_deployment(self, case, deployment):
        """A copy of ``case`` with ``deployment`` stored and its readings added as ``deployment`` readouts
        of the submitting decision, which committed their forecasts.
        An abstained case gains no readout."""
        attached = copy.deepcopy(case)
        attached["deployment"] = copy.deepcopy(deployment)
        attached["decisions"][-1]["readouts"].extend(
            {"stage": "deployment", "value": reading["value"], "reading_mm": reading["reading_mm"],
             "chosen": copy.deepcopy(reading["chosen"]), "rival": copy.deepcopy(reading["rival"])}
            for reading in deployment["readings"])
        return attached


def environment(params, streams):
    """The example draws every value per key from the streams passed to ``handle`` and ``deploy``."""
    return Environment(params)


# Predictor.

def _packets(case, deployed):
    packets = [case["evidence"]["failure"], *case["evidence"]["attempts"]]
    if deployed and case.get("deployment"):
        packets += [{"side": r["side"], "command_mm": r["command_mm"], "reading_mm": r["reading_mm"],
                     "bin": r["value"]} for r in case["deployment"]["readings"]]
    return packets


def _posterior(packets):
    """``[(explanation, weight, offset_mm, count)]`` from the model likelihood of ``packets``."""
    fits = {name: fit(name, packets) for name in EXPLANATIONS}
    log = {name: math.log(PRIOR[name]) - fits[name][1] / (2.0 * ASSUMED_NOISE_MM ** 2) for name in EXPLANATIONS}
    top = max(log.values())
    raw = {name: math.exp(value - top) for name, value in log.items()}
    total = sum(raw.values())
    return [(name, raw[name] / total, fits[name][0], len(packets)) for name in EXPLANATIONS]


def _lifts_level(correction, explanation, offset, count):
    sd = _sd(count)
    return math.prod(_level(_sign(explanation, side) * offset - command(correction, side), sd) for side in (1, -1))


def _success(artifact, case, world):
    failure, total = case["evidence"]["failure"], 0.0
    for explanation, weight, offset, count in world:
        def execute(index, side, command_mm, explanation=explanation, offset=offset):
            reading = round(_sign(explanation, side) * offset - command_mm, 4)
            return {"side": side, "command_mm": command_mm, "reading_mm": reading, "bin": target.bin_of(reading)}

        correction = run_case(artifact, failure, execute, trace=False)["correction"]
        if correction is not None:
            total += weight * _lifts_level(correction, explanation, offset, count)
    return total


class ClosedFormPredictor:
    """Model predictor: no target execution and no random draw. See the module docstring."""

    replays_per_case = 1  # no replay grid; one step of a full unit is the most cautious variance floor

    def __init__(self):
        self._pool = 0

    def pool(self):
        return self._pool

    def gain(self, candidate, incumbent, library, streams):
        differences = []
        for case in library:
            world = _posterior(_packets(case, deployed=True))
            differences.append(_success(candidate, case, world) - _success(incumbent, case, world))
        self._pool = len(differences)
        if not differences:
            return 0.0, 1.0
        spread = statistics.pstdev(differences) if len(differences) > 1 else 1.0
        return sum(differences) / len(differences), spread / math.sqrt(len(differences))

    def deployment(self, case, key, streams):
        """Probability that the case's correction lifts level from both sides, from the readings it had
        before deployment."""
        correction = case["evidence"]["correction"]
        if correction is None:
            return 0.0
        return sum(weight * _lifts_level(correction, explanation, offset, count)
                   for explanation, weight, offset, count in _posterior(_packets(case, deployed=False)))


def predictor(params):
    target.check_params(params)
    return ClosedFormPredictor()
