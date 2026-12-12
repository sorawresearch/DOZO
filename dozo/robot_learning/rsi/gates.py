"""Gates: whether a candidate artifact replaces the incumbent, and whether it is rolled back.

Pure arithmetic over paired development rows. Gate settings are arguments; their
defaults live in the profile, not here. The formulas cover trust
promotion: posterior, sequential stop rule, bias, prior variance floor and rollback.

A paired row is a dict with ``incumbent_verified``, ``candidate_verified``,
``healthy_before`` and ``healthy_after`` (paired lists of bools for the candidate)
and ``executions``. A key whose incumbent did not fail yields ``None``, which is
not assigned and costs one execution.
"""

import math
import statistics
from typing import Iterable, Optional

PairedRow = dict


class UnlockedThreshold(ValueError):
    """A fixed gate was asked to decide without both margins locked."""


def _phi(value: float) -> float:
    return 0.5 * (1.0 + math.erf(value / math.sqrt(2.0)))


def _record(decision, assigned, incumbent, candidate, flipped, probability, executions, provisional, stopped):
    return {"decision": decision, "assigned": assigned, "incumbent": incumbent, "candidate": candidate,
            "healthy_flipped": flipped, "probability": probability, "executions": executions,
            "provisional": provisional, "stopped_early": stopped}


def paired_fixed(rows: Iterable[Optional[PairedRow]], *, gain_margin, healthy_loss_tolerance) -> dict:
    """Fixed gate. Promote when candidate rate minus incumbent rate (over assigned rows) >= ``gain_margin``
    and the healthy loss <= ``healthy_loss_tolerance``.

    Healthy loss here is the pass-to-fail count divided by ALL paired healthy starts. No assigned row gives ``skip``.
    """
    if gain_margin is None or healthy_loss_tolerance is None:
        raise UnlockedThreshold("Lock the gain and healthy-loss margins before promotion")
    assigned = executions = incumbent = candidate = 0
    before, after = [], []
    for item in rows:
        if item is None:
            executions += 1
            continue
        assigned += 1
        incumbent += int(bool(item["incumbent_verified"]))
        candidate += int(bool(item["candidate_verified"]))
        executions += item["executions"]
        before.extend(item["healthy_before"])
        after.extend(item["healthy_after"])
    if not assigned:
        return _record("skip", 0, 0, 0, 0.0, None, executions, False, False)
    flipped = (sum(1 for was, now in zip(before, after) if was and not now) / len(before)) if before else 0.0
    promoted = (candidate / assigned - incumbent / assigned >= gain_margin) and flipped <= healthy_loss_tolerance
    return _record("promote" if promoted else "reject", assigned, incumbent, candidate, flipped, None,
                   executions, False, False)


def posterior(prior_mean, prior_variance, differences, outcome_variance_floor) -> float:
    """Probability of a positive gain after the paired differences seen so far."""
    precision, weighted = 1.0 / prior_variance, prior_mean / prior_variance
    if differences:
        spread = statistics.pvariance(differences) if len(differences) > 1 else 0.5
        variance = max(spread, outcome_variance_floor) / len(differences)
        precision += 1.0 / variance
        weighted += (sum(differences) / len(differences)) / variance
    return _phi((weighted / precision) * math.sqrt(precision))


def paired_sequential(rows: Iterable[Optional[PairedRow]], *, cases: int, prior_mean, prior_variance, accept, reject,
                      final_accept, healthy_loss_tolerance, outcome_variance_floor, terminal=False) -> dict:
    """Sequential gate. Rows are read one at a time; stop when the posterior probability of a positive gain
    is >= ``accept`` (promote) or <= ``reject``. ``cases`` is the panel size. The stop test runs only before
    a row is read, while fewer than ``cases`` rows (``None`` rows included) have been consumed, so a strong
    prior decides with no row and nothing is read ahead. A run that consumes every case is never stopped
    early and promotes at ``final_accept``; an early stop promotes at ``accept``.

    Healthy flips here are pass-to-fail over the healthy starts that passed before. An early promotion is provisional.
    """
    differences, before, after = [], [], []
    executions = assigned = incumbent = candidate = 0
    probability = posterior(prior_mean, prior_variance, differences, outcome_variance_floor)
    stopped = False
    source = iter(rows)
    consumed = 0
    while consumed < cases:
        # A terminal generation has no successor to verify a provisional promotion.
        if not terminal and (probability >= accept or probability <= reject):
            stopped = True
            break
        consumed += 1
        item = next(source, False)
        if item is False:
            break
        if item is None:
            executions += 1
            continue
        assigned += 1
        incumbent += int(bool(item["incumbent_verified"]))
        candidate += int(bool(item["candidate_verified"]))
        executions += item["executions"]
        before.extend(item["healthy_before"])
        after.extend(item["healthy_after"])
        differences.append(int(bool(item["candidate_verified"])) - int(bool(item["incumbent_verified"])))
        probability = posterior(prior_mean, prior_variance, differences, outcome_variance_floor)
    flipped = (sum(1 for was, now in zip(before, after) if was and not now) / max(1, sum(before))) if before else 0.0
    accepted = probability >= (accept if stopped else final_accept) and flipped <= healthy_loss_tolerance
    return _record("promote" if accepted else "reject", assigned, incumbent, candidate, flipped, probability,
                   executions, stopped and accepted, stopped)


def bias(residuals: list, untrusted_bias: float) -> float:
    """How far the forecasts overestimate deployment, with one standard error added."""
    if len(residuals) < 2:
        return untrusted_bias
    return max(0.0, sum(residuals) / len(residuals)) + statistics.pstdev(residuals) / math.sqrt(len(residuals))


def prior_variance(standard_error: float, bias: float, pool: int, replays_per_case: int):
    """``(variance, floored)``: ``standard_error ** 2 + bias ** 2``. A zero variance is replaced by that of the
    pool mean had one case's paired difference moved one grid step: (1/K)^2 (n-1)/n^3 for n > 1, else (1/K)^2."""
    variance = standard_error ** 2 + bias ** 2
    if variance > 0.0:
        return variance, False
    n, step = pool or 1, 1.0 / replays_per_case
    return (step ** 2 * (n - 1) / n ** 3 if n > 1 else step ** 2), True


def worth_testing(predicted_gain, standard_error, bias, min_signal) -> bool:
    """A candidate is tested only when its predicted gain reaches ``min_signal`` prior standard deviations."""
    return predicted_gain >= min_signal * math.sqrt(standard_error ** 2 + bias ** 2)


def rollback_probability(prior_mean, prior_variance, fresh: list, old: list) -> float:
    """Posterior probability that a provisional artifact's deployed rate beats the one it replaced, using a
    Beta-smoothed pooled rate for the variance. With no fresh or no old outcomes there is nothing to compare
    and 1.0 is returned, so a caller's rollback threshold is never crossed."""
    if not fresh or not old:
        return 1.0
    rate = (sum(fresh) + sum(old) + 1.0) / (len(fresh) + len(old) + 2.0)
    variance = rate * (1.0 - rate) * (1.0 / len(fresh) + 1.0 / len(old))
    precision = 1.0 / prior_variance + 1.0 / variance
    mean = (prior_mean / prior_variance + (sum(fresh) / len(fresh) - sum(old) / len(old)) / variance) / precision
    return _phi(mean * math.sqrt(precision))
