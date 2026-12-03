"""Host-side inference for an admitted robot policy. No simulation privileges required."""

import hashlib
import os
from pathlib import Path
import sys
import time
import traceback
from PIL import Image

from dozo.scenes.policy_ipc import await_file, notifications, notify
from dozo.training import vla_runs
from dozo.robot_learning.deployment.policy import load_policy


def serve(folder, checkpoint, expected, instruction, steps, timeout, width, height):
    mailbox = folder / "policy-exchange"
    with notifications(mailbox):
        _serve(mailbox, checkpoint, expected, instruction, steps, timeout, width, height)


def _serve(mailbox, checkpoint, expected, instruction, steps, timeout, width, height):
    try:
        # Existing admitted jobs retain access if the operator archives the model.
        # Permanent deletion is protected by the persistent scene-run dependency.
        job = vla_runs.checkpoint(checkpoint, expected)
        decide = load_policy(vla_runs.snapshot(checkpoint, job), checkpoint)
        for step in range(steps):
            frame = mailbox / f"{step}.png"
            await_file(frame, timeout, hint=mailbox / "frames.ready")
            with (
                os.fdopen(os.open(frame, os.O_RDONLY | os.O_NOFOLLOW), "rb") as stream,
                Image.open(stream) as image,
            ):
                if (
                    image.format != "PNG"
                    or image.size != (width, height)
                    or image.mode != "RGB"
                ):
                    raise ValueError(
                        "Expected one native lossless RGB camera exposure."
                    )
                image.load()
                pixels_sha256 = hashlib.sha256(image.tobytes()).hexdigest()
                started = time.monotonic()
                reply = decide(image, instruction)
                latency = (time.monotonic() - started) * 1000
            vla_runs.write(
                mailbox / f"{step}.json",
                dict(
                    step=step,
                    **reply,
                    inference_ms=latency,
                    pixels_sha256=pixels_sha256,
                    rgb_sha256=vla_runs.file_digest(frame),
                ),
            )
            notify(mailbox / "replies.ready")
    except Exception as exc:
        vla_runs.write(
            mailbox / "error.json", {"error": "Policy inference failed: " + str(exc)}
        )
        notify(mailbox / "replies.ready")
        traceback.print_exc()
        raise


if __name__ == "__main__":
    folder, checkpoint, expected, instruction, *limits = sys.argv[1:]
    serve(Path(folder), Path(checkpoint), expected, instruction, *map(int, limits))
