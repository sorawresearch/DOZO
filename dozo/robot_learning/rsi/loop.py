"""One generation of an RSI line, a pure function of its inputs.

:func:`run_generation` applies the previous generation's verdict, collects ``ledger_cases`` cases with the
incumbent (handle, deploy, attach the deployment, validate, charge credit, store in the library, record the
predictor's deployment residual), checks a provisional promotion for rollback, proposes one candidate,
gates it on paired development checks and returns the decision. Every draw comes from
``streams(purpose, *parts) = records.stream(seed, purpose, stream_key, generation, *parts)``. Key ``i`` of
the ledger panel is ``ledger-g<generation>-<i:04d>-<token>`` with the token drawn from
``streams("ledger", i)``; development keys use ``promotion`` the same way, and the incumbent and the
candidate are checked on the same key with the same streams. Credit rules, proposers and the predictor
receive improver objects only; the evaluator module goes only into the gate rows.
``single_rule`` scores its options with the predictor only under ``paired_sequential``, which needs a
predicted gain; under ``paired_fixed`` it draws the option. A rollback
resets the ledger, since the rolled-back artifact handled the cases charged to it.

Verdicts. A decision is applied at the start of the next generation, from ``Carried.pending``:

- ``promote`` accepted (``auto``, or ``approve`` in editor mode): the ledger, the rejected edits and the
  outcomes reset, and a provisional promotion becomes ``Carried.provisional``. Declined: the edit joins
  ``rejected`` and ``after_reject(incumbent, candidate)`` adjusts the incumbent (returned as ``adjusted``).
- ``reject``: the edit joins ``rejected``; the rejecting generation already returned its adjustment.
- ``rollback`` approved: the rolled-back edit joins ``rejected``, the outcomes become the parent's and the
  ledger resets. Declined: nothing, since the check already cleared the provisional state.
- ``skip`` and ``none``: nothing.
- ``manual`` (any pending decision): an editor set the current revision ("Roll back to this revision"),
  possibly while a decision was pending or the line was paused. The given incumbent is taken as is, and the
  state resets as after a non-provisional promotion: ledger, rejected edits, outcomes, provisional state
  and pending decision are cleared, the library and residuals kept. ``Previous.decision`` is the manual
  action's record or None.

Apart from ``manual``, editor mode takes ``approve`` or ``decline`` on ``promote`` and ``rollback`` and
everything else takes ``auto``, and ``incumbent`` must be the line's current revision once the verdict
applies: the candidate after an accepted promotion, the parent after an approved rollback, otherwise the
previous output's ``adjusted``, else its ``rolled_back_to``, else its incumbent. Anything else raises
ValueError.

Decision record ``dozo.rsi.decision.v1`` (every value is JSON):

- ``schema``, ``replay``: ``dozo.rsi.decision.v1`` and ``records.REPLAY``. ``generation``: the index.
- ``outcome``: ``promote`` (the gate promoted), ``reject`` (the gate did not; a fixed gate with no assigned
  row counts as a rejection), ``skip`` (sequential gate: predicted gain below
  ``min_signal`` prior standard deviations, not tested), ``rollback`` (editor mode: the rollback check
  fired and the generation stopped) or ``none`` (no candidate).
- ``approval``: the approval mode; in ``editor`` mode ``promote`` and ``rollback`` await a verdict.
- ``previous``: None or ``{generation, outcome, verdict}`` of the decision applied at the start; with
  ``manual``, of the pending decision it superseded (None, None without one).
- ``incumbent_sha256``: the artifact that handled this generation's cases.
- ``adjusted_sha256``: digest of ``Output.adjusted``, or None.
- ``proposal``: None or ``{rule, changed, base_sha256, candidate_sha256, predicted_gain, standard_error,
  interval, proposer, credit}``. ``changed`` is ``[[rule, option], ...]`` and ``rule`` joins its rule names
  with ``+``. ``base_sha256`` is the artifact edited (the parent after an automatic rollback). ``interval``
  is the 95% normal interval of the predicted gain, or None without a standard error. ``proposer`` and
  ``credit`` name the proposer and the credit rule.
- ``considered``: every edit the proposer scored on the whole library, best first, as
  ``[{changed, predicted_gain, standard_error}, ...]`` (see :mod:`.proposers`): the ``search`` shortlist, or
  every open option of the selected rule for ``single_rule`` with a predictor. The chosen edit, if any, is the
  entry whose ``changed`` equals ``proposal.changed``. Empty when the proposer scored nothing.
- ``gate``: None or the gate's record (``decision, assigned, incumbent, candidate, healthy_flipped,
  probability, executions, provisional, stopped_early``, see :mod:`.gates`) with ``gate`` (its name) and
  ``cases`` (``promotion_cases``). The sequential gate adds ``prior_mean``, ``prior_variance``,
  ``prior_floored``, ``bias`` and ``worth_testing``; when that is False the record is ``skip`` with no
  execution. The measured paired result is ``candidate / assigned - incumbent / assigned``.
- ``rollback``: ``{checked, fired, probability, parent_sha256}``; ``{False, False, None, None}`` unchecked.
- ``credit``: ``{rule: score}`` of the eligible rules after this generation's cases were charged.
- ``cases``: ``{keys, handled, succeeded, failed, abstained, executions}``. ``failed`` counts submitted
  corrections whose deployment did not succeed, ``abstained`` handled cases with no submission, and
  ``executions`` the ledger's target executions: one per key, one per attempt readout, one per
  deployment reading.
- ``calibration``: None without a predictor, else ``{cases, predicted, observed}`` over this generation's
  submitted cases: forecast and observed mean deployment success (None with no case).
- ``executions``: ``cases.executions`` plus the gate's executions.
- ``provisional``: True when the promotion stopped early; the next generation checks it for rollback.
"""

