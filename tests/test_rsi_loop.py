import copy
import json
import time
import types
import unittest
from dataclasses import replace

from dozo.robot_learning.rsi import credit, gates, loop, plugins, proposers, records
from tests.test_rsi_profile import EXAMPLE_ENTRY

plugin = PLUGIN = plugins.load(EXAMPLE_ENTRY)
EVALUATOR = plugins.load_evaluator(PLUGIN)
IMPROVER = PLUGIN.improver
PARAMS = {"difficulty": "default"}
INITIAL = IMPROVER.initial(PARAMS)
RULES = sorted(IMPROVER.grammar(INITIAL))
FIXED = {"gain_margin": 0.05, "healthy_loss_tolerance": 0.1}
SEQUENTIAL = {"accept": 0.975, "reject": 0.10, "final_accept": 0.80, "rollback": 0.20, "min_signal": 1.0,
              "outcome_variance_floor": 0.05, "untrusted_bias": 0.5, "healthy_loss_tolerance": 0.1}
SETTINGS = loop.Settings(params=PARAMS, credit="outcome", proposer="search", gate="paired_fixed", gate_params=FIXED,
                         approval="auto", ledger_cases=24, promotion_cases=24, library_cases=48, shortlist_cases=12,
                         shortlist=8, min_predicted_gain=0.02)
SEQUENTIAL_SETTINGS = replace(SETTINGS, gate="paired_sequential", gate_params=SEQUENTIAL)
# A margin no paired rate difference reaches, so every tested candidate is rejected.
REJECTING = replace(SETTINGS, gate_params={"gain_margin": 1.5, "healthy_loss_tolerance": 0.1})
EDIT = [["check_other_side", "check"]]
PROVISIONAL = IMPROVER.apply(INITIAL, "check_other_side", "check")


def wrapped(environment):
    """The example plug-in with its environment wrapped by ``environment(inner)``."""
    module = types.ModuleType("wrapped_example")
    module.__dict__.update({name: value for name, value in vars(IMPROVER).items() if not name.startswith("__")})
    module.environment = lambda params, streams: environment(IMPROVER.environment(params, streams))
    return plugins.Plugin(entry=dict(EXAMPLE_ENTRY), improver=module, evaluator_module=PLUGIN.evaluator_module)


class Delegating:
    def __init__(self, inner):
        self.inner = inner

    def handle(self, artifact, key, streams):
        return self.inner.handle(artifact, key, streams)

    def deploy(self, artifact, case, key, streams):
        return self.inner.deploy(artifact, case, key, streams)

    def attach_deployment(self, case, deployment):
        return self.inner.attach_deployment(case, deployment)


class FailingDeployments(Delegating):
    def deploy(self, artifact, case, key, streams):
        return {"success": False, "readings": []}


def strip_forecasts(case):
    case = copy.deepcopy(case)
    for decision in case["decisions"]:
        for readout in decision["readouts"]:
            readout.pop("chosen", None)
            readout.pop("rival", None)
    return case


class WithoutForecasts(Delegating):
    def handle(self, artifact, key, streams):
        case = self.inner.handle(artifact, key, streams)
        return None if case is None else strip_forecasts(case)

    def attach_deployment(self, case, deployment):
        return strip_forecasts(self.inner.attach_deployment(case, deployment))


class WithoutAttach:
    def __init__(self, inner):
        self.handle, self.deploy = inner.handle, inner.deploy


FAILING = wrapped(FailingDeployments)
EXAMPLE_WITHOUT_FORECASTS = wrapped(WithoutForecasts)
WITHOUT_ATTACH = wrapped(WithoutAttach)


def run(seed=7, generation=0, incumbent=None, carried=None, previous=None, settings=SETTINGS, approval=None,
        plugin=PLUGIN, evaluator=EVALUATOR, progress=None, terminal=False):
    if approval is not None:
        settings = replace(settings, approval=approval)
    return loop.run_generation(plugin=plugin, evaluator=evaluator, settings=settings, seed=seed, stream_key=0,
                               generation=generation, incumbent=incumbent,
                               carried=loop.Carried() if carried is None else carried, previous=previous,
                               progress=progress, terminal=terminal)


