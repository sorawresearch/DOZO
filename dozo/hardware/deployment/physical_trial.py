"""On-site, supervised execution of a downloaded DOZO policy handover."""
import argparse
import base64
from contextlib import contextmanager, nullcontext
import hashlib
from io import BytesIO
import json
import os
from pathlib import Path
import re
import shlex
import signal
import subprocess
import time
import uuid

from dozo.data.integrity import digest_json
from dozo.hardware.deployment.transfer import RECORDING_SOURCES, MessageReader, check_package, checked_action, vector, output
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
        from .station_protocol import EXECUTABLE_VERSIONS
        selector["receiver_versions"] = list(EXECUTABLE_VERSIONS)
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


def _save_exposure(package, destination, name, previous, obs):
    cfg = package["limits"]
    stamp = obs["sample_unix_s"]
    if not vector([stamp], 1) or not 0 <= time.time() - stamp < cfg["max_observation_age_s"]:
        raise ValueError("The physical observation expired before dispatch.")
    if (stamp <= previous or not vector(obs["joints_rad"], 6)
            or obs["rgb"].mode != "RGB" or list(obs["rgb"].size) != package["camera_shape"][:2][::-1]):
        raise ValueError("Invalid or repeated physical exposure.")
    image = BytesIO()
    obs["rgb"].save(image, format="PNG")
    raw = image.getvalue()
    if len(raw) > cfg["max_frame_bytes"]:
        raise ValueError("The captured exposure exceeds the package limit.")
    with (destination / name).open("xb") as stream:
        stream.write(raw)
        stream.flush()
        os.fsync(stream.fileno())
    sample = {"sample_unix_s": stamp, "joints_rad": obs["joints_rad"],
              "file": name, "image_sha256": hashlib.sha256(raw).hexdigest()}
    if "deadman_epoch" in obs:
        sample["deadman_epoch"] = obs["deadman_epoch"]
    if all(key in obs for key in ("tcp_base", "tcp_unix_s", "sync_tolerance_s")):
        sample.update({k: obs[k] for k in ("tcp_base", "tcp_unix_s", "sync_tolerance_s")})
    return obs, raw, sample


def _candidate(infer, package, step, sha, raw):
    response = infer({"step":step, "image_sha256":sha, "png":base64.b64encode(raw).decode("ascii")})
    if (response.get("step") != step or response.get("image_sha256") != sha
            or response.get("package_sha256") != package["package_sha256"]):
        raise ValueError("Model response belongs to a different physical exposure.")
    return response, checked_action(response["proposal"], package["limits"])


def measure_latency(package, station, infer, destination, steps):
    """Observe and infer without calling the motion driver. Publish partial timing evidence."""
    try:
        check_package(package)
        cfg = package["limits"]
        if type(steps) is not int or not 1 <= steps <= cfg["max_steps"]:
            raise ValueError("Invalid requested timing sample count.")
        destination.mkdir(parents=True, exist_ok=False)
        rows = []
        report = {"schema":"dozo.physical.inference_timing.v1", "package_sha256":package["package_sha256"],
                  "device_id":package["device_id"], "clock":"station_unix_s", "planned":steps, "rows":rows,
                  "age_limit_s":cfg["max_observation_age_s"], "model_timeout_s":cfg["model_timeout_s"]}

        def save(state):
            returned = sum(r["state"] in ("ready", "expired") for r in rows)
            expired = sum(r["state"] == "expired" for r in rows)
            report.update(state=state, returned=returned, expired=expired,
                          expired_fraction_of_returned=expired/returned if returned else None)
            publish(destination / "inference-timing.json", report)

        previous = 0
        save("incomplete")
        for index in range(steps):
            row = {"step":index, "state":"awaiting_observation"}
            rows.append(row)
            try:
                _, raw, obs = _save_exposure(package, destination, f"rgb-{index:04d}.png", previous, station.observe())
                previous = obs["sample_unix_s"]
                row.update(obs, state="awaiting_model", inference_started_unix_s=time.time())
                save("incomplete")
                response, _ = _candidate(infer, package, index, obs["image_sha256"], raw)
                ready = time.time()
                if ready < row["inference_started_unix_s"]:
                    raise ValueError("Station clock moved backwards during inference.")
                age = ready - previous
                row.update(candidate_ready_unix_s=ready, exposure_to_candidate_s=age,
                           inference_ms=response.get("inference_ms"),
                           state="ready" if age < cfg["max_observation_age_s"] else "expired")
                save("incomplete")
            except (Exception, KeyboardInterrupt) as exc:
                row.update(state="interrupted", reason=(str(exc) or "Interrupted")[:500])
                save("interrupted")
                raise
        save("completed")
        return report
    finally:
        station.close()