import copy
import math
from dataclasses import dataclass, field, fields
from typing import Optional

from . import credit, gates, plugins, proposers, records

DECISION = "dozo.rsi.decision.v1"
OUTCOMES = ("promote", "reject", "skip", "rollback", "none")
VERDICTS = ("auto", "approve", "decline", "manual")
PROPOSERS = ("single_rule", "search")
GATE_PARAMS = {
    "paired_fixed": ("gain_margin", "healthy_loss_tolerance"),
    "paired_sequential": ("accept", "reject", "final_accept", "rollback", "min_signal", "outcome_variance_floor",
                          "untrusted_bias", "healthy_loss_tolerance"),
}
COUNTS = ("ledger_cases", "promotion_cases", "library_cases", "shortlist_cases", "shortlist")
Z95 = 1.959963984540054
_PROVISIONAL = ("parent", "changed", "prior_mean", "prior_variance", "outcomes")


def _number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _mean(values):
    return sum(values) / len(values) if values else None


@dataclass
class Carried:
    """State one generation hands to the next, under ``records.REPLAY``. Every field is JSON.

    ``library``: the last ``library_cases`` cases. ``ledger``: credit rows since the last promotion
    (``{}`` starts an empty one). ``residuals``: forecast minus observed deployment success of every
    submitted case. ``provisional``: None or ``{parent, changed, prior_mean, prior_variance, outcomes}`` of a
    promotion that stopped early, kept until its rollback check. ``outcomes``: deployment success (1.0 or
    0.0) of every case the current incumbent handled. ``rejected``: sorted edit keys
    (``proposers.edit_key``). ``plugin_state``: opaque, carried unchanged. ``pending``: None or this
    generation's decision as the next one applies it, ``{generation, outcome, approval, changed, candidate,
    parent, provisional, prior_mean, prior_variance, outcomes, applied_sha256, kept_sha256}`` (None where it
    does not apply); ``applied_sha256`` and ``kept_sha256`` are the incumbents expected next when the
    decision is or is not applied.
    """

    library: list = field(default_factory=list)
    ledger: dict = field(default_factory=dict)
    residuals: list = field(default_factory=list)
    provisional: Optional[dict] = None
    outcomes: list = field(default_factory=list)
    rejected: list = field(default_factory=list)
    plugin_state: object = None
    pending: Optional[dict] = None

    def to_json(self):
        return {"replay": records.REPLAY, **{f.name: copy.deepcopy(getattr(self, f.name)) for f in fields(self)}}

    @classmethod
    def from_json(cls, data):
        names = [f.name for f in fields(cls)]
        if not isinstance(data, dict) or data.get("replay") != records.REPLAY:
            raise ValueError(f"carried state is not {records.REPLAY}")
        if set(data) != {"replay", *names}:
            raise ValueError(f"carried state needs exactly the fields {', '.join(names)}")
        return cls(**{name: copy.deepcopy(data[name]) for name in names})


