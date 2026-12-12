"""Registered studies: Python recipes an operator can run in phases.

A study is one Python module with a ``__main__`` entry. The platform launches it once per
phase and reads back a progress file and a report. Release studies ship in
``configs/robot_learning/studies.json``; a workspace's editors can also register studies, each
saved as numbered revisions under ``var/dozo/studies/registry/``. This module validates both,
the operator's parameters and the report. It never imports a recipe.
"""

from contextlib import contextmanager
import fcntl
from functools import lru_cache
import json
import math
from pathlib import Path
import re
import time

from dozo.core import research_components
from dozo.core.paths import CONFIG_DIR
from dozo.core.records import write_json
from dozo.core.research_config import ConfigChanged
from dozo.data.integrity import digest_json

SOURCE = CONFIG_DIR / "robot_learning/studies.json"
SLUG = re.compile(r"[a-z][a-z0-9_-]{0,47}")
PARAMETER = re.compile(r"[a-z][a-z0-9_]{0,47}")
TYPES = ("int", "float", "string", "choice", "rsi_revision")
REVISION_TYPE = "rsi_revision"  # A revision of an RSI line, pinned as an input file; only while RSI is installed.
LIMITS = ("max_active_runs_per_study", "run_timeout_s", "max_request_bytes", "max_report_bytes",
          "max_artifact_files", "max_string_chars", "log_tail_bytes", "max_sweep_runs",
          "max_workspace_studies")
STORE = "var/dozo/studies/registry"
WORKSPACE = re.compile(r"[a-z0-9][a-z0-9_-]{0,47}")
META = ("source", "revision", "author", "saved_at")  # Catalog annotations, never part of an entry's digest.
REPORT_KEYS = {"schema_version", "study", "phase", "headline", "summary", "tables", "series", "pins", "limitations"}
SUMMARY_KEYS = {"label", "value", "unit", "ci_low", "ci_high", "n", "note"}


def _text(value, limit, what, *, empty=False):
    if not isinstance(value, str) or len(value) > limit or (not value and not empty) or any(ord(c) < 32 and c not in "\n\t" for c in value):
        raise ValueError(f"{what} must be text of at most {limit} characters.")
    return value


def _number(value, what, *, optional=False):
    if value is None and optional:
        return None
    if type(value) not in (int, float) or not math.isfinite(value):
        raise ValueError(f"{what} must be a finite number.")
    return value


def _keys(value, required, optional, what):
    if not isinstance(value, dict) or not required <= set(value) <= required | optional:
        raise ValueError(f"{what} has missing or unknown fields.")


def _parameter(row, phases):
    _keys(row, {"name", "type", "default", "doc"}, {"min", "max", "choices", "unit", "phases"}, "A study parameter")
    name, kind = row["name"], row["type"]
    if not isinstance(name, str) or not PARAMETER.fullmatch(name) or kind not in TYPES:
        raise ValueError("A study parameter needs a lowercase name and a supported type.")
    _text(row["doc"], 400, f"The description of {name}")
    _text(row.get("unit", ""), 32, f"The unit of {name}", empty=True)
    scope = row.get("phases", [])
    if not isinstance(scope, list) or len(set(scope)) != len(scope) or any(p not in phases for p in scope):
        raise ValueError(f"Parameter {name} names an unknown phase.")
    if kind == REVISION_TYPE and (set(row) & {"min", "max", "choices", "unit"} or row["default"] != ""):
        raise ValueError(f"Parameter {name} is an RSI revision: its default is empty, with no range, choices or unit.")
    numeric = kind in ("int", "float")
    bounds = [bound in row for bound in ("min", "max")]
    if any(bounds) != numeric or all(bounds) != numeric or ("choices" in row) != (kind == "choice"):
        raise ValueError(f"Parameter {name} needs min and max for numbers, or choices for a choice.")
    if numeric:
        for bound in ("min", "max"):
            _number(row[bound], f"The {bound} of {name}")
            if kind == "int" and type(row[bound]) is not int:
                raise ValueError(f"The {bound} of integer parameter {name} must be an integer.")
        if row["min"] > row["max"]:
            raise ValueError(f"Parameter {name} has an empty range.")
    if kind == "choice":
        options = row["choices"]
        if not isinstance(options, list) or not options or len(set(options)) != len(options):
            raise ValueError(f"Parameter {name} needs distinct choices.")
        for option in options:
            _text(option, 64, f"A choice of {name}")
    check_value(row, row["default"], 256)
    return row