def run_constructed_to_reject(seed=7, approval="auto"):
    return run(seed=seed, settings=REJECTING, approval=approval)


def provisional_carried():
    return loop.Carried(provisional={"parent": INITIAL, "changed": EDIT, "prior_mean": 0.1, "prior_variance": 0.01,
                                     "outcomes": [1.0] * 16})


def run_with_provisional_and_bad_outcomes(approval, seed=7):
    return run(seed=seed, generation=1, incumbent=PROVISIONAL, carried=provisional_carried(),
               settings=SEQUENTIAL_SETTINGS, approval=approval, plugin=FAILING)


def round_trip(carried):
    return loop.Carried.from_json(json.loads(records.canonical(carried.to_json())))


def edit_key(decision):
    return proposers.edit_key(decision["proposal"]["changed"])


class ReplayTest(unittest.TestCase):
    def test_same_inputs_same_bytes(self):
        a, b = run(seed=7), run(seed=7)
        self.assertEqual(records.canonical(a.decision), records.canonical(b.decision))
        self.assertEqual(records.canonical(a.carried.to_json()), records.canonical(b.carried.to_json()))

    def test_another_seed_draws_other_cases(self):
        self.assertNotEqual(records.canonical(run(seed=7).cases), records.canonical(run(seed=8).cases))

    def test_generation_zero_builds_initial(self):
        out = run(seed=7, incumbent=None)
        self.assertEqual(out.initial, plugin.improver.initial(SETTINGS.params))
        self.assertEqual(out.decision["incumbent_sha256"], records.digest(out.initial))

    def test_given_incumbent_has_no_initial(self):
        self.assertIsNone(run(seed=7, incumbent=INITIAL).initial)

    def test_carried_round_trips_exactly(self):
        out = run(seed=7, settings=SEQUENTIAL_SETTINGS)
        for carried in (loop.Carried(), out.carried, provisional_carried()):
            self.assertEqual(round_trip(carried), carried)
            self.assertEqual(records.canonical(round_trip(carried).to_json()), records.canonical(carried.to_json()))

    def test_carried_refuses_another_replay_version(self):
        data = loop.Carried().to_json()
        with self.assertRaises(ValueError):
            loop.Carried.from_json({**data, "replay": "dozo.rsi.replay.v0"})
        with self.assertRaises(ValueError):
            loop.Carried.from_json({key: value for key, value in data.items() if key != "library"})

    def test_keys_name_the_panel_position(self):
        out = run(seed=7, generation=0)
        streams = loop.generation_streams(7, 0, 0)
        self.assertTrue(out.cases)
        for case in out.cases:
            purpose, generation, index, token = case["key"].split("-")
            self.assertEqual((purpose, generation), ("ledger", "g0"))
            self.assertEqual(case["key"], loop.case_key(streams, "ledger", 0, int(index)))
        self.assertNotEqual(loop.case_key(streams, "ledger", 0, 0), loop.case_key(streams, "promotion", 0, 0))

    def test_outputs_do_not_alias_inputs(self):
        incumbent = copy.deepcopy(INITIAL)
        out = run(seed=7, incumbent=incumbent)
        out.carried.pending["parent"]["rules"]["on_miss"] = "keep"
        out.candidate["rules"]["on_miss"] = "keep"
        self.assertEqual(incumbent, INITIAL)
        self.assertEqual(out.carried.library[-1], out.cases[-1])
        out.cases[-1]["key"] = "changed"
        self.assertNotEqual(out.carried.library[-1]["key"], "changed")

    def test_inputs_are_not_changed(self):
        carried = provisional_carried()
        before = records.canonical(carried.to_json())
        run_with_provisional_and_bad_outcomes(approval="auto")
        run(seed=7, generation=1, incumbent=PROVISIONAL, carried=carried, settings=SEQUENTIAL_SETTINGS, plugin=FAILING)
        self.assertEqual(records.canonical(carried.to_json()), before)

    def test_one_generation_is_fast(self):
        start = time.monotonic()
        run(seed=7, settings=replace(SETTINGS, ledger_cases=32, promotion_cases=32))
        self.assertLess(time.monotonic() - start, 10.0)


