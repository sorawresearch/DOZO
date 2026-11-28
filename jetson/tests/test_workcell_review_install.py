"""Exercise account registration and exact service scope without a system bus or robot."""
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch


JETSON = Path(__file__).resolve().parents[1]


class InstallReviewTest(unittest.TestCase):
    def test_headless_repeat_registers_desktop_for_user_and_only_restarts_task_feed(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            (root / "bin").mkdir()
            (root / "environment").mkdir()
            entry = "dozo-workcell-review.desktop"
            unit = "dozo-task-feed.service"
            for path in ("bin/install-workcell-review", "bin/dozo-review-wrist", "environment/" + entry):
                shutil.copy2(JETSON / path, root / path)
            shutil.copy2(JETSON / "systemd" / unit, root / "environment" / unit)
            install = runpy.run_path(str(root / "bin/install-workcell-review"))["install"]
            data = root / "user-data"
            gio = Mock()
            app = gio.DesktopAppInfo.new.return_value
            app.supports_uris.return_value = True
            gio.AppInfo.get_default_for_uri_scheme.return_value.get_id.return_value = entry
            service_calls = []
            run = subprocess.run

            def local_run(args, *, check):
                if args[0] == "install":
                    return run(args, check=check)
                self.assertTrue(check)
                service_calls.append(args)

            gi = {"gi": Mock(), "gi.repository": SimpleNamespace(Gio=gio)}
            with patch.dict(sys.modules, gi), patch("os.getuid", return_value=1001), \
                    patch("shutil.which", return_value="/usr/bin/zenity"), patch("subprocess.run", side_effect=local_run), \
                    patch.dict(os.environ, {"XDG_DATA_HOME": str(data), "DISPLAY": "", "WAYLAND_DISPLAY": ""}):
                install()
                install()

            selected = data / "applications" / entry
            self.assertEqual(selected.read_bytes(), (JETSON / "environment" / entry).read_bytes())
            self.assertEqual(selected.stat().st_mode & 0o777, 0o644)
            self.assertEqual(app.set_as_default_for_type.call_count, 2)
            app.set_as_default_for_type.assert_called_with("x-scheme-handler/dozo-workcell")
            gio.AppInfo.get_default_for_uri_scheme.assert_called_with("dozo-workcell")
            self.assertEqual(service_calls, [
                ["sudo", "install", "-m", "0644", root / "environment" / unit, "/etc/systemd/system/" + unit],
                ["sudo", "systemctl", "daemon-reload"], ["sudo", "systemctl", "enable", unit],
                ["sudo", "systemctl", "restart", unit], ["systemctl", "is-active", "--quiet", unit],
            ] * 2)
