"""Validated, immutable snapshots of the research settings shared by HTTP, workers and readers."""

from dataclasses import asdict, dataclass, fields
from functools import lru_cache
from hashlib import sha256
import fcntl
import json
import math
import os
import re
from tempfile import NamedTemporaryFile
from pathlib import Path


from dozo.core.paths import CONFIG_DIR

CONFIG_PATH = CONFIG_DIR / "research/workbench.json"


class ConfigError(RuntimeError):
    """The installed configuration is missing or invalid."""


class ArchivedConfigError(ConfigError):
    """An immutable settings snapshot is missing or corrupt."""


class ConfigChanged(RuntimeError):
    """A write was prepared against a superseded settings revision."""


@dataclass(frozen=True)
class DatasetSettings:
    max_sources: int
    max_name_length: int
    preview_page_size: int
    max_preview_page_size: int
    capture_threads: int
    validation_fraction: float


@dataclass(frozen=True)
class TrainingSettings:
    default_recipe: str
    default_epochs: int
    max_epochs: int
    default_learning_rate: float
    finetune_learning_rate: float
    max_learning_rate: float
    workers: int
    heartbeat_seconds: float
    lease_seconds: float
    idle_seconds: float
    shutdown_grace_seconds: float
    jobs_per_page: int
    max_jobs_per_page: int


@dataclass(frozen=True)
class LoaderSettings:
    batch_size: int
    max_batch_size: int
    workers: int
    max_workers: int
    prefetch: int
    max_prefetch: int
    pin_memory: bool


@dataclass(frozen=True)
class ApiSettings:
    max_body_bytes: int
    spool_memory_bytes: int
    stream_chunk_bytes: int
    sqlite_timeout_seconds: float


@dataclass(frozen=True)
class UiSettings:
    versions_poll_ms: int
    sources_poll_ms: int
    jobs_poll_ms: int
    detail_poll_ms: int


@dataclass(frozen=True)
class ResearchConfig:
    schema_version: int
    dataset: DatasetSettings
    training: TrainingSettings
    loader: LoaderSettings
    api: ApiSettings
    ui: UiSettings
    revision: str

    def public(self):
        return asdict(self)

    def require_current(self):
        if self.revision != research_config().revision:
            raise ConfigChanged("Research settings changed. Refresh and review your configuration.")

    def pin(self, root):
        """Publish exact settings before an immutable record can refer to their revision."""
        self.require_current()
        data = self.public()
        del data["revision"]
        content = _canonical(data)
        directory = Path(root) / "var/dozo/config/research"
        directory.mkdir(parents=True, exist_ok=True)
        target = directory / (self.revision + ".json")
        if target.exists():
            archived_config(root, self.revision)
            return
        with NamedTemporaryFile(dir=directory) as staging:
            staging.write(content)
            staging.flush()
            os.fchmod(staging.fileno(), 0o444)
            os.fsync(staging.fileno())
            try:
                os.link(staging.name, target)
            except FileExistsError:
                archived_config(root, self.revision)
        fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


def _canonical(data):
    return json.dumps(data, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()


def archived_config(root, revision):
    """Read the originally published bytes; a removed recipe still has a readable history."""
    if not isinstance(revision, str) or not re.fullmatch(r"[0-9a-f]{64}", revision):
        raise KeyError(revision)
    path = Path(root) / "var/dozo/config/research" / (revision + ".json")
    try:
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
            data = stream.read()
    except FileNotFoundError:
        raise KeyError(revision) from None
    if sha256(data).hexdigest() != revision:
        raise ArchivedConfigError("Archived research settings failed SHA-256 verification.")
    return {**json.loads(data), "revision": revision}


def recorded_settings(root, revision):
    """An existing record with a revision must have its original, verified snapshot."""
    try:
        return archived_config(root, revision)
    except (KeyError, OSError) as exc:
        raise ArchivedConfigError("The recorded research settings are missing or unreadable. Restore the verified snapshot.") from exc


def _object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"duplicate key {key}")
        result[key] = value
    return result


def _section(name, cls, value):
    section = cls(**value)  # Reject missing and unknown fields before deriving defaults.
    for field in fields(cls):
        v = getattr(section, field.name)
        if field.type is float:
            valid = type(v) in (float, int) and math.isfinite(v) and v > 0
        elif field.type is int:
            minimum = 0 if name == "loader" and field.name in ("workers", "max_workers") else 1
            valid = type(v) is int and minimum <= v <= 2**31 - 1
        else:
            valid = type(v) is field.type and (field.type is not str or bool(v.strip()))
        if not valid:
            raise ValueError(f"invalid {name}.{field.name}")
    return section


