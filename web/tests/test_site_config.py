import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from site_config import FILE, public_site, read_site, site, validate_site


class SiteConfigTests(unittest.TestCase):
    def test_observation_host_output_uses_the_selected_site(self):
        with tempfile.TemporaryDirectory() as directory:
            checkout = Path(directory)
            command = checkout / "web/site_config.py"
            profile_path = checkout / "configs/project/site.json"
            command.parent.mkdir()
            profile_path.parent.mkdir(parents=True)
            shutil.copyfile(FILE.parents[2] / "web/site_config.py", command)
            profile = json.loads(FILE.read_text())
            profile["network"]["research"]["host"] = "192.0.2.40"
            profile["network"]["workcell"].update(host="192.0.2.51", listen_host="192.0.2.51")
            profile_path.write_text(json.dumps(profile))
            hosts = subprocess.check_output([sys.executable, command, "--hosts"], text=True)
            self.assertEqual(hosts.split(), ["192.0.2.40", "192.0.2.51"])

    def test_default_experiment_archive_retains_thirty_days(self):
        self.assertEqual(site()["telemetry"]["retention_s"], 30 * 86400)

    def test_workbench_listen_addresses_are_independent_of_peer_addresses(self):
        profile = json.loads(FILE.read_text())
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "site.json"
            workcell = profile["network"]["workcell"]
            self.assertEqual(workcell.pop("listen_host"), workcell["host"])
            self.assertEqual(profile["network"]["research"].pop("listen_host"), "127.0.0.1")
            path.write_text(json.dumps(profile))
            defaults = read_site(path)["network"]
            self.assertEqual(defaults["research"]["listen_host"], "*")
            self.assertEqual(defaults["workcell"]["listen_host"], workcell["host"])
            profile["network"]["workcell"]["listen_host"] = "example.invalid"
            path.write_text(json.dumps(profile))
            with self.assertRaises(ValueError):
                read_site(path)

    def test_existing_site_profiles_gain_the_silent_port_recovery_interval(self):
        profile = json.loads(FILE.read_text())
        del profile["arms"]["feedback_reopen_s"]
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "site.json"
            path.write_text(json.dumps(profile))
            self.assertEqual(read_site(path)["arms"]["feedback_reopen_s"], 15)

    def test_existing_profiles_gain_response_cache_limits(self):
        profile = json.loads(FILE.read_text())
        for key in ("report_concurrency", "catalog_preview_ms", "response_cache_entries", "response_cache_bytes", "response_cache_item_bytes"):
            profile["ui"].pop(key)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "site.json"
            path.write_text(json.dumps(profile))
            loaded = read_site(path)["ui"]
            self.assertEqual(loaded["report_concurrency"], 3)
            self.assertEqual(loaded["catalog_preview_ms"], 30000)
            self.assertEqual(loaded["response_cache_entries"], 48)
            self.assertEqual(loaded["response_cache_bytes"], 8 * 1024 * 1024)
            self.assertEqual(loaded["response_cache_item_bytes"], 1024 * 1024)

    def test_browser_profile_publishes_configured_workcell_devices(self):
        profile = read_site(FILE)
        profile["network"]["workcell"]["enabled"] = False
        with patch("site_config.site", return_value=profile):
            self.assertEqual(public_site("research")["workcell_devices"],
                             {"workcell": False, "camera": False, "arm_A": False, "arm_B": False})
        station = json.loads(json.dumps(profile))
        station["network"]["workcell"]["enabled"] = True
        station["camera"]["serial"] = "123456789012"
        station["arms"]["ports"] = {"arm_A": "/dev/serial/by-id/usb-arm-a"}
        with patch("site_config.site", return_value=station):
            published = public_site("research")
        self.assertEqual(published["workcell_devices"],
                         {"workcell": True, "camera": True, "arm_A": True, "arm_B": False})
        self.assertNotIn("usb-arm-a", json.dumps(published))
        self.assertNotIn("123456789012", json.dumps(published))

    def test_hosts_default_to_their_product_names(self):
        raw = json.loads(Path(FILE).read_text(encoding="utf-8"))
        self.assertEqual((raw["labels"]["research"], raw["labels"]["workcell"]), ("Simulation Computer", "Onboard Computer"))
        raw.pop("labels")
        labels = validate_site(raw)["labels"]
        self.assertEqual((labels["research"], labels["workcell"]), ("Simulation Computer", "Onboard Computer"))

    def test_private_topology_is_never_in_the_browser_profile(self):
        research = public_site("research")
        workcell = public_site("workcell")
        self.assertEqual(research["revision"], workcell["revision"])
        self.assertNotEqual(research["role"], workcell["role"])
        self.assertEqual(research["spatial_reference"], site()["spatial_reference"])
        text = json.dumps(research)
        for private in ("operator_clients", "listen_host", "baudrate", "serial", "ports"):
            self.assertNotIn(private, text)

    def test_research_browser_origins_are_optional_normalized_and_private(self):
        profile = json.loads(FILE.read_text())
        research = profile["network"]["research"]
        research.pop("browser_origins", None)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "site.json"
            path.write_text(json.dumps(profile))
            self.assertEqual(read_site(path)["network"]["research"]["browser_origins"], [])
            research["browser_origins"] = ["http://192.0.2.51:8765", "https://Workbench.Example:443/"]
            path.write_text(json.dumps(profile))
            loaded = read_site(path)
            self.assertEqual(loaded["network"]["research"]["browser_origins"],
                             ["http://192.0.2.51:8765", "https://workbench.example"])
            with patch("site_config.site", return_value=loaded):
                for role in ("research", "workcell"):
                    published = json.dumps(public_site(role))
                    for private in ("browser_origins", "192.0.2.51", "workbench.example"):
                        self.assertNotIn(private, published)

    def test_invalid_browser_origins_fail_site_validation(self):
        profile = json.loads(FILE.read_text())
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "site.json"
            for invalid in ("https://workbench.example", [None], ["workbench.example"],
                            ["ftp://workbench.example"], ["https://workbench.example/app"],
                            ["https://*.example"], ["http://workbench.example:65536"],
                            ["https://workbench.example?query"], ["https://workbench.example#page"],
                            ["https://user@workbench.example"]):
                with self.subTest(invalid=invalid):
                    profile["network"]["research"]["browser_origins"] = invalid
                    path.write_text(json.dumps(profile))
                    with self.assertRaises(ValueError):
                        read_site(path)

    def test_invalid_cross_field_configuration_fails_before_serving(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "site.json"
            for group, key, value in (("telemetry", "interval_s", 0), ("telemetry", "chart_window_s", 9999),
                                      ("telemetry", "retention_s", 10), ("camera", "remote_width", 9000), ("camera", "publish_fps", 100),
                                      ("ui", "notice_duration_ms", 999), ("ui", "notice_stack_limit", 11),
                                      ("ui", "report_concurrency", 7),
                                      ("ui", "response_cache_item_bytes", 9 * 1024 * 1024),
                                      ("spatial_reference", "base_spacing_m", 0),
                                      ("spatial_reference", "base_center_y_m", float("nan")),
                                      ("ui", "run_poll_ms", True), ("arms", "query_interval_s", 0),
                                      ("ui", "monitor_confirmation_samples", 0), ("arms", "supply_voltage_range_v", [12, 7]),
                                      ("arms", "feedback_reopen_s", 0)):
                site = json.loads(FILE.read_text())
                site[group][key] = value
                path.write_text(json.dumps(site))
                with self.subTest(key=key), self.assertRaises(ValueError):
                    read_site(path)
