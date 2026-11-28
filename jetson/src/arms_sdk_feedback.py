"""Call only feedback_get in the pinned official SDK; no motion/initialization commands."""
import json
import os
from pathlib import Path
import time
from arms_readonly import PORTS
from roarm_sdk.roarm import roarm
result = {}
for name, port in PORTS.items():
    arm = roarm(roarm_type='roarm_m3', port=port, baudrate=115200, timeout=0.2)
    try:
        time.sleep(5)
        result[name] = {'port':port,'samples':[arm.feedback_get() for _ in range(3)]}
    finally:
        arm._serial_port.close()
path = Path(os.environ.get("DOZO_ROOT", "/opt/dozo/current")) / "captures/arms-official-sdk-feedback.json"
path.write_text(json.dumps(result, indent=2)+'\n')
print(json.dumps(result, indent=2))
