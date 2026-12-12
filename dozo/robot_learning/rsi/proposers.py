"""Proposers: turn the incumbent artifact and its credit into one candidate edit.

Improver side. This module never imports the gate or an evaluator.

An edit is a ``(rule, option)`` pair of the plug-in's grammar. Rejected edits are kept as edit keys
(:func:`edit_key`), not artifact digests, because the review priority lives inside the artifact and an
adjusted incumbent changes every candidate's digest.

``streams(purpose, *parts) -> random.Random`` is bound by the loop to (seed, stream key, generation).

``considered``, when a list is given, receives every edit the proposer scored with the predictor on the whole
library, best first (ties in scoring order), as ``{changed, predicted_gain, standard_error}`` with ``changed``
as ``[[rule, option], ...]``. It is filled whether or not an edit is returned, and it never changes the result.
"""

import itertools
from dataclasses import dataclass

from . import records


@dataclass(frozen=True)
class Candidate:
    artifact: dict
    changed: tuple  # ((rule, option), ...) in which the artifact differs from the incumbent
    predicted_gain: "float | None" = None
    standard_error: "float | None" = None


def edit_key(changed):
    """Stable identity of an edit: the digest of its sorted ``(rule, option)`` pairs."""
    pairs = sorted(([rule, option] for rule, option in changed), key=records.canonical)
    return records.digest(pairs)


def _open_options(plugin, incumbent, rejected):
    grammar = plugin.improver.grammar(incumbent)
    return {rule: [option for option in options if edit_key(((rule, option),)) not in rejected]
            for rule, options in grammar.items()}


def _scored(gain, error, changed):
    return {"changed": [[rule, option] for rule, option in changed], "predicted_gain": gain,
            "standard_error": error}


def _rank(considered, scored):
    """Append ``(gain, position, entry)`` triples to ``considered`` best first."""
    if considered is not None:
        considered.extend(entry for _, _, entry in sorted(scored, key=lambda item: (-item[0], item[1])))


def single_rule(plugin, incumbent, ledger, credit_rule, priority, rejected, streams,
                predictor=None, library=(), min_predicted_gain=None, considered=None):
    """One edit to the rule that credit selects, or None when no rule is open or eligible.

    Without a predictor the option is drawn from ``streams("propose", rule)``. With one, the option is the
    best predicted over ``library`` (ties go to the grammar's order)."""
    options = {rule: found for rule, found in _open_options(plugin, incumbent, rejected).items() if found}
    rule = credit_rule.select(ledger, priority, set(options), streams("select"))
    if rule is None:
        return None
    if predictor is None:
        option = streams("propose", rule).choice(options[rule])
        return Candidate(plugin.improver.apply(incumbent, rule, option), ((rule, option),))
    if not library:
        return None
    best, scored = None, []
    for position, option in enumerate(options[rule]):
        artifact = plugin.improver.apply(incumbent, rule, option)
        gain, error = predictor.gain(artifact, incumbent, list(library), streams)
        scored.append((gain, position, _scored(gain, error, ((rule, option),))))
        if best is None or gain > best[0]:
            best = (gain, error, artifact, option)
    _rank(considered, scored)
    gain, error, artifact, option = best
    if min_predicted_gain is not None and gain < min_predicted_gain:
        return None
    return Candidate(artifact, ((rule, option),), gain, error)


def _reachable(plugin, incumbent):
    """Every edited artifact the grammar reaches (one option or no change per rule), in a fixed order."""
    grammar = plugin.improver.grammar(incumbent)
    names = sorted(grammar)
    unchanged = object()
    for options in itertools.product(*[[unchanged, *grammar[name]] for name in names]):
        changed = tuple((name, option) for name, option in zip(names, options) if option is not unchanged)
        if not changed:
            continue
        artifact = incumbent
        for name, option in changed:
            artifact = plugin.improver.apply(artifact, name, option)
        yield artifact, changed


def search(plugin, incumbent, rejected, streams, predictor, library, shortlist_cases, shortlist,
           min_predicted_gain, considered=None):
    """The reachable edit with the highest predicted gain on the whole library, or None.

    Every reachable artifact is scored on the last ``shortlist_cases`` cases, the best ``shortlist`` are scored
    on all of them. Ties go to enumeration position."""
    if predictor is None:
        raise ValueError("search needs a predictor")
    library = list(library)
    if not library:
        return None
    recent = library[-shortlist_cases:]
    ranked = []
    for position, (artifact, changed) in enumerate(_reachable(plugin, incumbent)):
        if edit_key(changed) in rejected:
            continue
        gain, _ = predictor.gain(artifact, incumbent, recent, streams)
        ranked.append((-gain, position, artifact, changed))
    scored = []
    for _, position, artifact, changed in sorted(ranked, key=lambda item: item[:2])[:shortlist]:
        gain, error = predictor.gain(artifact, incumbent, library, streams)
        scored.append((-gain, position, error, artifact, changed))
    _rank(considered, [(-negative, position, _scored(-negative, error, changed))
                       for negative, position, error, _, changed in scored])
    if not scored:
        return None
    negative, _, error, artifact, changed = min(scored, key=lambda item: item[:2])
    if -negative < min_predicted_gain:
        return None
    return Candidate(artifact, changed, -negative, error)
