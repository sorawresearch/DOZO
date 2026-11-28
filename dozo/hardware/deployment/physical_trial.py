"""On-site, supervised execution of a downloaded DOZO policy handover."""
import argparse
import base64
from contextlib import contextmanager
import hashlib
from io import BytesIO
import json
from pathlib import Path
import re
import shlex
import signal
import subprocess
import time
import uuid

from dozo.data.integrity import digest_json
from dozo.hardware.deployment.transfer import MessageReader, check_package, checked_action, vector, output
from dozo.core.records import write_json as publish


@contextmanager
def local_stop_signals():
    """Service shutdown and terminal loss use the same interrupted trace and cancellation as Ctrl-C."""
    def stop(signum, _frame):
        raise KeyboardInterrupt(signal.Signals(signum).name)
    signals = (signal.SIGTERM, signal.SIGHUP)
    previous = {signum: signal.signal(signum, stop) for signum in signals}
    try:
        yield
    finally:
        for signum, handler in previous.items():
            signal.signal(signum, handler)


@contextmanager
def predictor(package, ssh_host, remote_root, python):
    """Transport executes a fixed model service on the research workstation. No driver code crosses SSH."""
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._@-]*", ssh_host):
        raise ValueError("Expected a research SSH host alias.")
    wire_command = shlex.join([python, "-m", "dozo.hardware.deployment.transfer_model", "--root", remote_root])
    remote_command = "cd " + shlex.quote(str(Path(remote_root) / "runtime")) + " && exec " + wire_command
    proc = subprocess.Popen(["ssh","-T","-o","BatchMode=yes",ssh_host,remote_command],
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0)
    reader = MessageReader(proc.stdout)

    def request(message):
        deadline = time.monotonic() + package["limits"]["model_timeout_s"]
        output(proc.stdin, message, deadline)
        response = reader.read(16384, deadline)
        if response.get("error"):
            raise ValueError(response["error"])
        if response.get("package_sha256") != package["package_sha256"]:
            raise ValueError("The inference server replied for another package.")
        return response

    try:
        selector = {key: package[key] for key in ("workspace","family_id","package_sha256")}
        if request(selector).get("ready") is not True:
            raise ValueError("The remote model is unavailable.")
        yield request
    finally:
        try:
            proc.stdin.close()
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.terminate()
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=3)
        finally:
            proc.stdout.close()


def run_trial(package, station, infer, destination, steps):
    """One original exposure -> one pinned model action -> one measured response. Never retry motion."""
    try:
        return _run_trial(package, station, infer, destination, steps)
    finally:
        # This scope owns the station even when validation, output creation, or startup fails.
        station.close()


def _run_trial(package, station, infer, destination, steps):
    check_package(package)
    cfg = package["limits"]
    if type(steps) is not int or not 1 <= steps <= cfg["max_steps"]:
        raise ValueError("Invalid requested physical trial length.")
    destination.mkdir(parents=True, exist_ok=False)
    trace = []
    report = dict(schema="dozo.physical.trial.v1", trial_id=uuid.uuid4().hex,
                  package_sha256=package["package_sha256"], device_id=package["device_id"],
                  checkpoint_digest=package["checkpoint_digest"], steps=trace)

    def save(outcome, reason):
        report.update(outcome=outcome, reason=reason[:500], trace_sha256=digest_json(trace))
        publish(destination / "trial.json", report)

    def fresh(timestamp):
        if not vector([timestamp], 1) or not 0 <= time.time() - timestamp < cfg["max_observation_age_s"]:
            raise ValueError("The physical observation expired before dispatch.")

    save("interrupted", "Awaiting the first measured step.")
    try:
        for step in range(steps):
            obs = station.observe()
            stamp = obs["sample_unix_s"]
            fresh(stamp)
            if ((trace and stamp <= trace[-1]["sample_unix_s"]) or not vector(obs["joints_rad"], 6)
                    or obs["rgb"].mode != "RGB" or list(obs["rgb"].size) != package["camera_shape"][:2][::-1]):
                raise ValueError("Invalid or repeated physical exposure.")
            image = BytesIO()
            obs["rgb"].save(image, format="PNG")
            raw = image.getvalue()
            if len(raw) > cfg["max_frame_bytes"]:
                raise ValueError("The captured exposure exceeds the package limit.")
            rgb_sha = hashlib.sha256(raw).hexdigest()
            (destination / f"rgb-{step:04d}.png").write_bytes(raw)
            response = infer({"step":step, "image_sha256":rgb_sha, "png":base64.b64encode(raw).decode("ascii")})
            if (response.get("step") != step or response.get("image_sha256") != rgb_sha
                    or response.get("package_sha256") != package["package_sha256"]):
                raise ValueError("Model response belongs to a different physical exposure.")
            approved = checked_action(response["proposal"], cfg)
            row = {"step":step, "sample_unix_s":stamp, "image_sha256":rgb_sha,
                   "before_joints_rad":obs["joints_rad"], "proposal":response["proposal"],
                   "approved_action":approved, "status":"requested", "inference_ms":response.get("inference_ms")}
            fresh(stamp)
            trace.append(row)
            save("interrupted", "Dispatch outcome is unknown until measured feedback is committed.")
            fresh(stamp)
            measured = station.execute(obs, approved, package)
            if not vector(measured, 6):
                raise ValueError("Missing measured post-command joint feedback.")
            row.update(status="acknowledged", after_joints_rad=measured)
            save("interrupted", "Last step acknowledged. The trial is still active.")
        save("completed", "Requested horizon finished. Task outcome requires independent observation.")
    except (Exception, KeyboardInterrupt) as exc:
        save("interrupted", str(exc) or "Operator interrupted the trial.")
        raise
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--package", required=True, type=Path)
    parser.add_argument("--commissioning", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--research-host", required=True)
    parser.add_argument("--research-root", required=True)
    parser.add_argument("--research-python", required=True)
    parser.add_argument("--steps", type=int, required=True)
    args = parser.parse_args()
    pkg = json.loads(args.package.read_bytes())
    check_package(pkg)
    commissioned = json.loads(args.commissioning.read_bytes())
    if args.output.exists() or not 1 <= args.steps <= pkg["limits"]["max_steps"]:
        parser.error("Choose a new output directory and a step count within the package limits.")
    # The browser prepares an immutable handover. Only an on-site station owns the motion driver.
    with open("/dev/tty", "r+") as terminal:
        token = "RUN " + pkg["device_id"] + " " + pkg["package_sha256"][:12]
        terminal.write(f"Supervised physical trial, {args.steps} steps. Confirm the workcell and stop control. Type {token}\n")
        terminal.flush()
        if terminal.readline().strip() != token:
            parser.error("Operator confirmation did not match this handover.")
    from dozo.robot_learning.robots.ros_station import RosStation
    with local_stop_signals(), predictor(pkg, args.research_host, args.research_root, args.research_python) as infer:
        station = RosStation(commissioned, pkg)
        run_trial(pkg, station, infer, args.output, args.steps)


if __name__ == "__main__":
    main()