def check_value(parameter, value, max_chars):
    """Return the value if it satisfies one registered parameter."""
    name, kind = parameter["name"], parameter["type"]
    if kind == "int":
        if type(value) is not int:
            raise ValueError(f"{name} must be an integer.")
    elif kind == "float":
        if type(value) not in (int, float) or not math.isfinite(value):
            raise ValueError(f"{name} must be a finite number.")
        value = float(value)
    elif kind == "string":
        _text(value, max_chars, name, empty=True)
        if "\n" in value or "\t" in value:
            raise ValueError(f"{name} must be a single line.")
    elif kind == REVISION_TYPE:
        from dozo.robot_learning.rsi import records  # Imported late: the RSI store imports this module.
        if value != "" and not (isinstance(value, str) and records.REVISION_ID.fullmatch(value)):
            raise ValueError(f"{name} must be an RSI revision ID.")
    elif value not in parameter["choices"]:
        raise ValueError(f"{name} must be one of {', '.join(parameter['choices'])}.")
    if kind in ("int", "float") and not parameter["min"] <= value <= parameter["max"]:
        unit = (" " + parameter["unit"]) if parameter.get("unit") else ""
        raise ValueError(f"{name} must be between {parameter['min']} and {parameter['max']}{unit}.")
    return value


def _study(row):
    _keys(row, {"id", "title", "description", "module", "needs_gpu", "phases", "parameters"}, {"gpu_memory_gb", "managed_by"}, "A registered study")
    if row.get("managed_by", "rsi") != "rsi":
        raise ValueError("managed_by names a research component, which can only be rsi.")
    if not isinstance(row["id"], str) or not SLUG.fullmatch(row["id"]):
        raise ValueError("A study ID is a lowercase slug of at most 48 characters.")
    _text(row["title"], 120, "The study title")
    _text(row["description"], 1200, "The study description")
    module = row["module"]
    if not isinstance(module, str) or not module or not all(part.isidentifier() for part in module.split(".")):
        raise ValueError(f"Study {row['id']} needs an importable module path.")
    if type(row["needs_gpu"]) is not bool:
        raise ValueError(f"Study {row['id']} must state needs_gpu as true or false.")
    memory = row.get("gpu_memory_gb")
    if memory is not None and (not row["needs_gpu"] or type(memory) not in (int, float) or not 0 < memory <= 1024):
        raise ValueError(f"Study {row['id']}: gpu_memory_gb is a GPU study's free memory need, above 0 and at most 1024 GB.")
    phases = row["phases"]
    if not isinstance(phases, list) or not phases:
        raise ValueError(f"Study {row['id']} needs at least one phase.")
    seen = []
    for phase in phases:
        _keys(phase, {"id", "title", "description", "requires"}, set(), "A study phase")
        if not isinstance(phase["id"], str) or not SLUG.fullmatch(phase["id"]) or phase["id"] in seen:
            raise ValueError(f"Study {row['id']} has an invalid or repeated phase ID.")
        _text(phase["title"], 120, "The phase title")
        _text(phase["description"], 600, "The phase description")
        needs = phase["requires"]
        # A phase may only depend on phases listed before it, so the list is its own run order.
        if not isinstance(needs, list) or len(set(needs)) != len(needs) or any(p not in seen for p in needs):
            raise ValueError(f"Phase {phase['id']} may only require earlier phases of {row['id']}.")
        seen.append(phase["id"])
    parameters = row["parameters"]
    if not isinstance(parameters, list):
        raise ValueError(f"Study {row['id']} needs a parameter list.")
    names = [_parameter(p, seen)["name"] for p in parameters]
    if len(set(names)) != len(names):
        raise ValueError(f"Study {row['id']} repeats a parameter name.")
    return row


