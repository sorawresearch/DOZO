"""Apply the 3090 workcell monitoring selection to current reads from the Jetson."""

import math
import time
from urllib.parse import parse_qs

from hardware_registry import devices_enabled


ARMS = ("arm_A", "arm_B")
CAMERA_ROUTES = frozenset(
    {
        "/api/rgb.jpg",
        "/api/depth.jpg",
        "/api/cloud.ply",
        "/api/depth-sample",
        "/api/remote/rgb.jpg",
        "/api/remote/depth.jpg",
        "/api/calibration",
        "/api/table/refit",
    }
)


def historical(query):
    """Explicit past windows and transition pages remain available for inspection."""
    options = parse_qs(query)
    if "device" in options:
        return True
    try:
        before = float(options["before"][0])
        return math.isfinite(before) and 0 < before <= time.time()
    except (KeyError, ValueError, OverflowError):
        return False


def control_history(path, query):
    return path == "/api/workcell-controls" and parse_qs(query) == {"history": ["1"]}


def blocked_device(path, query, admission):
    if control_history(path, query) or (path == "/api/telemetry" and historical(query)):
        return None
    if path.startswith("/api/tasks/") or path.endswith(("/cancel", "/feedback")):
        return None
    if not devices_enabled(admission, "workcell"):
        return "workcell"
    if path in CAMERA_ROUTES and not devices_enabled(admission, "camera"):
        return "camera"
    if path.startswith("/api/workcell-controls") and not devices_enabled(admission, "arm_A"):
        return "arm_A"
    if path == "/api/monitor" and not any(devices_enabled(admission, device) for device in (*ARMS, "camera")):
        return "peripherals"
    return None


def _disabled():
    return {"monitoring_enabled": False, "online": False, "age_s": None, "received_at": None, "sample": None}


def _metrics(metrics, admission):
    if not isinstance(metrics, dict):
        return metrics
    masked = dict(metrics)
    rates = dict(metrics.get("rates") or {})
    arms = dict(metrics.get("arms") or {})
    for name in ARMS:
        if not devices_enabled(admission, name):
            rates[name] = None
            arms[name] = {
                "monitoring_enabled": False,
                "feedback_hz": None,
                "voltage_v": None,
                "age_s": None,
                "joints_deg": {},
            }
    if not devices_enabled(admission, "camera"):
        for name in ("capture", "publish", "gaps"):
            rates[name] = None
        for name in ("depth_percent", "camera_age_s", "depth_gaps_total", "point_count"):
            masked[name] = None
    return {**masked, "rates": rates, "arms": arms}


def project_monitor(packet, admission):
    """Keep the envelope expected by existing readers, with source time and explicit disabled slots."""
    data = dict(packet, admission_revision=admission["revision"])
    arms = dict(packet.get("arms") or {})
    for name in ARMS:
        if not devices_enabled(admission, name):
            arms[name] = _disabled()
    data["arms"] = arms
    if not devices_enabled(admission, "camera"):
        data["camera"] = _disabled()
    if "metrics" in data:
        data["metrics"] = _metrics(data["metrics"], admission)
    scene = packet.get("scene")
    if isinstance(scene, dict) and not devices_enabled(admission, "camera"):
        # Calibration and registered base transforms remain valid without a live camera.
        data["scene"] = {
            name: value for name, value in scene.items() if name not in ("cloud_status", "cloud_stamp", "points")
        }
    return data


def project_archive(packet, admission, archived):
    """Current statuses and rolling samples follow admission. Past samples and transitions retain their provenance."""
    data = dict(packet, admission=admission)
    if "devices" in packet:
        devices = dict(packet["devices"])
        for name in ("workcell", "camera", *ARMS):
            if not devices_enabled(admission, name):
                devices[name] = {
                    "state": "disabled",
                    "monitoring_enabled": False,
                    "state_since": None,
                    "last_seen": None,
                    "observed_at": None,
                }
        data["devices"] = devices
    if not archived and "samples" in packet:
        data["samples"] = [_metrics(row, admission) for row in packet["samples"]]
    return data


def project_tasks(packet, admission):
    hardware = packet.get("hardware")
    if not isinstance(hardware, dict):
        return packet
    arms = dict(hardware.get("arms") or {})
    for name in ARMS:
        if not devices_enabled(admission, name):
            arms[name] = {"monitoring_enabled": False, "live": False, "age_s": None}
    visible = {**hardware, "arms": arms}
    if not all(devices_enabled(admission, name) for name in ARMS):
        # Legacy Jetsons return a combined registration count without the underlying identifiers.
        visible["registered"] = None
    return {**packet, "hardware": visible, "admission_revision": admission["revision"]}
