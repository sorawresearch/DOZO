import hashlib
import random
import tempfile
import unittest
from pathlib import Path

from dozo.data.integrity import IntegrityError
from dozo.robot_learning.rsi import records


def make_case():
    return {"key": "k", "artifact": "0" * 64,
            "decisions": [{"action": {}, "consulted": ["r"], "readouts": []}],
            "submitted": False, "deployment": None, "evidence": None}


class RecordsTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.dir = Path(self._tmp.name)

    def test_ids(self):
        self.assertTrue(records.LINE_ID.fullmatch(records.new_line_id()))
        self.assertTrue(records.REVISION_ID.fullmatch(records.new_revision_id()))
        self.assertNotEqual(records.new_line_id(), records.new_line_id())

    def test_stream_seeds_from_the_sha256_of_its_parts(self):
        parts = (7, "ledger", 3, 2, "case", 5)
        expected = random.Random(int.from_bytes(
            hashlib.sha256(":".join(map(str, parts)).encode()).digest()[:8], "big"))
        self.assertEqual(records.stream(*parts).random(), expected.random())

    def test_unit_in_range_and_deterministic(self):
        value = records.unit(1, "p", 2, 3, "x")
        self.assertTrue(0.0 <= value < 1.0)
        self.assertEqual(value, records.unit(1, "p", 2, 3, "x"))

    def test_digest_is_key_order_independent(self):
        self.assertEqual(records.digest({"a": 1, "b": [1, 2]}), records.digest({"b": [1, 2], "a": 1}))
        with self.assertRaises(ValueError):
            records.canonical({"a": float("nan")})

    def test_case_needs_pivotal(self):
        case = make_case()
        records.check_case(case)
        with self.assertRaises(ValueError):
            records.check_case(case, needs=frozenset({"pivotal"}))
        case["decisions"][0]["pivotal"] = ["r"]
        records.check_case(case, needs=frozenset({"pivotal"}))

    def test_case_needs_forecasts(self):
        case = make_case()
        case["decisions"][0]["readouts"] = [{"stage": "attempt", "value": 1}]
        records.check_case(case)
        with self.assertRaises(ValueError):
            records.check_case(case, needs=frozenset({"forecasts"}))
        case["decisions"][0]["readouts"][0].update(chosen={"interval": [0, 1]}, rival={"interval": [0, 2]})
        records.check_case(case, needs=frozenset({"forecasts"}))

    def test_forecast_credit_rejects_incomplete_or_string_intervals(self):
        case = make_case()
        valid = {"chosen": {"interval": [1]}, "rival": {"interval": [0, 2]}}
        for row in (valid, dict(valid, value=1, chosen=None), dict(valid, value=1, rival={"interval": "21"})):
            case["decisions"][0]["readouts"] = [row]
            with self.assertRaisesRegex(ValueError, "interval"):
                records.check_case(case, needs={"forecasts"})

    def test_case_rejects_malformed(self):
        for mutate in (lambda c: c.pop("key"), lambda c: c.update(decisions=[]),
                       lambda c: c["decisions"][0].update(consulted="r"),
                       lambda c: c["decisions"][0].pop("action")):
            case = make_case()
            mutate(case)
            with self.assertRaises(ValueError):
                records.check_case(case)

    def test_write_once_refuses_second_write(self):
        sha = records.write_once(self.dir / "a.json", {"x": 1})
        self.assertEqual(records.read_verified(self.dir / "a.json", sha), {"x": 1})
        self.assertEqual((self.dir / "a.json").stat().st_mode & 0o777, 0o444)
        with self.assertRaises(FileExistsError):
            records.write_once(self.dir / "a.json", {"x": 2})
        self.assertEqual(records.read_verified(self.dir / "a.json", sha), {"x": 1})

    def test_read_verified_detects_tamper(self):
        sha = records.write_once(self.dir / "a.json", {"x": 1})
        with self.assertRaises(IntegrityError):
            records.read_verified(self.dir / "a.json", "0" * 64)
        self.assertEqual(len(sha), 64)


if __name__ == "__main__":
    unittest.main()
