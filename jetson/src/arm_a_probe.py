"""Bounded wrist-roll tool. Planning is pure. Only the Arm A serial owner may dispatch."""

import json
import tempfile
import math
import socket
import time
import os
from pathlib import Path

FIELDS = ("b", "s", "e", "t", "r", "g")
STEP = math.radians(2)
TOL = math.radians(0.45)
SETTLE_TIMEOUT_S = 5
SAMPLE_PAUSE_S = 0.05
INSTALL = Path(os.environ.get("DOZO_ROOT", "/opt/dozo/current"))
LOGS = INSTALL / "logs"
TOOL = "arm_a_wrist_probe"
SOCKET_DIR = INSTALL / "private/arm-a-control"
SOCKET = SOCKET_DIR / "probe.sock"


def joints(packet):
    if packet.get("T") != 1051:
        raise ValueError("Expected RoArm joint feedback")
    values = [packet.get(k) for k in FIELDS]
    if not all(type(v) in (int, float) and math.isfinite(v) for v in values):
        raise ValueError("Incomplete or nonfinite joint feedback")
    return values


def preview(tool, state):
    if tool != TOOL or state["online"] is not True or not 0 <= state["age_s"] < 1:
        raise ValueError("Arm A probe requires the selected tool and fresh feedback")
    baseline = joints(state["sample"])
    wrist = baseline[4]
    if abs(wrist) + STEP > math.pi - math.radians(3):
        raise ValueError("Wrist too close to its endpoint")
    return {
        "tool": TOOL,
        "arm": "arm_A",
        "received_at": state["received_at"],
        "joints_rad": baseline,
        "targets_rad": [wrist + STEP, wrist],
        "joint": 5,
        "speed_steps_s": 32,
        "acc_100_steps_s2": 1,
    }


def execute(ticket, read, send, operator_connected, record=lambda event, **fields: None):
    """Rebuild targets from fresh feedback. Never dispatch a stored raw command."""
    if ticket["arm"] != "arm_A" or ticket["tool"] != TOOL:
        raise ValueError("Wrong tool or arm")

    def check_time():
        if not 0 <= time.time() - ticket["received_at"] < 90:
            raise ValueError("Expired policy observation")

    check_time()
    def sample(phase):
        packet = read()
        angles = joints(packet)
        record("feedback", phase=phase, packet=packet)
        return angles

    baseline = sample("baseline")
    record("baseline", wrist_rad=baseline[4], tolerance_rad=TOL, step_rad=STEP)
    expected = ticket["joints_rad"]
    if (
        not isinstance(expected, list)
        or len(expected) != len(FIELDS)
        or not all(type(v) in (int, float) and math.isfinite(v) for v in expected)
        or any(abs(a - b) > TOL for a, b in zip(baseline, expected))
    ):
        raise ValueError("Arm pose changed since the observation")
    if abs(baseline[4]) + STEP > math.pi - math.radians(3):
        raise ValueError("Wrist too close to its endpoint")
    for _ in range(2):
        stationary = sample("baseline")
        if any(abs(a - b) > TOL for a, b in zip(stationary, baseline)):
            raise ValueError("Arm A is moving at the start of the probe")
    def check_pose(angles):
        if not operator_connected():
            raise ValueError("Operator disconnected")
        if (any(abs(a - b) > math.radians(1) for i, (a, b) in enumerate(zip(angles, baseline)) if i != 4)
                or not baseline[4] - TOL <= angles[4] <= baseline[4] + STEP + TOL):
            raise ValueError("Probe interrupted by unexpected joint motion")

    measured = []
    reached = []
    for phase, target in (("outbound", baseline[4] + STEP), ("return", baseline[4])):
        check_time()
        check_pose(sample(phase + "_precheck"))
        command = {"T": 101, "joint": 5, "rad": target, "spd": 32, "acc": 1}
        record("command_requested", phase=phase, command=command)
        send(command)
        record("command_written", phase=phase, target_rad=target)
        deadline = time.monotonic() + SETTLE_TIMEOUT_S
        recent = []
        consecutive = 0
        while time.monotonic() < deadline:
            angles = sample(phase)
            check_pose(angles)
            recent = (recent + [angles[4]])[-5:]
            consecutive = consecutive + 1 if abs(angles[4] - target) <= TOL else 0
            if consecutive >= 3:
                break
            time.sleep(SAMPLE_PAUSE_S)
        settled = consecutive >= 3
        record("phase_end", phase=phase, reached=settled, last_rad=recent[-1])
        measured.append(recent[-1])
        reached.append(settled)
        if not settled and phase == "outbound":
            # Only retrace the approved path after sustained, bounded undertravel.
            # Any unstable pose, missing feedback or disconnect ends the trial immediately.
            if len(recent) < 5 or max(recent) - min(recent) > math.radians(0.18) or max(recent) >= target:
                raise ValueError("Outbound motion did not settle; inspect the arm before returning")
    return {"ok": all(reached), "baseline_rad": baseline[4], "measured_rad": measured,
            "outbound_reached": reached[0], "return_reached": reached[1]}