@dataclass(frozen=True)
class Previous:
    decision: Optional[dict]  # the previous generation's decision; for "manual", the manual action or None
    verdict: str  # "auto", "approve", "decline" or "manual"

    def __post_init__(self):
        if self.verdict not in VERDICTS:
            raise ValueError(f"verdict must be one of {', '.join(VERDICTS)}")
        if self.verdict != "manual" and not isinstance(self.decision, dict):
            raise ValueError(f"verdict {self.verdict!r} needs the previous decision")


@dataclass(frozen=True)
class Settings:
    params: dict
    credit: str
    proposer: str
    gate: str
    gate_params: dict
    approval: str
    ledger_cases: int
    promotion_cases: int
    library_cases: int
    shortlist_cases: int
    shortlist: int
    min_predicted_gain: Optional[float]

    def __post_init__(self):
        for name in COUNTS:
            value = getattr(self, name)
            if not isinstance(value, int) or isinstance(value, bool) or value < 1:
                raise ValueError(f"{name} must be a positive integer")
        if not isinstance(self.params, dict) or not isinstance(self.gate_params, dict):
            raise ValueError("params and gate_params must be objects")
        if self.approval not in ("auto", "editor"):
            raise ValueError("approval must be auto or editor")
        if not isinstance(self.credit, str) or not self.credit:
            raise ValueError("credit must name a credit rule")
        if self.proposer not in PROPOSERS:
            raise ValueError(f"proposer must be one of {', '.join(PROPOSERS)}")
        if self.gate not in GATE_PARAMS:
            raise ValueError(f"gate must be one of {', '.join(GATE_PARAMS)}")
        missing = [name for name in GATE_PARAMS[self.gate] if name not in self.gate_params]
        if self.gate == "paired_sequential":
            missing += [name for name in GATE_PARAMS[self.gate]
                        if name in self.gate_params and not _number(self.gate_params[name])]
        if missing:
            raise ValueError(f"{self.gate} needs the numbers {', '.join(missing)}")
        if self.min_predicted_gain is not None and not _number(self.min_predicted_gain):
            raise ValueError("min_predicted_gain must be a number")
        if self.proposer == "search" and self.min_predicted_gain is None:
            raise ValueError("search needs min_predicted_gain")


@dataclass
class Output:
    decision: dict
    carried: Carried
    cases: list
    initial: Optional[dict] = None
    candidate: Optional[dict] = None
    adjusted: Optional[dict] = None  # the incumbent after every after_reject adjustment of this generation
    rolled_back_to: Optional[dict] = None  # the parent an automatic rollback restored


def generation_streams(seed, stream_key, generation):
    """The stream factory of one generation."""
    return lambda purpose, *parts: records.stream(seed, purpose, stream_key, generation, *parts)


def case_key(streams, purpose, generation, index):
    """Key ``index`` of a generation's ``ledger`` or ``promotion`` panel: readable, so an adapter can find the
    panel position, and ending in a token drawn from ``streams(purpose, index)``."""
    return f"{purpose}-g{generation}-{index:04d}-{streams(purpose, index).getrandbits(32):08x}"


def _check_plugin(plugin, settings):
    improver = plugin.improver
    if settings.credit not in improver.CREDIT or settings.credit not in credit.BUILT_IN:
        raise ValueError(f"the plug-in does not support credit {settings.credit!r}")
    if settings.proposer not in improver.PROPOSERS:
        raise ValueError(f"the plug-in does not support proposer {settings.proposer!r}")
    if settings.gate not in plugin.entry.get("gates", GATE_PARAMS):
        raise ValueError(f"the plug-in entry does not offer gate {settings.gate!r}")


def _reject(carried, changed):
    carried.rejected = sorted(set(carried.rejected) | {proposers.edit_key(changed)})


def _roll_back(carried, record):
    _reject(carried, record["changed"])
    carried.outcomes, carried.ledger, carried.provisional = list(record["outcomes"]), {}, None


def _after_reject(plugin, incumbent, candidate, carried):
    hook = getattr(plugin.improver, "after_reject", None)
    adjusted = hook(incumbent, candidate) if hook is not None else None
    if adjusted is None or records.digest(adjusted) == records.digest(incumbent):
        return None
    # Later deployments no longer measure the provisionally promoted artifact.
    if carried.provisional is not None:
        carried.provisional = None
        carried.outcomes = []
    return adjusted


