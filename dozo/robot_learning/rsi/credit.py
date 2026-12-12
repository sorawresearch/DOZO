"""Credit rules: which rule of the artifact a generation's edit slot goes to.

A ledger maps each rule name to a row of counts. Every credit rule reads the same
cases and differs only in what it charges a rule for.

- ``outcome`` charges every rule consulted in a case once per case and counts the
  case as a failure when the deployed correction did not succeed. A case with no
  deployment (no correction was submitted) is treated as not successful. Rules rank
  by failures / cases and only rules with at least one failure are eligible.
- ``forecast_miss`` charges a rule for every readout whose value fell outside the
  chosen forecast interval on a decision that consulted the rule.
- ``random`` spends the slot on a uniformly drawn open rule.

Ties go to the inherited priority order, then to the rule name.
"""

from dataclasses import dataclass
from typing import Callable

from .records import check_case


@dataclass(frozen=True)
class CreditRule:
    name: str
    needs: frozenset
    new_row: Callable[[], dict]
    add: Callable[[dict, str, dict], None]  # (row, rule name, case), called for every ledger rule
    score: Callable[[dict], "float | None"]  # None means not eligible
    pick: "Callable | None" = None  # optional override of select(ledger, priority, open_rules, rng)

    def empty(self, rules):
        return {name: self.new_row() for name in rules}

    def charge(self, ledger, case):
        """Add one handled case to the ledger. Rules absent from the ledger are not tracked."""
        check_case(case, needs=self.needs)
        for name, row in ledger.items():
            self.add(row, name, case)

    def scores(self, ledger):
        """Scores of the eligible rules only."""
        result = {}
        for name, row in ledger.items():
            value = self.score(row)
            if value is not None:
                result[name] = value
        return result

    def select(self, ledger, priority, open_rules, rng):
        """Return the rule that receives the edit slot, or None."""
        if not open_rules:
            return None
        if self.pick is not None:
            return self.pick(ledger, priority, open_rules, rng)
        eligible = {name: value for name, value in self.scores(ledger).items() if name in open_rules}
        if not eligible:
            return None
        order = {name: index for index, name in enumerate(priority)}
        return min(eligible, key=lambda name: (-eligible[name], order.get(name, len(order)), name))


def _consulted(case):
    return {name for decision in case["decisions"] for name in decision["consulted"]}


def _outcome_add(row, name, case):
    if name in _consulted(case):
        row["cases"] += 1
        row["failures"] += int(not (case["deployment"] or {}).get("success", False))


def _outcome_score(row):
    if row["cases"] > 0 and row["failures"] > 0:
        return row["failures"] / row["cases"]
    return None


def _miss_add(row, name, case):
    for decision in case["decisions"]:
        if name in decision["consulted"]:
            for readout in decision["readouts"]:
                if readout["value"] not in readout["chosen"]["interval"]:
                    row["forecast_misses"] += 1


def _miss_score(row):
    return float(row["forecast_misses"]) if row["forecast_misses"] > 0 else None


def _random_pick(ledger, priority, open_rules, rng):
    return rng.choice(sorted(open_rules))


BUILT_IN = {
    "outcome": CreditRule("outcome", frozenset(), lambda: {"cases": 0, "failures": 0},
                          _outcome_add, _outcome_score),
    "forecast_miss": CreditRule("forecast_miss", frozenset({"forecasts"}), lambda: {"forecast_misses": 0},
                                _miss_add, _miss_score),
    "random": CreditRule("random", frozenset(), dict, lambda row, name, case: None,
                         lambda row: None, _random_pick),
}


def register(rule):
    """Add a plug-in credit rule. Built-in names cannot be replaced."""
    if rule.name in BUILT_IN:
        raise ValueError(f"credit rule {rule.name!r} already exists")
    BUILT_IN[rule.name] = rule
