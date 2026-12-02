import json
import sqlite3
import unittest
from contextlib import closing

from dozo.data import DatasetStore
import test_dataset_store as fixtures


class FrozenSplitTests(unittest.TestCase):
    def setUp(self):
        self.fixture = fixtures.DatasetStoreTests()
        self.fixture.setUp()
        self.addCleanup(self.fixture.doCleanups)
        self.store = self.fixture.store
        self.rows = [self.fixture.source(f"e{i}", offset=i) for i in range(16)]

    def test_ten_extensions_keep_groups_and_published_manifests(self):
        first = self.store.create("Capture", self.rows[:4], split_groups={"e0": "Monday", "e1": "Monday"})
        plan = first["split_policy"]["plan_id"]
        old = {r["run_id"]: r["split"] for r in first["sources"]}
        self.assertEqual(old["e0"], old["e1"])
        for n in range(5, 15):
            version = DatasetStore(self.fixture.root).create("Capture", self.rows[:n], split_groups={"e4": "Monday"})
            current = {r["run_id"]: r["split"] for r in version["sources"]}
            self.assertEqual(current["e4"], old["e0"])
            self.assertEqual({key: current[key] for key in old}, old)
            self.assertEqual(version["split_policy"]["plan_id"], plan)
            old = current
        self.assertEqual(self.store.get(first["id"]), first)
        repeated = self.store.create("Capture", self.rows[:4], split_groups={"e0": "Monday", "e1": "Monday"})
        self.assertEqual(repeated["id"], first["id"])

    def test_extension_of_historical_manifest_keeps_its_original_bytes(self):
        from dozo.data.integrity import digest_json
        first = self.store.create("Archive", self.rows[:4])
        # Reconstruct the exact v1 hashing and ranking contract of an existing catalog.
        sources = [{k: v for k, v in s.items() if k not in {"split_group", "group_origin", "group_label"}}
                   for s in first["sources"]]
        fraction = first["split_policy"]["validation_fraction"]
        ranked = sorted({s["channel_sha256"] for s in sources})
        held = set(ranked[:max(1, int(len(ranked) * fraction))])
        for s in sources:
            s["split"] = "validation" if s["channel_sha256"] in held else "train"
        legacy = {**first, "sources": sources, "split_policy": {"validation_fraction": fraction},
                  "digest": digest_json([first["channel"], sources]),
                  "splits": {side: sum(s["sample_count"] for s in sources if s["split"] == side)
                             for side in ("train", "validation")}}
        summary = {k: v for k, v in legacy.items() if k not in {"schema", "sources"}}
        with closing(self.store._connect()) as db, db:
            db.execute("UPDATE versions SET digest=?,summary=?,manifest=? WHERE id=?",
                       (legacy["digest"], json.dumps(summary), json.dumps(legacy), legacy["id"]))
        self.assertEqual(self.store.get(legacy["id"]), legacy)
        expanded = self.store.create("Archive", self.rows[:6], split_from=legacy["id"])
        self.assertEqual({s["run_id"]:s["split"] for s in expanded["sources"] if s["run_id"] in {v["run_id"] for v in sources}},
                         {s["run_id"]:s["split"] for s in sources})
        self.assertEqual(self.store.get(legacy["id"]), legacy)

    def test_conflicting_groups_and_workspace_parent(self):
        first = self.store.create("Capture", self.rows[:4], workspace="a")
        with self.assertRaisesRegex(ValueError, "workspace"):
            self.store.create("Capture", self.rows[:5], split_from=first["id"], workspace="b")
        sides = {s["split"]: s["run_id"] for s in first["sources"]}
        with self.assertRaisesRegex(ValueError, "frozen"):
            self.store.create("Capture", self.rows[:4], workspace="a", split_from=first["id"],
                              split_groups={s: "joined" for s in sides.values()})
        new = self.store.create("Capture", self.rows[:4], workspace="a", split_seed=29)
        self.assertNotEqual(first["split_policy"]["plan_id"], new["split_policy"]["plan_id"])

    def test_failed_native_insert_has_no_publication_callback(self):
        self.store._initialize()
        with closing(self.store._connect()) as db, db:
            db.execute("CREATE TRIGGER fail BEFORE INSERT ON versions BEGIN SELECT RAISE(ABORT, 'fixture'); END")
        rows = []
        with self.assertRaises(sqlite3.IntegrityError):
            self.store.create("Lost", self.rows[:3], on_create=rows.append)
        self.assertEqual(rows, [])
        self.assertEqual(self.store.list(), [])
