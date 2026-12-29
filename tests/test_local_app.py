"""Check the personal launcher's installation decisions and service supervision."""
from contextlib import redirect_stdout
import io
import json
from pathlib import Path
import signal
import socket
import subprocess
import sys
from tempfile import TemporaryDirectory
import time
import unittest
from unittest.mock import patch

from scripts import local_app


class LocalAppTests(unittest.TestCase):
    def setUp(self):
        scratch = TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.home = Path(scratch.name).resolve() / "home"
        self.root = self.home / "current"

    def receipt(self, files):
        path = self.root / local_app.RECEIPT
        path.parent.mkdir(parents=True)
        path.write_text(json.dumps({"role": "simulation", "files": files}))

    def install(self, files, work=(), port=None):
        published = []

        def activate(role, root, staging, **_):
            site = staging / "site.local.json"
            published.append((json.loads((staging / "release.json").read_bytes())["files"],
                              json.loads(site.read_bytes()) if site.exists() else None))

        self.home.mkdir(exist_ok=True)
        output = io.StringIO()
        with (patch.object(local_app, "stage_release", return_value={"files": files}),
              patch.object(local_app, "pending", return_value=list(work)),
              patch.object(local_app, "activate", activate), redirect_stdout(output)):
            local_app.install(self.home, port, None)
        return published, output.getvalue()

    def test_first_installation_uses_a_private_loopback_site_and_requests_a_password(self):
        [(files, site)], _ = self.install({"a": 1}, port=9123)
        self.assertEqual(files, {"a": 1})
        self.assertEqual(site["network"]["research"]["port"], 9123)
        self.assertEqual(site["network"]["research"]["listen_host"], "127.0.0.1")
        self.assertTrue((self.home / ".password-pending").exists())

    def test_next_start_removes_an_interrupted_publication(self):
        abandoned = self.home / ".current.dozo-candidate-x"
        abandoned.mkdir(parents=True)
        (abandoned / "partial").touch()
        self.install({"a": 1})
        self.assertFalse(abandoned.exists())

    def test_unchanged_checkout_is_not_published_again(self):
        self.receipt({"a": 1})
        self.assertEqual(self.install({"a": 1})[0], [])

    def test_update_keeps_the_site_and_password(self):
        self.receipt({"a": 1})
        self.assertEqual(self.install({"a": 2}, work=["GPU compute PIDs: 7"])[0], [({"a": 2}, None)])
        self.assertFalse((self.home / ".password-pending").exists())

    def test_unfinished_work_postpones_an_update(self):
        self.receipt({"a": 1})
        published, output = self.install({"a": 2}, work=["jobs: 1 running"])
        self.assertEqual(published, [])
        self.assertIn("jobs: 1 running", output)

    def test_environment_requires_the_exact_pins_and_a_working_import(self):
        lock = Path(self.home.parent, "lock.txt")
        python = Path(sys.executable)
        from importlib.metadata import version
        lock.write_text(f"numpy=={version('numpy')}\n")
        self.assertTrue(local_app.environment_ready(python, lock, "import json"))
        self.assertFalse(local_app.environment_ready(python, lock, "import missing_dozo_module"))
        lock.write_text("numpy==0.0.1\n")
        self.assertFalse(local_app.environment_ready(python, lock, "import json"))
        self.assertFalse(local_app.environment_ready(self.home / "python", lock, ""))

    def test_a_surviving_service_keeps_the_installation_locked(self):
        with local_app.exclusive(self.home) as lock:
            service = self.service("import time; time.sleep(60)")
            service.start(self.home, None, lock)
            local_app.record_owners(lock, [service])
        try:
            with self.assertRaisesRegex(local_app.LocalError, str(service.process.pid)):
                with local_app.exclusive(self.home):
                    pass
        finally:
            local_app.stop([service])
        with local_app.exclusive(self.home):
            pass

    def service(self, code, stop_signal=signal.SIGTERM):
        return local_app.Service("sample", [sys.executable, "-c", code], self.home, stop_signal)

    def test_supervisor_restarts_a_stopped_service(self):
        with local_app.exclusive(self.home) as lock:
            service = self.service("print('up', flush=True)")
            service.delay = 0.1
            log = self.home / "sample.log"
            sleep = time.sleep

            def interrupt_after_three(_):
                sleep(0.02)
                if log.exists() and log.read_text().count("up") >= 3:
                    raise KeyboardInterrupt

            with (patch.object(local_app.time, "sleep", interrupt_after_three), redirect_stdout(io.StringIO()),
                  self.assertRaises(KeyboardInterrupt)):
                service.start(self.home, None, lock)
                local_app.supervise([service], self.home, None, lock)
            local_app.stop([service])
            self.assertGreaterEqual(log.read_text().count("up"), 3)

    def test_missing_uv_is_reported_before_the_build(self):
        output = io.StringIO()
        with (patch.object(local_app, "uv_command", side_effect=RuntimeError("Install uv")),
              patch.object(local_app.signal, "signal"), patch.object(local_app.subprocess, "run") as run,
              redirect_stdout(output)):
            code = local_app.main(["--home", str(self.home), "start"])
        self.assertEqual(code, 1)
        self.assertIn("dozo: Install uv", output.getvalue())
        run.assert_not_called()

    def test_occupied_port_names_the_option_that_changes_it(self):
        with socket.socket() as busy:
            busy.bind(("127.0.0.1", 0))
            busy.listen()
            network = {"research": {"port": busy.getsockname()[1]}, "studio_port": 1}
            with self.assertRaisesRegex(local_app.LocalError, "--port"):
                local_app.check_ports(network)

    def test_installation_inside_the_checkout_is_refused(self):
        with patch("sys.stderr", io.StringIO()), self.assertRaises(SystemExit):
            local_app.main(["--home", str(local_app.REPO / "local"), "start"])

    def test_command_works_through_a_symlink(self):
        self.home.mkdir()
        link = self.home / "dozo"
        link.symlink_to(local_app.REPO / "bin/dozo")
        result = subprocess.run([link, "--help"], capture_output=True, text=True, env={
            **local_app.os.environ, "DOZO_PYTHON": sys.executable})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("set-password", result.stdout)


if __name__ == "__main__":
    unittest.main()
