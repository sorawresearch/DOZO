"""Export the installed station receiver's compatibility without opening a device."""
import argparse
import json
import math
from pathlib import Path
import re
import time

from dozo.data.integrity import digest_json

EXECUTABLE_VERSIONS = (2,)


def report(config, timestamp=None):
    if config.get("schema") != "dozo.physical.ros_station.v1" or config.get("commissioned") is not True:
        raise ValueError("Select the commissioned station profile.")
    record = {"schema":"dozo.physical.station_protocol.v1", "supported_handover_versions":list(EXECUTABLE_VERSIONS),
              "max_handover_version":max(EXECUTABLE_VERSIONS), "commissioning_sha256":digest_json(config),
              "reported_at":time.time() if timestamp is None else timestamp}
    for k in ("device_id", "camera_id", "camera_serial", "calibration_id"):
        record[k] = config.get(k)
    return validate(record)


def validate(record):
    required = {"schema","device_id","camera_id","camera_serial","calibration_id","supported_handover_versions",
                "max_handover_version","commissioning_sha256","reported_at"}
    if not isinstance(record, dict) or set(record) != required or record["schema"] != "dozo.physical.station_protocol.v1":
        raise ValueError("Expected a station receiver capability report.")
    versions = record["supported_handover_versions"]
    if (not isinstance(versions, list) or not versions or len(versions) > 32
            or any(type(v) is not int or not 1 <= v <= 32 for v in versions) or len(set(versions)) != len(versions)
            or type(record["max_handover_version"]) is not int or record["max_handover_version"] != max(versions)
            or any(not isinstance(record[k], str) or not 0 < len(record[k]) <= 128
                   for k in ("device_id","camera_id","camera_serial","calibration_id"))
            or not re.fullmatch("[0-9a-f]{64}", str(record["commissioning_sha256"]))
            or type(record["reported_at"]) not in (int,float) or not math.isfinite(record["reported_at"]) or record["reported_at"] <= 0):
        raise ValueError("Invalid station capability fields or supported protocol versions.")
    return record


def latest(family, device_id):
    return next((e["receipt"]["protocol"] for e in reversed(family["events"]) if e["event"] == "station_protocol"
                 and e["receipt"]["protocol"]["device_id"] == device_id), None)


def current(family, package):
    active = latest(family, package["device_id"])
    pinned = package.get("station_protocol")
    if not active or not pinned or any(active[k] != pinned.get(k) for k in active if k != "reported_at"):
        raise ValueError("The station capability or commissioning profile changed. Prepare a new handover.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--commissioning", type=Path, required=True)
    args = parser.parse_args()
    print(json.dumps(report(json.loads(args.commissioning.read_bytes())),indent=2,allow_nan=False))


if __name__ == "__main__":
    main()
