"""Record host counters and the latest genuine read-only camera/arm observations."""
import json
import time

from monitor_metrics import SystemStats
from site_config import arm_feedback_window, site


def workcell_sampler(root):
    system = SystemStats(root)
    status = root / "captures/monitor/monitor-status.json"
    max_age = site()["ui"]["monitor_stale_s"]
    arm_window = arm_feedback_window(site())

    def observe():
        now = time.time()
        try:
            with status.open() as stream:
                data = json.load(stream)
        except (OSError, ValueError):
            data = {}
        stamp = data.get("updated_unix_s", 0)
        fresh = 0 <= now - stamp < max_age
        metrics = data.get("metrics") or {}
        # Empty maps on a missing camera/serial sample must draw gaps even while
        # host CPU, GPU and I/O monitoring continues through a monitor interruption.
        row = dict(time=now, rates={}, arms={}, point_count=None, camera_age_s=None, depth_percent=None)
        if fresh and 0 <= now - metrics.get("time", 0) < max_age:
            row.update(metrics)
        row.update(time=now, system=system.read())
        observations = {"workcell": ("online", now)}
        camera = data.get("camera") or {}
        age = camera.get("age_s")
        camera_seen = stamp - age if isinstance(age, (float, int)) and age >= 0 and (camera.get("online") or camera.get("state") == "running") else None
        def device_state(value):
            if not fresh or "online" not in value:
                return "unknown"
            return "online" if value["online"] else "offline"

        observations["camera"] = (device_state(camera), camera_seen)
        if observations["camera"][0] != "online":
            row["rates"].update(capture=None, publish=None, gaps=None)
            row.update(depth_percent=None, point_count=None)
        for name in ("arm_A", "arm_B"):
            arm = (data.get("arms") or {}).get(name) or {}
            state = device_state(arm)
            seen = arm.get("received_at")
            if state == "online" and not (type(seen) in (float, int) and 0 <= now - seen < arm_window):
                state = "offline"
            observations[name] = (state, seen)
            feedback = row["arms"].setdefault(name, {})
            if state != "online":
                feedback.update(feedback_hz=None, voltage_v=None, joints_deg={})
                row["rates"][name] = None
            feedback.setdefault("joints_deg", {})
        return row, observations
    return observe
