"""The RSI release profile ``configs/robot_learning/rsi.json``: limits, plug-in entries and gate defaults.

Sites can replace the plug-in list in a private sibling rsi.local.json. Validation never imports a
plug-in module: a credit rule must be built in or named by the entry's ``plugin_credit`` list, and
:func:`dozo.robot_learning.rsi.plugins.load` confirms those names in the study process.
"""

import copy
import json
import re
from functools import lru_cache

from dozo.core.paths import CONFIG_DIR
from dozo.data.integrity import digest_json
from dozo.robot_learning.evaluation.study_registry import _keys, _parameter, _text

SOURCE = CONFIG_DIR / "robot_learning/rsi.json"
LIMITS = ("max_lines_per_workspace", "max_active_lines_per_workspace", "max_generations",
          "max_ledger_cases", "max_promotion_cases", "max_library_cases")
GATES = ("paired_fixed", "paired_sequential")
BUILT_IN_CREDIT = frozenset({"outcome", "forecast_miss", "random"})
PLUGIN_ID = re.compile(r"[a-z][a-z0-9_-]{0,47}")
NAME = re.compile(r"[a-z][a-z0-9_]{0,47}")
PACKAGE = "dozo.robot_learning."
LINE_KEYS = ("stream_key", "ledger_cases", "promotion_cases", "library_cases", "shortlist_cases", "shortlist",
             "min_predicted_gain")
SIZES = {"ledger_cases": "max_ledger_cases", "promotion_cases": "max_promotion_cases",
         "library_cases": "max_library_cases", "shortlist_cases": "max_library_cases"}
SEQUENTIAL = ("accept", "reject", "final_accept", "rollback", "min_signal", "outcome_variance_floor",
              "untrusted_bias", "healthy_loss_tolerance")


def _is_number(value):
    return type(value) in (int, float) and value == value and abs(value) != float("inf")


def _names(value, what):
    if not isinstance(value, list) or not value or len(set(value)) != len(value) \
            or any(not isinstance(v, str) or not NAME.fullmatch(v) for v in value):
        raise ValueError(f"{what} must be a non-empty list of distinct lowercase names.")
    return value


def _plugin(row):
    _keys(row, {"id", "title", "description", "module", "artifact_kind", "credit", "proposers", "gates",
                "predictor", "needs_gpu", "parameters"}, {"gpu_memory_gb", "plugin_credit"}, "An RSI plug-in entry")
    name = row["id"]
    if not isinstance(name, str) or not PLUGIN_ID.fullmatch(name):
        raise ValueError("A plug-in ID is a lowercase slug of at most 48 characters.")
    _text(row["title"], 120, "The plug-in title")
    _text(row["description"], 1200, "The plug-in description")
    module = row["module"]
    if not isinstance(module, str) or not module.startswith(PACKAGE) \
            or not all(part.isidentifier() for part in module.split(".")):
        raise ValueError(f"Plug-in {name} needs a module path under {PACKAGE}.")
    if not isinstance(row["artifact_kind"], str) or not NAME.fullmatch(row["artifact_kind"]):
        raise ValueError(f"Plug-in {name} needs a lowercase artifact kind.")
    for field in ("predictor", "needs_gpu"):
        if type(row[field]) is not bool:
            raise ValueError(f"Plug-in {name} must state {field} as true or false.")
    # The managed generation study takes no GPU lease, so a plug-in cannot claim one yet.
    if row["needs_gpu"]:
        raise ValueError("RSI plug-ins run without a GPU lease in this release; set needs_gpu to false.")
    memory = row.get("gpu_memory_gb")
    if "gpu_memory_gb" in row and (not _is_number(memory) or memory != 0):
        raise ValueError(f"Plug-in {name}: gpu_memory_gb is 0 or absent, because RSI plug-ins run without a GPU lease "
                         "in this release.")
    declared = _names(row["credit"], f"The credit rules of {name}")
    own = _names(row["plugin_credit"], f"The plugin_credit of {name}") if "plugin_credit" in row else []
    if set(own) & BUILT_IN_CREDIT:
        raise ValueError(f"Plug-in {name} lists a built-in credit rule in plugin_credit.")
    unknown = [rule for rule in declared if rule not in BUILT_IN_CREDIT and rule not in own]
    if unknown:
        raise ValueError(f"Plug-in {name} uses credit rules that are neither built in nor declared in plugin_credit: "
                         f"{', '.join(unknown)}.")
    _names(row["proposers"], f"The proposers of {name}")
    gates = _names(row["gates"], f"The gates of {name}")
    if any(gate not in GATES for gate in gates):
        raise ValueError(f"Plug-in {name} names a gate other than {', '.join(GATES)}.")
    if "paired_sequential" in gates and row["predictor"] is not True:
        raise ValueError(f"Plug-in {name} declares paired_sequential, which needs predictor true.")
    if not isinstance(row["parameters"], list):
        raise ValueError(f"Plug-in {name} needs a parameter list.")
    names = [_parameter(p, [])["name"] for p in row["parameters"]]
    if len(set(names)) != len(names):
        raise ValueError(f"Plug-in {name} repeats a parameter name.")
    return row