class DecisionTest(unittest.TestCase):
    def test_decision_record_fields(self):
        out = run(seed=7)
        decision = out.decision
        self.assertEqual(decision["schema"], "dozo.rsi.decision.v1")
        self.assertEqual(decision["replay"], records.REPLAY)
        self.assertEqual(decision["outcome"], "promote")
        proposal = decision["proposal"]
        self.assertEqual(proposal["candidate_sha256"], records.digest(out.candidate))
        self.assertEqual((proposal["proposer"], proposal["credit"]), ("search", "outcome"))
        self.assertEqual(proposal["rule"], "+".join(name for name, _ in proposal["changed"]))
        self.assertEqual(proposal["base_sha256"], records.digest(INITIAL))
        self.assertEqual(decision["considered"][0]["changed"], proposal["changed"])
        self.assertEqual(len(decision["considered"]), SETTINGS.shortlist)
        low, high = proposal["interval"]
        self.assertLess(low, proposal["predicted_gain"])
        self.assertGreater(high, proposal["predicted_gain"])
        self.assertEqual((decision["gate"]["gate"], decision["gate"]["cases"]), ("paired_fixed", 24))
        self.assertEqual(decision["rollback"], {"checked": False, "fired": False, "probability": None,
                                                "parent_sha256": None})
        self.assertEqual(decision["credit"], credit.BUILT_IN["outcome"].scores(out.carried.ledger))
        counts = decision["cases"]
        self.assertEqual(counts["handled"], len(out.cases))
        self.assertEqual(counts["handled"], counts["succeeded"] + counts["failed"] + counts["abstained"])
        self.assertEqual(decision["executions"], counts["executions"] + decision["gate"]["executions"])
        self.assertFalse(decision["provisional"])
        self.assertIsNone(decision["previous"])
        json.dumps(decision, allow_nan=False)

    def test_gate_rows_pair_keys_and_sum_both_sides(self):
        out = run(seed=7)
        streams = loop.generation_streams(7, 0, 0)
        executions = assigned = 0
        for index in range(SETTINGS.promotion_cases):
            key = loop.case_key(streams, "promotion", 0, index)
            old = EVALUATOR.development_check(INITIAL, key, streams, PARAMS)
            new = EVALUATOR.development_check(out.candidate, key, streams, PARAMS)
            self.assertEqual(old is None, new is None)
            executions += 1 if old is None else old["executions"] + new["executions"]
            assigned += old is not None
        self.assertEqual((out.decision["gate"]["executions"], out.decision["gate"]["assigned"]),
                         (executions, assigned))

    def test_unassigned_key_runs_only_one_failure_check(self):
        calls = []

        def check(artifact, key, streams, params):
            calls.append(artifact)
            return None

        settings = replace(SETTINGS, promotion_cases=1)
        rows = loop._rows(types.SimpleNamespace(development_check=check), INITIAL, PROVISIONAL,
                          loop.generation_streams(7, 0, 0), 0, settings, None)
        self.assertEqual(gates.paired_fixed(rows, **FIXED)["executions"], 1)
        self.assertEqual(calls, [INITIAL])

    def test_no_assigned_failures_is_skip(self):
        out = run(seed=7, settings=replace(SETTINGS, params={"difficulty": "none"}))  # example: nothing fails
        self.assertEqual(out.decision["outcome"], "none")
        self.assertEqual(out.carried.ledger, credit.BUILT_IN["outcome"].empty(RULES))
        self.assertEqual((out.decision["proposal"], out.decision["gate"], out.cases), (None, None, []))
        self.assertEqual(out.decision["considered"], [])
        self.assertEqual(out.decision["executions"], SETTINGS.ledger_cases)

    def test_progress_reports_collection_and_gate(self):
        seen = []
        run(seed=7, progress=lambda stage, done, total: seen.append((stage, done, total)))
        self.assertEqual([item for item in seen if item[0] == "collect"][-1], ("collect", 24, 24))
        self.assertEqual([item for item in seen if item[0] == "gate"][-1], ("gate", 24, 24))


