import ast
import copy
import itertools
import os
import tempfile
import time
import types
import unittest
from pathlib import Path
from unittest import mock

from dozo.robot_learning.rsi import credit, plugins, profile, records
from tests.test_rsi_profile import EXAMPLE_ENTRY

DEFAULT = {"difficulty": "default"}
EXAMPLE_DIR = Path(__file__).resolve().parents[1] / "dozo" / "robot_learning" / "rsi" / "example"
HIDDEN = {"hidden_device", "misalignment", "Device", "DIFFICULTY"}


def streams(seed):
    return lambda purpose, *parts: records.stream(seed, purpose, "test", 0, *parts)


def checks(evaluator, artifact, params, seed, count):
    return [evaluator.development_check(artifact, f"dev-{index}", streams(seed), params) for index in range(count)]


def verified_rate(rows):
    assigned = [row for row in rows if row is not None]
    return sum(row["verified"] for row in assigned) / len(assigned)


def reachable(improver, artifact):
    """Every artifact the grammar reaches from ``artifact``, one option per rule."""
    names = sorted(improver.grammar(artifact))
    choices = [[artifact["rules"][name], *improver.grammar(artifact)[name]] for name in names]
    found = []
    for options in itertools.product(*choices):
        candidate = artifact
        for name, option in zip(names, options):
            candidate = improver.apply(candidate, name, option)
        found.append(candidate)
    return found


def target_names(path):
    """Names a module takes from the example's target module."""
    tree = ast.parse(path.read_text())
    names = {node.attr for node in ast.walk(tree)
             if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name) and node.value.id == "target"}
    for node in ast.walk(tree):
        if isinstance(node, ast.ImportFrom) and node.module and node.module.endswith("target"):
            names.update(alias.name for alias in node.names)
    return names


def check_boundary(test, entry):
    plugin = plugins.load(entry)
    imported = plugins.improver_imports(entry["module"])
    test.assertNotIn(plugin.evaluator_module, imported)
    test.assertNotIn(plugins.GATES, imported)
    plugins.load_evaluator(plugin)


class SiteCatalogTest(unittest.TestCase):
    def test_registered_plugins(self):
        """Check the actual catalog, optionally requiring a new plug-in from an explicit site file."""
        catalog = os.environ.get("DOZO_TEST_RSI_CATALOG")
        if catalog:
            document, _ = profile._read(profile.SOURCE.read_bytes(), Path(catalog).read_bytes())
        else:
            document = profile.load()
        expected = os.environ.get("DOZO_TEST_RSI_PLUGIN")
        if expected:
            self.assertIn(expected, [entry["id"] for entry in document["plugins"]])
        for entry in document["plugins"]:
            with self.subTest(plugin=entry["id"]):
                check_boundary(self, entry)