@lru_cache(maxsize=4)
def _decode(raw):
    # The cache key is the actual file bytes. An atomic replacement is observed on
    # the next read, including replacements preserving size and modification time.
    data = json.loads(raw, object_pairs_hook=_object)
    if not isinstance(data, dict) or type(data.get("schema_version")) is not int or data["schema_version"] != 1:
        raise ValueError("unsupported research settings schema_version")
    sections = {"dataset": DatasetSettings, "training": TrainingSettings, "loader": LoaderSettings,
                "api": ApiSettings, "ui": UiSettings}
    if set(data) != {"schema_version", *sections}:
        raise ValueError("unknown or missing research settings section")
    parsed = {name: _section(name, cls, data[name]) for name, cls in sections.items()}
    canonical = _canonical(data)
    result = ResearchConfig(1, **parsed, revision=sha256(canonical).hexdigest())
    ds, train, loader = result.dataset, result.training, result.loader
    if not ds.validation_fraction < 1 or ds.preview_page_size > ds.max_preview_page_size:
        raise ValueError("invalid dataset split fraction or preview page bounds")
    # Numerical channel schemas and checkpoint feature order are versioned in code.
    from dozo.training.recipes import REGISTERED
    if train.default_recipe not in REGISTERED:
        raise ValueError("unregistered training.default_recipe")
    if (train.default_epochs > train.max_epochs or train.jobs_per_page > train.max_jobs_per_page
            or max(train.default_learning_rate, train.finetune_learning_rate) > train.max_learning_rate
            or train.heartbeat_seconds >= train.lease_seconds or train.idle_seconds >= train.lease_seconds):
        raise ValueError("inconsistent training defaults, bounds or worker timing")
    if loader.batch_size > loader.max_batch_size or loader.prefetch > loader.max_prefetch or loader.workers > loader.max_workers:
        raise ValueError("loader defaults exceed configured limits")
    return result


# These defaults take effect on new datasets, jobs, readers and page loads.
# Capacity ceilings, worker leases and site listeners remain deployment settings.
EDITABLE_DEFAULTS = {
    "dataset": {"validation_fraction", "preview_page_size"},
    "training": {"default_recipe", "default_epochs", "default_learning_rate", "finetune_learning_rate", "jobs_per_page"},
    "loader": {"batch_size", "workers", "prefetch", "pin_memory"},
    "ui": {"versions_poll_ms", "sources_poll_ms", "jobs_poll_ms", "detail_poll_ms"},
}


def _merge_defaults(base, changes):
    if not isinstance(changes, dict) or changes.keys() - EDITABLE_DEFAULTS.keys():
        raise ValueError("Unknown settings section")
    updated = dict(base)
    for group, values in changes.items():
        if not isinstance(values, dict) or values.keys() - EDITABLE_DEFAULTS[group]:
            raise ValueError(f"Unknown or non-editable {group} setting")
        updated[group] = {**base[group], **values}
    for name, value in changes.get("ui", {}).items():
        if type(value) is not int or not 100 <= value <= 3600000:
            raise ValueError(f"{name} must be between 100 and 3600000 milliseconds")
    return updated


@lru_cache(maxsize=4)
def _effective(base_bytes, overlay_bytes):
    base = json.loads(base_bytes, object_pairs_hook=_object)
    if overlay_bytes is None:
        return base, _decode(base_bytes)
    changes = json.loads(overlay_bytes, object_pairs_hook=_object)
    return base, _decode(_canonical(_merge_defaults(base, changes)))


def _active_defaults():
    overlay = CONFIG_PATH.with_name("workbench.overrides.json")
    try:
        overrides = overlay.read_bytes()
    except FileNotFoundError:
        overrides = None
    base, current = _effective(CONFIG_PATH.read_bytes(), overrides)
    return base, current, overlay


def research_config():
    """Load the deployed profile and durable operator overrides into one validated revision."""
    try:
        return _active_defaults()[1]
    except (OSError, KeyError, ValueError, TypeError, OverflowError) as exc:
        raise ConfigError(f"Cannot load {CONFIG_PATH}: {exc}") from exc


def save_research_defaults(expected, changes):
    """Compare and replace under one lock shared by all HTTP processes on the research host."""
    guard = CONFIG_PATH.with_name(".workbench.settings.lock")
    with guard.open("a") as lock:
        fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
        base, current, overlay = _active_defaults()
        if current.revision != expected:
            raise ConfigChanged("Another operator changed these settings. Reload the current values before saving.")
        original = current.public()
        del original["revision"]
        candidate = _merge_defaults(original, changes)
        _decode(_canonical(candidate))
        if candidate == original:
            return current
        overrides = {}
        for group, keys in EDITABLE_DEFAULTS.items():
            diff = {key: candidate[group][key] for key in keys if candidate[group][key] != base[group][key]}
            if diff:
                overrides[group] = diff
        with NamedTemporaryFile(dir=overlay.parent, delete=False) as stream:
            temp = Path(stream.name)
        try:
            with temp.open("wb") as stream:
                stream.write(json.dumps(overrides, sort_keys=True, indent=2).encode() + b"\n")
                stream.flush()
                os.fchmod(stream.fileno(), 0o644)
                os.fsync(stream.fileno())
            os.replace(temp, overlay)
            fd = os.open(overlay.parent, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
        finally:
            temp.unlink(missing_ok=True)
        # Freeze the revision from the exact representation that readers will load
        # (e.g. a restored integer-valued default originally written as 1.0).
        return _decode(_canonical(_merge_defaults(base, overrides)))


WORKSPACE_TRAINING = ("default_recipe", "default_epochs", "default_learning_rate", "finetune_learning_rate")


def workspace_training(config, overrides):
    if not isinstance(overrides, dict) or overrides.keys() - set(WORKSPACE_TRAINING):
        raise ValueError("Unknown workspace training default.")
    if not overrides:
        return config.training
    base = config.public()
    del base["revision"]
    return _decode(_canonical(_merge_defaults(base, {"training": overrides}))).training