class CollectTest(unittest.TestCase):
    def test_credit_needing_forecasts_refused_without_them(self):
        with self.assertRaises(ValueError):
            run(seed=7, settings=replace(SETTINGS, credit="forecast_miss"), plugin=EXAMPLE_WITHOUT_FORECASTS)

    def test_deployment_readouts_are_attached_before_credit(self):
        settings = replace(SETTINGS, credit="forecast_miss")
        out = run(seed=7, settings=settings)
        rule = credit.BUILT_IN["forecast_miss"]
        attached, before = rule.empty(RULES), rule.empty(RULES)
        for case in out.cases:
            self.assertIsNotNone(case["deployment"])
            rule.charge(attached, case)
            plain = copy.deepcopy(case)
            for decision in plain["decisions"]:
                decision["readouts"] = [r for r in decision["readouts"] if r["stage"] != "deployment"]
            rule.charge(before, plain)
        self.assertEqual(out.carried.ledger, attached)
        self.assertNotEqual(attached, before)

    def test_attachment_cannot_drop_or_rewrite_a_measured_deployment(self):
        class Rewrite(Delegating):
            def attach_deployment(self, case, deployment):
                deployment["success"] = not deployment["success"]
                return {**case, "deployment": deployment}

        class Drop(Delegating):
            def attach_deployment(self, case, deployment):
                return case

        for environment in (Drop, Rewrite):
            with self.assertRaisesRegex(ValueError, "measured deployment"):
                run(plugin=wrapped(environment))

    def test_environment_without_attach_stores_the_deployment(self):
        out = run(seed=7, plugin=WITHOUT_ATTACH)
        self.assertTrue(out.cases)
        for case in out.cases:
            self.assertIn("success", case["deployment"])
            self.assertFalse(any(r["stage"] == "deployment" for d in case["decisions"] for r in d["readouts"]))

    def test_library_keeps_the_last_cases(self):
        out = run(seed=7, settings=replace(SETTINGS, library_cases=5))
        self.assertEqual(out.carried.library, out.cases[-5:])
        carried = replace(out.carried, pending=None)
        later = run(seed=7, generation=1, incumbent=INITIAL, carried=carried,
                    settings=replace(SETTINGS, library_cases=5))
        self.assertEqual(later.carried.library, (out.cases + later.cases)[-5:])

    def test_residuals_and_outcomes(self):
        out = run(seed=7)
        submitted = [case for case in out.cases if case["submitted"]]
        self.assertEqual(len(out.carried.residuals), len(submitted))
        self.assertEqual(out.carried.outcomes, [float(case["deployment"]["success"]) for case in out.cases])
        calibration = out.decision["calibration"]
        self.assertEqual(calibration["cases"], len(submitted))


