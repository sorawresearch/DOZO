"""Validate scientific vector contracts and dispatch one offline sample to a reviewed runtime."""

from dataclasses import dataclass
from functools import lru_cache
from importlib import metadata
import json
import logging
import re

import numpy as np

from dozo.core.paths import CONFIG_DIR


ID = r"[a-z][a-z0-9_-]{0,47}"
VERSION = r"(?:0|[1-9][0-9]{0,5})\.(?:0|[1-9][0-9]{0,5})\.(?:0|[1-9][0-9]{0,5})"
ENTRY_GROUP = "dozo.inference.v1"
FLOAT_MAX = float(np.finfo(np.float32).max)


class RuntimeUnavailable(Exception):
    """An installed plugin has changed or its declared interface is unavailable."""


def text(value, maximum=96):
    return (
        isinstance(value, str) and 0 < len(value) <= maximum and value.isprintable() and bool(value.strip())
    )


def keys(value, required, label):
    if not isinstance(value, dict) or set(value) != set(required):
        if not required:
            raise ValueError(f"{label} requires an empty JSON object.")
        raise ValueError(f"{label} must contain exactly {', '.join(required)}.")


def identifier(value):
    return isinstance(value, str) and re.fullmatch(ID, value) is not None


def vector(values, size, label):
    """Validate original JSON values before NumPy could coerce booleans or numeric strings."""
    if not isinstance(values, list) or len(values) != size:
        raise ValueError(f"{label} requires shape [{size}].")
    for n in values:
        if type(n) not in (int, float) or not -FLOAT_MAX <= n <= FLOAT_MAX:
            raise ValueError(f"{label} requires finite float32 numbers.")
    return np.asarray(values, dtype=np.float32)


def tensor_spec(group, limits, label):
    if not isinstance(group, dict) or len(group) != 1:
        raise ValueError(f"{label} requires exactly one named vector.")
    name, spec = next(iter(group.items()))
    if not identifier(name):
        raise ValueError(f"Invalid {label} tensor name.")
    keys(spec, ("dtype", "shape", "features", "units", "frame"), label)
    shape = spec["shape"]
    if (
        spec["dtype"] != "float32"
        or not isinstance(shape, list)
        or len(shape) != 1
        or type(shape[0]) is not int
        or not 1 <= shape[0] <= limits["max_vector_width"]
    ):
        raise ValueError(f"{label} requires one fixed-width float32 vector.")
    for field in ("features", "units"):
        values = spec[field]
        if not isinstance(values, list) or len(values) != shape[0] or not all(text(v, 48) for v in values):
            raise ValueError(f"Declare one {field} label per component of {label}.")
    if len(set(spec["features"])) != shape[0] or not text(spec["frame"], 64):
        raise ValueError(f"{label} needs distinct feature names and a frame.")
    return name, shape[0]


class Dense:
    label = "Dense vector model (NumPy)"

    @staticmethod
    def validate(parameters, input_width, output_width, limits):
        keys(parameters, ("layers",), "Dense parameters")
        layers = parameters["layers"]
        if not isinstance(layers, list) or not 1 <= len(layers) <= limits["max_dense_layers"]:
            raise ValueError("The number of dense layers is outside the configured limit.")
        width = input_width
        count = 0
        for layer in layers:
            keys(layer, ("weights", "bias", "activation"), "Layer")
            weights, bias = layer["weights"], layer["bias"]
            if not isinstance(bias, list) or not 1 <= len(bias) <= limits["max_vector_width"]:
                raise ValueError("Dense bias requires one value per output unit.")
            count += (width + 1) * len(bias)
            if count > limits["max_dense_parameters"]:
                raise ValueError("Dense model exceeds the configured parameter budget.")
            if not isinstance(weights, list) or len(weights) != len(bias):
                raise ValueError("Dense weights must have shape [output_width, input_width].")
            for row in weights:
                vector(row, width, "Weight row")
            vector(bias, len(bias), "Bias")
            if layer["activation"] not in ("identity", "relu", "tanh"):
                raise ValueError("Choose identity, relu or tanh.")
            width = len(bias)
        if width != output_width:
            raise ValueError("Final layer width disagrees with the declared output.")

    @staticmethod
    def predict(parameters, state):
        # Input state [I]; each affine map uses W[O, I] and b[O].
        for layer in parameters["layers"]:
            state = np.asarray(layer["weights"], np.float32) @ state + np.asarray(layer["bias"], np.float32)
            if not np.isfinite(state).all():
                raise ValueError("A dense layer produced non-finite values.")
            if layer["activation"] == "relu":
                state = np.maximum(state, 0)
            elif layer["activation"] == "tanh":
                state = np.tanh(state)
        return state


@dataclass(frozen=True)
class Runtime:
    id: str
    release: str
    implementation: object


