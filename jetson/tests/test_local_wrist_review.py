"""Exercise the local reviewer with fixture telemetry and simulated OS services."""
from contextlib import ExitStack, contextmanager, redirect_stderr, redirect_stdout
from importlib.machinery import SourceFileLoader
from importlib.util import module_from_spec, spec_from_loader
from io import StringIO
from pathlib import Path
import socket
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch

JETSON = Path(__file__).resolve().parents[1]
loader = SourceFileLoader("local_wrist_review", str(JETSON / "bin" / "dozo-review-wrist"))
reviewer = module_from_spec(spec_from_loader(loader.name, loader))
loader.exec_module(reviewer)
from workcell_controls import change_request, store

KEY = "1" * 32
LINK = "dozo-workcell://review/" + KEY
HEADER = "Num RefCount Protocol Flags Type St Inode Path\n"


class LocalWristReviewTest(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.root = Path(self.stack.enter_context(tempfile.TemporaryDirectory()))
        self.stack.enter_context(redirect_stdout(StringIO()))
        self.stack.enter_context(redirect_stderr(StringIO()))
        self.kernel = self.root / "unix"
        self.kernel.write_text(HEADER)
        self.socket_path = self.root / "probe.sock"
        self.dropdir = self.root / "drop"
        self.dropdir.mkdir()
        for attr, value in (("ROOT", self.root), ("STATE_DIR", self.root), ("SOCKET", self.socket_path),
                            ("KERNEL_SOCKETS", self.kernel), ("DROP_DIR", self.dropdir)):
            self.stack.enter_context(patch.object(reviewer, attr, value))
        self.stack.enter_context(patch.object(reviewer, "store", side_effect=lambda: store(self.root)))
        self.clock = 100
        self.stack.enter_context(patch.object(reviewer.time, "monotonic", side_effect=lambda: self.clock))
        self.stack.enter_context(patch.object(reviewer.time, "time", return_value=1_000))
        self.stack.enter_context(patch.object(reviewer.time, "sleep"))
        self.local = self.stack.enter_context(patch.object(reviewer, "local_console", return_value=True))
        self.shell = self.stack.enter_context(patch.object(reviewer.subprocess, "run", side_effect=self.run_process))
        self.stack.enter_context(patch.object(reviewer.subprocess, "Popen", side_effect=AssertionError("Unexpected process")))
        self.commands = []
        self.ask_response = "PROBE A\n"
        self.ask_delay = 0
        self.failure_command = None
        self.after_sudo = None
        self.fail_cleanup = False
        self.environment = ""
        with store(self.root) as db:
            change_request(db, KEY, "prepare")

    def run_process(self, argv, **kwargs):
        self.commands.append(argv)
        result = subprocess.CompletedProcess(argv, 0, stdout="", stderr="")
        if argv[:2] == ["zenity", "--entry"]:
            self.assertLessEqual(kwargs["timeout"], reviewer.GUARD_SECONDS - reviewer.RELEASE_RESERVE)
            self.clock += self.ask_delay
            result.stdout = self.ask_response
        elif argv[:2] == ["systemctl", "show"]:
            result.stdout = self.environment
        elif argv == ["sudo", "-n", "-v"] and self.after_sudo:
            self.after_sudo()
        elif self.failure_command and argv[2:] == self.failure_command:
            raise subprocess.CalledProcessError(1, argv)
        elif argv[2:4] == ["/bin/sh", "-ec"] and self.fail_cleanup:
            raise subprocess.CalledProcessError(1, argv)
        elif argv[2:] == ["systemctl", "restart", "dozo-monitor.service"]:
            self.leave_orphan()
            self.write_observation()
        return result

    def leave_orphan(self):
        with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as handle:
            handle.bind(str(self.socket_path))

    def write_observation(self):
        import json
        folder = self.root / "captures" / "monitor"
        folder.mkdir(parents=True, exist_ok=True)
        observation = {"online": True, "received_at": 1000, "sample": {"T": 1051, **dict.fromkeys("bsetrg", 0.0)}}
        (folder / "monitor-status.json").write_text(json.dumps({"arms": dict.fromkeys(["arm_A", "arm_B"], observation)}))

    def state(self):
        with store(self.root) as db:
            return db.execute("SELECT state FROM requests WHERE id=?", (KEY,)).fetchone()[0]

    def test_exact_uri_only(self):
        with patch.object(reviewer, "review", return_value=0) as review:
            self.assertEqual(reviewer.main(["--desktop-uri", LINK]), 0)
            review.assert_called_once_with(KEY, True)
        for value in (LINK + "/extra", LINK + "?confirm=1", LINK + "#fragment",
                      LINK.replace("review/", "peer/"), LINK.replace("1", "A"), LINK.replace("1", "%31", 1)):
            with self.subTest(value=value), self.assertRaises(SystemExit):
                reviewer.main(["--desktop-uri", value])

    def test_active_controller_or_unexpected_file_is_never_replaced(self):
        self.leave_orphan()
        self.kernel.write_text(HEADER + "0: 2 0 10000 5 1 55 " + str(self.socket_path) + "\n")
        with self.assertRaisesRegex(ValueError, "socket is active"):
            reviewer.review(KEY, True)
        self.assertTrue(self.socket_path.is_socket())
        self.assertEqual(self.state(), "cancelled")
        self.assertFalse(any(args[0] == "sudo" for args in self.commands))
        self.kernel.write_text(HEADER)
        self.socket_path.unlink()
        self.socket_path.symlink_to(self.root / "unrelated")
        with self.assertRaisesRegex(ValueError, "unexpected file"):
            reviewer.clear_orphan_socket()
        self.assertTrue(self.socket_path.is_symlink())

    def test_unlinked_live_socket_and_retained_supervision_are_detected(self):
        self.kernel.write_text(HEADER + "0: 2 0 10000 5 1 55 " + str(self.socket_path) + "\n")
        with self.assertRaisesRegex(ValueError, "socket is active"):
            reviewer.clear_orphan_socket()
        self.kernel.write_text(HEADER)
        (self.dropdir / "dozo-wrist-previous.conf.cleanup").touch()
        with self.assertRaisesRegex(ValueError, "previous supervisor"):
            reviewer.review(KEY, True)
        self.assertFalse(any(args[0] == "sudo" for args in self.commands))

    def test_configured_supervisor_is_preserved_before_socket_becomes_visible(self):
        self.environment = "ROARM_A_SUPERVISED_PROBE=1"
        with self.assertRaisesRegex(ValueError, "already has a supervisor"):
            reviewer.review(KEY, True)
        self.assertFalse(any("systemd-run" in args for args in self.commands))
        self.assertEqual(self.state(), "cancelled")

    def test_orphan_socket_and_failed_setup_clean_up_before_next_request(self):
        self.leave_orphan()
        self.failure_command = ["systemctl", "daemon-reload"]
        with self.assertRaises(subprocess.CalledProcessError):
            reviewer.review(KEY, True)
        self.assertEqual(self.state(), "cancelled")
        self.assertFalse(self.socket_path.exists())
        rollback = next(args[-1] for args in self.commands if "systemd-run" in args)
        self.assertIn(".conf.cleanup", rollback)
        self.assertIn(["sudo", "-n", "/bin/sh", "-ec", rollback], self.commands)
        self.assertIn(["sudo", "-n", "systemctl", "stop", "dozo-wrist-guard-" + KEY + ".timer"], self.commands)

    def test_guard_remains_scheduled_if_immediate_rollback_fails(self):
        self.failure_command = ["systemctl", "daemon-reload"]
        self.fail_cleanup = True
        with self.assertRaises(subprocess.CalledProcessError):
            reviewer.review(KEY, True)
        self.assertTrue(any("systemd-run" in args for args in self.commands))
        self.assertFalse(any("stop" in args for args in self.commands))
        self.assertEqual(self.state(), "cancelled")

    def test_request_withdrawn_during_privilege_prompt_never_restarts_monitor(self):
        def cancel():
            with store(self.root) as db:
                change_request(db, KEY, "cancel")
        self.after_sudo = cancel
        with self.assertRaisesRegex(ValueError, "changed or expired"):
            reviewer.review(KEY, True)
        self.assertEqual(self.state(), "cancelled")
        self.assertFalse(any("systemd-run" in args for args in self.commands))

    def test_late_graphical_confirmation_releases_nothing_and_restores_monitor(self):
        self.ask_delay = reviewer.GUARD_SECONDS - reviewer.RELEASE_RESERVE
        with self.assertRaisesRegex(ValueError, "expired"):
            reviewer.review(KEY, True)
        self.assertEqual(self.state(), "cancelled")
        self.assertFalse(self.socket_path.exists())
        self.assertTrue(any("stop" in args for args in self.commands))

    def test_wrong_text_and_locked_desktop_cannot_release(self):
        self.ask_response = "probe a"
        with self.assertRaisesRegex(ValueError, "release cancelled"):
            reviewer.ask_to_release(self.clock + 10, True)
        self.ask_response = "PROBE A"
        self.local.return_value = False
        with self.assertRaisesRegex(ValueError, "release cancelled"):
            reviewer.ask_to_release(self.clock + 10, True)

    def test_deadline_checked_again_after_connect_before_dispatch(self):
        @contextmanager
        def guard(*args):
            yield 150
        self.write_observation()
        with patch.object(reviewer, "supervise", guard), patch.object(reviewer.socket, "socket") as factory:
            channel = factory.return_value.__enter__.return_value
            channel.connect.side_effect = lambda _: setattr(self, "clock", 150)
            with self.assertRaisesRegex(ValueError, "window is ending"):
                reviewer.review(KEY, True)
            channel.sendall.assert_not_called()
        self.assertEqual(self.state(), "failed")


class DesktopSeatTest(unittest.TestCase):
    def test_active_physical_display_only(self):
        fields = {"Seat": "seat0", "Active": "yes", "LockedHint": "no", "Remote": "no",
                  "User": str(reviewer.os.getuid()), "Leader": "", "Type": "x11", "Display": ":0"}
        prop = Mock(side_effect=lambda args, **kw: "c2" if args[1] == "show-seat"
                    else "\n".join(k + "=" + v for k, v in fields.items()))
        with patch.dict(reviewer.os.environ, {"DISPLAY": ":0"}, clear=True), \
                patch.object(reviewer.subprocess, "check_output", prop), \
                patch.object(Path, "read_text", return_value="0::/user.slice/user-1000.slice/"):
            self.assertTrue(reviewer.local_console(True))
            self.assertEqual(reviewer.os.environ["GDK_BACKEND"], "x11")
            with patch.dict(reviewer.os.environ, {"DISPLAY": ":1"}):
                self.assertFalse(reviewer.local_console(True))
            with patch.dict(reviewer.os.environ, {"SSH_CLIENT": "remote"}):
                self.assertFalse(reviewer.local_console(True))
            with patch.object(Path, "read_text", return_value="0::/user.slice/session-c3.scope"):
                self.assertFalse(reviewer.local_console(True))
            fields["LockedHint"] = "yes"
            self.assertFalse(reviewer.local_console(True))