def _apply_previous(plugin, incumbent, carried, previous, generation):
    """Apply ``previous`` from ``carried.pending``. Returns ``(incumbent, adjusted, applied record)``."""
    pending, carried.pending = carried.pending, None
    if previous is not None and previous.verdict == "manual":
        carried.ledger, carried.rejected, carried.outcomes, carried.provisional = {}, [], [], None
        superseded = pending or {"generation": None, "outcome": None}
        return incumbent, None, {"generation": superseded["generation"], "outcome": superseded["outcome"],
                                 "verdict": "manual"}
    if pending is None:
        if previous is not None:
            raise ValueError("previous was given but the carried state holds no pending decision")
        return incumbent, None, None
    if previous is None:
        raise ValueError("the carried state holds a pending decision; pass previous")
    outcome = pending["outcome"]
    if ((previous.decision.get("generation"), previous.decision.get("outcome")) != (pending["generation"], outcome)
            or pending["generation"] != generation - 1):
        raise ValueError("previous does not match the pending decision of the generation before")
    awaits = outcome in ("promote", "rollback") and pending["approval"] == "editor"
    if previous.verdict not in (("approve", "decline") if awaits else ("auto",)):
        raise ValueError(f"{pending['approval']} mode {outcome} cannot take verdict {previous.verdict!r}")
    applied = (previous.verdict == "approve") if awaits else outcome in ("promote", "rollback")
    if records.digest(incumbent) != pending["applied_sha256" if applied else "kept_sha256"]:
        raise ValueError("incumbent is not the revision the previous verdict leaves current")
    adjusted = None
    if applied and outcome == "promote":
        carried.ledger, carried.rejected, carried.outcomes = {}, [], []
        carried.provisional = {name: pending[name] for name in _PROVISIONAL} if pending["provisional"] else None
    elif applied:
        _roll_back(carried, pending)
    elif outcome in ("promote", "reject"):
        _reject(carried, pending["changed"])
        if outcome == "promote":
            adjusted = _after_reject(plugin, incumbent, pending["candidate"], carried)
    record = {"generation": pending["generation"], "outcome": outcome, "verdict": previous.verdict}
    return incumbent if adjusted is None else adjusted, adjusted, record


def _collect(env, predictor, incumbent, settings, streams, generation, rule, carried, progress):
    attach = getattr(env, "attach_deployment", None)
    sha = records.digest(incumbent)
    cases, fresh, forecasts = [], [], []
    counts = {"keys": settings.ledger_cases, "handled": 0, "succeeded": 0, "failed": 0, "abstained": 0,
              "executions": 0}
    for index in range(settings.ledger_cases):
        key = case_key(streams, "ledger", generation, index)
        counts["executions"] += 1
        case = env.handle(incumbent, key, streams)
        if case is not None:
            if not isinstance(case, dict) or case.get("key") != key or case.get("artifact") != sha:
                raise ValueError(f"the case of {key} must name its key and the incumbent's digest")
            forecast = predictor.deployment(case, key, streams) if predictor and case.get("submitted") else None
            deployment = env.deploy(incumbent, case, key, streams)
            if not isinstance(deployment, dict) or not isinstance(deployment.get("success"), bool):
                raise ValueError(f"the deployment of {key} needs a boolean success")
            case = attach(case, copy.deepcopy(deployment)) if attach else {**case, "deployment": deployment}
            records.check_case(case, needs=rule.needs)
            if (case["key"] != key or case["artifact"] != sha
                    or records.canonical(case["deployment"]) != records.canonical(deployment)):
                raise ValueError(f"The attached case of {key} must retain its identity and measured deployment.")
            rule.charge(carried.ledger, case)
            success = deployment["success"]
            counts["handled"] += 1
            counts[("succeeded" if success else "failed") if case["submitted"] else "abstained"] += 1
            counts["executions"] += len(deployment.get("readings") or ()) + sum(
                1 for decision in case["decisions"] for readout in decision["readouts"]
                if isinstance(readout, dict) and readout.get("stage") == "attempt")
            fresh.append(float(success))
            if forecast is not None:
                forecasts.append((float(forecast), float(success)))
                carried.residuals.append(float(forecast) - float(success))
            cases.append(case)
        if progress:
            progress("collect", index + 1, settings.ledger_cases)
    carried.library = (carried.library + cases)[-settings.library_cases:]
    return cases, counts, fresh, forecasts


