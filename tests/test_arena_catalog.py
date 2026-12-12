"""Check publisher attribution, variant identity and shared training hardware metadata."""
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from dozo.model_arena import leaderboards as arena
from dozo.model_arena.models import resource_profile
from dozo.core.paths import CONFIG_DIR


class ArenaCatalogTest(unittest.TestCase):
    def test_reference_budgets_change_fit_capacity_only(self):
        with TemporaryDirectory() as root:
            baseline = arena.published_overview(root)
            budgets = baseline["computers"]
            self.assertEqual({k: v["capacity_gib"] for k, v in budgets.items()}, {"simulation": 24, "onboard": 64})
            for budget in budgets.values():
                self.assertIn("Reference", budget["label"])
            catalog = json.loads(arena.REGISTRY.read_bytes())
            catalog["computers"]["simulation"]["capacity_gib"] = 48
            profile = Path(root) / "registry.json"
            profile.write_text(json.dumps(catalog))
            with patch.object(arena, "registry", return_value=arena.registry(profile)):
                updated = arena.published_overview(root)
        self.assertNotEqual(updated["revision"], baseline["revision"])
        capacities = {k: v["gb"] for k, v in updated["computers"].items()}
        self.assertAlmostEqual(capacities["simulation"], 48 * 2**30 / 10**9)
        self.assertAlmostEqual(capacities["onboard"], 64 * 2**30 / 10**9)
        self.assertEqual(updated["published"], baseline["published"])
        for before, after in zip(baseline["models"], updated["models"], strict=True):
            self.assertEqual(after, {**before, "hardware_capacity_gb": capacities})

    def test_logo_and_variant_references_resolve(self):
        catalog = arena.registry()
        families = {item["id"]: item for item in catalog["families"]}
        models = {item["id"]: item for item in catalog["models"]}
        self.assertEqual(len(families), len(catalog["families"]))
        self.assertEqual(len(models), len(catalog["models"]))
        for item in [*families.values(), *models.values()]:
            if item.get("logo_url"):
                url = item["logo_url"]
                self.assertTrue(url.startswith("/workbench/assets/publishers/"))
                self.assertTrue(item["logo_source"].startswith("https://"))
                path = Path(__file__).resolve().parents[1] / "workbench/public" / url.removeprefix("/workbench/")
                self.assertEqual(path.read_bytes()[8:12], b"WEBP")
        for item in models.values():
            self.assertIn(item["family"], families)
            self.assertTrue(item["series"])
            if item.get("parent_model"):
                self.assertEqual(item["series"], models[item["parent_model"]]["series"])
                self.assertEqual(item["family"], models[item["parent_model"]]["family"])
                self.assertIsNone(resource_profile(item))
        sources = {s["id"] for s in catalog["sources"]}
        cells = set()
        for result in catalog["results"]:
            self.assertIn(result["source"], sources)
            self.assertIn(result["model"], models)
            suites = {s["id"] for s in catalog["protocols"][result["benchmark"]]["suites"]}
            for suite, score in result["values"].items():
                key = (result["source"], result["benchmark"], result["model"], suite)
                self.assertNotIn(key, cells)
                cells.add(key)
                self.assertIn(suite, suites)
                self.assertGreaterEqual(score, 0)
                self.assertLessEqual(score, 100)

    def test_checkpoint_sizes_match_pinned_file_inventories(self):
        files = json.loads((CONFIG_DIR / "model_arena/checkpoint-files.json").read_bytes())
        for model in arena.registry()["models"]:
            meta = model.get("checkpoint_metadata")
            if not meta:
                self.assertNotIn(model["id"], files)
                continue
            proof = files[model["id"]]
            self.assertEqual(meta["revision"], proof["revision"])
            self.assertEqual(meta["bytes"], sum(row["bytes"] for row in proof["files"]))
            self.assertEqual(meta["file_count"], len(proof["files"]))
            self.assertEqual(meta["file_count"], len({r["file"] for r in proof["files"]}))
            self.assertTrue(meta["url"].startswith("https://"))

    def test_admission_and_storage_are_from_the_training_registration(self):
        for model in arena.registry()["models"]:
            if not model.get("foundation_id"):
                continue
            registered = json.loads((CONFIG_DIR / "research/foundation" / (model["foundation_id"] + ".json")).read_bytes())
            profile = resource_profile(model)
            self.assertEqual(set(profile["stages"]), set(registered["stages"]))
            sizes = [w["bytes"] for w in registered["weights"]]
            self.assertEqual(profile["artifact_bytes"], sum(sizes) if sizes else None)
            for mode in profile["modes"]:
                stage = registered["stages"][mode["stage"]]
                floor = stage["memory_by_setting"]["min_total_memory_gib"][mode["variant"]] if mode["variant"] else stage["min_total_memory_gib"]
                self.assertEqual(mode["min_total_memory_gib"], floor)
                self.assertEqual(mode["min_gpus"], stage["min_gpus"])