def serve_once(listener, connection, publish, last_observation, trace_dir=LOGS):
    """Poll on the existing Arm A feedback thread. The serial port remains open."""
    import select

    if not select.select([listener], [], [], 0)[0]:
        return last_observation
    client, _ = listener.accept()
    with client:
        client.settimeout(0.5)

        def send(command):
            connection.write(json.dumps(command, allow_nan=False).encode() + b"\n")

        def fresh():
            connection.reset_input_buffer()
            send({"T": 105})
            end = time.monotonic() + 0.5
            pending = bytearray()
            while time.monotonic() < end:
                chunk = connection.read_until(b"\n", size=2048)
                pending.extend(chunk)
                if len(pending) > 4096:
                    raise ValueError("Oversized joint feedback")
                if not pending.endswith(b"\n"):
                    continue
                line = bytes(pending)
                pending.clear()
                try:
                    packet = json.loads(line)
                    joints(packet)
                except (ValueError, AttributeError, TypeError):
                    continue
                publish(packet)
                return packet
            raise ValueError("No fresh joint feedback")

        def connected():
            return not select.select([client], [], [], 0)[0]

        trace_path = None
        try:
            # SOCK_SEQPACKET preserves request boundaries, including on partial disconnect.
            ticket = json.loads(client.recv(2048))
            issued = ticket["received_at"]
            if (
                type(issued) not in (int, float)
                or not last_observation < issued <= time.time()
            ):
                raise ValueError("Repeated or invalid policy observation")
            last_observation = issued
            with tempfile.NamedTemporaryFile(mode="w", dir=trace_dir, prefix="arm-a-feedback-",
                                             suffix=".jsonl", buffering=1, delete=False) as trace:
                trace_path = trace.name
                def record(event, **fields):
                    trace.write(json.dumps({"event": event, "unix_s": time.time(),
                                            "monotonic_s": time.monotonic(), **fields}, allow_nan=False) + "\n")
                record("selection", ticket=ticket)
                try:
                    result = execute(ticket, fresh, send, connected, record)
                except (ValueError, KeyError, TypeError, OSError) as error:
                    result = {"ok": False, "error": str(error)}
                record("result", **result)
        except (ValueError, KeyError, TypeError, OSError) as error:
            result = {"ok": False, "error": str(error)}
        if trace_path:
            result["trace_file"] = trace_path
        try:
            client.sendall(json.dumps(result).encode())
        except OSError:
            pass
    return last_observation


def listen():
    import os

    SOCKET_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
    stat = SOCKET_DIR.stat()
    if stat.st_uid != os.getuid() or stat.st_mode & 0o077:
        raise RuntimeError("Arm A operator directory must be private")
    SOCKET.unlink(missing_ok=True)
    listener = socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET)
    listener.bind(str(SOCKET))
    listener.listen(1)
    return listener
