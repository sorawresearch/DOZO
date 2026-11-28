"""Matrix choices belong to the signed-in user and the active workspace."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from dozo.model_arena import matrix as matrix


class MatrixSettingsTest(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.columns = matrix.allowed_columns({
            "libero": {"suites": [{"id": "spatial"}, {"id": "average"}]},
            "robodojo-sim": {"suites": [{"id": "average"}, {"id": "success-rate"}]},
            "robocasa": {"suites": [{"id": "average"}]}}, [{"id": "import-example"}], [{"id": "heldout"}])

    def read(self, user="a", workspace="alpha"):
        return matrix.preferences(self.root, user, workspace, self.columns)

    def save(self, revision, cols):
        return matrix.save_preferences(self.root, "a", "alpha", self.columns,
                                       {"visible_benchmarks": cols, "revision": revision})

    def test_order_visibility_reset_and_removed_columns(self):
        default = self.read()
        self.assertEqual(default["visible_benchmarks"], ["robodojo-sim", "libero", "robocasa"])
        self.assertFalse(default["lab_default"])
        self.assertEqual(default, self.read("b"))
        self.assertNotIn("libero/average", self.columns)
        custom = self.save(default["revision"], ["import-example", "lab:heldout", "libero/spatial"])
        self.assertEqual(custom, self.read())
        self.assertEqual(default, self.read("b"))
        self.assertEqual(default, self.read("a", "beta"))
        self.columns.remove("import-example")
        self.assertEqual(self.read()["visible_benchmarks"], ["lab:heldout", "libero/spatial"])
        with self.assertRaises(RuntimeError):
            self.save(custom["revision"], None)
        self.assertEqual(self.save(self.read()["revision"], None)["visible_benchmarks"], default["visible_benchmarks"])

    def test_workspace_default_under_personal_views(self):
        stale = self.read("editor")["revision"]
        lab = matrix.save_preferences(self.root, "editor", "alpha", self.columns,
                                      {"scope": "workspace", "visible_benchmarks": ["libero", "lab:heldout"], "revision": stale})
        self.assertTrue(lab["lab_default"])
        # Members without their own view follow the new default; another workspace does not.
        self.assertEqual(self.read("b")["visible_benchmarks"], ["libero", "lab:heldout"])
        self.assertEqual(self.read("b", "beta")["visible_benchmarks"], ["robodojo-sim", "libero", "robocasa"])
        mine = self.save(self.read()["revision"], ["robocasa"])
        self.assertEqual(mine["default_benchmarks"], ["libero", "lab:heldout"])
        # Changing the default does not overwrite a member's own view, and a stale default editor conflicts.
        with self.assertRaises(RuntimeError):
            matrix.save_preferences(self.root, "editor", "alpha", self.columns,
                                    {"scope": "workspace", "visible_benchmarks": None, "revision": stale})
        reset = matrix.save_preferences(self.root, "editor", "alpha", self.columns,
                                        {"scope": "workspace", "visible_benchmarks": None, "revision": self.read("editor")["revision"]})
        self.assertFalse(reset["lab_default"])
        self.assertEqual(self.read()["visible_benchmarks"], ["robocasa"])
        self.assertEqual(self.read("b")["visible_benchmarks"], ["robodojo-sim", "libero", "robocasa"])
        with self.assertRaises(ValueError):
            matrix.save_preferences(self.root, "editor", "alpha", self.columns,
                                    {"scope": "everyone", "visible_benchmarks": None, "revision": reset["revision"]})

    def test_concurrent_saves_and_validation(self):
        revision = self.read()["revision"]
        def update(k):
            try:
                self.save(revision, [k])
                return True
            except RuntimeError:
                return False
        with ThreadPoolExecutor(max_workers=2) as pool:
            self.assertEqual(sorted(pool.map(update, ["robocasa", "libero"])), [False, True])
        current = self.read()
        for bad in ([], ["libero", "libero"], ["other-workspace"], {"column": "libero"}, [None]):
            with self.assertRaises(ValueError):
                self.save(current["revision"], bad)
        self.assertEqual(current, self.read())


if __name__ == "__main__":
    unittest.main()