def validate(document):
    """Check the whole registry and return ``(studies by ID, limits, revision)``."""
    _keys(document, {"schema_version", "limits", "studies"}, set(), "The study registry")
    if type(document["schema_version"]) is not int or document["schema_version"] != 1:
        raise ValueError("Unsupported study registry version.")
    limits = document["limits"]
    _keys(limits, set(LIMITS), set(), "The study limits")
    if any(type(limits[key]) is not int or limits[key] <= 0 for key in LIMITS):
        raise ValueError("Every study limit is a positive integer.")
    if not isinstance(document["studies"], list):
        raise ValueError("The study registry needs a studies list.")
    studies = {}
    for row in document["studies"]:
        entry = _study(row)
        if entry["id"] in studies:
            raise ValueError(f"Study {entry['id']} is registered twice.")
        studies[entry["id"]] = entry
    return studies, limits, digest_json(document)


@lru_cache(maxsize=4)
def _read(path, changed_ns, size):
    return validate(json.loads(path.read_bytes()))


def registry():
    """The current registry. A changed file is read again and gets a new revision."""
    stat = SOURCE.stat()
    return _read(SOURCE, stat.st_mtime_ns, stat.st_size)


def entry_digest(entry):
    return digest_json(pure(entry))


def pure(entry):
    """The registered entry without catalog annotations."""
    return {key: value for key, value in entry.items() if key not in META}


def _store(root, workspace):
    if not isinstance(workspace, str) or not WORKSPACE.fullmatch(workspace):
        raise ValueError("Select a workspace.")
    return Path(root) / STORE / f"{workspace}.json"


def _load(path):
    if not path.is_file():
        return {"schema_version": 1, "studies": {}}
    data = json.loads(path.read_bytes())
    if data.get("schema_version") != 1 or not isinstance(data.get("studies"), dict):
        raise ValueError("The workspace study registry is unreadable.")
    return data


def workspace_studies(root, workspace):
    """``{study_id: {"revisions": [{"n", "entry", "author", "at"}], "archived": bool}}`` of one workspace."""
    return _load(_store(root, workspace))["studies"]


def listed(root, entry):
    """A study a research component launches, or one that takes an RSI revision, is listed only while RSI is installed."""
    try:
        if any(p["type"] == REVISION_TYPE for p in entry["parameters"]) and not research_components.enabled(root, "rsi"):
            return False
        return "managed_by" not in entry or research_components.enabled(root, entry["managed_by"])
    except (OSError, ValueError):
        # An unreadable component receipt must not hide unrelated Studies history.
        return False


def catalog(root, workspace, *, expected_revision=None):
    """Release studies and this workspace's current, unarchived studies: ``(studies, limits, revision)``.

    The revision covers the release file and every workspace study's current revision and archive flag,
    so a client holding an older catalog is refused before it starts a run.
    """
    studies, limits, revision = registry()
    merged = {sid: {**entry, "source": "release"} for sid, entry in studies.items() if listed(root, entry)}
    marks = []
    for sid, record in sorted(workspace_studies(root, workspace).items()):
        last = record["revisions"][-1]
        marks.append([sid, last["n"], record["archived"]])
        if not record["archived"] and sid not in studies and listed(root, last["entry"]):
            merged[sid] = {**last["entry"], "source": "workspace", "revision": last["n"], "author": last["author"], "saved_at": last["at"]}
    if marks:
        revision = digest_json({"release": revision, "workspace": marks})
    if expected_revision is not None and expected_revision != revision:
        raise ConfigChanged("Reload the study catalog and review the current settings.")
    return merged, limits, revision


