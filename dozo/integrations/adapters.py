"""Validate scientific vector contracts and dispatch one offline sample to a reviewed runtime.

An adapter manifest (schema version 1) names one runtime, one input vector and one output
vector. Each vector is float32 with a fixed width and declares a feature name and a unit per
component plus a reference frame. Runtimes are the built-in ``dense_numpy_v1`` model and the
plugins pinned in ``configs/project/adapter-registry.json``: Python distributions installed on
the Simulation Computer that expose an entry point of that ID in the ``dozo.inference.v1``
group. Uploaded wheel sets run in ``dozo.integrations.wheel_worker`` instead; it reuses the
manifest checks here.

Callers: ``web/adapter_api.py`` (``/api/integrations/adapters``: runtime list, registration and
offline prediction), ``web/wheel_api.py``, ``dozo.integrations.wheel_worker`` and
``dozo.scenes.adapter_binding`` for scene execution. This module does no workspace scoping;
``dozo.integrations.catalog`` stores manifests per workspace.
"""

from dataclasses import dataclass
from functools import lru_cache
from importlib import metadata
import json
import logging
import re

import numpy as np

from dozo.core.paths import CONFIG_DIR


# Adapter, runtime and tensor names: lowercase, starting with a letter, at most 48 characters.
ID = r"[a-z][a-z0-9_-]{0,47}"
# A numeric major.minor.patch version without leading zeros.
VERSION = r"(?:0|[1-9][0-9]{0,5})\.(?:0|[1-9][0-9]{0,5})\.(?:0|[1-9][0-9]{0,5})"
ENTRY_GROUP = "dozo.inference.v1"
# Largest finite float32. Inputs beyond it would become infinite after conversion.
FLOAT_MAX = float(np.finfo(np.float32).max)


class RuntimeUnavailable(Exception):
    """An installed plugin has changed or its declared interface is unavailable.

    Raised when a runtime's plugin is not loaded, or a registered manifest's runtime is disabled
    or at another release, as opposed to ``ValueError`` for an invalid manifest or sample.
    """


def text(value, maximum=96):
    """Whether ``value`` is a printable, non-blank string of at most ``maximum`` characters."""
    return (
        isinstance(value, str) and 0 < len(value) <= maximum and value.isprintable() and bool(value.strip())
    )


def keys(value, required, label):
    """Require ``value`` to be a dict with exactly the ``required`` keys.

    Raises:
        ValueError: Keys are missing or extra, or ``value`` is not a dict. ``label`` names the
            object in the operator-facing message.
    """
    if not isinstance(value, dict) or set(value) != set(required):
        if not required:
            raise ValueError(f"{label} requires an empty JSON object.")
        raise ValueError(f"{label} must contain exactly {', '.join(required)}.")


def identifier(value):
    """Whether ``value`` is a string matching ``ID``."""
    return isinstance(value, str) and re.fullmatch(ID, value) is not None


def vector(values, size, label):
    """Validate original JSON values before NumPy could coerce booleans or numeric strings.

    Args:
        values: A JSON list.
        size: The required length.
        label: Names the vector in error messages.

    Returns:
        numpy.ndarray: float32 array of shape ``[size]``.

    Raises:
        ValueError: Wrong length, a non-number (booleans included), NaN, an infinity or a value
            outside the float32 range.
    """
    if not isinstance(values, list) or len(values) != size:
        raise ValueError(f"{label} requires shape [{size}].")
    for n in values:
        if type(n) not in (int, float) or not -FLOAT_MAX <= n <= FLOAT_MAX:
            raise ValueError(f"{label} requires finite float32 numbers.")
    return np.asarray(values, dtype=np.float32)