class PreviousTest(unittest.TestCase):
    def test_promotion_resets_ledger_and_rejected_next_generation(self):
        first = run(seed=7, approval="auto")              # constructed to promote
        self.assertEqual(first.decision["outcome"], "promote")
        second = run(seed=7, generation=1, incumbent=first.candidate, carried=first.carried,
                     previous=loop.Previous(first.decision, "auto"))
        self.assertEqual(second.carried.rejected, [])     # reset before this generation charged anything
        self.assertEqual(second.carried.outcomes, [float(c["deployment"]["success"]) for c in second.cases])
        fresh = credit.BUILT_IN["outcome"].empty(RULES)
        for case in second.cases:
            credit.BUILT_IN["outcome"].charge(fresh, case)
        self.assertEqual(second.carried.ledger, fresh)
        self.assertEqual(second.decision["previous"], {"generation": 0, "outcome": "promote", "verdict": "auto"})
        self.assertEqual(second.decision["incumbent_sha256"], records.digest(first.candidate))

    def test_decline_adds_candidate_to_rejected(self):
        first = run(seed=7, approval="editor")            # constructed to promote
        self.assertEqual(first.decision["outcome"], "promote")
        second = run(seed=7, generation=1, incumbent=INITIAL, carried=first.carried,
                     previous=loop.Previous(first.decision, "decline"))
        self.assertIn(edit_key(first.decision), second.carried.rejected)
        self.assertNotIn(records.digest(first.candidate), second.carried.rejected)

    def test_decline_adjusts_the_incumbent_in_the_next_generation(self):
        first = run(seed=7, approval="editor")
        second = run(seed=7, generation=1, incumbent=INITIAL, carried=first.carried,
                     previous=loop.Previous(first.decision, "decline"))
        adjusted = IMPROVER.after_reject(INITIAL, first.candidate)
        self.assertIsNotNone(adjusted)
        self.assertEqual(second.decision["incumbent_sha256"], records.digest(adjusted))
        self.assertTrue(all(case["artifact"] == records.digest(adjusted) for case in second.cases))
        if second.decision["outcome"] != "reject":
            self.assertEqual(second.adjusted, adjusted)

    def test_editor_promotion_needs_an_editor_verdict(self):
        first = run(seed=7, approval="editor")
        with self.assertRaises(ValueError):
            run(seed=7, generation=1, incumbent=first.candidate, carried=first.carried,
                previous=loop.Previous(first.decision, "auto"))
        auto = run(seed=7, approval="auto")
        with self.assertRaises(ValueError):
            run(seed=7, generation=1, incumbent=INITIAL, carried=auto.carried,
                previous=loop.Previous(auto.decision, "decline"))

    def test_incumbent_must_be_the_revision_the_verdict_leaves(self):
        first = run(seed=7, approval="auto")
        with self.assertRaises(ValueError):
            run(seed=7, generation=1, incumbent=INITIAL, carried=first.carried,
                previous=loop.Previous(first.decision, "auto"))

    def test_pending_decision_needs_previous(self):
        first = run(seed=7)
        with self.assertRaises(ValueError):
            run(seed=7, generation=1, incumbent=first.candidate, carried=first.carried)
        with self.assertRaises(ValueError):
            run(seed=7, generation=1, incumbent=INITIAL, previous=loop.Previous(first.decision, "auto"))
        other = dict(first.decision, generation=4)
        with self.assertRaises(ValueError):
            run(seed=7, generation=1, incumbent=first.candidate, carried=first.carried,
                previous=loop.Previous(other, "auto"))

    def test_adjustment_invalidates_only_the_replaced_provisional_artifact(self):
        custom = wrapped(Delegating)
        carried = provisional_carried()
        custom.improver.after_reject = lambda incumbent, candidate: incumbent
        self.assertIsNone(loop._after_reject(custom, PROVISIONAL, INITIAL, carried))
        self.assertIsNotNone(carried.provisional)
        custom.improver.after_reject = lambda incumbent, candidate: {}
        self.assertEqual(loop._after_reject(custom, PROVISIONAL, INITIAL, carried), {})
        self.assertIsNone(carried.provisional)

    def test_reject_with_after_reject_records_adjusted(self):
        out = run_constructed_to_reject(seed=7)
        self.assertEqual(out.decision["outcome"], "reject")
        self.assertIsNotNone(out.adjusted)
        self.assertEqual(out.adjusted, plugin.improver.after_reject(INITIAL, out.candidate))
        self.assertEqual(out.decision["adjusted_sha256"], records.digest(out.adjusted))

    def test_empty_adjustment_is_kept_on_rejection_and_used_after_a_decline(self):
        custom = wrapped(Delegating)
        custom.improver.after_reject = lambda incumbent, candidate: {}
        rejected = run(plugin=custom, settings=REJECTING)
        self.assertEqual(rejected.decision["outcome"], "reject")
        self.assertEqual(rejected.adjusted, {})
        self.assertEqual(rejected.decision["adjusted_sha256"], records.digest({}))
        self.assertEqual(rejected.carried.pending["kept_sha256"], records.digest({}))

        first = run(plugin=custom, approval="editor")
        seen = []
        custom.improver.environment = lambda params, streams: types.SimpleNamespace(
            handle=lambda artifact, key, streams: seen.append(artifact))
        custom.improver.grammar = lambda artifact: {}
        second = run(plugin=custom, generation=1, incumbent=INITIAL, carried=first.carried, approval="editor",
                     previous=loop.Previous(first.decision, "decline"))
        self.assertEqual(seen, [{}] * SETTINGS.ledger_cases)
        self.assertEqual(second.adjusted, {})
        self.assertEqual(second.decision["incumbent_sha256"], records.digest({}))
        self.assertEqual(second.carried.pending["kept_sha256"], records.digest({}))

    def test_rejected_edit_is_keyed_by_edit_in_the_next_generation(self):
        first = run_constructed_to_reject(seed=7)
        self.assertEqual(first.carried.rejected, [])
        second = run(seed=7, generation=1, incumbent=first.adjusted, carried=first.carried,
                     previous=loop.Previous(first.decision, "auto"), settings=REJECTING)
        self.assertEqual(second.carried.rejected, [edit_key(first.decision)])
        if second.decision["proposal"] is not None:
            self.assertNotEqual(edit_key(second.decision), edit_key(first.decision))
        with self.assertRaises(ValueError):
            run(seed=7, generation=1, incumbent=INITIAL, carried=first.carried,
                previous=loop.Previous(first.decision, "auto"), settings=REJECTING)


