"""The RSI line store: create with resolved settings, conflicts, revisions, approvals and pinning."""
import copy
import json
import os
import stat
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

from dozo.core.research_config import ConfigChanged
from dozo.data.integrity import IntegrityError
from dozo.robot_learning.rsi import profile, records, store
from tests.test_rsi_profile import use_release_profile

ARTIFACT = {"kind": "rule_table_v1", "rules": []}


def body(**changes):
    value = {"plugin": "example", "title": "Tilted lift", "params": {"difficulty": "hard"},
             "credit": "outcome", "proposer": "single_rule", "gate": "paired_sequential",
             "approval": "auto", "generations": 3, "seed": 7}
    value.update(changes)
    return value


class StoreTest(unittest.TestCase):
    def setUp(self):
        use_release_profile(self)
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.root = Path(self.folder.name)

    def make(self, workspace="lab", **changes):
        return store.create(self.root, workspace, "editor", body(**changes))

    def test_changed_catalog_rejects_creation_before_writing(self):
        with self.assertRaisesRegex(ConfigChanged, "Reload"):
            store.create(self.root, "lab", "editor", body(), expected_revision="stale")
        self.assertEqual(list(self.root.iterdir()), [])

    def test_create_resolves_and_pins_the_settings(self):
        line = self.make()
        self.assertRegex(line["id"], records.LINE_ID.pattern)
        self.assertEqual((line["n"], line["state"], line["generation"], line["current"]), (1, "running", 0, None))
        self.assertEqual(line["plugin_digest"], records.digest(profile.plugin("example")))
        self.assertEqual(line["profile_revision"], profile.revision())
        self.assertEqual(line["history"][0]["state"], "running")
        self.assertEqual(line["history"][0]["actor"], "editor")
        settings = line["settings"]
        self.assertEqual(settings["params"], {"difficulty": "hard"})
        for key, value in profile.load()["line_defaults"].items():
            self.assertEqual(settings[key], value)
        self.assertEqual(settings["gate_params"], profile.load()["gate_defaults"]["paired_sequential"])
        self.assertEqual((settings["generations"], settings["seed"], settings["approval"]), (3, 7, "auto"))
        self.assertEqual(store.read(self.root, "lab", line["id"]), line)

    def test_params_default_and_overrides(self):
        line = self.make(params={}, ledger_cases=5, stream_key=3, min_predicted_gain=0.1,
                         gate_params={"accept": 0.9})
        self.assertEqual(line["settings"]["params"], {"difficulty": "default"})
        self.assertEqual(line["settings"]["ledger_cases"], 5)
        self.assertEqual(line["settings"]["stream_key"], 3)
        self.assertEqual(line["settings"]["gate_params"]["accept"], 0.9)
        self.assertEqual(line["settings"]["gate_params"]["reject"], 0.05)

    def test_overrides_beyond_a_limit_are_refused(self):
        for change in (dict(ledger_cases=65), dict(promotion_cases=0), dict(library_cases=65),
                       dict(shortlist_cases=65), dict(shortlist=0), dict(stream_key=-1),
                       dict(min_predicted_gain=-1), dict(generations=65), dict(generations=0),
                       dict(seed=1.5), dict(seed=True), dict(approval="maybe"), dict(title=""),
                       dict(plugin="missing"), dict(credit="vibes"), dict(proposer="guess"),
                       dict(gate="bonferroni"), dict(params={"difficulty": "extreme"}),
                       dict(params={"other": 1}), dict(gate_params={"accept": 2}),
                       dict(gate_params={"unknown": 1}), dict(request_id="short"), dict(extra=1)):
            with self.assertRaises(ValueError, msg=str(change)):
                self.make(**change)
        self.assertEqual(store.lines(self.root, "lab"), [])

    def test_paired_fixed_needs_its_margins(self):
        with self.assertRaises(ValueError):
            self.make(gate="paired_fixed")
        with self.assertRaises(ValueError):
            self.make(gate="paired_fixed", gate_params={"gain_margin": 0.1})
        line = self.make(gate="paired_fixed", gate_params={"gain_margin": 0.1, "healthy_loss_tolerance": 0.0})
        self.assertEqual(line["settings"]["gate_params"], {"gain_margin": 0.1, "healthy_loss_tolerance": 0.0})

    def test_add_revision_with_a_fixed_id_is_repeatable_and_records_restored(self):
        line = self.make()
        rid = "rsi-rev-" + "a" * 32
        kw = dict(parent=None, generation=1, kind="rollback", decision="rollback", restored="rsi-rev-" + "b" * 32,
                  revision_id=rid)
        first = store.add_revision(self.root, "lab", line["id"], ARTIFACT, **kw)
        self.assertEqual((first["id"], first["restored"]), (rid, "rsi-rev-" + "b" * 32))
        self.assertEqual(store.add_revision(self.root, "lab", line["id"], ARTIFACT, **kw), first)
        with self.assertRaises(IntegrityError):
            store.add_revision(self.root, "lab", line["id"], {"kind": "other"}, **kw)

    def test_revision_retry_finishes_an_interrupted_directory_sync(self):
        line_id = self.make()["id"]
        rid = records.new_revision_id()
        folder = store._line_dir(self.root, "lab", line_id) / "revisions"
        sync = os.fsync

        def fail_directory_sync(fd):
            if stat.S_ISDIR(os.fstat(fd).st_mode):
                raise OSError("directory sync failed")
            sync(fd)

        def publish():
            return store.add_revision(self.root, "lab", line_id, ARTIFACT, parent=None, generation=0,
                                      kind="initial", decision=None, revision_id=rid)

        with patch.object(os, "fsync", fail_directory_sync):
            with self.assertRaisesRegex(OSError, "directory sync failed"):
                publish()
            existing, _ = store.revision(self.root, "lab", line_id, rid)
            with self.assertRaisesRegex(OSError, "directory sync failed"):
                publish()
        with patch.object(store, "_sync_directory", wraps=store._sync_directory) as synced:
            self.assertEqual(publish(), existing)
            synced.assert_called_once_with(folder)

    def test_a_pinned_line_survives_a_changed_profile(self):
        line = self.make()
        changed = profile.load()
        changed["line_defaults"]["ledger_cases"] = 5
        profile.SOURCE.write_text(json.dumps(changed))
        self.assertEqual(profile.load()["line_defaults"]["ledger_cases"], 5)
        self.assertEqual(store.read(self.root, "lab", line["id"])["settings"]["ledger_cases"], 12)

    def test_paired_sequential_needs_a_predictor(self):
        entry = profile.plugin("example")
        entry.update(predictor=False, gates=["paired_fixed"])
        original = profile.plugin
        profile.plugin = lambda plugin_id, *, document: copy.deepcopy(entry)
        try:
            with self.assertRaises(ValueError):
                self.make()
        finally:
            profile.plugin = original

    def test_the_search_proposer_needs_a_predictor(self):
        entry = profile.plugin("example")
        entry.update(predictor=False, gates=["paired_fixed"])
        original = profile.plugin
        profile.plugin = lambda plugin_id, *, document: copy.deepcopy(entry)
        try:
            with self.assertRaisesRegex(ValueError, "^The search proposer needs a plug-in predictor.$"):
                self.make(proposer="search", gate="paired_fixed",
                          gate_params={"gain_margin": 0.05, "healthy_loss_tolerance": 0.1})
            self.make(proposer="single_rule", gate="paired_fixed",
                      gate_params={"gain_margin": 0.05, "healthy_loss_tolerance": 0.1})
        finally:
            profile.plugin = original

    def test_request_id_is_idempotent(self):
        request = "request-0123456789abcd"
        first = self.make(request_id=request)
        again = self.make(request_id=request)
        self.assertEqual(first["id"], again["id"])
        with patch.object(profile, "plugin", side_effect=KeyError("removed")):
            self.assertEqual(self.make(request_id=request), first)
            with self.assertRaisesRegex(ValueError, "registered"):
                self.make(request_id="new-request-01234567")
        self.assertEqual(len(store.lines(self.root, "lab")), 1)
        with self.assertRaises(ConfigChanged):
            self.make(request_id=request, seed=8)
        other = self.make("other", request_id=request)
        self.assertNotEqual(other["id"], first["id"])
        self.assertEqual(len(store.lines(self.root, "lab")), 1)

    def test_another_workspace_gets_key_error(self):
        line = self.make()
        with self.assertRaises(KeyError):
            store.read(self.root, "other", line["id"])
        with self.assertRaises(KeyError):
            store.read(self.root, "lab", "rsi-line-" + "0" * 32)
        with self.assertRaises(KeyError):
            store.read(self.root, "lab", "../lab")
        with self.assertRaises(ValueError):
            store.read(self.root, "Bad Workspace", line["id"])
        self.assertEqual(store.lines(self.root, "other"), [])

    def test_lines_are_newest_first_and_ended_lines_do_not_count(self):
        first, second = self.make(title="a"), self.make(title="b")
        self.assertEqual([row["title"] for row in store.lines(self.root, "lab")], ["b", "a"])
        store.update(self.root, "lab", first["id"], None, lambda row: {**row, "state": "completed"})
        self.assertEqual([row["id"] for row in store.lines(self.root, "lab")], [second["id"], first["id"]])
        store.update(self.root, "lab", second["id"], None, lambda row: {**row, "state": "cancelled"})
        listed = store.lines(self.root, "lab")
        self.assertEqual({row["state"] for row in listed}, {"completed", "cancelled"})

    def test_stale_base_revision_conflicts_and_leaves_the_file(self):
        line = self.make()
        path = self.root / "var/dozo/rsi/lab" / line["id"] / "line.json"
        updated = store.update(self.root, "lab", line["id"], 1, lambda row: {**row, "generation": 1})
        self.assertEqual((updated["n"], updated["generation"]), (2, 1))
        before = path.read_bytes()
        with self.assertRaises(ConfigChanged):
            store.update(self.root, "lab", line["id"], 1, lambda row: {**row, "generation": 2})
        self.assertEqual(path.read_bytes(), before)
        driver = store.update(self.root, "lab", line["id"], None, lambda row: {**row, "generation": 2})
        self.assertEqual(driver["n"], 3)

    def test_a_failing_change_keeps_the_previous_line(self):
        line = self.make()
        def boom(row):
            raise RuntimeError("no")
        with self.assertRaises(RuntimeError):
            store.update(self.root, "lab", line["id"], None, boom)
        self.assertEqual(store.read(self.root, "lab", line["id"]), line)
        with self.assertRaises(ValueError):
            store.update(self.root, "lab", line["id"], None, lambda row: {**row, "id": "rsi-line-" + "1" * 32})

    def test_two_threads_with_the_same_base_one_conflicts(self):
        line = self.make()
        results, gate = [], threading.Barrier(2)
        def work(value):
            gate.wait()
            try:
                store.update(self.root, "lab", line["id"], 1, lambda row: {**row, "generation": value})
                results.append("ok")
            except ConfigChanged:
                results.append("conflict")
        threads = [threading.Thread(target=work, args=(value,)) for value in (1, 2)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual(sorted(results), ["conflict", "ok"])
        self.assertEqual(store.read(self.root, "lab", line["id"])["n"], 2)

    def test_the_line_cap_counts_only_lines_that_have_not_ended(self):
        limit = profile.load()["limits"]["max_lines_per_workspace"]
        made = [self.make(title=f"line {i}") for i in range(limit)]
        with self.assertRaises(ConfigChanged):
            self.make()
        store.update(self.root, "lab", made[0]["id"], None, lambda row: {**row, "state": "completed"})
        self.make()
        with self.assertRaises(ConfigChanged):
            self.make()
        store.update(self.root, "lab", made[1]["id"], None, lambda row: {**row, "state": "cancelled"})
        self.make()
        store.update(self.root, "lab", made[2]["id"], None, lambda row: {**row, "state": "failed"})
        with self.assertRaises(ConfigChanged):
            self.make()
        self.make("other")

    def test_a_refused_create_leaves_no_reservation(self):
        limit = profile.load()["limits"]["max_lines_per_workspace"]
        made = [self.make(title=f"line {i}") for i in range(limit)]
        request = "request-0123456789abcd"
        with self.assertRaises(ConfigChanged):
            self.make(request_id=request)
        store.update(self.root, "lab", made[0]["id"], None, lambda row: {**row, "state": "cancelled"})
        line = self.make(request_id=request, seed=9)
        self.assertEqual(line["settings"]["seed"], 9)

    def test_revisions_are_write_once_and_verified(self):
        line = self.make()
        first = store.add_revision(self.root, "lab", line["id"], ARTIFACT, parent=None, generation=0,
                                   kind="initial", decision=None)
        self.assertRegex(first["id"], records.REVISION_ID.pattern)
        self.assertEqual(first["sha256"], records.digest(ARTIFACT))
        path = self.root / "var/dozo/rsi/lab" / line["id"] / "revisions" / (first["id"] + ".json")
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o444)
        record, content = store.revision(self.root, "lab", line["id"], first["id"])
        self.assertEqual(content, records.canonical(ARTIFACT))
        self.assertEqual((record["parent"], record["kind"], record["generation"]), (None, "initial", 0))
        second = store.add_revision(self.root, "lab", line["id"], {**ARTIFACT, "rules": [1]}, parent=first["id"],
                                    generation=1, kind="promote", decision="promote")
        self.assertNotEqual(first["id"], second["id"])
        back = store.add_revision(self.root, "lab", line["id"], ARTIFACT, parent=second["id"], generation=1,
                                  kind="rollback", decision=None)
        self.assertEqual(back["sha256"], first["sha256"])
        for kind in ("approve", "adjust"):
            store.add_revision(self.root, "lab", line["id"], ARTIFACT, parent=None, generation=1, kind=kind, decision=None)
        with self.assertRaises(ValueError):
            store.add_revision(self.root, "lab", line["id"], ARTIFACT, parent=None, generation=1, kind="other", decision=None)
        with self.assertRaises(ValueError):
            store.add_revision(self.root, "lab", line["id"], {"x": float("nan")}, parent=None, generation=0,
                               kind="initial", decision=None)
        with self.assertRaises(KeyError):
            store.revision(self.root, "lab", line["id"], "rsi-rev-" + "0" * 32)

    def test_revisions_list_oldest_first_and_the_chain_follows_parents_and_restored(self):
        line = self.make()
        self.assertEqual(store.revisions(self.root, "lab", line["id"]), [])
        add = lambda artifact, parent, g, kind, **extra: store.add_revision(  # noqa: E731
            self.root, "lab", line["id"], artifact, parent=parent, generation=g, kind=kind, decision=None, **extra)
        first = add(ARTIFACT, None, 0, "initial")
        second = add({**ARTIFACT, "rules": [1]}, first["id"], 1, "promote")
        aside = add({**ARTIFACT, "rules": [2]}, first["id"], 1, "promote")  # a run whose result was not applied
        back = add(ARTIFACT, second["id"], 2, "rollback", restored=first["id"])
        rows = store.revisions(self.root, "lab", line["id"])
        self.assertEqual([row["id"] for row in rows], [first["id"], second["id"], aside["id"], back["id"]])
        self.assertEqual(rows[3], back)
        self.assertEqual(store.chain(rows, back["id"]), {first["id"], second["id"], back["id"]})
        self.assertEqual(store.chain(rows, aside["id"]), {first["id"], aside["id"]})
        self.assertEqual(store.chain(rows, None), set())
        with self.assertRaises(KeyError):
            store.revisions(self.root, "other", line["id"])

    def test_restored_uses_the_nearest_match_and_stops_before_revisiting_a_revision(self):
        line_id = self.make()["id"]
        first, second, current = (records.new_revision_id() for _ in range(3))
        digest = records.digest(ARTIFACT)
        head = ({"id": current, "parent": second, "sha256": digest}, b"")
        ancestor = ({"id": second, "parent": first, "sha256": digest}, b"")
        # Bound the reads so a regression cannot hang the test runner.
        with patch.object(store, "revision", side_effect=[head, ancestor]):
            self.assertEqual(store.restored(self.root, "lab", line_id, current, digest), second)
        cycle = ({"id": first, "parent": second, "sha256": digest}, b"")
        with patch.object(store, "revision", side_effect=[head, ancestor, cycle]):
            with self.assertRaisesRegex(IntegrityError, "cycle"):
                store.restored(self.root, "lab", line_id, current, records.digest({}))

    def test_an_unreadable_line_record_is_an_integrity_error_and_still_has_its_id(self):
        line = self.make()
        other = self.make(title="Other")
        (self.root / "var/dozo/rsi/lab" / line["id"] / "line.json").write_bytes(b"{")
        with self.assertRaisesRegex(IntegrityError, line["id"]):
            store.read(self.root, "lab", line["id"])
        with self.assertRaises(IntegrityError):
            store.lines(self.root, "lab")
        self.assertEqual(sorted(store.line_ids(self.root, "lab")), sorted([line["id"], other["id"]]))
        self.assertEqual(store.line_ids(self.root, "empty"), [])

    def test_scan_and_the_line_cap_skip_an_unreadable_line_record(self):
        older = self.make(title="Older")
        broken = self.make(title="Broken")
        newer = self.make(title="Newer")
        (self.root / "var/dozo/rsi/lab" / broken["id"] / "line.json").write_bytes(b"[]")
        rows, unreadable = store.scan(self.root, "lab")
        self.assertEqual([row["id"] for row in rows], [newer["id"], older["id"]])
        [(line_id, message)] = unreadable
        self.assertEqual(line_id, broken["id"])
        self.assertIn("unreadable", message)
        self.assertEqual(store.scan(self.root, "empty"), ([], []))
        # The cap counts the readable lines that have not ended: two of a limit of three leave room for one.
        document = profile.load()
        document["limits"]["max_lines_per_workspace"] = 3
        with patch.object(profile, "snapshot", return_value=(document, records.digest(document))):
            self.make(title="Third")
            with self.assertRaises(ConfigChanged):
                self.make(title="Fourth")

    def test_malformed_line_objects_cannot_hide_a_valid_revision(self):
        good = self.make()
        revision = store.add_revision(self.root, "lab", good["id"], ARTIFACT, parent=None, generation=0,
                                      kind="initial", decision=None)
        broken = self.make(title="Newer")
        path = store._line_dir(self.root, "lab", broken["id"]) / "line.json"
        missing_id = dict(broken, created_at="9999-12-31T23:59:59.000000Z")
        del missing_id["id"]
        path.write_bytes(records.canonical(missing_id))
        self.assertEqual(store.pin_revision(self.root, "lab", revision["id"])[2], good["id"])
        for change in (dict(id=good["id"]), dict(workspace="other"), dict(created_at=3), dict(state=[]),
                       dict(n=True), dict(generation=-1), dict(current="not-a-revision"), dict(active_run={}),
                       dict(pending={}), dict(attempts=[]), dict(attempts={"0": -1}), dict(settings={}),
                       dict(history=[]), dict(history=[None])):
            with self.subTest(change=change):
                path.write_bytes(records.canonical({**broken, **change}))
                with self.assertRaisesRegex(IntegrityError, broken["id"]):
                    store.read(self.root, "lab", broken["id"])
                rows, unreadable = store.scan(self.root, "lab")
                self.assertEqual(rows, [good])
                self.assertEqual([key for key, _ in unreadable], [broken["id"]])

    def test_absent_optional_fields_and_absent_line_file_are_distinct_from_damage(self):
        line = self.make()
        path = store._line_dir(self.root, "lab", line["id"]) / "line.json"
        for key in ("request_id", "reason", "code_revision"):
            del line[key]
        path.write_bytes(records.canonical(line))
        self.assertEqual(store.read(self.root, "lab", line["id"]), line)
        path.unlink()
        with self.assertRaises(KeyError):
            store.read(self.root, "lab", line["id"])
        self.assertEqual(store.scan(self.root, "lab"), ([], []))

    def test_a_tampered_revision_is_an_integrity_error(self):
        line = self.make()
        made = store.add_revision(self.root, "lab", line["id"], ARTIFACT, parent=None, generation=0,
                                  kind="initial", decision=None)
        path = self.root / "var/dozo/rsi/lab" / line["id"] / "revisions" / (made["id"] + ".json")
        os.chmod(path, 0o644)
        path.write_bytes(path.read_bytes().replace(b"rule_table_v1", b"rule_table_v2"))
        with self.assertRaises(IntegrityError):
            store.revision(self.root, "lab", line["id"], made["id"])
        with self.assertRaises(IntegrityError):
            store.pin_revision(self.root, "lab", made["id"])

    def test_pin_revision_is_scoped_to_the_workspace(self):
        line = self.make()
        made = store.add_revision(self.root, "lab", line["id"], ARTIFACT, parent=None, generation=0,
                                  kind="initial", decision=None)
        broken = self.make(title="Broken")
        (store._line_dir(self.root, "lab", broken["id"]) / "line.json").write_bytes(b"{")
        content, sha256, owner = store.pin_revision(self.root, "lab", made["id"])
        self.assertEqual((content, sha256, owner), (records.canonical(ARTIFACT), records.digest(ARTIFACT), line["id"]))
        with self.assertRaises(ValueError):
            store.pin_revision(self.root, "other", made["id"])
        with self.assertRaises(ValueError):
            store.pin_revision(self.root, "lab", "rsi-rev-" + "0" * 32)
        with self.assertRaises(ValueError):
            store.pin_revision(self.root, "lab", "../x")
        store.update(self.root, "lab", line["id"], None, lambda row: {**row, "state": "cancelled"})
        self.assertEqual(store.pin_revision(self.root, "lab", made["id"])[2], line["id"])

    def test_generation_files_and_approvals_are_write_once(self):
        line = self.make()
        folder = store.generation_dir(self.root, "lab", line["id"], 2)
        self.assertEqual(folder, self.root / "var/dozo/rsi/lab" / line["id"] / "generations/2")
        sha = store.write_generation_file(self.root, "lab", line["id"], 2, "input.json", {"seed": 1})
        self.assertEqual(sha, records.digest({"seed": 1}))
        self.assertEqual(records.read_verified(folder / "input.json", sha), {"seed": 1})
        store.write_generation_file(self.root, "lab", line["id"], 2, "carried/library.json", {"cases": []})
        self.assertTrue((folder / "carried/library.json").is_file())
        with self.assertRaises(FileExistsError):
            store.write_generation_file(self.root, "lab", line["id"], 2, "input.json", {"seed": 2})
        for name in ("../escape.json", "/abs.json", "a/../../b.json", "x"):
            with self.assertRaises(ValueError):
                store.write_generation_file(self.root, "lab", line["id"], 2, name, {})
        with self.assertRaises(ValueError):
            store.generation_dir(self.root, "lab", line["id"], -1)
        approval = store.record_approval(self.root, "lab", line["id"], 2, "editor", "approve")
        self.assertEqual((approval["generation"], approval["actor"], approval["verdict"]), (2, "editor", "approve"))
        with self.assertRaises(FileExistsError):
            store.record_approval(self.root, "lab", line["id"], 2, "editor", "decline")
        store.record_approval(self.root, "lab", line["id"], 3, "editor", "decline")
        with self.assertRaises(ValueError):
            store.record_approval(self.root, "lab", line["id"], 4, "editor", "maybe")
        with self.assertRaises(KeyError):
            store.record_approval(self.root, "other", line["id"], 4, "editor", "approve")

    def test_nothing_is_written_outside_var(self):
        self.make()
        entries = {path.name for path in self.root.iterdir()}
        self.assertEqual(entries, {"var"})


if __name__ == "__main__":
    unittest.main()
