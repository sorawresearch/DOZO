"""Non-secret idle policy for the numerical worker and socket-activated Studio on this host."""
import fcntl
import hashlib
import json

from dozo.core.records import write_json

DEFAULTS = {"cpu_keep_warm_s": 4, "studio_idle_s": 60}


def validate(values):
    if not isinstance(values, dict) or values.keys() != DEFAULTS.keys():
        raise ValueError("Supply both CPU keep-warm and Studio idle times.")
    for key, value in values.items():
        minimum = 1 if key == "studio_idle_s" else 0
        if type(value) is not int or not minimum <= value <= 86400:
            raise ValueError(f"{key} must be a whole number between {minimum} and 86400 seconds.")
    return values


def read_policy(root):
    try:
        values = validate(json.loads((root / "var/node-reclamation.json").read_bytes()))
    except FileNotFoundError:
        values = DEFAULTS.copy()
    revision = hashlib.sha256(json.dumps(values, sort_keys=True).encode()).hexdigest()
    return {"values": values, "revision": revision}


def save_policy(root, expected, values):
    from dozo.core.research_config import ConfigChanged
    validate(values)
    folder = root / "var"
    folder.mkdir(parents=True, exist_ok=True)
    with (folder / "node-reclamation.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if read_policy(root)["revision"] != expected:
            raise ConfigChanged("The node policy changed. Reload it before saving.")
        # Studio runs under a separate identity and reads these two non-secret timers.
        write_json(folder / "node-reclamation.json", values, mode=0o644, sort_keys=True)
        return read_policy(root)