def _rows(evaluator, incumbent, candidate, streams, generation, settings, progress):
    """Paired development rows, read lazily so a sequential gate spends nothing on unread keys."""
    for index in range(settings.promotion_cases):
        key = case_key(streams, "promotion", generation, index)
        old = evaluator.development_check(incumbent, key, streams, settings.params)
        # Assignment is independent of the artifact. An unassigned key costs one check.
        new = None if old is None else evaluator.development_check(candidate, key, streams, settings.params)
        if old is not None and new is None:
            raise ValueError(f"development_check assigned {key} to one artifact only")
        if progress:
            progress("gate", index + 1, settings.promotion_cases)
        yield None if old is None else {
            "incumbent_verified": bool(old["verified"]), "candidate_verified": bool(new["verified"]),
            "healthy_before": list(new["healthy_before"]), "healthy_after": list(new["healthy_after"]),
            "executions": old["executions"] + new["executions"]}


def _gate(settings, rows, chosen, predictor, residuals, terminal):
    params, extra = settings.gate_params, {}
    if settings.gate == "paired_fixed":
        record = gates.paired_fixed(rows, gain_margin=params["gain_margin"],
                                    healthy_loss_tolerance=params["healthy_loss_tolerance"])
    else:
        gain, error = chosen.predicted_gain, chosen.standard_error
        if gain is None or error is None:
            raise ValueError("paired_sequential needs a predicted gain and its standard error")
        bias = gates.bias(residuals, params["untrusted_bias"])
        variance, floored = gates.prior_variance(error, bias, predictor.pool(), predictor.replays_per_case)
        worth = gates.worth_testing(gain, error, bias, params["min_signal"])
        extra = {"prior_mean": gain, "prior_variance": variance, "prior_floored": floored, "bias": bias,
                 "worth_testing": worth}
        if worth:
            record = gates.paired_sequential(
                rows, cases=settings.promotion_cases, prior_mean=gain, prior_variance=variance,
                accept=params["accept"], reject=params["reject"], final_accept=params["final_accept"],
                healthy_loss_tolerance=params["healthy_loss_tolerance"],
                outcome_variance_floor=params["outcome_variance_floor"], terminal=terminal)
        else:
            record = {"decision": "skip", "assigned": 0, "incumbent": 0, "candidate": 0, "healthy_flipped": 0.0,
                      "probability": None, "executions": 0, "provisional": False, "stopped_early": False}
    return {**record, **extra, "gate": settings.gate, "cases": settings.promotion_cases}


def _pending(generation, outcome, settings, kept, changed=None, candidate=None, parent=None, gate=None,
             outcomes=None, applied=None):
    provisional = bool(gate and gate["provisional"])
    return {"generation": generation, "outcome": outcome, "approval": settings.approval, "changed": changed,
            "candidate": candidate, "parent": parent, "provisional": provisional,
            "prior_mean": gate["prior_mean"] if provisional else None,
            "prior_variance": gate["prior_variance"] if provisional else None,
            "outcomes": None if outcomes is None else list(outcomes),
            "applied_sha256": None if applied is None else records.digest(applied),
            "kept_sha256": records.digest(kept)}


