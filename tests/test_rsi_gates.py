import math
import statistics
import unittest

from dozo.robot_learning.rsi import gates


def row(incumbent, candidate, before=(True,), after=(True,), executions=1):
    return {"incumbent_verified": incumbent, "candidate_verified": candidate,
            "healthy_before": list(before), "healthy_after": list(after), "executions": executions}


def iter_that_fails_if_read():
    raise AssertionError("a row was read")
    yield  # pragma: no cover


SEQ = dict(cases=5, prior_mean=0.5, prior_variance=0.001, accept=0.95, reject=0.05, final_accept=0.8,
           healthy_loss_tolerance=0.0, outcome_variance_floor=0.05)


class FixedGateTest(unittest.TestCase):
    def test_fixed_needs_locked_margins(self):
        with self.assertRaises(gates.UnlockedThreshold):
            gates.paired_fixed([], gain_margin=None, healthy_loss_tolerance=0.0)
        with self.assertRaises(gates.UnlockedThreshold):
            gates.paired_fixed([], gain_margin=0.0, healthy_loss_tolerance=None)

    def test_fixed_promotes_on_margin(self):
        rows = [row(False, True)] * 3 + [row(True, True)]
        out = gates.paired_fixed(rows, gain_margin=0.5, healthy_loss_tolerance=0.0)
        self.assertEqual(out["decision"], "promote")
        self.assertEqual((out["assigned"], out["incumbent"], out["candidate"], out["executions"]), (4, 1, 4, 4))
        self.assertIsNone(out["probability"])
        self.assertFalse(out["provisional"])
        self.assertFalse(out["stopped_early"])

    def test_fixed_rejects_below_margin(self):
        rows = [row(True, False)] * 3 + [row(True, True)]
        self.assertEqual(gates.paired_fixed(rows, gain_margin=0.0, healthy_loss_tolerance=0.0)["decision"], "reject")

    def test_fixed_rejects_healthy_loss(self):
        rows = [row(False, True, before=(True, True), after=(True, False))]
        out = gates.paired_fixed(rows, gain_margin=0.0, healthy_loss_tolerance=0.2)
        self.assertEqual(out["healthy_flipped"], 0.5)
        self.assertEqual(out["decision"], "reject")

    def test_fixed_flip_is_over_all_starts(self):
        rows = [row(False, True, before=(True, False, False, False), after=(False, False, False, False))]
        self.assertEqual(gates.paired_fixed(rows, gain_margin=0.0, healthy_loss_tolerance=1.0)["healthy_flipped"], 0.25)

    def test_fixed_no_assigned_is_skip(self):
        out = gates.paired_fixed([None, None], gain_margin=0.0, healthy_loss_tolerance=0.0)
        self.assertEqual((out["decision"], out["assigned"], out["executions"]), ("skip", 0, 2))


