"""Non-secret idle policy for the numerical worker and socket-activated Studio on this host."""
import fcntl
import hashlib
import json
import os
from tempfile import NamedTemporaryFile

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
        with NamedTemporaryFile(dir=folder, delete=False) as tmp:
            try:
                tmp.write(json.dumps(values, sort_keys=True).encode())
                # The separate Studio service identity can read these two non-secret timers.
                os.fchmod(tmp.fileno(), 0o644)
                tmp.flush()
                os.fsync(tmp.fileno())
                os.replace(tmp.name, folder / "node-reclamation.json")
            finally:
                if os.path.exists(tmp.name):
                    os.unlink(tmp.name)
        directory = os.open(folder, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
        return read_policy(root)