def run_trial(package, station, infer, destination, steps, *, plan=None, recording_source="autonomous_policy"):
    """One original exposure -> one pinned model action -> one measured response. Never retry motion."""
    try:
        return _run_trial(package, station, infer, destination, steps, plan, recording_source)
    finally:
        # This scope owns the station even when validation, output creation, or startup fails.
        station.close()


def _run_trial(package, station, infer, destination, steps, plan, recording_source):
    check_package(package)
    cfg = package["limits"]
    if type(steps) is not int or not 1 <= steps <= cfg["max_steps"]:
        raise ValueError("Invalid requested physical trial length.")
    if recording_source not in RECORDING_SOURCES or (recording_source != "autonomous_policy" and infer is not None):
        raise ValueError("Passive recordings accept observations only.")
    if plan is not None:
        if (not isinstance(plan, dict) or plan.get("schema") != "dozo.physical.plan.v1"
                or plan.get("package_sha256") != package["package_sha256"]
                or not re.fullmatch("[0-9a-f]{32}", str(plan.get("trial_id")))
                or plan.get("recording_source", "autonomous_policy") != recording_source or steps != plan.get("steps")):
            raise ValueError("The planned trial must match this handover and requested horizon.")
    destination.mkdir(parents=True, exist_ok=False)
    trace, observations = [], []
    report = dict(schema="dozo.physical.trial.v2", trial_id=plan["trial_id"] if plan else uuid.uuid4().hex,
                  plan_digest=digest_json(plan) if plan else None, requested_steps=steps,
                  package_sha256=package["package_sha256"], device_id=package["device_id"],
                  checkpoint_digest=package["checkpoint_digest"], capture_source=recording_source,
                  clock="station_unix_s", action_schema=package.get("action_schema"),
                  camera_id=package.get("capture_device_id"), calibration_id=(package.get("calibration") or {}).get("id"),
                  observations=observations, terminal_observation=None, terminal_missing="Trial still active.", steps=trace)

    def save(outcome, reason):
        report.update(outcome=outcome, reason=reason[:500], trace_sha256=digest_json(trace))
        publish(destination / "trial.json", report)

    def fresh(timestamp):
        if not vector([timestamp], 1) or not 0 <= time.time() - timestamp < cfg["max_observation_age_s"]:
            raise ValueError("The physical observation expired before dispatch.")

    passive_next_sample = None

    def capture(name, previous):
        nonlocal passive_next_sample
        # Use the commissioned motion interval for externally driven demonstrations.
        # A free-running camera can otherwise exhaust a full trial before one control step.
        if passive_next_sample is not None:
            delay = passive_next_sample - time.monotonic()
            if delay > 0:
                time.sleep(delay)
        obs = station.observe()
        if recording_source != "autonomous_policy":
            passive_next_sample = time.monotonic() + cfg["min_motion_time_s"]
        return _save_exposure(package, destination, name, previous, obs)

    save("interrupted", "Awaiting the first measured step.")
    try:
        for step in range(steps):
            obs, raw, exposure = capture(f"rgb-{step:04d}.png", observations[-1]["sample_unix_s"] if observations else 0)
            stamp, rgb_sha = exposure["sample_unix_s"], exposure["image_sha256"]
            observations.append(exposure)
            save("interrupted", "Exposure retained. No command for this step has been recorded.")
            if recording_source != "autonomous_policy":
                continue
            inference_started = time.time()
            response, approved = _candidate(infer, package, step, rgb_sha, raw)
            inference_returned = time.time()
            row = {"step":step, "sample_unix_s":stamp, "image_sha256":rgb_sha,
                   "before_joints_rad":obs["joints_rad"], "proposal":response["proposal"],
                   "approved_action":approved, "status":"requested", "inference_ms":response.get("inference_ms"),
                   "inference_started_unix_s":inference_started, "inference_returned_unix_s":inference_returned}
            fresh(stamp)
            row["dispatch_intent_unix_s"] = time.time()
            trace.append(row)
            save("interrupted", "Dispatch outcome is unknown until measured feedback is committed.")
            fresh(stamp)
            row["dispatch_started_unix_s"] = time.time()
            measured = station.execute(obs, approved, package)
            if not vector(measured, 6):
                raise ValueError("Missing measured post-command joint feedback.")
            target = getattr(station, "acknowledged_target_rad", None)
            if vector(target, 6):
                row["acknowledged_target_rad"] = list(target)
            row.update(status="acknowledged", after_joints_rad=measured, feedback_unix_s=time.time())
            save("interrupted", "Last step acknowledged. The trial is still active.")
        try:
            _, _, report["terminal_observation"] = capture("terminal.png", observations[-1]["sample_unix_s"])
            report["terminal_missing"] = None
        except Exception as error:
            report["terminal_missing"] = (str(error) or "Terminal observation unavailable.")[:500]
        save("completed", "Requested horizon finished. Task outcome requires independent observation.")
    except (Exception, KeyboardInterrupt) as exc:
        report["terminal_missing"] = "Trial interrupted; station cleanup takes priority."
        save("interrupted", str(exc) or "Operator interrupted the trial.")
        raise
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--package", required=True, type=Path)
    parser.add_argument("--commissioning", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--research-host")
    parser.add_argument("--research-root")
    parser.add_argument("--research-python")
    parser.add_argument("--steps", type=int, required=True)
    parser.add_argument("--plan", type=Path, help="Downloaded preregistration; output is the station outbox root.")
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--latency-only", action="store_true", help="Measure exposure-to-model-candidate timing without sending motion.")
    modes.add_argument("--observe-only", choices=RECORDING_SOURCES[1:],
                        help="Record externally performed motion without model inference or sending commands.")
    args = parser.parse_args()
    if not args.observe_only and not all((args.research_host, args.research_root, args.research_python)):
        parser.error("Inference requires the research host, root and Python interpreter.")
    if args.latency_only and args.plan:
        parser.error("Use a separate timing output directory without a trial plan.")
    plan = json.loads(args.plan.read_bytes()) if args.plan else None
    if args.plan and (not isinstance(plan, dict) or not re.fullmatch("[0-9a-f]{32}", str(plan.get("trial_id")))):
        parser.error("Invalid physical trial plan.")
    destination = args.output / plan["trial_id"] if args.plan else args.output
    pkg = json.loads(args.package.read_bytes())
    check_package(pkg)
    commissioned = json.loads(args.commissioning.read_bytes())
    if destination.exists() or not 1 <= args.steps <= pkg["limits"]["max_steps"]:
        parser.error("Choose a new output directory and a step count within the package limits.")
    # The browser prepares an immutable handover. Only an on-site station owns the motion driver.
    with open("/dev/tty", "r+") as terminal:
        token = ("OBSERVE " if args.observe_only or args.latency_only else "RUN ") + pkg["device_id"] + " " + pkg["package_sha256"][:12]
        terminal.write(f"Supervised physical trial, {args.steps} steps. Confirm the workcell and stop control. Type {token}\n")
        terminal.flush()
        if terminal.readline().strip() != token:
            parser.error("Operator confirmation did not match this handover.")
    from dozo.robot_learning.robots.ros_station import RosStation
    model = nullcontext(None) if args.observe_only else predictor(pkg, args.research_host, args.research_root, args.research_python)
    with local_stop_signals(), model as infer:
        station = RosStation(commissioned, pkg)
        if args.latency_only:
            measure_latency(pkg, station, infer, destination, args.steps)
        else:
            run_trial(pkg, station, infer, destination, args.steps, plan=plan, recording_source=args.observe_only or "autonomous_policy")


if __name__ == "__main__":
    main()
