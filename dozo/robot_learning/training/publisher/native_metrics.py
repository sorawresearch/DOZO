"""Write the rank-zero trainer's observed scalar values without importing a model stack."""
import json
import math
import os


def record(step, **metrics):
    path = os.environ.get("DOZO_METRICS_PATH")
    if not path or os.environ.get("RANK", "0") != "0":
        return
    row = {"step": int(step)}
    for name, value in metrics.items():
        if value is not None:
            scalar = float(value)
            row[name] = scalar if math.isfinite(scalar) else None
    if len(row) > 1:
        with open(path, "a", encoding="utf-8") as stream:
            stream.write(json.dumps(row, allow_nan=False) + "\n")