class ManualTest(unittest.TestCase):
    """An editor set the current revision ("Roll back to this revision"), possibly over a pending decision."""

    OTHER = IMPROVER.apply(INITIAL, "on_miss", "keep")  # an earlier revision, unrelated to the pending one

    def test_manual_revision_over_a_pending_promotion_resets_carried_state(self):
        first = run(seed=7, approval="editor")
        self.assertEqual(first.decision["outcome"], "promote")
        carried = replace(first.carried, rejected=[proposers.edit_key(EDIT)], outcomes=[1.0, 0.0])
        out = run(seed=7, generation=1, incumbent=self.OTHER, carried=carried, approval="editor",
                  previous=loop.Previous(None, "manual"))
        self.assertEqual(out.carried.rejected, [])
        self.assertIsNone(out.carried.provisional)
        self.assertEqual(out.carried.pending["generation"], 1)
        self.assertEqual(out.carried.pending["outcome"], out.decision["outcome"])
        self.assertEqual(out.carried.outcomes, [float(case["deployment"]["success"]) for case in out.cases])
        fresh = credit.BUILT_IN["outcome"].empty(RULES)
        for case in out.cases:
            credit.BUILT_IN["outcome"].charge(fresh, case)
        self.assertEqual(out.carried.ledger, fresh)
        self.assertEqual(out.carried.library, (first.cases + out.cases)[-SETTINGS.library_cases:])
        self.assertEqual(out.carried.residuals[:len(first.carried.residuals)], first.carried.residuals)
        self.assertEqual(out.decision["incumbent_sha256"], records.digest(self.OTHER))
        self.assertEqual(out.decision["previous"], {"generation": 0, "outcome": "promote", "verdict": "manual"})
        self.assertIsNone(out.adjusted)

    def test_manual_revision_clears_a_provisional_promotion_without_a_check(self):
        out = run(seed=7, generation=1, incumbent=self.OTHER, carried=provisional_carried(),
                  settings=SEQUENTIAL_SETTINGS, approval="editor", plugin=FAILING,
                  previous=loop.Previous({"action": "rollback", "revision": "rsi-rev-" + "0" * 32}, "manual"))
        self.assertFalse(out.decision["rollback"]["checked"])
        self.assertNotEqual(out.decision["outcome"], "rollback")
        self.assertIsNone(out.carried.provisional)
        self.assertEqual(out.decision["previous"], {"generation": None, "outcome": None, "verdict": "manual"})

    def test_mismatched_incumbent_without_manual_still_raises(self):
        first = run(seed=7, approval="editor")
        for verdict in ("approve", "decline"):
            with self.assertRaises(ValueError, msg=verdict):
                run(seed=7, generation=1, incumbent=self.OTHER, carried=first.carried, approval="editor",
                    previous=loop.Previous(first.decision, verdict))

    def test_manual_does_not_build_the_initial_artifact(self):
        with self.assertRaises(ValueError):
            run(seed=7, incumbent=None, previous=loop.Previous(None, "manual"))


