"""Send only vendor-documented IMU/base status queries T126 and T130 to suspected generic firmware; no settings or motion."""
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
        connection.write(b'{"T":126}\n');connection.flush()
        time.sleep(0.5)
        connection.write(b'{"T":130}\n');connection.flush()
        deadline=time.monotonic()+5
        while time.monotonic()<deadline:raw.extend(connection.read(max(1,connection.in_waiting)))
    finally:connection.close()
    data=dict(baudrate=baud,passive_bytes=passive,total_bytes=len(raw),raw_received=raw.decode('utf8',errors='replace'))
    results.append(data)
(Path(os.environ.get("DOZO_ROOT", "/opt/dozo/current")) / "captures/arm-b-ugv-query.json").write_text(json.dumps(results,indent=2)+'\n')
print(json.dumps([{k:v for k,v in item.items() if k!='raw_received'} for item in results],indent=2))
