"""Query only RoArm feedback (T=105) on the explicitly bound USB ports; never command motion."""
import argparse
import json
import math
from pathlib import Path
import time

from site_config import site

PROFILE = site()
PORTS = PROFILE["arms"]["ports"] if PROFILE["network"]["workcell"]["enabled"] else {}
QUERY = b'{"T":105}\n'
assert json.loads(QUERY) == {'T': 105}
FIELDS = {'T', 'x', 'y', 'z', 'tit', 'b', 's', 'e', 't', 'r', 'g', 'tB', 'tS', 'tE', 'tT', 'tR', 'tG'}


def query(path):
    import serial

    connection = serial.Serial(port=None, baudrate=site()["arms"]["baudrate"], timeout=0.2, exclusive=True)
    connection.dtr = True
    connection.rts = False
    connection.port = path
    received = []
    try:
        connection.open()
        time.sleep(5)
        for attempt in range(3):
            connection.write(QUERY)
            connection.flush()
            deadline = time.monotonic() + 2
            while time.monotonic() < deadline:
                line = connection.readline().decode('utf-8', errors='replace').strip()
                try:
                    data = json.loads(line)
                except (ValueError, TypeError):
                    continue
                if isinstance(data, dict) and data.get('T') == 1051:
                    received.append({k: v for k, v in data.items() if k in FIELDS})
                    break
            time.sleep(0.1)
    finally:
        connection.close()
    finite = all(all(isinstance(v, (float, int)) and math.isfinite(v) for v in x.values()) for x in received)
    six_fields = bool(received) and all(all(k in sample for k in ['b','s','e','t','r','g']) for sample in received)
    return dict(path=path, samples=received, requests=3, responses=len(received),
                finite_values=finite, six_joint_fields=six_fields,
                passed=len(received) == 3 and finite and six_fields)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    result = {'command': {'T': 105}, 'baudrate': PROFILE['arms']['baudrate'], 'dtr': True, 'rts': False, 'arms': {}}
    if not PORTS:
        parser.error("No serial channels are configured in the station profile.")
    for name, path in PORTS.items():
        try:
            result['arms'][name] = query(path)
        except Exception as error:
            result['arms'][name] = dict(path=path, passed=False, error=f'{type(error).__name__}: {error}')
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, indent=2) + '\n')
    print(json.dumps(result, indent=2))
    raise SystemExit(0 if all(x['passed'] for x in result['arms'].values()) else 1)