class RollbackTest(unittest.TestCase):
    def test_editor_mode_rollback_stops_after_check(self):
        out = run_with_provisional_and_bad_outcomes(approval="editor")
        self.assertEqual((out.decision["outcome"], out.decision["proposal"], out.decision["gate"]),
                         ("rollback", None, None))
        self.assertEqual(out.decision["rollback"]["parent_sha256"], records.digest(INITIAL))
        self.assertLessEqual(out.decision["rollback"]["probability"], SEQUENTIAL["rollback"])
        self.assertIsNone(out.rolled_back_to)
        self.assertIsNone(out.carried.provisional)

    def test_editor_mode_approved_rollback(self):
        out = run_with_provisional_and_bad_outcomes(approval="editor")
        settings = replace(SEQUENTIAL_SETTINGS, approval="editor")
        approved = run(seed=7, generation=2, incumbent=INITIAL, carried=out.carried, settings=settings, plugin=FAILING,
                       previous=loop.Previous(out.decision, "approve"))
        self.assertIn(proposers.edit_key(EDIT), approved.carried.rejected)
        self.assertEqual(approved.carried.outcomes[:16], [1.0] * 16)
        self.assertEqual(approved.decision["incumbent_sha256"], records.digest(INITIAL))
        with self.assertRaises(ValueError):
            run(seed=7, generation=2, incumbent=PROVISIONAL, carried=out.carried, settings=settings, plugin=FAILING,
                previous=loop.Previous(out.decision, "approve"))

    def test_editor_mode_declined_rollback_keeps_the_incumbent(self):
        out = run_with_provisional_and_bad_outcomes(approval="editor")
        settings = replace(SEQUENTIAL_SETTINGS, approval="editor")
        declined = run(seed=7, generation=2, incumbent=PROVISIONAL, carried=out.carried, settings=settings,
                       plugin=FAILING, previous=loop.Previous(out.decision, "decline"))
        self.assertIsNone(declined.carried.provisional)
        self.assertFalse(declined.decision["rollback"]["checked"])
        self.assertNotIn(proposers.edit_key(EDIT), declined.carried.rejected)

    def test_auto_mode_rollback_then_proposes(self):
        out = run_with_provisional_and_bad_outcomes(approval="auto")
        self.assertTrue(out.decision["rollback"]["fired"])
        self.assertIn(out.decision["outcome"], ("promote", "reject", "skip", "none"))
        self.assertEqual(out.rolled_back_to, INITIAL)
        self.assertEqual(out.carried.outcomes, [1.0] * 16)
        self.assertIn(proposers.edit_key(EDIT), out.carried.rejected)
        self.assertEqual(out.carried.ledger, credit.BUILT_IN["outcome"].empty(RULES))
        if out.decision["proposal"] is not None:
            self.assertEqual(out.decision["proposal"]["base_sha256"], records.digest(INITIAL))
            self.assertNotEqual(edit_key(out.decision), proposers.edit_key(EDIT))

    def test_terminal_generation_finishes_the_panel(self):
        result = run(seed=7, settings=SEQUENTIAL_SETTINGS, terminal=True)
        self.assertFalse(result.decision["provisional"])
        self.assertFalse(result.decision["gate"]["stopped_early"])
        self.assertEqual(result.decision["outcome"] == "promote",
                         result.decision["gate"]["probability"] >= SEQUENTIAL["final_accept"])

    def test_provisional_promotion_is_checked_next_generation(self):
        first = run(seed=7, settings=SEQUENTIAL_SETTINGS)
        self.assertEqual((first.decision["outcome"], first.decision["provisional"]), ("promote", True))
        self.assertIsNone(first.carried.provisional)
        second = run(seed=7, generation=1, incumbent=first.candidate, carried=first.carried,
                     previous=loop.Previous(first.decision, "auto"), settings=SEQUENTIAL_SETTINGS)
        fresh = [float(case["deployment"]["success"]) for case in second.cases]
        gate = first.decision["gate"]
        expected = gates.rollback_probability(gate["prior_mean"], gate["prior_variance"], fresh,
                                              first.carried.outcomes)
        self.assertEqual(second.decision["rollback"], {
            "checked": True, "fired": expected <= SEQUENTIAL["rollback"], "probability": expected,
            "parent_sha256": records.digest(INITIAL)})
        self.assertIsNone(second.carried.provisional)

    def test_good_outcomes_keep_the_provisional_promotion(self):
        out = run(seed=7, generation=1, incumbent=PROVISIONAL, carried=provisional_carried(),
                  settings=SEQUENTIAL_SETTINGS)
        self.assertTrue(out.decision["rollback"]["checked"])
        self.assertFalse(out.decision["rollback"]["fired"])
        self.assertIsNone(out.rolled_back_to)
        self.assertIsNone(out.carried.provisional)

    def test_sequential_gate_records_its_prior(self):
        out = run(seed=7, settings=SEQUENTIAL_SETTINGS)
        gate = out.decision["gate"]
        self.assertEqual(gate["gate"], "paired_sequential")
        self.assertEqual(gate["bias"], gates.bias(out.carried.residuals, SEQUENTIAL["untrusted_bias"]))
        self.assertEqual(gate["prior_mean"], out.decision["proposal"]["predicted_gain"])
        if gate["worth_testing"]:
            self.assertIn(out.decision["outcome"], ("promote", "reject"))
        else:
            self.assertEqual((out.decision["outcome"], gate["executions"]), ("skip", 0))


