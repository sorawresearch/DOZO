"""Listen and send only RoArm T105 at two host-side baud rates; no firmware setting changes."""
import json,time
import os
from pathlib import Path
import serial
from arms_readonly import PORTS
results=[]
for baud in [115200,1000000]:
    connection=serial.Serial(port=None,baudrate=baud,timeout=0.2,exclusive=True)
    connection.dtr=True;connection.rts=False;connection.port=PORTS['arm_B']
    raw=bytearray()
    try:
        connection.open()
        deadline=time.monotonic()+5
        while time.monotonic()<deadline:raw.extend(connection.read(max(1,connection.in_waiting)))
        passive=len(raw)
        connection.write(b'{"T":105}\n');connection.flush()
        deadline=time.monotonic()+5
        while time.monotonic()<deadline:raw.extend(connection.read(max(1,connection.in_waiting)))
    finally:connection.close()
    data=dict(baudrate=baud,passive_bytes=passive,total_bytes=len(raw),raw_received=raw.decode('utf8',errors='replace'))
    results.append(data)
(Path(os.environ.get("DOZO_ROOT", "/opt/dozo/current")) / "captures/arm-b-baud-probe.json").write_text(json.dumps(results,indent=2)+'\n')
print(json.dumps([{k:v for k,v in item.items() if k!='raw_received'} for item in results],indent=2))
