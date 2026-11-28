"""Convert three independent PASCO measurements into the DOZO pendulum-fit format.

Source: Xu et al., Identifying Invariant Physical Dynamics Across Multiple Environments,
TMLR 2026. We select the first 20 seconds of each air-only 0.330 m release and decimate
from 100 to 33.33 Hz. Run IDs 1 and 2 are the development split. ID 3 is sealed.
"""

import argparse
import csv
import hashlib
import io
import json
from pathlib import Path
from urllib.request import urlopen

REPOSITORY = "https://github.com/EnzeXu/Damped_Pendulum_Dataset"
REVISION = "cbf82673641ecd65e902ad5c38a048387649a2a0"
HASHES = ("a7ec3148ecdcb97e1d4d8b684a1ff9737f97301f532a7d5cd2ea706b60520757",
          "071796f8199af562755cf187c2e035090583dd76dbd8536612e6df87fbcfd9aa",
          "784aec41403da97a5159bbd55c80e42df650503f9886cde1796b8270299c98be")


def prepare(local=None):
    tracks = []
    for index, checksum in enumerate(HASHES, 1):
        name = f"len2_cond1_{index}.csv"
        if local is not None:
            content = (local / name).read_bytes()
        else:
            url = f"https://raw.githubusercontent.com/EnzeXu/Damped_Pendulum_Dataset/{REVISION}/cleaned_data/{name}"
            with urlopen(url, timeout=20) as response:
                content = response.read()
        if hashlib.sha256(content).hexdigest() != checksum:
            raise ValueError(f"Upstream CSV checksum mismatch for {name}")
        rows = list(csv.DictReader(io.StringIO(content.decode("utf-8"))))[:2000:3]
        tracks.append(dict(id=name[:-4], split="fit" if index <= 2 else "holdout",
                           time_s=[float(row["time"]) for row in rows],
                           angle_rad=[float(row["angle"]) for row in rows]))
    source = f"Xu et al., TMLR 2026, PASCO PS-3220 rotary sensor; {REPOSITORY}/tree/{REVISION}; Apache-2.0"
    return dict(origin="measured", source=source, gravity_m_s2=9.799, reference_length_m=.330, trajectories=tracks)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--source-directory", type=Path, help="Use local verified CSV files in place of network retrieval.")
    args = parser.parse_args()
    args.output.write_text(json.dumps(prepare(args.source_directory), separators=(",", ":"), allow_nan=False) + "\n")
