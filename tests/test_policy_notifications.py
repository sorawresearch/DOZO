"""Filesystem notifications accelerate the existing immutable-message protocol."""
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
import unittest

from dozo.scenes.policy_ipc import await_file, notifications, notify


class PolicyNotificationTests(unittest.TestCase):
    def test_early_and_late_delivery_and_error(self):
        with TemporaryDirectory() as tmp:
            mailbox = Path(tmp)
            hint = mailbox / "frames.ready"
            with notifications(mailbox):
                early = mailbox / "0.png"
                early.touch()
                notify(hint)
                await_file(early, 1, hint=hint)
                def publish():
                    (mailbox / "1.png").touch()
                    notify(hint)
                writer = Thread(target=publish)
                writer.start()
                await_file(mailbox / "1.png", 1, hint=hint)
                writer.join()
                failure = mailbox / "error.json"
                failure.write_text('{"error":"inference stopped"}')
                with self.assertRaisesRegex(RuntimeError, "inference stopped"):
                    await_file(mailbox / "2.png", 1, failure, hint)
            self.assertFalse(hint.exists())

    def test_regular_file_in_place_of_hint_is_untouched(self):
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / "replies.ready"
            path.write_bytes(b"original")
            notify(path)
            self.assertEqual(path.read_bytes(), b"original")
            with self.assertRaises(TimeoutError):
                await_file(path.with_suffix(".json"), .01, hint=path)
