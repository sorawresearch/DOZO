"""Enumerate USB device descriptions from Linux sysfs without opening any device."""

import hashlib
import json
from pathlib import Path
import re
import time


def discover(root=Path("/sys/bus/usb/devices")):
    # Interface directories (e.g. 1-2:1.0) and root hubs are not separate devices.
    rows = []
    for path in sorted(root.iterdir()):
        if not re.fullmatch(r"[0-9]+-[0-9]+(?:\.[0-9]+)*", path.name):
            continue
        try:
            vendor = (path / "idVendor").read_text().strip().lower()
            product = (path / "idProduct").read_text().strip().lower()
            if (path / "bDeviceClass").read_text().strip() == "09":
                continue
        except FileNotFoundError:
            continue  # The device may have been unplugged during this scan.
        if not re.fullmatch(r"[0-9a-f]{4}", vendor) or not re.fullmatch(r"[0-9a-f]{4}", product):
            continue
        def attribute(name):
            try:
                text = (path / name).read_text(errors="replace").strip()
                return "".join(c for c in text if c.isprintable())[:160]
            except FileNotFoundError:
                return ""
        rows.append({"port": path.name, "vendor_id": vendor, "product_id": product,
                     "manufacturer": attribute("manufacturer"), "product": attribute("product"),
                     "serial": attribute("serial")})
    for row in rows:
        # Some devices ship with identical USB serials. Including the physical port keeps
        # a later device on a different port from silently taking over an existing binding.
        key = [row["port"], row["vendor_id"], row["product_id"], row["serial"]]
        row["source"] = "usb:" + hashlib.sha256(json.dumps(key).encode()).hexdigest()
    return {"observed_at": time.time(), "usb": rows}
