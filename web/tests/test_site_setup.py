"""Exercise the source checkout setup CLI without enrolling, opening or probing any hardware."""

import json
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "web"))
from hardware_registry import initial_admission
from site_config import FILE, public_site, read_site, validate_site


class SiteSetupTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.template = self.root / "site.json"
        self.private = self.root / "site.local.json"
        self.template.write_bytes(FILE.read_bytes())

    def setup_cli(self, *arguments):
        return subprocess.run([sys.executable, ROOT / "scripts/setup_site.py", "--output", self.private, *arguments],
                              text=True, capture_output=True)

    def test_custom_paths_stay_out_of_release_and_compute_bundles(self):
        checkout = self.root / "checkout"
        for relative in ("web/site_config.py", "scripts/setup_site.py", "scripts/deploy_project.py",
                         "configs/project/site.json"):
            target = checkout / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes((ROOT / relative).read_bytes())
        (checkout / "dozo").mkdir()
        (self.root / "alias").symlink_to(checkout / "configs", target_is_directory=True)

        def run(script, *args):
            return subprocess.run([sys.executable, checkout / "scripts" / script, *args], cwd=checkout,
                                  capture_output=True, text=True)

        def check_deploy(path):
            # A valid simulation-only profile stops at the station check, before SSH.
            return run("deploy_project.py", "jetson", "--user", "operator", "--verify-only", "--site-profile", path)

        for path, message in (("configs/project/lab.json", "*.local.json"), ("dozo/core/lab.local.json", "dozo/"),
                              ("../alias/lab.json", "*.local.json"), ("CONFIGS/other.json", "*.local.json")):
            with self.subTest(path=path):
                self.assertIn(message, run("setup_site.py", "--output", path).stderr)
                self.assertFalse((checkout / path).exists())
                (checkout / path).parent.mkdir(parents=True, exist_ok=True)
                (checkout / path).write_bytes(FILE.read_bytes())
                self.assertIn(message, check_deploy(path).stderr)

        template = "configs/project/site.json"
        self.assertIn("*.local.json", run("setup_site.py", "--output", template, "--update").stderr)
        self.assertEqual((checkout / template).read_bytes(), FILE.read_bytes())
        self.assertIn("Configure an enabled workcell host", check_deploy(template).stderr)
        for path in ("configs/project/lab.local.json", "../configs/lab.json"):
            with self.subTest(path=path):
                result = run("setup_site.py", "--output", path)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn("Configure an enabled workcell host", check_deploy(path).stderr)

        external = self.root / "external"
        (checkout / "configs").rename(external)
        (checkout / "configs").symlink_to(external, target_is_directory=True)
        self.assertIn("*.local.json", run("setup_site.py", "--output", template, "--update").stderr)
        self.assertEqual((checkout / template).read_bytes(), FILE.read_bytes())

    def test_standalone_is_private_local_and_does_not_collect(self):
        self.assertEqual(self.setup_cli().returncode, 0)
        profile = read_site(self.template)
        with patch("site_config.site", return_value=profile):
            self.assertFalse(any(initial_admission().values()))
        self.assertEqual(profile["network"]["research"]["listen_host"], "127.0.0.1")
        self.assertEqual(profile["network"]["operator_clients"], [])
        self.assertEqual(profile["arms"]["ports"], {})
        self.assertFalse(profile["camera"]["serial"])
        self.assertEqual(stat.S_IMODE(self.private.stat().st_mode), 0o600)

    def test_yaml_create_and_update_use_the_same_runtime_profile(self):
        source = self.root / "site.local.yaml"
        source.write_bytes((ROOT / "configs/project/site.example.yaml").read_bytes())
        self.assertEqual(self.setup_cli("--from-file", source, "--research-port", "9443").returncode, 0)
        source.write_text("labels:\n  research: My GPU host\n")
        self.assertEqual(self.setup_cli("--from-file", source, "--update").returncode, 0)
        profile = read_site(self.template)
        self.assertEqual(profile["labels"]["research"], "My GPU host")
        self.assertEqual(profile["network"]["research"]["port"], 9443)
        self.assertEqual(stat.S_IMODE(self.private.stat().st_mode), 0o600)
        saved = self.private.read_bytes()
        for invalid in ("labels: {}\nlabels: {}\n", "x: &x [*x]", "network: {research: {port: 0}}",
                        "labels: {unknown: wrong}", "camera: {serial: '123'}", "!!python/object:unexpected {}"):
            source.write_text(invalid)
            self.assertNotEqual(self.setup_cli("--from-file", source, "--update").returncode, 0)
            self.assertEqual(self.private.read_bytes(), saved)

    def test_custom_gateway_and_studio_ports_are_validated_before_saving(self):
        result = self.setup_cli("--research-port", "18700", "--studio-port", "18701")
        self.assertEqual(result.returncode, 0, result.stderr)
        profile = read_site(self.template)["network"]
        self.assertEqual((profile["research"]["port"], profile["studio_port"]), (18700, 18701))
        saved = self.private.read_bytes()
        for bad in ("18700", "0", "65536"):
            self.assertNotEqual(self.setup_cli("--update", "--studio-port", bad).returncode, 0)
            self.assertEqual(self.private.read_bytes(), saved)

    def test_partial_enrollment_and_labels_keep_private_values_out_of_public_settings(self):
        result = self.setup_cli("--research-host", "192.0.2.10", "--workcell-host", "192.0.2.11",
                                "--camera-serial", "100000009001", "--arm-port", "arm_B=/dev/serial/by-id/test-port",
                                "--label", "workcell=Imaging bench", "--label", "arm_B=Specimen stage",
                                "--browser-origin", "https://lab.example", "--operator-client", "10.10.1.8")
        self.assertEqual(result.returncode, 0, result.stderr)
        profile = read_site(self.template)
        with patch("site_config.site", return_value=profile):
            self.assertEqual(initial_admission(), dict(workcell=True, camera=True, arm_A=False, arm_B=True))
            published = public_site("research")
        self.assertEqual(published["labels"]["arm_B"], "Specimen stage")
        with patch("site_config.site", return_value={**profile, "camera": {**profile["camera"], "serial": "900000000001"}}):
            self.assertEqual(public_site("workcell")["revision"], published["revision"])
        for secret in ("100000009001", "test-port", "10.10.1.8", "lab.example"):
            self.assertNotIn(secret, json.dumps(published))
        previous = self.private.read_bytes()
        self.assertNotEqual(self.setup_cli().returncode, 0)
        self.assertNotEqual(self.setup_cli("--update", "--arm-port", "arm_A=/dev/serial/by-id/test-port").returncode, 0)
        self.assertEqual(self.private.read_bytes(), previous)
        self.assertEqual(self.setup_cli("--update", "--label", "research=GPU worker").returncode, 0)
        self.assertEqual(read_site(self.template)["labels"]["research"], "GPU worker")
        self.assertEqual(read_site(self.template)["camera"], profile["camera"])

    def test_invalid_or_inactive_station_cannot_create_a_profile(self):
        for args in (("--camera-serial", "123"), ("--browser-origin", "http://lab.example"),
                     ("--operator-client", "8.8.8.8"), ("--operator-client", "127.0.0.1"), ("--label", "research=invalid\nname"),
                     ("--research-host", "not-an-address"), ("--workcell-host", "192.0.2.2",
                      "--arm-port", "arm_A=/dev/ttyUSB0")):
            with self.subTest(args=args):
                self.assertNotEqual(self.setup_cli(*args).returncode, 0)
                self.assertFalse(self.private.exists())

    def test_older_private_profiles_keep_their_station_and_serial_admission(self):
        old = json.loads(FILE.read_text())
        del old["network"]["workcell"]["enabled"]
        del old["labels"]
        old["arms"]["ports"] = {"arm_A": "/dev/serial/by-id/fixture-hardware"}
        old["camera"]["serial"] = "100000009002"
        with patch("site_config.site", return_value=validate_site(old)):
            self.assertEqual(initial_admission(), dict(workcell=True, camera=True, arm_A=True, arm_B=False))
