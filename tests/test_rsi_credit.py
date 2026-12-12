import random
import unittest

from dozo.robot_learning.rsi import credit


def case(consulted, success=True, readouts=()):
    return {"key": "k", "artifact": "0" * 64,
            "decisions": [{"action": {}, "consulted": list(consulted), "readouts": list(readouts)}],
            "submitted": success is not None,
            "deployment": None if success is None else {"success": success, "readings": []},
            "evidence": None}


class CreditTest(unittest.TestCase):
    def test_outcome_ranks_failure_rate(self):
        rule = credit.BUILT_IN["outcome"]
        ledger = rule.empty(("a", "b"))
        rule.charge(ledger, case(consulted=["a"], success=False))
        rule.charge(ledger, case(consulted=["a", "b"], success=True))
        self.assertEqual(rule.scores(ledger), {"a": 0.5})

    def test_outcome_counts_unsubmitted_case_as_failure(self):
        rule = credit.BUILT_IN["outcome"]
        ledger = rule.empty(("a",))
        rule.charge(ledger, case(consulted=["a", "a"], success=None))
        self.assertEqual(ledger["a"], {"cases": 1, "failures": 1})
        self.assertEqual(rule.scores(ledger), {"a": 1.0})

    def test_forecast_miss_counts_misses_of_consulted(self):
        rule = credit.BUILT_IN["forecast_miss"]
        ledger = rule.empty(("a", "b"))
        rule.charge(ledger, case(consulted=["b"], readouts=[
            {"stage": "attempt", "value": "x", "chosen": {"interval": ["y"]}, "rival": {"interval": ["x"]}}]))
        self.assertEqual(rule.scores(ledger), {"b": 1.0})
        self.assertEqual(rule.needs, frozenset({"forecasts"}))

    def test_ties_follow_priority_then_name(self):
        rule = credit.BUILT_IN["outcome"]
        ledger = {"a": {"cases": 2, "failures": 1}, "b": {"cases": 2, "failures": 1}}
        self.assertEqual(rule.select(ledger, ("b", "a"), ("a", "b"), random.Random(0)), "b")
        self.assertEqual(rule.select(ledger, (), ("a", "b"), random.Random(0)), "a")

    def test_empty_ledger_selects_nothing(self):
        rule = credit.BUILT_IN["outcome"]
        self.assertIsNone(rule.select(rule.empty(("a",)), ("a",), ("a",), random.Random(0)))

    def test_random_draws_from_open_rules_sorted(self):
        self.assertEqual(credit.BUILT_IN["random"].select({}, ("a", "b"), ("b", "a"), random.Random(1)),
                         random.Random(1).choice(["a", "b"]))
        self.assertIsNone(credit.BUILT_IN["random"].select({}, ("a",), (), random.Random(1)))

    def test_register(self):
        rule = credit.CreditRule("custom", frozenset(), lambda: {}, lambda row, name, case: None, lambda row: None)
        credit.register(rule)
        self.addCleanup(credit.BUILT_IN.pop, "custom")
        self.assertIs(credit.BUILT_IN["custom"], rule)


if __name__ == "__main__":
    unittest.main()