@contextmanager
def _locked(path):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.with_suffix(".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


@contextmanager
def admission(root, workspace, request_revision):
    """Hold the requested catalog revision through the first publication of a run or sweep.

    Take the workspace authority lock first, as in a registry save. Callers without
    a catalog precondition (CLI and managed runs) keep their resolved snapshot.
    """
    if request_revision is None:
        yield
        return
    with _locked(_store(root, workspace)):
        catalog(root, workspace, expected_revision=request_revision)
        yield


def save_study(root, workspace, actor, row, base_revision):
    """Register a study or save its next revision. ``base_revision`` is the revision the editor started from
    (None for a new study); a different current revision is a conflict. Returns the current revision number."""
    if not isinstance(row, dict) or set(row) & set(META):
        raise ValueError("Send the study entry without catalog fields.")
    if "managed_by" in row:
        raise ValueError("Only the release can register a study that a research component launches.")
    entry = _study(row)
    if not listed(root, entry):
        raise ValueError("RSI is not installed.")
    release, limits, _ = registry()
    if entry["id"] in release:
        raise ValueError(f"The release already registers a study called {entry['id']}. Choose another ID.")
    path = _store(root, workspace)
    with _locked(path):
        data = _load(path)
        record = data["studies"].get(entry["id"])
        current = record["revisions"][-1]["n"] if record else None
        if base_revision != current:
            raise ConfigChanged(f"Study {entry['id']} changed since you opened it (now revision {current}). Reload it.")
        if record and record["revisions"][-1]["entry"] == entry and not record["archived"]:
            return current
        if record is None and sum(not r["archived"] for r in data["studies"].values()) >= limits["max_workspace_studies"]:
            raise ValueError(f"A workspace registers at most {limits['max_workspace_studies']} studies. Archive one first.")
        record = record or {"revisions": [], "archived": False}
        record["revisions"].append({"n": (current or 0) + 1, "entry": entry, "author": actor, "at": time.time()})
        record["archived"] = False
        data["studies"][entry["id"]] = record
        write_json(path, data)
        return record["revisions"][-1]["n"]


def archive_study(root, workspace, study_id, archived, base_revision):
    """Hide a workspace study from new runs, or bring it back. Its revisions and runs are kept."""
    if type(archived) is not bool:
        raise ValueError("Send archived true or false.")
    path = _store(root, workspace)
    with _locked(path):
        data = _load(path)
        record = data["studies"].get(study_id)
        if record is None:
            raise KeyError(study_id)
        if record["revisions"][-1]["n"] != base_revision:
            raise ConfigChanged(f"Study {study_id} changed since you opened it. Reload it.")
        record["archived"] = archived
        write_json(path, data)


def applicable(entry, phase):
    return [p for p in entry["parameters"] if not p.get("phases") or phase in p["phases"]]


def resolve(entry, phase, params, limits):
    """Fill defaults and check the operator's parameters for one phase."""
    phases = {p["id"]: p for p in entry["phases"]}
    if phase not in phases:
        raise ValueError("Choose a phase of this study.")
    if not isinstance(params, dict):
        raise ValueError("Study parameters are a JSON object.")
    allowed = {p["name"]: p for p in applicable(entry, phase)}
    unknown = sorted(set(params) - set(allowed))
    if unknown:
        raise ValueError(f"Unknown parameter for this phase: {', '.join(map(str, unknown))}.")
    return {name: check_value(spec, params.get(name, spec["default"]), limits["max_string_chars"])
            for name, spec in allowed.items()}


def _cell(value):
    if value is None or isinstance(value, bool):
        return
    if isinstance(value, str):
        _text(value, 400, "A table cell", empty=True)
    else:
        _number(value, "A table cell")


def validate_report(report, study_id, phase):
    """Reject a malformed report. Returns the report unchanged when it is valid."""
    _keys(report, REPORT_KEYS, set(), "The study report")
    if type(report["schema_version"]) is not int or report["schema_version"] != 1:
        raise ValueError("Unsupported study report version.")
    if report["study"] != study_id or report["phase"] != phase:
        raise ValueError("The report names a different study or phase.")
    _text(report["headline"], 400, "The report headline")
    if not isinstance(report["summary"], list) or len(report["summary"]) > 64:
        raise ValueError("The report summary is a list of at most 64 metrics.")
    for row in report["summary"]:
        _keys(row, {"label", "value"}, SUMMARY_KEYS - {"label", "value"}, "A summary metric")
        _text(row["label"], 160, "A summary label")
        _number(row["value"], "A summary value", optional=True)
        for bound in ("ci_low", "ci_high"):
            _number(row.get(bound), "A confidence bound", optional=True)
        if (row.get("ci_low") is None) != (row.get("ci_high") is None):
            raise ValueError("A confidence interval needs both bounds.")
        if row.get("ci_low") is not None and row["ci_low"] > row["ci_high"]:
            raise ValueError("A confidence interval has its bounds reversed.")
        if row.get("n") is not None and (type(row["n"]) is not int or row["n"] < 0):
            raise ValueError("A summary sample count is a nonnegative integer.")
        _text(row.get("unit") or "", 32, "A summary unit", empty=True)
        _text(row.get("note") or "", 400, "A summary note", empty=True)
    if not isinstance(report["tables"], list) or len(report["tables"]) > 24:
        raise ValueError("A report has at most 24 tables.")
    for table in report["tables"]:
        _keys(table, {"title", "columns", "rows"}, set(), "A report table")
        _text(table["title"], 200, "A table title")
        columns, rows = table["columns"], table["rows"]
        if not isinstance(columns, list) or not 0 < len(columns) <= 24 or not isinstance(rows, list) or len(rows) > 2000:
            raise ValueError("A table has 1 to 24 columns and at most 2000 rows.")
        for column in columns:
            _text(column, 120, "A column title")
        for row in rows:
            if not isinstance(row, list) or len(row) != len(columns):
                raise ValueError("Every table row has one cell per column.")
            for value in row:
                _cell(value)
    if not isinstance(report["series"], list) or len(report["series"]) > 24:
        raise ValueError("A report has at most 24 charts.")
    for chart in report["series"]:
        _keys(chart, {"title", "x_label", "y_label", "lines"}, set(), "A report chart")
        for field in ("title", "x_label", "y_label"):
            _text(chart[field], 200, "A chart label")
        if not isinstance(chart["lines"], list) or not 0 < len(chart["lines"]) <= 16:
            raise ValueError("A chart has 1 to 16 lines.")
        for line in chart["lines"]:
            _keys(line, {"name", "points"}, set(), "A chart line")
            _text(line["name"], 120, "A line name")
            points = line["points"]
            if not isinstance(points, list) or not 0 < len(points) <= 5000:
                raise ValueError("A chart line has 1 to 5000 points.")
            for point in points:
                if not isinstance(point, list) or len(point) not in (2, 4):
                    raise ValueError("A chart point is [x, y] or [x, y, low, high].")
                _number(point[0], "A chart x value")
                _number(point[1], "A chart y value")
                if len(point) == 4:
                    _number(point[2], "A chart bound", optional=True)
                    _number(point[3], "A chart bound", optional=True)
    if not isinstance(report["pins"], dict) or any(not isinstance(key, str) for key in report["pins"]):
        raise ValueError("Report pins are a JSON object.")
    if not isinstance(report["limitations"], list) or len(report["limitations"]) > 64:
        raise ValueError("Report limitations are a list of at most 64 sentences.")
    for line in report["limitations"]:
        _text(line, 600, "A limitation")
    return report
