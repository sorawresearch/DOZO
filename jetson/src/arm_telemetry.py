"""Single serial owner and timestamped feedback for the workbench."""

import json
import math
import os
import sys
import threading
import time
from pathlib import Path
from arms_readonly import PORTS, QUERY
from site_config import arm_feedback_window, site
from arm_a_probe import listen, serve_once

ROOT = Path(os.environ.get("DOZO_ROOT", "/opt/dozo/current"))
CAPTURE = ROOT / "captures/monitor"
FIELDS = ("b", "s", "e", "t", "r", "g")
MAX_FRAME_BYTES = 2048
STOP = threading.Event()
LOCK = threading.Lock()
def initial_arm_state():
    return dict(sample=None, received_at=None, packets=0, port_open=False, queries_sent=0,
                bytes_received=0, silent_reopens=0, error="Waiting for serial port")


ARMS = {name: initial_arm_state() for name in PORTS}


def feedback_frame(pending, chunk):
    """Keep one bounded line across serial timeouts; discard an oversized line through its newline."""
    pending.extend(chunk[:MAX_FRAME_BYTES + 1 - len(pending)])
    if not chunk.endswith(b"\n"):
        return None
    try:
        if len(pending) <= MAX_FRAME_BYTES:
            packet = json.loads(pending)
            if isinstance(packet, dict) and packet.get("T") == 1051 and all(
                type(packet.get(k)) in (int, float) and math.isfinite(packet[k]) for k in FIELDS
            ):
                return packet
    except (ValueError, OverflowError, RecursionError):
        pass
    finally:
        pending.clear()
    return None


def serial_worker(name, port):
    import serial

    settings = site()["arms"]
    query_interval = settings["query_interval_s"]
    reopen_after = max(settings["feedback_reopen_s"], 2 * query_interval)
    can_reopen = True

    def publish(packet):
        with LOCK:
            ARMS[name].update(
                sample={k: v for k, v in packet.items()
                        if type(v) in (int, float) and abs(v) <= sys.float_info.max},
                received_at=time.time(),
                error=None,
                packets=ARMS[name]["packets"] + 1,
            )

    last_observation = time.time()
    listener = (
        listen()
        if name == "arm_A" and os.environ.get("ROARM_A_SUPERVISED_PROBE") == "1"
        else None
    )
    while not STOP.is_set():
        connection = serial.Serial(
            port=None, baudrate=settings["baudrate"], timeout=0.05, write_timeout=1, exclusive=True
        )
        connection.dtr = True
        connection.rts = False
        connection.port = port
        try:
            connection.open()
            with LOCK:
                ARMS[name].update(port_open=True, error="Waiting for six-joint feedback on the open USB port")
            if STOP.wait(5):
                break
            next_query = 0.0
            last_feedback = time.monotonic()
            pending = bytearray()
            while not STOP.is_set():
                if time.monotonic() >= next_query:
                    connection.write(QUERY)
                    with LOCK:
                        ARMS[name]["queries_sent"] += 1
                    next_query = time.monotonic() + query_interval
                chunk = connection.read_until(b"\n", size=MAX_FRAME_BYTES)
                if chunk:
                    with LOCK:
                        ARMS[name]["bytes_received"] += len(chunk)
                packet = feedback_frame(pending, chunk)
                if packet is not None:
                    publish(packet)
                    last_feedback = time.monotonic()
                    can_reopen = True
                    if listener is not None:
                        last_observation = serve_once(
                            listener, connection, publish, last_observation
                        )
                elif can_reopen and time.monotonic() - last_feedback >= reopen_after:
                    # A stalled USB read endpoint can leave an apparently open tty with no replies.
                    # One reopen per outage avoids repeatedly cycling a powered-off controller.
                    can_reopen = False
                    with LOCK:
                        ARMS[name]["silent_reopens"] += 1
                        ARMS[name]["error"] = "Reopening USB port after missing six-joint feedback"
                    break
        except (OSError, serial.SerialException) as error:
            with LOCK:
                ARMS[name]["error"] = str(error)
        finally:
            with LOCK:
                ARMS[name]["port_open"] = False
            connection.close()
        STOP.wait(5)


def snapshot():
    with LOCK:
        result = {name: dict(state) for name, state in ARMS.items()}
        now = time.time()
    fresh_for = arm_feedback_window(site())
    for state in result.values():
        age = (
            now - state["received_at"]
            if state["received_at"] is not None
            else None
        )
        online = bool(state["port_open"] and not state["error"] and age is not None and 0 <= age < fresh_for)
        state.update(age_s=age, online=online)
        if not online and state["port_open"] and not state["error"]:
            state["error"] = "Waiting for fresh six-joint feedback on the open USB port"
    return result