def tensor_spec(group, limits, label):
    """Validate the ``inputs`` or ``outputs`` declaration of a manifest.

    Args:
        group: ``{name: {"dtype": "float32", "shape": [N], "features": [...], "units": [...],
            "frame": str}}`` with exactly one entry. ``features`` and ``units`` hold one label of
            at most 48 characters per component; feature names are distinct.
        limits: The registry profile; ``max_vector_width`` bounds ``N``.
        label: ``Input`` or ``Output``, used in error messages.

    Returns:
        tuple: ``(name, N)``.

    Raises:
        ValueError: The declaration breaks any of these rules.
    """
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
    """The built-in ``dense_numpy_v1`` runtime: a stack of affine layers in NumPy.

    Parameters are ``{"layers": [{"weights", "bias", "activation"}, ...]}`` where ``weights``
    has shape ``[output_width, input_width]``, ``bias`` has shape ``[output_width]`` and
    ``activation`` is ``identity``, ``relu`` or ``tanh``.
    """

    label = "Dense vector model (NumPy)"

    @staticmethod
    def validate(parameters, input_width, output_width, limits):
        """Check layer shapes, values and activations against the declared vector widths.

        The parameter budget ``max_dense_parameters`` counts weights and biases of all layers;
        ``max_dense_layers`` bounds the depth.

        Raises:
            ValueError: A shape, value, activation or limit is violated.
        """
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
        """Apply every layer to a float32 vector and return the float32 result.

        Raises:
            ValueError: A layer produced NaN or an infinity.
        """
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
    """One enabled runtime.

    ``release`` is the pin recorded with each registered manifest: ``distribution==version``
    for a plugin or ``dozo-dense-v1`` for the built-in model. ``implementation`` is None when
    the plugin is not installed at that version, fails to load, or does not provide
    ``validate``, ``predict`` and ``label``.
    """

    id: str
    release: str
    implementation: object


def load_runtimes(plugins):
    """Load the built-in runtime and each pinned plugin.

    Args:
        plugins: The ``enabled_plugins`` list, each ``{"id", "distribution", "version"}``.

    Returns:
        dict: Runtime ID to ``Runtime``. A plugin that is missing, at another version, has no
        single matching entry point or fails to import is kept with no implementation, so its
        manifests stay readable.

    Raises:
        ValueError: A pin is malformed or reuses an ID.
    """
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
    """Read the registry profile and load its runtimes once per process.

    Changing the profile or installing a plugin takes effect in a new process, such as after a
    gateway restart.

    Returns:
        tuple: ``(cfg, runtimes)``: the profile dict and the result of ``load_runtimes``.

    Raises:
        ValueError: A limit is missing or not a positive int, or ``enabled_plugins`` is invalid.
    """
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
    """Every enabled runtime as ``id``, ``release``, ``label`` and ``available``.

    ``label`` falls back to the ID when the implementation is missing.
    """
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
    """Check the structure of a manifest without consulting its runtime.

    Returns:
        tuple: ``(input_width, output_width)``.

    Raises:
        ValueError: A field is missing, extra or invalid, or ``parameters`` holds a non-finite
            number.
    """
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
    """Check a manifest against its runtime and the runtime's own parameter validation.

    Args:
        manifest: The manifest dict.
        expected_release: The release recorded at registration, or None when registering.

    Returns:
        Runtime: The runtime that will execute the manifest.

    Raises:
        ValueError: The manifest is invalid, names an unknown runtime at registration, or the
            runtime rejects its parameters.
        RuntimeUnavailable: The runtime's plugin is not loaded, or a registered manifest's
            runtime is disabled or installed at another release.
    """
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
        raise RuntimeUnavailable("Install the pinned, reviewed inference plugin on the Simulation Computer.")
    validate_io = getattr(runtime.implementation, "validate_io", None)
    if callable(validate_io):
        validate_io(manifest["inputs"], manifest["outputs"])
    runtime.implementation.validate(manifest["parameters"], inputs, outputs, cfg)
    return runtime


def prepare(manifest, release):
    """Check the manifest once. Each call still validates the sample and the plugin output.

    Args:
        manifest: A registered manifest.
        release: Its recorded ``runtime_release``.

    Returns:
        callable: ``sample(inputs)`` taking ``{input_name: [float, ...]}`` and returning
        ``{output_name: [float, ...]}``. It raises ``ValueError`` for a malformed sample, a
        NumPy overflow, division by zero or invalid operation inside the runtime, or an output
        that is not a finite float32 array of the declared shape.

    Raises:
        ValueError, RuntimeUnavailable: See ``validated``.
    """
    runtime = validated(manifest, expected_release=release)
    name, spec = next(iter(manifest["inputs"].items()))
    output, expected = next(iter(manifest["outputs"].items()))

    def sample(inputs):
        keys(inputs, (name,), "Inference inputs")
        state = vector(inputs[name], spec["shape"][0], name)
        # Turn NumPy floating-point warnings inside the runtime into errors for this call.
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
    """Validate a registered manifest and run one sample; see ``prepare``."""
    return prepare(manifest, release)(inputs)
