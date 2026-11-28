import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from workcell_controls import Conflict, PENDING_SECONDS, change_request, finish, snapshot, store

ONE, TWO = "1" * 32, "2" * 32


class ControlRequestsTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)

    def change(self, key, action):
        with store(self.root) as db:
            change_request(db, key, action)

    def test_queue_withdraw_and_exact_local_claim(self):
        self.change(ONE, "prepare")
        self.change(ONE, "prepare")
        with self.assertRaises(Conflict):
            self.change(TWO, "prepare")
        self.change(ONE, "cancel")
        self.change(ONE, "cancel")
        with self.assertRaises(Conflict):
            self.change(ONE, "claim")
        self.change(TWO, "prepare")
        self.change(TWO, "review")
        self.change(TWO, "claim")
        with self.assertRaises(Conflict):
            self.change(TWO, "cancel")
        with store(self.root) as db:
            finish(
                db,
                TWO,
                {
                    "ok": True,
                    "outbound_reached": True,
                    "return_reached": True,
                    "trace_file": "private-file",
                },
            )
        with store(self.root) as db:
            state = snapshot(self.root, db)
            row = next(r for r in state["requests"] if r["id"] == TWO)
            self.assertTrue(row["has_feedback"])
            self.assertNotIn("private-file", json.dumps(state))
            self.assertEqual(row["state"], "completed")
            self.assertFalse(state["arm_online"])

    def test_expired_request_never_claims_and_interrupted_requests_never_replay(self):
        with patch("workcell_controls.time.time", return_value=100):
            self.change(ONE, "prepare")
        with patch("workcell_controls.time.time", return_value=101 + PENDING_SECONDS):
            with self.assertRaises(Conflict):
                self.change(ONE, "claim")
            self.change(TWO, "prepare")
            self.change(TWO, "review")
            self.change(TWO, "claim")
        with store(self.root) as db:
            rows = {r["id"]: r["state"] for r in snapshot(self.root, db)["requests"]}
            self.assertEqual(rows, {ONE: "expired", TWO: "interrupted"})