def load_runtimes(plugins):
    runtimes = {"dense_numpy_v1": Runtime("dense_numpy_v1", "dozo-dense-v1", Dense)}
    for record in plugins:
        keys(record, ("id", "distribution", "version"), "Plugin profile")
        key, name, version = record["id"], record["distribution"], record["version"]
        if not identifier(key) or key in runtimes or not text(name) or not text(version):
            raise ValueError("Invalid plugin pin in adapter-registry.json.")
        release = f"{name}=={version}"
        try:
            dist = metadata.distribution(name)
            entries = [e for e in dist.entry_points if e.group == ENTRY_GROUP and e.name == key]
            impl = entries[0].load() if dist.version == version and len(entries) == 1 else None
        except Exception:
            # A broken reviewed plugin must not disable inference through unrelated runtimes.
            logging.exception("Could not load the pinned adapter %s", release)
            impl = None
        # Removing a plugin leaves archived manifests readable and other runtimes usable.
        if impl and not (
            callable(getattr(impl, "validate", None))
            and callable(getattr(impl, "predict", None))
            and text(getattr(impl, "label", None))
        ):
            impl = None
        runtimes[key] = Runtime(key, release, impl)
    return runtimes


@lru_cache(maxsize=1)
def profile():
    cfg = json.loads((CONFIG_DIR / "project/adapter-registry.json").read_bytes())
    positive = (
        "max_manifest_bytes",
        "max_workspace_bytes",
        "max_versions_per_workspace",
        "max_vector_width",
        "max_dense_layers",
        "max_dense_parameters",
    )
    keys(cfg, (*positive, "enabled_plugins"), "Adapter registry profile")
    if any(type(cfg[k]) is not int or cfg[k] <= 0 for k in positive) or not isinstance(
        cfg["enabled_plugins"], list
    ):
        raise ValueError("Check adapter registry limits and enabled_plugins in the site profile.")
    return cfg, load_runtimes(cfg["enabled_plugins"])


def runtime_catalog():
    _, runtimes = profile()
    return [
        {
            "id": r.id,
            "release": r.release,
            "label": getattr(r.implementation, "label", r.id),
            "available": r.implementation is not None,
        }
        for r in runtimes.values()
    ]


def manifest_contract(manifest):
    cfg, _ = profile()
    keys(
        manifest,
        ("schema_version", "id", "version", "name", "kind", "adapter", "inputs", "outputs", "parameters"),
        "Adapter manifest",
    )
    if type(manifest["schema_version"]) is not int or manifest["schema_version"] != 1:
        raise ValueError("Select adapter manifest schema_version 1.")
    if (
        not identifier(manifest["id"])
        or not isinstance(manifest["version"], str)
        or not re.fullmatch(VERSION, manifest["version"])
    ):
        raise ValueError("Use a lowercase adapter ID and a numeric major.minor.patch version.")
    if not text(manifest["name"]) or manifest["kind"] not in ("algorithm", "model"):
        raise ValueError("Enter a name and choose algorithm or model.")
    if not identifier(manifest["adapter"]) or not isinstance(manifest["parameters"], dict):
        raise ValueError("Select a registered runtime and supply a parameters object.")
    # Check all custom parameter values, including floats parsed from an exponent such as 1e999.
    json.dumps(manifest["parameters"], allow_nan=False)
    _, inputs = tensor_spec(manifest["inputs"], cfg, "Input")
    _, outputs = tensor_spec(manifest["outputs"], cfg, "Output")
    return inputs, outputs


def validated(manifest, expected_release=None):
    inputs, outputs = manifest_contract(manifest)
    cfg, runtimes = profile()
    runtime = runtimes.get(manifest["adapter"])
    if not runtime:
        if expected_release is not None:
            raise RuntimeUnavailable("The registered runtime is no longer enabled.")
        raise ValueError("The specified inference runtime is not registered.")
    if expected_release is not None and runtime.release != expected_release:
        raise RuntimeUnavailable("The installed runtime version differs from the registered version.")
    if runtime.implementation is None:
        raise RuntimeUnavailable("Install the pinned, reviewed inference plugin on the research host.")
    validate_io = getattr(runtime.implementation, "validate_io", None)
    if callable(validate_io):
        validate_io(manifest["inputs"], manifest["outputs"])
    runtime.implementation.validate(manifest["parameters"], inputs, outputs, cfg)
    return runtime


def prepare(manifest, release):
    """Check the manifest once. Each call still validates the sample and the plugin output."""
    runtime = validated(manifest, expected_release=release)
    name, spec = next(iter(manifest["inputs"].items()))
    output, expected = next(iter(manifest["outputs"].items()))

    def sample(inputs):
        keys(inputs, (name,), "Inference inputs")
        state = vector(inputs[name], spec["shape"][0], name)
        with np.errstate(over="raise", invalid="raise", divide="raise"):
            try:
                result = runtime.implementation.predict(manifest["parameters"], state)
            except FloatingPointError as error:
                raise ValueError("Inference overflowed or produced an undefined value.") from error
        if (not isinstance(result, np.ndarray) or result.dtype != np.float32
                or list(result.shape) != expected["shape"] or not np.isfinite(result).all()):
            raise ValueError("Runtime output violates its finite float32 tensor contract.")
        return {output: result.tolist()}

    return sample


def predict(manifest, release, inputs):
    return prepare(manifest, release)(inputs)
