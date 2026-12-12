"""Optional installed research runtimes. Releases predating the component receipt get the default set.

Full and the missing-receipt default never include opt-in components such as rsi. An opt-in component is
installed only when a selection names it.
"""
import json
from pathlib import Path

NAMES = ("studio", "usd", "assistant", "astra", "rsi")
OPT_IN = ("rsi",)
DEFAULT = tuple(name for name in NAMES if name not in OPT_IN)
RECEIPT = Path("var/dozo/releases/research-components.json")


def selection(value):
    if value == "full":
        return DEFAULT
    if value == "core":
        return ()
    parts = value.split(",") if isinstance(value, str) else value
    if not isinstance(parts, (list, tuple)) or not all(isinstance(x, str) and x in NAMES for x in parts) or len(set(parts)) != len(parts):
        raise ValueError("Select core, full, or a comma-separated list of studio, usd, assistant, astra and rsi. "
                         "The rsi component is installed only when named.")
    return tuple(name for name in NAMES if name in parts)


def installed(root):
    try:
        saved = json.loads((Path(root) / RECEIPT).read_bytes())
    except FileNotFoundError:
        return DEFAULT
    if not isinstance(saved, dict) or saved.get("schema_version") != 1 or not isinstance(saved.get("enabled"), list):
        raise ValueError("Invalid research component receipt.")
    return selection(saved["enabled"])


def flags(enabled):
    return {name: name in enabled for name in NAMES}


def enabled(root, name):
    return name in installed(root)
