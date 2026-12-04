"""Publish read-only telemetry for the web workbench, independently of a renderer."""

import json
import signal
import threading
import time
from pathlib import Path

from arm_telemetry import CAPTURE, PORTS, ROOT, STOP, serial_worker, snapshot
from monitor_metrics import MetricHistory, SystemStats
from scene_geometry import cloud_count, read_cloud, table_frame, load_extrinsics


def main():
    CAPTURE.mkdir(parents=True, exist_ok=True)
    for name, port in PORTS.items():
        threading.Thread(target=serial_worker, args=(name, port), daemon=True).start()
    refit = Path("/run/dozo-workbench/refit.request")
    history, system = MetricHistory(), SystemStats(ROOT)
    extrinsics, error = load_extrinsics(ROOT)
    scene = dict(
        points=0,
        T_world_color_optical=None,
        table_plane=None,
        registered_arms=[],
        robot_extrinsics=extrinsics,
        config_error=error,
    )
    last_cloud, next_sample = None, 0
    metrics = {}
    while not STOP.is_set():
        now, clock = time.time(), time.monotonic()
        arms = snapshot()
        try:
            path = CAPTURE / "status.json"
            camera = json.loads(path.read_bytes())
            age = now - path.stat().st_mtime
            camera.update(
                age_s=age, online=0 <= age < 2 and camera["state"] == "running"
            )
        except (OSError, ValueError, KeyError):
            camera = {"online": False}
        try:
            path = CAPTURE / "cloud.ply"
            stat = path.stat()
            scene["cloud_status"] = "Live" if 0 <= now - stat.st_mtime < 3 else "Stale"
            if last_cloud != stat.st_mtime_ns and scene["cloud_status"] == "Live":
                if scene["T_world_color_optical"] is None or refit.exists():
                    pts, colors, _ = read_cloud(path)
                    count = len(pts)
                    transform, plane = table_frame(pts, colors)
                    refit.unlink(missing_ok=True)
                    scene.update(
                        fitted_at=now,
                        T_world_color_optical=transform.tolist(),
                        table_plane=plane,
                        registered_arms=[
                            k
                            for k, v in extrinsics["arms"].items()
                            if v and v.get("status") == "calibrated"
                        ],
                    )
                else:
                    count = cloud_count(path)
                scene.update(points=count, cloud_stamp=stat.st_mtime_ns // 1000000)
                last_cloud = stat.st_mtime_ns
        except (OSError, ValueError, StopIteration):
            scene["cloud_status"] = "Unavailable"
        if (camera.get("online") and camera.get("demand_driven") and not camera.get("cloud_requested")
                and scene.get("cloud_status") != "Live"):
            scene["cloud_status"] = "Idle"
        if clock >= next_sample:
            metrics = history.sample(
                now, clock, camera, arms, scene, system.read()
            )
            next_sample = clock + 1
        data = dict(
            updated_unix_s=now, arms=arms, camera=camera, scene=scene, metrics=metrics
        )
        tmp = CAPTURE / "monitor-status.tmp.json"
        tmp.write_text(json.dumps(data, allow_nan=False))
        tmp.replace(CAPTURE / "monitor-status.json")
        STOP.wait(0.2)


if __name__ == "__main__":
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, lambda *_: STOP.set())
    main()
