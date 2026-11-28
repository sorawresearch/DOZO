"""Resolve registered hardware instances and accepted calibration records for policy transfer."""
import json
import re

from dozo.data.integrity import digest_json
from dozo.data.native import open_native


def hardware_pair(accounts, arm_id, camera_id):
    with accounts.transaction(write=False) as db:
        def unit(key):
            row = db.execute("SELECT id, model_id, observation FROM hardware_devices WHERE id=?", (key,)).fetchone()
            if row is None:
                raise ValueError("Register the selected arm and capture camera instances in Hardware Library.")
            return dict(row)
        arm, camera = unit(arm_id), unit(camera_id)
    if arm["model_id"] != "roarm-m3" or arm["observation"] not in ("arm_A", "arm_B") or camera["observation"] != "camera":
        raise ValueError("This release requires a RoArm-M3 arm instance and the bound workcell camera.")
    return arm, camera


def calibration(root, identity, arm, capture):
    if identity is None:
        return None
    if not isinstance(identity, str) or not re.fullmatch("[a-f0-9]{24}", identity):
        raise ValueError("Invalid workcell calibration ID.")
    with open_native(root / "var/dozo/calibrations" / identity / "record.json") as handle:
        row = json.load(handle)
    transform = (row.get("validation") or {}).get("T_arm_A_base_color_optical")
    if (row["id"] != identity or row["status"] != "accepted" or arm["observation"] != row["arm"]
            or row["arm"] != "arm_A" or transform is None or transform != capture.get("base_from_color")):
        raise ValueError("The accepted calibration must match this physical arm and capture transform.")
    return {"id": identity, "revision": row["revision"], "camera_serial": row["camera_serial"],
            "arm_binding": row["arm"], "base_from_color": transform, "validation_sha256": digest_json(row["validation"])}