def run_generation(*, plugin, evaluator, settings, seed, stream_key, generation, incumbent, carried, previous,
                   progress=None, terminal=False):
    """Run generation ``generation`` of a line and return its :class:`Output`.

    ``incumbent`` None builds ``initial(settings.params)`` (a line's first generation only). ``carried`` is
    not changed. ``progress(stage, done, total)``, when given, is called after every ``collect`` key and
    every ``gate`` key read; it does not influence the result.
    """
    _check_plugin(plugin, settings)
    improver, rule = plugin.improver, credit.BUILT_IN[settings.credit]
    predictor = improver.predictor(settings.params)
    if predictor is None and (settings.proposer == "search" or settings.gate == "paired_sequential"):
        raise ValueError(f"{settings.proposer} with {settings.gate} needs a predictor and the plug-in has none")
    if settings.gate == "paired_fixed":  # the gate's own refusal of unlocked margins, before any execution
        gates.paired_fixed((), **{name: settings.gate_params[name] for name in GATE_PARAMS["paired_fixed"]})
    carried = Carried.from_json(carried.to_json())
    streams = generation_streams(seed, stream_key, generation)
    initial = None
    if incumbent is None:
        if carried.pending is not None or previous is not None:
            raise ValueError("only a line's first generation builds the initial artifact")
        incumbent = initial = improver.initial(settings.params)
    incumbent, adjusted, applied = _apply_previous(plugin, incumbent, carried, previous, generation)
    if not carried.ledger:
        carried.ledger = rule.empty(sorted(improver.grammar(incumbent)))

    env = improver.environment(settings.params, streams)
    cases, counts, fresh, forecasts = _collect(env, predictor, incumbent, settings, streams, generation, rule,
                                               carried, progress)
    scores = rule.scores(carried.ledger)
    carried.outcomes += fresh

    base = incumbent
    rolled_back_to = chosen = proposal = gate = None
    considered = []
    outcome, check = "none", {"checked": False, "fired": False, "probability": None, "parent_sha256": None}
    provisional, pending = carried.provisional, None
    if provisional is not None and fresh:
        threshold = settings.gate_params.get("rollback")
        if not _number(threshold):
            raise ValueError("checking a provisional promotion needs the rollback threshold")
        probability = gates.rollback_probability(provisional["prior_mean"], provisional["prior_variance"], fresh,
                                                 provisional["outcomes"])
        check = {"checked": True, "fired": probability <= threshold, "probability": probability,
                 "parent_sha256": records.digest(provisional["parent"])}
        carried.provisional = None
        if check["fired"] and settings.approval == "editor":
            outcome = "rollback"
            pending = _pending(generation, outcome, settings, incumbent, changed=provisional["changed"],
                               parent=provisional["parent"], outcomes=provisional["outcomes"],
                               applied=provisional["parent"])
        elif check["fired"]:
            _roll_back(carried, provisional)
            base = rolled_back_to = provisional["parent"]
            carried.ledger = rule.empty(sorted(improver.grammar(base)))

    if outcome != "rollback":
        rejected = frozenset(carried.rejected)
        if settings.proposer == "single_rule":
            chosen = proposers.single_rule(
                plugin, base, carried.ledger, rule, plugins.review_priority(plugin, base), rejected, streams,
                predictor=predictor if settings.gate == "paired_sequential" else None, library=carried.library,
                min_predicted_gain=settings.min_predicted_gain, considered=considered)
        else:
            chosen = proposers.search(plugin, base, rejected, streams, predictor, carried.library,
                                      settings.shortlist_cases, settings.shortlist, settings.min_predicted_gain,
                                      considered=considered)
        kept, changed = base, None
        if chosen is not None:
            changed = [[name, option] for name, option in chosen.changed]
            gain, error = chosen.predicted_gain, chosen.standard_error
            interval = None if gain is None or error is None else [gain - Z95 * error, gain + Z95 * error]
            proposal = {"rule": "+".join(name for name, _ in changed), "changed": changed,
                        "base_sha256": records.digest(base), "candidate_sha256": records.digest(chosen.artifact),
                        "predicted_gain": gain, "standard_error": error, "interval": interval,
                        "proposer": settings.proposer, "credit": settings.credit}
            rows = _rows(evaluator, base, chosen.artifact, streams, generation, settings, progress)
            gate = _gate(settings, rows, chosen, predictor, carried.residuals, terminal)
            outcome = ("promote" if gate["decision"] == "promote"
                       else "skip" if gate.get("worth_testing") is False else "reject")
            if outcome == "reject":
                adjustment = _after_reject(plugin, base, chosen.artifact, carried)
                if adjustment is not None:
                    kept = adjusted = adjustment
        if outcome == "promote":
            pending = _pending(generation, outcome, settings, kept, changed=changed, candidate=chosen.artifact,
                               parent=base, gate=gate, outcomes=carried.outcomes, applied=chosen.artifact)
        else:
            pending = _pending(generation, outcome, settings, kept, changed=changed if outcome == "reject" else None)
    carried.pending = pending

    calibration = None if predictor is None else {
        "cases": len(forecasts), "predicted": _mean([f for f, _ in forecasts]),
        "observed": _mean([s for _, s in forecasts])}
    decision = {
        "schema": DECISION, "replay": records.REPLAY, "generation": generation, "outcome": outcome,
        "approval": settings.approval, "previous": applied, "incumbent_sha256": records.digest(incumbent),
        "adjusted_sha256": None if adjusted is None else records.digest(adjusted), "proposal": proposal,
        "considered": considered,
        "gate": gate, "rollback": check, "credit": scores, "cases": counts, "calibration": calibration,
        "executions": counts["executions"] + (gate["executions"] if gate else 0),
        "provisional": bool(outcome == "promote" and gate["provisional"]),
    }
    # Each field is copied on its own, so nothing returned aliases the caller's incumbent or another field.
    own = copy.deepcopy
    return Output(decision=own(decision), carried=Carried.from_json(carried.to_json()), cases=own(cases),
                  initial=own(initial), candidate=None if chosen is None else own(chosen.artifact),
                  adjusted=own(adjusted), rolled_back_to=own(rolled_back_to))