class SequentialGateTest(unittest.TestCase):
    def test_stops_before_any_row_with_strong_prior(self):
        out = gates.paired_sequential(iter_that_fails_if_read(), **SEQ)
        self.assertEqual((out["decision"], out["assigned"], out["stopped_early"], out["provisional"]),
                         ("promote", 0, True, True))

    def test_stops_to_reject_with_negative_prior(self):
        out = gates.paired_sequential(iter_that_fails_if_read(), **{**SEQ, "prior_mean": -0.5})
        self.assertEqual((out["decision"], out["stopped_early"], out["provisional"]), ("reject", True, False))

    def test_full_run_uses_final_accept(self):
        cfg = {**SEQ, "prior_mean": 0.0, "prior_variance": 1.0}
        rows = [row(False, True, executions=3)] * 3
        out = gates.paired_sequential(iter(rows), **{**cfg, "accept": 1.0, "reject": 0.0})
        self.assertEqual((out["decision"], out["assigned"], out["executions"], out["stopped_early"]),
                         ("promote", 3, 9, False))
        self.assertFalse(out["provisional"])

    def test_none_rows_cost_one_execution(self):
        cfg = {**SEQ, "prior_mean": 0.0, "prior_variance": 1.0, "accept": 1.0, "reject": 0.0}
        out = gates.paired_sequential(iter([None, row(False, True, executions=2)]), **cfg)
        self.assertEqual((out["assigned"], out["executions"]), (1, 3))

    def test_healthy_flip_blocks_promotion(self):
        cfg = {**SEQ, "prior_mean": 0.0, "prior_variance": 1.0, "accept": 1.0, "reject": 0.0}
        rows = [row(False, True, before=(True, False), after=(False, False))] * 3
        out = gates.paired_sequential(iter(rows), **cfg)
        self.assertEqual(out["healthy_flipped"], 1.0)
        self.assertEqual(out["decision"], "reject")

    def test_last_row_crossing_accept_is_not_early(self):
        cfg = {**SEQ, "cases": 1, "prior_mean": 0.0, "prior_variance": 1.0, "accept": 0.85, "reject": 0.0}
        out = gates.paired_sequential(iter([row(False, True)]), **cfg)
        self.assertGreaterEqual(out["probability"], 0.85)
        self.assertEqual((out["decision"], out["assigned"], out["stopped_early"], out["provisional"]),
                         ("promote", 1, False, False))

    def test_stop_after_k_rows_leaves_rest_unread(self):
        def rows():
            yield row(False, True)
            yield row(False, True)
            raise AssertionError("row 3 was read")
        cfg = {**SEQ, "cases": 5, "prior_mean": 0.0, "prior_variance": 1.0, "accept": 0.9, "reject": 0.0}
        out = gates.paired_sequential(rows(), **cfg)
        self.assertEqual((out["decision"], out["assigned"], out["stopped_early"], out["provisional"]),
                         ("promote", 2, True, True))

    def test_posterior_matches_the_closed_form(self):
        var = max(statistics.pvariance([1, 0, 1]), 0.05) / 3
        precision = 1 / 0.04 + 1 / var
        weighted = 0.1 / 0.04 + (2 / 3) / var
        expected = 0.5 * (1 + math.erf((weighted / precision) * math.sqrt(precision) / math.sqrt(2)))
        self.assertAlmostEqual(gates.posterior(0.1, 0.04, [1, 0, 1], 0.05), expected, places=12)

    def test_single_difference_uses_half_spread(self):
        var = 0.5 / 1
        precision = 1 / 0.04 + 1 / var
        weighted = 0.1 / 0.04 + 1 / var
        expected = 0.5 * (1 + math.erf((weighted / precision) * math.sqrt(precision) / math.sqrt(2)))
        self.assertAlmostEqual(gates.posterior(0.1, 0.04, [1], 0.05), expected, places=12)


class BiasAndVarianceTest(unittest.TestCase):
    def test_bias_untrusted_below_two(self):
        self.assertEqual(gates.bias([0.3], 0.5), 0.5)
        self.assertEqual(gates.bias([], 0.5), 0.5)

    def test_bias_formula(self):
        r = [0.2, 0.4]
        self.assertAlmostEqual(gates.bias(r, 0.5), 0.3 + 0.1 / math.sqrt(2))
        self.assertAlmostEqual(gates.bias([-0.2, -0.4], 0.5), statistics.pstdev([-0.2, -0.4]) / math.sqrt(2))

    def test_prior_variance(self):
        self.assertEqual(gates.prior_variance(0.1, 0.2, pool=10, replays_per_case=4), (0.1 ** 2 + 0.2 ** 2, False))

    def test_zero_variance_floor(self):
        self.assertEqual(gates.prior_variance(0.0, 0.0, pool=10, replays_per_case=4), ((1 / 4) ** 2 * 9 / 1000, True))
        self.assertEqual(gates.prior_variance(0.0, 0.0, pool=1, replays_per_case=4), ((1 / 4) ** 2, True))

    def test_worth_testing(self):
        self.assertTrue(gates.worth_testing(0.6, 0.3, 0.4, 1.0))
        self.assertFalse(gates.worth_testing(0.4, 0.3, 0.4, 1.0))


class RollbackTest(unittest.TestCase):
    def test_low_when_fresh_worse(self):
        self.assertLess(gates.rollback_probability(0.1, 0.01, [0.0] * 10, [1.0] * 10), 0.2)

    def test_high_when_fresh_better(self):
        self.assertGreater(gates.rollback_probability(0.1, 0.01, [1.0] * 10, [0.0] * 10), 0.8)

    def test_matches_the_closed_form(self):
        fresh, old = [1.0, 0.0, 1.0], [0.0, 1.0]
        rate = (3 + 1.0) / (5 + 2.0)
        var = rate * (1 - rate) * (1 / 3 + 1 / 2)
        prec = 1 / 0.04 + 1 / var
        mean = (0.1 / 0.04 + (2 / 3 - 0.5) / var) / prec
        expected = 0.5 * (1 + math.erf(mean * math.sqrt(prec) / math.sqrt(2)))
        self.assertAlmostEqual(gates.rollback_probability(0.1, 0.04, fresh, old), expected, places=12)

    def test_no_comparison_never_rolls_back(self):
        self.assertEqual(gates.rollback_probability(0.1, 0.04, [], [1.0]), 1.0)
        self.assertEqual(gates.rollback_probability(0.1, 0.04, [1.0], []), 1.0)


if __name__ == "__main__":
    unittest.main()