class ContractTest(unittest.TestCase):
    def test_example_loads_and_runs_a_case(self):
        plugin = plugins.load(EXAMPLE_ENTRY)
        artifact = plugin.improver.initial({"difficulty": "default"})
        env = plugin.improver.environment({"difficulty": "default"}, streams(7))
        cases = [env.handle(artifact, f"k{i}", streams(7)) for i in range(40)]
        self.assertTrue(any(c is not None for c in cases))
        for c in cases:
            if c is not None:
                records.check_case(c, needs=frozenset({"forecasts"}))

    def test_improver_never_imports_evaluator_or_gates(self):
        check_boundary(self, EXAMPLE_ENTRY)

    def test_load_rejects_incomplete_module(self):
        with self.assertRaises(ValueError):
            plugins.load({**EXAMPLE_ENTRY, "module": "dozo.robot_learning.rsi.records"})

    def test_load_rejects_module_outside_robot_learning(self):
        with self.assertRaises(ValueError):
            plugins.load({**EXAMPLE_ENTRY, "module": "json"})

    def test_load_rejects_entry_that_claims_more_than_the_module(self):
        with self.assertRaises(ValueError):
            plugins.load({**EXAMPLE_ENTRY, "credit": ["outcome", "decision_linked"]})
        with self.assertRaises(ValueError):
            plugins.load({**EXAMPLE_ENTRY, "proposers": ["language_model"]})
        with self.assertRaises(ValueError):
            plugins.load({**EXAMPLE_ENTRY, "artifact_kind": "program_v1"})

    def test_load_keeps_the_entry_and_names_the_evaluator(self):
        plugin = plugins.load(EXAMPLE_ENTRY)
        self.assertEqual(plugin.entry, EXAMPLE_ENTRY)
        self.assertEqual(plugin.evaluator_module, "dozo.robot_learning.rsi.example.evaluator")
        self.assertEqual(plugin.improver.ARTIFACT_KIND, "rule_table_v1")
        self.assertEqual(plugin.improver.CREDIT, ("outcome", "forecast_miss", "random"))
        self.assertEqual(plugin.improver.PROPOSERS, ("single_rule", "search"))

    def test_load_evaluator_needs_development_check(self):
        plugin = plugins.load(EXAMPLE_ENTRY)
        self.assertTrue(callable(plugins.load_evaluator(plugin).development_check))
        broken = plugins.Plugin(entry=EXAMPLE_ENTRY, improver=plugin.improver,
                                evaluator_module="dozo.robot_learning.rsi.records")
        with self.assertRaises(ValueError):
            plugins.load_evaluator(broken)

    def test_import_walk_follows_relative_and_parent_imports(self):
        imported = plugins.improver_imports("dozo.robot_learning.rsi.example.evaluator")
        for name in ("dozo.robot_learning.rsi.example.improver", "dozo.robot_learning.rsi.example.target",
                     "dozo.robot_learning.rsi.example", "dozo.robot_learning.rsi.records", "dozo"):
            self.assertIn(name, imported)
        self.assertNotIn("dozo.robot_learning.rsi.example.evaluator", imported)

    def test_import_walk_counts_lazy_imports_only_inside_the_plugin(self):
        files = {
            "dozo/__init__.py": "",
            "dozo/core/__init__.py": "",
            "dozo/core/helper.py": "def later():\n    from dozo.robot_learning.rsi import gates\n",
            "dozo/robot_learning/__init__.py": "",
            "dozo/robot_learning/rsi/__init__.py": "",
            "dozo/robot_learning/rsi/gates.py": "",
            "dozo/robot_learning/fake/__init__.py": "",
            "dozo/robot_learning/fake/evaluator.py": "",
            "dozo/robot_learning/fake/improver.py": "from dozo.core import helper\n\n\n"
                                                    "def later():\n    from . import evaluator\n",
        }
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            for name, text in files.items():
                (root / name).parent.mkdir(parents=True, exist_ok=True)
                (root / name).write_text(text)
            with mock.patch.object(plugins, "_root", return_value=root):
                imported = plugins.improver_imports("dozo.robot_learning.fake.improver")
                with self.assertRaises(ValueError):
                    plugins.improver_imports("dozo.robot_learning.fake.missing")
        self.assertIn("dozo.robot_learning.fake.evaluator", imported)
        self.assertIn("dozo.core.helper", imported)
        self.assertNotIn("dozo.robot_learning.rsi.gates", imported)

    def test_review_priority_comes_from_the_artifact_or_the_grammar(self):
        plugin = plugins.load(EXAMPLE_ENTRY)
        artifact = plugin.improver.initial(DEFAULT)
        self.assertEqual(plugins.review_priority(plugin, artifact), tuple(artifact["priority"]))
        bare = types.ModuleType("bare")
        bare.grammar = lambda artifact: {"zeta": ["b"], "alpha": ["c"]}
        fallback = plugins.Plugin(entry={}, improver=bare, evaluator_module="unused")
        self.assertEqual(plugins.review_priority(fallback, {}), ("alpha", "zeta"))


class ExampleTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.plugin = plugins.load(EXAMPLE_ENTRY)
        cls.improver = cls.plugin.improver
        cls.evaluator = plugins.load_evaluator(cls.plugin)
        cls.initial = cls.improver.initial(DEFAULT)

    def test_grammar_has_four_to_six_rules_with_two_or_three_options(self):
        grammar = self.improver.grammar(self.initial)
        self.assertTrue(4 <= len(grammar) <= 6)
        for name, alternatives in grammar.items():
            self.assertIn(len(alternatives) + 1, (2, 3))
            self.assertNotIn(self.initial["rules"][name], alternatives)
        edited = self.improver.apply(self.initial, "check_other_side", "check")
        self.assertEqual(edited["rules"]["check_other_side"], "check")
        self.assertEqual(self.initial["rules"]["check_other_side"], "skip")
        with self.assertRaises(ValueError):
            self.improver.apply(self.initial, "check_other_side", "sometimes")
        self.assertEqual(self.improver.label(self.initial), "payload/skip/switch/once/submit")

    def test_cases_deployments_and_checks_are_deterministic_given_streams(self):
        def run(seed):
            env = self.improver.environment(DEFAULT, streams(seed))
            cases, outcomes = [], []
            for index in range(20):
                case = env.handle(self.initial, f"k{index}", streams(seed))
                cases.append(case)
                outcomes.append(None if case is None else env.deploy(self.initial, case, f"k{index}", streams(seed)))
            rows = checks(self.evaluator, self.initial, DEFAULT, seed, 20)
            return records.canonical([cases, outcomes, rows])

        self.assertEqual(run(7), run(7))
        self.assertNotEqual(run(7), run(8))

    def test_case_has_forecasts_but_no_pivotal(self):
        env = self.improver.environment(DEFAULT, streams(7))
        checking = self.improver.apply(self.initial, "check_other_side", "check")
        case = env.handle(checking, "k0", streams(7))
        records.check_case(case, needs=frozenset({"forecasts"}))
        self.assertEqual(case["artifact"], records.digest(checking))
        self.assertTrue(any(decision["readouts"] for decision in case["decisions"]))
        with self.assertRaises(ValueError):
            records.check_case(case, needs=frozenset({"pivotal"}))

    def test_attach_deployment_adds_readouts_without_changing_the_input(self):
        env = self.improver.environment(DEFAULT, streams(7))
        attached_any = False
        for index in range(20):
            case = env.handle(self.initial, f"k{index}", streams(7))
            if case is None:
                continue
            before = copy.deepcopy(case)
            deployment = env.deploy(self.initial, case, f"k{index}", streams(7))
            attached = env.attach_deployment(case, deployment)
            self.assertEqual(case, before)
            records.check_case(attached, needs=frozenset({"forecasts"}))
            self.assertEqual(attached["deployment"], deployment)
            added = [readout for readout in attached["decisions"][-1]["readouts"] if readout["stage"] == "deployment"]
            self.assertEqual([readout["value"] for readout in added],
                             [reading["value"] for reading in deployment["readings"]])
            for readout in added:
                self.assertEqual({"stage", "value", "reading_mm", "chosen", "rival"}, set(readout))
            attached_any = attached_any or bool(added)
        self.assertTrue(attached_any)

    def test_initial_artifact_charges_deployment_forecast_misses(self):
        rule = credit.BUILT_IN["forecast_miss"]
        ledger = rule.empty(self.improver.grammar(self.initial))
        env = self.improver.environment(DEFAULT, streams(13))
        for index in range(200):
            case = env.handle(self.initial, f"k{index}", streams(13))
            if case is not None:
                deployment = env.deploy(self.initial, case, f"k{index}", streams(13))
                rule.charge(ledger, env.attach_deployment(case, deployment))
        self.assertGreater(sum(row["forecast_misses"] for row in ledger.values()), 0)
        self.assertTrue(rule.scores(ledger))

    def test_checking_the_other_side_raises_the_verified_rate(self):
        candidate = self.improver.apply(self.initial, "check_other_side", "check")
        before = verified_rate(checks(self.evaluator, self.initial, DEFAULT, 11, 200))
        after = verified_rate(checks(self.evaluator, candidate, DEFAULT, 11, 200))
        self.assertGreaterEqual(after - before, 0.15)

    def test_none_difficulty_never_fails(self):
        params = {"difficulty": "none"}
        env = self.improver.environment(params, streams(3))
        for index in range(100):
            self.assertIsNone(env.handle(self.initial, f"k{index}", streams(3)))
        self.assertEqual(checks(self.evaluator, self.initial, params, 3, 100), [None] * 100)

    def test_development_rows_pair_on_the_key(self):
        params = {"difficulty": "hard"}
        candidate = self.improver.apply(self.initial, "check_other_side", "check")
        incumbent_rows = checks(self.evaluator, self.initial, params, 5, 200)
        candidate_rows = checks(self.evaluator, candidate, params, 5, 200)
        self.assertIn(None, incumbent_rows)
        self.assertEqual([row is None for row in incumbent_rows], [row is None for row in candidate_rows])
        for row in incumbent_rows + candidate_rows:
            if row is not None:
                self.assertEqual(set(row), {"verified", "healthy_before", "healthy_after", "executions"})
                self.assertEqual(len(row["healthy_before"]), len(row["healthy_after"]))
                self.assertGreaterEqual(row["executions"], 2)

    def test_unknown_difficulty_is_refused(self):
        for build in (self.improver.initial, lambda p: self.improver.environment(p, streams(1)),
                      self.improver.predictor):
            with self.assertRaises(ValueError):
                build({"difficulty": "extreme"})

    def test_after_reject_demotes_the_changed_rule(self):
        candidate = self.improver.apply(self.initial, "check_other_side", "check")
        adjusted = self.improver.after_reject(self.initial, candidate)
        self.assertEqual(adjusted["rules"], self.initial["rules"])
        self.assertEqual(self.improver.priority(adjusted)[-1], "check_other_side")
        self.assertEqual(sorted(adjusted["priority"]), sorted(self.initial["priority"]))
        self.assertIsNone(self.improver.after_reject(self.initial, self.initial))
        again = self.improver.apply(adjusted, "check_other_side", "check")
        self.assertIsNone(self.improver.after_reject(adjusted, again))

    def test_only_the_evaluator_reads_the_hidden_device(self):
        self.assertTrue(HIDDEN & target_names(EXAMPLE_DIR / "evaluator.py"))
        for path in sorted(EXAMPLE_DIR.glob("*.py")):
            if path.name not in ("evaluator.py", "target.py"):
                self.assertFalse(HIDDEN & target_names(path), path.name)

    def test_predictor_ranks_the_better_option(self):
        env = self.improver.environment(DEFAULT, streams(9))
        library = []
        for index in range(64):
            case = env.handle(self.initial, f"lib-{index}", streams(9))
            if case is not None:
                case["deployment"] = env.deploy(self.initial, case, f"lib-{index}", streams(9))
                library.append(case)
        predictor = self.improver.predictor(DEFAULT)
        self.assertEqual(predictor.replays_per_case, 1)
        candidate = self.improver.apply(self.initial, "check_other_side", "check")
        gain, error = predictor.gain(candidate, self.initial, library, streams(9))
        self.assertGreater(gain, 0.15)
        self.assertGreater(error, 0.0)
        self.assertEqual(predictor.pool(), len(library))
        self.assertEqual(predictor.gain(self.initial, self.initial, library, streams(9)), (0.0, 0.0))
        for case in library:
            self.assertTrue(0.0 <= predictor.deployment(case, case["key"], streams(9)) <= 1.0)

    def test_generation_workload_is_fast(self):
        start = time.monotonic()
        env = self.improver.environment(DEFAULT, streams(2))
        library = []
        for index in range(32):
            case = env.handle(self.initial, f"ledger-{index}", streams(2))
            if case is not None:
                case["deployment"] = env.deploy(self.initial, case, f"ledger-{index}", streams(2))
                library.append(case)
        predictor = self.improver.predictor(DEFAULT)
        scored = [predictor.gain(candidate, self.initial, library, streams(2))[0]
                  for candidate in reachable(self.improver, self.initial)]
        best = reachable(self.improver, self.initial)[scored.index(max(scored))]
        checks(self.evaluator, self.initial, DEFAULT, 2, 32)
        checks(self.evaluator, best, DEFAULT, 2, 32)
        self.assertLess(time.monotonic() - start, 10.0)


if __name__ == "__main__":
    unittest.main()
