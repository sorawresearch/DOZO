"""The assistant uses scoped read models without initiating device or arena discovery."""
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import threading
import unittest
from unittest.mock import patch

from dozo.assistant import conversations, tools
from dozo.model_arena.snapshot import ArenaSnapshot


class AssistantReadTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    def test_unchanged_polls_share_only_the_current_scoped_summary(self):
        args = self.root, "reader", "workspace"
        sid = conversations.create(*args, "Trial", "page")["id"]
        conversations.append(*args, sid, [{"type": "user", "text": "First"}])
        item, events = conversations.events_since(*args, sid, 1)
        self.assertEqual(events, [])
        item["title"] = "Request-local change"
        with patch.object(conversations.session_index, "connect", side_effect=AssertionError("Opened SQLite on a cache hit")):
            self.assertEqual(conversations.events_since(*args, sid, 1)[0]["title"], "Trial")
        conversations.rename(*args, sid, "Renamed")
        self.assertEqual(conversations.events_since(*args, sid, 1)[0]["title"], "Renamed")
        with self.assertRaises(KeyError):
            conversations.events_since(self.root, "different", "workspace", sid, 1)
        conversations.append(*args, sid, [{"type": "turn", "state": "done"}])
        item, events = conversations.events_since(*args, sid, 1)
        self.assertEqual((item["state"], [e["seq"] for e in events]), ("done", [2]))
        conversations.remove(*args, sid)
        with self.assertRaises(KeyError):
            conversations.events_since(*args, sid, 2)

    def test_snapshot_filters_both_parents_without_rescanning(self):
        snapshot = ArenaSnapshot(self.root)
        row = {"checkpoint": "visible", "suite": "test", "value": 0, "episodes": 1, "comparable": True}
        snapshot.lab = {"lab_suites": [], "lab_attempts": [], "checkpoints": [], "lab": [
            dict(row, run_id="visible"), dict(row, run_id="private-run"), dict(row, run_id="visible", checkpoint="private-model")]}
        caller = tools.Caller(self.root, "a", "lab", False, include=lambda rid: rid == "visible", arena_view=snapshot.view)
        with patch("dozo.model_arena.lab.overview", side_effect=AssertionError("Unexpected lab scan")):
            data = json.loads(tools.arena_results(caller)["text"])
            self.assertTrue(data["published"])
            self.assertEqual([r["run"] for r in data["lab"]], ["visible"])
            self.assertTrue(json.loads(tools.arena_models(caller)["text"]))

    def test_listed_runs_skip_device_inventory_and_private_parents(self):
        ids = ["vla-" + ch * 32 for ch in "abc"]
        for i, rid in enumerate(ids):
            folder = self.root / "var/dozo/vla/runs" / rid
            folder.mkdir(parents=True)
            job = dict(id=rid, kind="benchmark" if i == 2 else "finetune", state="done", created_at=i,
                       has_checkpoint=False, parent_id=ids[1] if i == 2 else None)
            (folder / "job.json").write_text(json.dumps(job))
        caller = tools.Caller(self.root, "a", "lab", False, include=lambda rid: rid != ids[1])
        with patch("dozo.training.gpu_devices.inventory", side_effect=AssertionError("Unexpected GPU probe")):
            result = json.loads(tools.runs_list(caller)["text"])
        self.assertEqual([r["id"] for r in result], ids[:1])
        self.assertFalse(result[0]["has_checkpoint"])

    def test_transcript_flush_does_not_block_another_folder(self):
        args = self.root, "alice", "lab"
        other = self.root, "bob", "lab"
        sid = conversations.create(*args, "", "page")["id"]
        sid2 = conversations.create(*other, "", "page")["id"]
        entered, release = threading.Event(), threading.Event()
        real_tail = conversations._tail
        def slow_tail(stream, *rest):
            if Path(stream.name).stem == sid:
                entered.set()
                if not release.wait(5):
                    raise AssertionError("Another folder waited for this transcript.")
            return real_tail(stream, *rest)
        with ThreadPoolExecutor(max_workers=2) as pool, patch.object(conversations, "_tail", slow_tail):
            first = pool.submit(conversations.append, *args, sid, [{"type": "user"}])
            try:
                self.assertTrue(entered.wait(3))
                second = pool.submit(conversations.append, *other, sid2, [{"type": "user"}])
                self.assertEqual(second.result(timeout=2)[0]["seq"], 1)
            finally:
                release.set()
            self.assertEqual(first.result()[0]["seq"], 1)

    def test_concurrent_append_rename_and_branch_preserve_sequences(self):
        args = self.root, "alice", "lab"
        sid = conversations.create(*args, "", "page")["id"]
        def append(i):
            return conversations.append(*args, sid, [{"type": "user", "text": str(i)}])[0]["seq"]
        with ThreadPoolExecutor(max_workers=5) as pool:
            additions = [pool.submit(append, i) for i in range(16)]
            rename = pool.submit(conversations.rename, *args, sid, "Renamed")
            self.assertEqual(sorted(f.result() for f in additions), list(range(1, 17)))
            rename.result()
        meta, events = conversations.read(*args, sid)
        self.assertEqual(meta["title"], "Renamed")
        self.assertEqual([e["seq"] for e in events], list(range(1, 17)))
        new, _ = conversations.fork(*args, sid, 8)
        self.assertEqual((new["messages"], new["cursor"]), (7, 7))
        self.assertEqual(conversations.read(*args, new["id"])[1], events[:7])
        with patch.object(conversations, "read", side_effect=AssertionError("Unexpected transcript read")):
            conversations.require_session(*args, sid)
            with self.assertRaises(KeyError):
                conversations.require_session(self.root, "bob", "lab", sid)
