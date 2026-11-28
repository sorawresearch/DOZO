"""The maintainer watch must distinguish newer releases from unverifiable publisher data."""
from copy import deepcopy
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import subprocess
import unittest
from unittest.mock import patch

from dozo.assistant.runtime import upstream


class AssistantUpstreamTest(unittest.TestCase):
    def setUp(self):
        self.tag, self.head = "1.7.1", "b" * 40
        self.old = {}
        self.new = {}
        self.urls = {}
        owner = {"full_name": upstream.CANONICAL, "owner": {"login": "earendil-works"}}
        self.urls[f"https://api.github.com/repos/{upstream.CANONICAL}"] = owner
        self.urls[f"https://api.github.com/repos/{upstream.CANONICAL}/releases/latest"] = {"tag_name": "v" + self.tag}
        self.urls[f"https://api.github.com/repos/{upstream.CANONICAL}/commits/v{self.tag}"] = {"sha": self.head}
        for name, directory in upstream.DIRECTORIES.items():
            new = "@earendil-works/" + name
            self.old[new] = {"version": "1.7.0"}
            self.new[new] = {"version": self.tag}
            meta = {"name": new, "version": self.tag, "repository": {
                "url": "git+https://github.com/earendil-works/pi.git", "directory": directory},
                "engines": {"node": ">=22.19.0"}}
            self.urls[f"https://registry.npmjs.org/{new}/latest"] = meta
            self.urls[f"https://raw.githubusercontent.com/{upstream.CANONICAL}/{self.head}/{directory}/package.json"] = dict(meta)
        self.fetch = patch.object(upstream, "fetch_json", side_effect=lambda key: deepcopy(self.urls[key]))
        self.fetch.start()
        self.addCleanup(self.fetch.stop)

    def test_reports_both_package_updates_and_required_engine(self):
        version, revision, changes = upstream.check_latest(self.old, "a" * 40)
        self.assertEqual((version, revision), (self.tag, self.head))
        self.assertEqual(len(changes), 2)
        self.assertTrue(all("Node >=22.19.0" in change for change in changes))

    def test_moved_tag_cannot_replace_the_recorded_commit(self):
        with self.assertRaisesRegex(ValueError, "reviewed Pi commit"):
            upstream.verify(self.new, "c" * 40)

    def test_current_names_and_identical_source_are_clean(self):
        self.assertEqual(upstream.check_latest(self.new, self.head)[2], [])
        self.assertEqual(len(upstream.check_latest(self.new, "c" * 40)[2]), 2)

    def test_unexpected_ownership_and_deprecation_are_errors(self):
        path = "https://api.github.com/repos/" + upstream.CANONICAL
        self.urls[path]["owner"] = {"login": "unknown"}
        with self.assertRaisesRegex(ValueError, "ownership"):
            upstream.check_latest(self.old, self.head)
        self.urls[path]["owner"] = {"login": "earendil-works"}
        self.urls["https://registry.npmjs.org/@earendil-works/pi-ai/latest"]["deprecated"] = "withdrawn"
        with self.assertRaisesRegex(ValueError, "deprecated"):
            upstream.check_latest(self.old, self.head)

    def test_latest_checkout_fetches_the_reviewed_candidate_without_touching_existing_files(self):
        with TemporaryDirectory() as folder:
            source, target = Path(folder) / "remote", Path(folder) / "checkout"
            subprocess.run(["git", "init", "-q", str(source)], check=True)
            git = ["git", "-C", str(source)]
            subprocess.run(git + ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                                  "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "Fixture"], check=True)
            head = subprocess.check_output(git + ["rev-parse", "HEAD"], text=True).strip()
            url = f"https://github.com/{upstream.CANONICAL}.git"
            env = {"GIT_CONFIG_COUNT": "1", "GIT_CONFIG_KEY_0": f"url.{source.as_uri()}.insteadOf", "GIT_CONFIG_VALUE_0": url}
            with patch.dict(os.environ, env), patch.object(upstream, "verify", side_effect=AssertionError("Fetched superseded pins")), \
                    patch.object(upstream, "check_latest", return_value=(self.tag, head, [])), \
                    patch("sys.argv", ["upstream.py", "--checkout-latest", str(target)]):
                self.assertEqual(upstream.main(), 0)
                with self.assertRaises(FileExistsError):
                    upstream.main()
            self.assertEqual(subprocess.check_output(["git", "-C", str(target), "rev-parse", "HEAD"], text=True).strip(), head)
            self.assertEqual(subprocess.check_output(["git", "-C", str(target), "remote", "get-url", "origin"], text=True).strip(), url)

    def test_prepare_upgrade_publishes_only_verified_candidate_files(self):
        for package in self.new:
            record = self.urls[f"https://registry.npmjs.org/{package}/latest"]
            self.urls[f"https://registry.npmjs.org/{package}/{self.tag}"] = dict(record, dist={"integrity": "fixture-digest"})
        def resolve(command, cwd, check):
            self.assertIn("--ignore-scripts", command)
            self.assertIn("--package-lock-only", command)
            manifest = json.loads((cwd / "package.json").read_bytes())
            self.assertEqual(manifest["piCommit"], self.head)
            self.assertEqual(set(manifest["devDependencies"]) - {"vite"}, self.new.keys())
            self.assertTrue(all(manifest["devDependencies"][pkg] == self.tag for pkg in self.new))
            entries = {"node_modules/" + package: {"version": self.tag, "integrity": digest} for package in self.new}
            (cwd / "package-lock.json").write_text(json.dumps({"packages": entries}))

        original = upstream.pins()
        with TemporaryDirectory() as folder, patch.object(upstream.subprocess, "run", side_effect=resolve):
            candidate = Path(folder) / "pins"
            digest = "wrong"
            with self.assertRaisesRegex(ValueError, "lock differs"):
                upstream.prepare_upgrade(candidate, self.tag, self.head)
            self.assertFalse(candidate.exists())
            digest = "fixture-digest"
            upstream.prepare_upgrade(candidate, self.tag, self.head)
            self.assertEqual(sorted(p.name for p in candidate.iterdir()), ["package-lock.json", "package.json"])
            with self.assertRaises(FileExistsError):
                upstream.prepare_upgrade(candidate, self.tag, self.head)
            self.assertEqual(upstream.pins(), original)

    def test_release_manifest_and_npm_must_agree(self):
        url = f"https://raw.githubusercontent.com/{upstream.CANONICAL}/{self.head}/packages/ai/package.json"
        self.urls[url]["version"] = "2.0.0"
        with self.assertRaisesRegex(ValueError, "source manifest"):
            upstream.check_latest(self.new, self.head)
        self.urls[url]["version"] = self.tag
        self.urls["https://registry.npmjs.org/@earendil-works/pi-ai/latest"]["version"] = "1.6.2"
        with self.assertRaisesRegex(ValueError, "release and npm"):
            upstream.check_latest(self.new, self.head)