def _gates(defaults):
    _keys(defaults, set(GATES), set(), "The gate defaults")
    fixed, seq = defaults["paired_fixed"], defaults["paired_sequential"]
    _keys(fixed, {"gain_margin", "healthy_loss_tolerance"}, set(), "The paired_fixed defaults")
    for key, value in fixed.items():
        if value is not None and not _is_number(value):
            raise ValueError(f"paired_fixed {key} is null or a number.")
    if fixed["healthy_loss_tolerance"] is not None and fixed["healthy_loss_tolerance"] < 0:
        raise ValueError("paired_fixed healthy_loss_tolerance is at least 0.")
    _keys(seq, set(SEQUENTIAL), set(), "The paired_sequential defaults")
    if any(not _is_number(seq[key]) for key in SEQUENTIAL):
        raise ValueError("Every paired_sequential default is a finite number.")
    if not 0 < seq["reject"] < seq["accept"] < 1:
        raise ValueError("paired_sequential needs 0 < reject < accept < 1.")
    for key in ("final_accept", "rollback"):
        if not 0 < seq[key] < 1:
            raise ValueError(f"paired_sequential {key} must be between 0 and 1.")
    if seq["outcome_variance_floor"] <= 0:
        raise ValueError("paired_sequential outcome_variance_floor must be above 0.")
    for key in ("untrusted_bias", "min_signal", "healthy_loss_tolerance"):
        if seq[key] < 0:
            raise ValueError(f"paired_sequential {key} is at least 0.")


def check_line_value(name, value, limits):
    """Check one loop-size setting against the profile limits and return it."""
    if name == "stream_key":
        if type(value) is not int or value < 0:
            raise ValueError("stream_key is an integer of at least 0.")
    elif name in SIZES:
        if type(value) is not int or not 1 <= value <= limits[SIZES[name]]:
            raise ValueError(f"{name} is a whole number from 1 to {limits[SIZES[name]]}.")
    elif name == "shortlist":
        if type(value) is not int or value < 1:
            raise ValueError("shortlist is a whole number of at least 1.")
    elif name == "min_predicted_gain":
        if not _is_number(value) or value < 0:
            raise ValueError("min_predicted_gain is a finite number of at least 0.")
    else:
        raise ValueError(f"Unknown line setting {name}.")
    return value


def _line_defaults(defaults, limits):
    _keys(defaults, set(LINE_KEYS), set(), "The line defaults")
    for name in LINE_KEYS:
        check_line_value(name, defaults[name], limits)


def validate(document):
    """Check the whole profile and return it unchanged."""
    _keys(document, {"schema_version", "limits", "line_defaults", "plugins", "gate_defaults"}, set(), "The RSI profile")
    if type(document["schema_version"]) is not int or document["schema_version"] != 1:
        raise ValueError("Unsupported RSI profile version.")
    limits = document["limits"]
    _keys(limits, set(LIMITS), set(), "The RSI limits")
    if any(type(limits[key]) is not int or limits[key] <= 0 for key in LIMITS):
        raise ValueError("Every RSI limit is a positive integer.")
    if limits["max_active_lines_per_workspace"] > limits["max_lines_per_workspace"]:
        raise ValueError("max_active_lines_per_workspace cannot exceed max_lines_per_workspace.")
    _line_defaults(document["line_defaults"], limits)
    if not isinstance(document["plugins"], list):
        raise ValueError("The RSI profile needs a plugins list.")
    seen = set()
    for row in document["plugins"]:
        entry = _plugin(row)
        if entry["id"] in seen:
            raise ValueError(f"Plug-in {entry['id']} is registered twice.")
        seen.add(entry["id"])
    _gates(document["gate_defaults"])
    return document


@lru_cache(maxsize=4)
def _read(release, local):
    document = validate(json.loads(release))
    if local is not None:
        override = json.loads(local)
        _keys(override, {"schema_version", "plugins"}, set(), "The site RSI plug-in catalog")
        document = validate({**document, **override})
    return document, digest_json(document)


def _current():
    try:
        local = SOURCE.with_name("rsi.local.json").read_bytes()
    except FileNotFoundError:
        local = None
    return _read(SOURCE.read_bytes(), local)


def snapshot():
    """Read one validated profile and the revision of those same settings."""
    document, revision = _current()
    return copy.deepcopy(document), revision


def load():
    """The validated profile. A changed file is read again."""
    return copy.deepcopy(_current()[0])


def revision():
    """SHA-256 of the profile's canonical JSON."""
    return _current()[1]


def plugin(plugin_id, *, document=None):
    """One plug-in entry, or ``KeyError`` for an unknown ID."""
    if document is None:
        document = _current()[0]
    for row in document["plugins"]:
        if row["id"] == plugin_id:
            return copy.deepcopy(row)
    raise KeyError(plugin_id)
