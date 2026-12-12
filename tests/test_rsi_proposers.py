import unittest
from types import SimpleNamespace

from dozo.robot_learning.rsi import credit, plugins, proposers, records
from tests.test_rsi_plugins import DEFAULT, EXAMPLE_ENTRY


def streams(seed):
    return lambda purpose, *parts: records.stream(seed, purpose, "test", 0, *parts)


def build_library(plugin, artifact, count, seed=5):
    env = plugin.improver.environment(DEFAULT, streams(seed))
    library = []
    for index in range(count):
        key = f"k{index}"
        case = env.handle(artifact, key, streams(seed))
        if case is None:
            continue
        deployment = env.deploy(artifact, case, key, streams(seed))
        library.append(env.attach_deployment(case, deployment))
    return library


class ProposerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.plugin = plugins.load(EXAMPLE_ENTRY)
        cls.improver = cls.plugin.improver
        cls.incumbent = cls.improver.initial(DEFAULT)
        cls.priority = plugins.review_priority(cls.plugin, cls.incumbent)
        cls.library = build_library(cls.plugin, cls.incumbent, 30)
        cls.predictor = cls.improver.predictor(DEFAULT)

    def ledger(self, rule_name):
        rule = credit.BUILT_IN[rule_name]
        ledger = rule.empty(sorted(self.improver.grammar(self.incumbent)))
        for case in self.library:
            rule.charge(ledger, case)
        return rule, ledger

    def test_edit_key_ignores_order_and_names_the_edit(self):
        a = proposers.edit_key((("x", 1), ("y", "b")))
        self.assertEqual(a, proposers.edit_key((("y", "b"), ("x", 1))))
        self.assertNotEqual(a, proposers.edit_key((("x", 2), ("y", "b"))))

    def test_empty_ledger_returns_none(self):
        rule = credit.BUILT_IN["outcome"]
        ledger = rule.empty(sorted(self.improver.grammar(self.incumbent)))
        self.assertIsNone(proposers.single_rule(self.plugin, self.incumbent, ledger, rule, self.priority,
                                                frozenset(), streams(1)))

    def test_single_rule_edits_one_rule_and_never_returns_a_rejected_edit(self):
        rule, ledger = self.ledger("random")
        rejected = set()
        seen = []
        for _ in range(60):
            found = proposers.single_rule(self.plugin, self.incumbent, ledger, rule, self.priority,
                                          frozenset(rejected), streams(len(rejected)))
            if found is None:
                break
            self.assertEqual(len(found.changed), 1)
            self.assertNotIn(proposers.edit_key(found.changed), rejected)
            name, option = found.changed[0]
            self.assertEqual(found.artifact, self.improver.apply(self.incumbent, name, option))
            self.assertIsNone(found.predicted_gain)
            seen.append(found.changed[0])
            rejected.add(proposers.edit_key(found.changed))
        every = sum(len(v) for v in self.improver.grammar(self.incumbent).values())
        self.assertEqual(len(seen), every)
        self.assertEqual(len(set(map(repr, seen))), every)

    def test_single_rule_draws_rule_and_option_from_distinct_streams(self):
        rule, ledger = self.ledger("random")
        calls = []

        def recording(purpose, *parts):
            calls.append((purpose, *parts))
            return streams(3)(purpose, *parts)

        found = proposers.single_rule(self.plugin, self.incumbent, ledger, rule, self.priority,
                                      frozenset(), recording)
        self.assertEqual(calls, [("select",), ("propose", found.changed[0][0])])

    def test_single_rule_with_a_predictor_takes_the_best_predicted_option(self):
        rule, ledger = self.ledger("random")
        found = proposers.single_rule(self.plugin, self.incumbent, ledger, rule, self.priority, frozenset(),
                                      streams(3), predictor=self.predictor, library=self.library)
        name = found.changed[0][0]
        gains = {option: self.predictor.gain(self.improver.apply(self.incumbent, name, option), self.incumbent,
                                             self.library, streams(3))[0]
                 for option in self.improver.grammar(self.incumbent)[name]}
        self.assertEqual(found.predicted_gain, max(gains.values()))
        self.assertEqual(found.changed[0][1], max(gains, key=gains.get))
        self.assertIsNotNone(found.standard_error)
        none = proposers.single_rule(self.plugin, self.incumbent, ledger, rule, self.priority, frozenset(),
                                     streams(3), predictor=self.predictor, library=self.library,
                                     min_predicted_gain=10.0)
        self.assertIsNone(none)

    def test_search_scores_a_json_null_option(self):
        improver = SimpleNamespace(grammar=lambda artifact: {"r": [None]},
                                   apply=lambda artifact, rule, option: {rule: option})
        predictor = SimpleNamespace(gain=lambda *args: (1.0, 0.0))
        found = proposers.search(SimpleNamespace(improver=improver), {"r": 1}, set(), streams(1),
                                 predictor, self.library, shortlist_cases=1, shortlist=1, min_predicted_gain=0)
        self.assertEqual(found.changed, (("r", None),))
        self.assertEqual(found.artifact, {"r": None})

    def test_search_refuses_an_oversized_grammar_before_applying_edits(self):
        improver = SimpleNamespace(grammar=lambda artifact: {f"r{i}": [1, 2, 3] for i in range(12)},
                                   apply=lambda *args: self.fail("applied an edit before checking the search size"))
        with self.assertRaisesRegex(ValueError, "search.*65535"):
            proposers.search(SimpleNamespace(improver=improver), {}, set(), streams(1), self.predictor,
                             self.library, shortlist_cases=1, shortlist=8, min_predicted_gain=0)

    def test_search_keeps_the_earliest_ties_in_both_passes(self):
        improver = SimpleNamespace(grammar=lambda artifact: {"r": list(range(100))},
                                   apply=lambda artifact, rule, option: {rule: option})
        full, considered = [], []

        def gain(artifact, incumbent, library, streams):
            option = artifact["r"]
            if len(library) == 1:
                return 3.0 if option == 11 else option % 3, 0.0
            full.append(option)
            return 1.0, 0.0

        found = proposers.search(SimpleNamespace(improver=improver), {}, {proposers.edit_key((("r", 2),))},
                                 streams(1), SimpleNamespace(gain=gain), self.library, shortlist_cases=1,
                                 shortlist=3, min_predicted_gain=0, considered=considered)
        self.assertEqual(full, [11, 5, 8])
        self.assertEqual(found.artifact, {"r": 5})
        self.assertEqual([row["changed"] for row in considered], [[["r", i]] for i in (5, 8, 11)])

    def test_search_skips_only_explicitly_incompatible_combinations(self):
        def apply(artifact, rule, option):
            if artifact.get("a") and rule == "b":
                raise failure
            return {**artifact, rule: option}

        improver = SimpleNamespace(grammar=lambda artifact: {"a": [True], "b": [True]}, apply=apply)
        predictor = SimpleNamespace(gain=lambda *args: (1.0, 0.0))
        args = (SimpleNamespace(improver=improver), {}, set(), streams(1), predictor, self.library, 1, 8, 0)
        failure = proposers.IncompatibleEdit("mutually exclusive")
        considered = []
        found = proposers.search(*args, considered=considered)
        self.assertEqual(found.artifact, {"b": True})
        self.assertEqual([row["changed"] for row in considered], [[["b", True]], [["a", True]]])
        failure = ValueError("plug-in failure")
        with self.assertRaisesRegex(ValueError, "plug-in failure"):
            proposers.search(*args)

    def test_search_returns_the_highest_predicted_gain(self):
        found = proposers.search(self.plugin, self.incumbent, frozenset(), streams(2), self.predictor,
                                 self.library, shortlist_cases=10, shortlist=20, min_predicted_gain=-1.0)
        best = max(self.predictor.gain(candidate, self.incumbent, self.library, streams(2))[0]
                   for candidate in self.reachable())
        self.assertAlmostEqual(found.predicted_gain, best)
        self.assertTrue(found.changed)
        rejected = frozenset({proposers.edit_key(found.changed)})
        again = proposers.search(self.plugin, self.incumbent, rejected, streams(2), self.predictor,
                                 self.library, shortlist_cases=10, shortlist=20, min_predicted_gain=-1.0)
        self.assertNotEqual(proposers.edit_key(again.changed), proposers.edit_key(found.changed))

    def reachable(self):
        import itertools
        grammar = self.improver.grammar(self.incumbent)
        names = sorted(grammar)
        for options in itertools.product(*[[None, *grammar[n]] for n in names]):
            candidate, edited = self.incumbent, False
            for name, option in zip(names, options):
                if option is not None:
                    candidate, edited = self.improver.apply(candidate, name, option), True
            if edited:
                yield candidate

    def test_search_reports_its_shortlist_best_first_without_changing_the_result(self):
        considered = []
        found = proposers.search(self.plugin, self.incumbent, frozenset(), streams(2), self.predictor,
                                 self.library, shortlist_cases=10, shortlist=3, min_predicted_gain=-1.0,
                                 considered=considered)
        plain = proposers.search(self.plugin, self.incumbent, frozenset(), streams(2), self.predictor,
                                 self.library, shortlist_cases=10, shortlist=3, min_predicted_gain=-1.0)
        self.assertEqual((found.changed, found.predicted_gain), (plain.changed, plain.predicted_gain))
        self.assertEqual(len(considered), 3)
        self.assertEqual(considered[0]["changed"], [list(pair) for pair in found.changed])
        self.assertEqual(considered[0]["predicted_gain"], found.predicted_gain)
        gains = [entry["predicted_gain"] for entry in considered]
        self.assertEqual(gains, sorted(gains, reverse=True))
        for entry in considered:
            artifact = self.incumbent
            for rule, option in entry["changed"]:
                artifact = self.improver.apply(artifact, rule, option)
            self.assertAlmostEqual(entry["predicted_gain"],
                                   self.predictor.gain(artifact, self.incumbent, self.library, streams(2))[0])
        below = []
        self.assertIsNone(proposers.search(self.plugin, self.incumbent, frozenset(), streams(2), self.predictor,
                                           self.library, 10, 3, 10.0, considered=below))
        self.assertEqual(below, considered)

    def test_single_rule_reports_the_options_it_scored(self):
        rule, ledger = self.ledger("random")
        considered = []
        found = proposers.single_rule(self.plugin, self.incumbent, ledger, rule, self.priority, frozenset(),
                                      streams(3), predictor=self.predictor, library=self.library,
                                      considered=considered)
        name = found.changed[0][0]
        self.assertEqual(sorted(option for (_, option), in (e["changed"] for e in considered)),
                         sorted(self.improver.grammar(self.incumbent)[name]))
        self.assertEqual(considered[0]["changed"], [[name, found.changed[0][1]]])
        drawn = []
        proposers.single_rule(self.plugin, self.incumbent, ledger, rule, self.priority, frozenset(), streams(3),
                              considered=drawn)
        self.assertEqual(drawn, [])

    def test_search_returns_none_below_the_minimum_gain(self):
        self.assertIsNone(proposers.search(self.plugin, self.incumbent, frozenset(), streams(2), self.predictor,
                                           self.library, 10, 20, 10.0))

    def test_search_needs_a_predictor(self):
        with self.assertRaisesRegex(ValueError, "search needs a predictor"):
            proposers.search(self.plugin, self.incumbent, frozenset(), streams(2), None, self.library, 10, 20, 0.0)


if __name__ == "__main__":
    unittest.main()