class SettingsTest(unittest.TestCase):
    def test_counts_must_be_positive(self):
        for name in ("ledger_cases", "promotion_cases", "library_cases", "shortlist_cases", "shortlist"):
            with self.assertRaises(ValueError, msg=name):
                replace(SETTINGS, **{name: 0})

    def test_gate_parameters_must_be_present(self):
        with self.assertRaises(ValueError):
            replace(SEQUENTIAL_SETTINGS, gate_params={**SEQUENTIAL, "accept": None})
        with self.assertRaises(ValueError):
            replace(SETTINGS, gate_params={"gain_margin": 0.05})
        with self.assertRaises(ValueError):
            replace(SETTINGS, gate="paired_lucky")
        with self.assertRaises(ValueError):
            replace(SETTINGS, approval="sometimes")
        with self.assertRaises(ValueError):
            replace(SETTINGS, min_predicted_gain=None)

    def test_unlocked_fixed_margin_is_the_gates_refusal_before_any_execution(self):
        settings = replace(SETTINGS, gate_params={"gain_margin": None, "healthy_loss_tolerance": 0.1})
        seen = []
        with self.assertRaises(gates.UnlockedThreshold):
            run(seed=7, settings=settings, progress=lambda *item: seen.append(item))
        self.assertEqual(seen, [])

    def test_settings_the_plugin_does_not_support(self):
        module = types.ModuleType("narrow_example")
        module.__dict__.update({name: value for name, value in vars(IMPROVER).items() if not name.startswith("__")})
        module.PROPOSERS = ("single_rule",)
        narrow = plugins.Plugin(entry=dict(EXAMPLE_ENTRY), improver=module, evaluator_module=PLUGIN.evaluator_module)
        with self.assertRaises(ValueError):
            run(seed=7, plugin=narrow)
        module.predictor = lambda params: None
        with self.assertRaises(ValueError):
            run(seed=7, plugin=narrow, settings=replace(SEQUENTIAL_SETTINGS, proposer="single_rule"))


if __name__ == "__main__":
    unittest.main()
