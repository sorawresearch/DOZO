"""The RSI line state machine: transitions, conflicts, approvals, rollback and cancel."""
from contextlib import contextmanager
import fcntl
import hashlib
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from dozo.core import research_components
from dozo.core.records import write_json
from dozo.core.research_config import ConfigChanged
from dozo.data.integrity import IntegrityError
from dozo.robot_learning.evaluation import study_runs
from dozo.robot_learning.rsi import lines, profile, records, recipe, store
from tests.test_rsi_profile import use_release_profile

A = {"kind": "rule_table_v1", "rules": []}
B = {"kind": "rule_table_v1", "rules": [{"id": "x"}]}
C = {"kind": "rule_table_v1", "rules": [{"id": "y"}]}


def body(**changes):
    value = {"plugin": "example", "title": "Tilted lift", "params": {}, "credit": "outcome",
             "proposer": "single_rule", "gate": "paired_sequential", "approval": "editor",
             "generations": 3, "seed": 7}
    value.update(changes)
    return value


class LinesTest(unittest.TestCase):
    def setUp(self):
        use_release_profile(self)
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.root = Path(self.folder.name)
        self.line = store.create(self.root, "lab", "editor", body())

    def set(self, **fields):
        def change(line):
            line.update(fields)
            return line
        self.line = store.update(self.root, "lab", self.line["id"], None, change)
        return self.line

    def act(self, action, actor="ed", **extra):
        line = store.read(self.root, "lab", self.line["id"])
        self.line = lines.act(self.root, "lab", line["id"], actor, action, {"base_revision": line["n"], **extra})
        return self.line

    def read(self):
        return store.read(self.root, "lab", self.line["id"])

    def pending(self, kind="promote", artifact=B, g=1, name=None):
        name = name or ("candidate.json" if kind == "promote" else "rollback.json")
        store.write_generation_file(self.root, "lab", self.line["id"], g, name, artifact)
        initial = store.add_revision(self.root, "lab", self.line["id"], A, parent=None, generation=0,
                                     kind="initial", decision=None)
        return self.set(state="awaiting_approval", generation=g, current=initial["id"],
                        current_sha256=initial["sha256"],
                        pending={"generation": g, "kind": kind, "sha256": records.digest(artifact)})

    def test_new_line_carries_the_driver_fields(self):
        for name, value in (("pending", None), ("next_verdict", None), ("current_sha256", None),
                            ("code_revision", None), ("reason", None), ("attempts", {})):
            self.assertEqual(self.line[name], value)

    def test_pause_and_resume(self):
        self.act("pause")
        self.assertEqual(self.read()["state"], "paused")
        self.assertEqual(self.read()["history"][-1]["action"], "pause")
        self.assertEqual(self.read()["history"][-1]["actor"], "ed")
        self.act("resume")
        self.assertEqual(self.read()["state"], "running")

    def test_pause_keeps_the_active_run(self):
        self.set(active_run="study-run-x")
        self.act("pause")
        self.assertEqual(self.read()["active_run"], "study-run-x")

    def test_resume_returns_to_awaiting_approval_when_pending(self):
        self.pending()
        self.act("pause")
        self.assertEqual(self.read()["state"], "paused")
        self.act("resume")
        self.assertEqual(self.read()["state"], "awaiting_approval")
        self.assertIsNotNone(self.read()["pending"])

    def test_disallowed_transitions_name_the_state(self):
        cases = [("running", ("resume", "approve", "decline", "retry")),
                 ("paused", ("pause", "approve", "decline", "retry")),
                 ("failed", ("pause", "resume", "approve", "decline")),
                 ("awaiting_approval", ("resume", "retry")),
                 ("completed", ("pause", "resume", "cancel", "approve", "decline", "retry")),
                 ("cancelled", ("pause", "resume", "cancel", "approve", "decline", "retry"))]
        for state, actions in cases:
            self.set(state=state)
            for action in actions:
                with self.assertRaises(ValueError, msg=f"{state} {action}") as caught:
                    self.act(action)
                self.assertIn(state, str(caught.exception))
        self.set(state="running")
        with self.assertRaises(ValueError):
            self.act("rollback", revision="rsi-rev-" + "0" * 32)
        before = self.read()["n"]
        with self.assertRaises(ValueError):
            self.act("explode")
        self.assertEqual(self.read()["n"], before)

    def test_base_revision_is_required_and_a_stale_one_changes_nothing(self):
        for bad in (None, "1", 1.0, True):
            with self.assertRaises(ValueError):
                lines.act(self.root, "lab", self.line["id"], "ed", "pause", {"base_revision": bad})
        with self.assertRaises(ValueError):
            lines.act(self.root, "lab", self.line["id"], "ed", "pause", {})
        before = self.read()
        with self.assertRaises(ConfigChanged):
            lines.act(self.root, "lab", self.line["id"], "ed", "pause", {"base_revision": before["n"] + 3})
        self.assertEqual(self.read(), before)

    def test_approve_after_another_editor_declined_conflicts(self):
        self.pending()
        seen = self.read()["n"]
        lines.act(self.root, "lab", self.line["id"], "one", "decline", {"base_revision": seen})
        with self.assertRaises(ConfigChanged):
            lines.act(self.root, "lab", self.line["id"], "two", "approve", {"base_revision": seen})
        self.assertIsNone(self.read()["pending"])
        self.assertEqual(self.read()["next_verdict"], "decline")

    def test_approve_a_promotion_writes_the_revision_and_digest(self):
        initial = self.pending()["current"]
        self.act("approve")
        line = self.read()
        record, content = store.revision(self.root, "lab", line["id"], line["current"])
        self.assertEqual((record["kind"], record["parent"], record["generation"], record["artifact"]),
                         ("approve", initial, 1, B))
        self.assertEqual(line["current_sha256"], records.digest(B))
        self.assertEqual((line["next_verdict"], line["pending"], line["state"]), ("approve", None, "running"))
        approval = json.loads((store._line_dir(self.root, "lab", line["id"]) / "approvals" / "1.json").read_bytes())
        self.assertEqual((approval["verdict"], approval["actor"]), ("approve", "ed"))

    def test_approve_a_rollback_writes_a_rollback_revision(self):
        self.pending(kind="rollback", artifact=C)
        self.act("approve")
        line = self.read()
        record, _ = store.revision(self.root, "lab", line["id"], line["current"])
        self.assertEqual((record["kind"], record["artifact"]), ("rollback", C))
        self.assertEqual(line["current_sha256"], records.digest(C))

    def test_an_approved_rollback_names_the_revision_it_restores(self):
        store.write_generation_file(self.root, "lab", self.line["id"], 2, "rollback.json", A)
        initial = store.add_revision(self.root, "lab", self.line["id"], A, parent=None, generation=0,
                                     kind="initial", decision=None)
        promoted = store.add_revision(self.root, "lab", self.line["id"], B, parent=initial["id"], generation=1,
                                      kind="approve", decision="approve")
        self.set(state="awaiting_approval", generation=2, current=promoted["id"], current_sha256=promoted["sha256"],
                 pending={"generation": 2, "kind": "rollback", "sha256": records.digest(A)})
        self.act("approve")
        line = self.read()
        record, _ = store.revision(self.root, "lab", line["id"], line["current"])
        self.assertEqual((record["kind"], record["parent"], record["artifact"], record["restored"]),
                         ("rollback", promoted["id"], A, initial["id"]))
        self.assertEqual(store.restored(self.root, "lab", line["id"], promoted["id"], records.digest(A)), initial["id"])
        self.assertIsNone(store.restored(self.root, "lab", line["id"], promoted["id"], records.digest(C)))
        self.assertIsNone(store.restored(self.root, "lab", line["id"], None, records.digest(A)))

    def test_rollback_approval_refuses_damaged_ancestry_before_recording_the_verdict(self):
        before = self.pending(kind="rollback", artifact=A)
        folder = store._line_dir(self.root, "lab", before["id"])
        path = folder / "revisions" / (before["current"] + ".json")
        record = json.loads(path.read_bytes())
        path.chmod(0o644)
        cases = ((record["id"], "cycle"), ([], "invalid parent"), (records.new_revision_id(), "incomplete"))
        for parent, error in cases:
            with self.subTest(parent=parent):
                path.write_bytes(records.canonical({**record, "parent": parent}))
                with self.assertRaisesRegex(IntegrityError, error):
                    self.act("approve")
                self.assertEqual(self.read(), before)
                self.assertFalse((folder / "approvals").exists())
                self.assertEqual(list((folder / "revisions").iterdir()), [path])

    def test_approval_rejects_replaced_candidate_and_rollback_bytes(self):
        for g, kind, name in ((1, "promote", "candidate.json"), (2, "rollback", "rollback.json")):
            with self.subTest(kind=kind):
                before = self.pending(kind=kind, g=g)
                folder = store._line_dir(self.root, "lab", before["id"])
                path = folder / "generations" / str(g) / name
                path.chmod(0o644)
                original = path.read_bytes()
                revisions = store.revisions(self.root, "lab", before["id"])
                for changed in (records.canonical(C), original + b" "):
                    path.write_bytes(changed)
                    with self.assertRaises(IntegrityError):
                        self.act("approve")
                    self.assertEqual(self.read(), before)
                    self.assertEqual(store.revisions(self.root, "lab", before["id"]), revisions)
                    self.assertFalse((folder / "approvals").exists())

    def test_approval_without_a_pin_or_run_can_still_be_declined(self):
        self.pending()
        before = self.set(pending={"generation": 1, "kind": "promote"})
        with self.assertRaisesRegex(IntegrityError, "no verifiable"):
            self.act("approve")
        self.assertEqual(self.read(), before)
        self.assertEqual(self.act("decline")["current"], before["current"])

    def test_approve_without_the_generation_file_records_nothing(self):
        self.pending()
        path = store._line_dir(self.root, "lab", self.line["id"]) / "generations" / "1" / "candidate.json"
        path.chmod(0o644)
        path.unlink()
        with self.assertRaises(ValueError):
            self.act("approve")
        self.assertFalse((store._line_dir(self.root, "lab", self.line["id"]) / "approvals").exists())
        self.assertEqual(self.read()["state"], "awaiting_approval")

    def test_a_repeated_approve_after_a_crash_finishes(self):
        self.pending()

        def crash(folder, line):
            raise OSError("disk gone")
        with mock.patch.object(store, "_replace_line", crash), self.assertRaises(OSError):
            self.act("approve", actor="alice")
        revisions = sorted((store._line_dir(self.root, "lab", self.line["id"]) / "revisions").iterdir())
        self.assertEqual(len(revisions), 2)  # initial and the approved one, line.json still old
        self.assertEqual(self.read()["state"], "awaiting_approval")
        self.act("approve", actor="bob")
        line = self.read()
        self.assertEqual(line["history"][-1]["actor"], "alice")
        self.assertEqual(len(list((store._line_dir(self.root, "lab", line["id"]) / "revisions").iterdir())), 2)
        self.assertEqual((line["state"], line["current_sha256"]), ("running", records.digest(B)))

    def test_interrupted_approval_can_keep_the_current_artifact_without_rewriting_the_receipt(self):
        current = self.pending()["current"]
        folder = store._line_dir(self.root, "lab", self.line["id"])
        with mock.patch.object(store, "_replace_line", side_effect=OSError("interrupted")), self.assertRaises(OSError):
            self.act("approve")
        receipt = folder / "approvals" / "1.json"
        original = receipt.read_bytes()
        (folder / "generations" / "1" / "candidate.json").unlink()
        line = self.act("rollback", revision=current)
        self.assertEqual((line["state"], line["pending"], line["current_sha256"]), ("paused", None, records.digest(A)))
        self.assertEqual(receipt.read_bytes(), original)

    def test_decline_records_and_sets_next_verdict(self):
        initial = self.pending()["current"]
        self.act("decline")
        line = self.read()
        self.assertEqual((line["next_verdict"], line["pending"], line["state"], line["current"]),
                         ("decline", None, "running", initial))
        approval = json.loads((store._line_dir(self.root, "lab", line["id"]) / "approvals" / "1.json").read_bytes())
        self.assertEqual(approval["verdict"], "decline")
        self.assertEqual(len(list((store._line_dir(self.root, "lab", line["id"]) / "revisions").iterdir())), 1)

    def test_retry_increments_the_attempt_and_clears_the_failure(self):
        self.set(state="failed", generation=2, reason="exit_code", active_run="study-run-x")
        self.act("retry")
        line = self.read()
        self.assertEqual((line["state"], line["reason"], line["active_run"], line["attempts"]),
                         ("running", None, None, {"2": 1}))
        self.set(state="failed")
        self.act("retry")
        self.assertEqual(self.read()["attempts"], {"2": 2})

    def test_resume_after_code_changed_revalidates_and_repins(self):
        self.set(state="paused", reason="code_changed", plugin_digest="old", code_revision={"source": "old"})
        revision = {"source": "checkout-runtime", "digest": "d"}
        with mock.patch.object(study_runs, "code_revision", return_value=revision) as called:
            self.act("resume")
        called.assert_called_once_with(recipe.__name__)
        line = self.read()
        self.assertEqual((line["state"], line["reason"], line["code_revision"]), ("running", None, revision))
        self.assertEqual(line["plugin_digest"], records.digest(profile.plugin("example")))

    def test_resume_after_code_changed_refuses_settings_that_no_longer_fit(self):
        settings = dict(self.line["settings"], proposer="guess")
        self.set(state="paused", reason="code_changed", settings=settings)
        before = self.read()
        with self.assertRaises(ValueError):
            self.act("resume")
        self.assertEqual(self.read(), before)

    def test_unrelated_bad_revision_cannot_block_rollback(self):
        first = self.pending()["current"]
        extra = store.add_revision(self.root, "lab", self.line["id"], B, parent=first, generation=1,
                                   kind="promote", decision="promote")
        path = store._line_dir(self.root, "lab", self.line["id"]) / "revisions" / (extra["id"] + ".json")
        path.chmod(0o644)
        for key in ("at", "parent", "restored"):
            broken = dict(extra)
            if key == "at":
                del broken[key]
            else:
                broken[key] = []
            path.write_text(json.dumps(broken))
            with self.assertRaises(IntegrityError):
                store.revisions(self.root, "lab", self.line["id"])
        self.act("rollback", revision=first)
        self.assertEqual(self.read()["current_sha256"], records.digest(A))

    def test_rollback_restores_an_earlier_artifact(self):
        first = self.pending()["current"]
        second = store.add_revision(self.root, "lab", self.line["id"], B, parent=first, generation=1,
                                    kind="promote", decision="promote")
        self.set(current=second["id"], current_sha256=second["sha256"], state="paused", generation=1)
        self.act("rollback", revision=first)
        line = self.read()
        record, _ = store.revision(self.root, "lab", line["id"], line["current"])
        self.assertEqual((record["kind"], record["parent"], record["artifact"], record["restored"]),
                         ("rollback", second["id"], A, first))
        self.assertEqual((line["state"], line["pending"], line["next_verdict"], line["current_sha256"]),
                         ("paused", None, "manual", records.digest(A)))
        # The next admission of this generation is a new request: its inputs changed.
        self.assertEqual(line["attempts"], {"1": 1})
        self.act("rollback", revision=second["id"])
        self.assertEqual(self.read()["attempts"], {"1": 2})

    def test_rollback_from_awaiting_approval_clears_pending_and_pauses(self):
        first = self.pending()["current"]
        self.act("rollback", revision=first)
        line = self.read()
        # Nothing is left to approve, and the editor resumes the line explicitly.
        self.assertEqual((line["state"], line["pending"], line["attempts"]), ("paused", None, {"1": 1}))
        self.act("resume")
        self.assertEqual(self.read()["state"], "running")

    def test_rollback_of_a_failed_line_keeps_it_failed_for_retry(self):
        first = self.pending()["current"]
        self.set(state="failed", reason="exit_code", pending=None)
        self.act("rollback", revision=first)
        self.assertEqual((self.read()["state"], self.read()["attempts"]), ("failed", {"1": 1}))
        self.act("retry")
        self.assertEqual((self.read()["state"], self.read()["attempts"]), ("running", {"1": 2}))

    def test_rollback_refuses_an_active_run_and_a_foreign_revision(self):
        first = self.pending()["current"]
        self.set(active_run="study-run-x")
        with self.assertRaises(ValueError):
            self.act("rollback", revision=first)
        self.set(active_run=None)
        other = store.create(self.root, "lab", "editor", body(title="Other"))
        foreign = store.add_revision(self.root, "lab", other["id"], A, parent=None, generation=0,
                                     kind="initial", decision=None)
        for revision in (foreign["id"], "rsi-rev-" + "0" * 32, "nope"):
            with self.assertRaises(ValueError):
                self.act("rollback", revision=revision)
        with self.assertRaises(ValueError):
            self.act("rollback")

    def test_rollback_refuses_a_revision_off_the_lines_chain(self):
        first = self.pending()["current"]
        promoted = store.add_revision(self.root, "lab", self.line["id"], B, parent=first, generation=1,
                                      kind="promote", decision="promote")
        # A run whose result the line never applied left this revision behind.
        aside = store.add_revision(self.root, "lab", self.line["id"], C, parent=first, generation=1,
                                   kind="promote", decision="promote")
        self.set(current=promoted["id"], current_sha256=promoted["sha256"], state="paused", pending=None)
        before = self.read()
        with self.assertRaisesRegex(ValueError, "That revision is not on this line."):
            self.act("rollback", revision=aside["id"])
        self.assertEqual(self.read(), before)
        self.act("rollback", revision=first)
        # The restored revision and the one it replaced stay on the chain.
        self.act("rollback", revision=promoted["id"])
        self.assertEqual(self.read()["current_sha256"], records.digest(B))

    def test_cancel_clears_the_run_and_cancels_it(self):
        self.set(active_run="study-run-x")
        with mock.patch.object(study_runs, "get", return_value=(None, {"state": "completed"})) as called:
            self.act("cancel")
        called.assert_called_once_with(self.root, "lab", "study-run-x")
        line = self.read()
        self.assertEqual((line["state"], line["active_run"]), ("cancelled", None))

    def test_cancel_tolerates_a_run_that_is_gone(self):
        self.set(active_run="study-run-x", state="paused")
        with mock.patch.object(study_runs, "get", side_effect=KeyError("x")):
            self.act("cancel")
        self.assertEqual(self.read()["state"], "cancelled")

    def test_cancel_cancels_a_real_waiting_study_run(self):
        receipt = self.root / research_components.RECEIPT
        receipt.parent.mkdir(parents=True)
        write_json(receipt, {"schema_version": 1, "enabled": ["rsi"]})
        started = mock.patch.dict(os.environ, {study_runs.INTERPRETER_ENV: sys.executable})
        started.start()
        self.addCleanup(started.stop)
        files = recipe.inputs(line=self.line["id"], workspace="lab", generation=0, seed=7, stream_key=0,
                              plugin=profile.plugin("example"), settings=self.line["settings"])
        request = {"study_id": "rsi-generation", "phase": "generation", "request_id": "cancel-test-" + "0" * 16,
                   "params": {"line": self.line["id"], "generation": 0,
                              "input_sha256": hashlib.sha256(files["input.json"]).hexdigest()}}
        owner = {"kind": "rsi", "line": self.line["id"], "cap": 1}
        # Keep the real waiting record without racing a running supervisor.
        with mock.patch.object(study_runs, "_start", side_effect=ConfigChanged("held")):
            waiting = study_runs.launch_managed(self.root, "lab", "driver", request, owner, files)
        self.addCleanup(study_runs.cancel, self.root, "lab", waiting["id"])
        self.assertEqual(waiting["state"], study_runs.WAITING)
        self.set(active_run=waiting["id"])

        @contextmanager
        def authority():
            # Admission already holds launch.lock when it requests this same writer.
            with (study_runs.directory(self.root) / "launch.lock").open("a") as probe:
                with self.assertRaises(BlockingIOError):
                    fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)
            yield

        lines.act(self.root, "lab", self.line["id"], "ed", "cancel",
                  {"base_revision": self.read()["n"]}, ownership=authority())
        _, job = study_runs.get(self.root, "lab", waiting["id"])
        self.assertEqual(job["state"], "cancelled")
        self.assertIsNone(self.read()["active_run"])


if __name__ == "__main__":
    unittest.main()
