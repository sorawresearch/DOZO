"""Native-shaped held-out qualification records for inert station tests."""
from dozo.data.integrity import digest_json


def qualify(package, config=None):
    from dozo.hardware.deployment.station_protocol import report
    camera = package.setdefault("capture_device_id", "camera")
    calibration = package.setdefault("calibration", {"id":"cal", "camera_serial":"serial"})
    config = config or dict(schema="dozo.physical.ros_station.v1", commissioned=True, device_id=package["device_id"],
                            camera_id=camera, calibration_id=calibration["id"], camera_serial=calibration["camera_serial"])
    package["station_protocol"] = report(config, 1.0)
    package.update(schema="dozo.physical.handover.v2", task_id="roarm.grasp-yellow-cube-hold.v1",
                   capture_digest="a"*64, station_budget_sha256=digest_json(package["limits"]))
    package.setdefault("checkpoint_id", "model")
    package.setdefault("checkpoint_digest", "c"*64)
    package["position_check"] = dict(passed=True, capture_digest=package["capture_digest"], observation_digest="b"*64)
    package["independent_evaluation"] = dict(world_id="variant-001", run_id="held", task_success=True,
        evaluation_protocol="prospective-world-v1", report_sha256="d"*64, plan_digest="e"*64,
        **{k:package[k] for k in ("task_id","checkpoint_id","checkpoint_digest")})
    package.pop("package_sha256", None)
    package["package_sha256"] = digest_json(package)
    return package
