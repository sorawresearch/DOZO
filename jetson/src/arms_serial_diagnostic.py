"""Read-only status diagnostics using the official SDK serial control-line settings."""
import argparse
import json
import time
from pathlib import Path
import serial
from arms_readonly import PORTS

parser = argparse.ArgumentParser()
parser.add_argument('--output', type=Path, required=True)
args = parser.parse_args()
results = []
for name, port in PORTS.items():
    item = dict(name=name, path=port, baudrate=115200, dtr=True, rts=False, requests=[], raw_received='')
    connection = serial.Serial(port=None, baudrate=115200, timeout=0.2, exclusive=True)
    connection.dtr = True  # pyserial default retained by official roarm SDK
    connection.rts = False
    connection.port = port
    raw = bytearray()
    try:
        connection.open()
        for command in [b'{"T":105}\n', b'{"T":105}\r\n', b'{"T":105}\n']:
            connection.write(command)
            connection.flush()
            item['requests'].append(command.decode())
            end = time.monotonic() + 3
            while time.monotonic() < end:
                raw.extend(connection.read(max(1, connection.in_waiting)))
        item['received_bytes'] = len(raw)
        item['raw_received'] = raw.decode('utf8', errors='replace')
    except Exception as error:
        item['error'] = str(error)
    finally:
        connection.close()
    results.append(item)
args.output.write_text(json.dumps(results, indent=2)+'\n')
print(json.dumps(results, indent=2))
