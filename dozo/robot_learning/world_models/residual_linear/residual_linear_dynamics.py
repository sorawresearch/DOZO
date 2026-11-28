"""CPU residual-linear models for two native, versioned DOZO data channels."""
from __future__ import annotations

from dataclasses import dataclass
import math


@dataclass(frozen=True)
class ResidualLinearRecipe:
    """Define ordered features and native-unit scales shared by fitting and inference.

    A row starts with a bias and the scaled current state, optionally adds the
    applied target, and ends with the measured sample interval in seconds
    divided by dt_scale_s. For the RESIDUAL_LINEAR_GRASP recipe the state has three components
    (lift in mm, pad count and table contact). For RESIDUAL_LINEAR_JOINT it has fourteen
    (six radians and one gripper fraction for each arm); the target has the
    same axis order. Features and fitted deltas use Python floats.
    """
    name: str
    channel: str
    schema: str
    components: tuple[str, ...]
    scales: tuple[float, ...]
    dt_scale_s: float
    use_control: bool

    @property
    def inputs(self):
        keys = ["bias", *("state." + k for k in self.components)]
        if self.use_control:
            keys.extend("command." + k for k in self.components)
        return [*keys, "frame_interval"]

    def weights(self):
        # Zero learned deltas predict that the next measured state is unchanged.
        return [[0.0] * len(self.inputs) for _ in self.components]

    def checkpoint_weights(self, checkpoint):
        """Read a finite matrix with one row per predicted state and one column per feature."""
        rows = checkpoint["weights"]
        feature_count = len(self.inputs)
        try:
            if len(rows) != len(self.components):
                raise ValueError(f"Expected {len(self.components)} weight rows for {self.name}")
            for row in rows:
                if len(row) != feature_count:
                    raise ValueError(f"Expected {feature_count} weights per row for {self.name}")
                if not all(map(math.isfinite, row)):
                    raise ValueError(f"Expected finite weights for {self.name}")
        except (TypeError, OverflowError) as exc:
            raise ValueError(f"Expected a finite numeric weight matrix for {self.name}") from exc
        return rows

    def vector(self, values):
        if values is None or len(values) != len(self.scales):
            raise ValueError(f"Expected {len(self.scales)} components for {self.channel}")
        v = [float(value) / scale for value, scale in zip(values, self.scales)]
        if not all(map(math.isfinite, v)):
            raise ValueError("Nonfinite state or control component")
        return v

    def input(self, state, dt_s, action=None):
        if not math.isfinite(dt_s) or dt_s <= 0:
            raise ValueError("Expected a positive, finite inter-frame interval")
        x = [1.0, *self.vector(state)]
        if self.use_control:
            x.extend(self.vector(action))
        elif action is not None:
            raise ValueError("This state-only channel has no executed command")
        return [*x, dt_s/self.dt_scale_s]


RESIDUAL_LINEAR_GRASP = ResidualLinearRecipe("state-transition-linear", "grasp-telemetry-v1", "dozo.grasp-state-linear.v1",
                     ("lift_mm", "pad_count", "table_contact"), (100.0, 2.0, 1.0), 0.1, False)
JOINTS = tuple(f"{arm}_{part}" for arm in ("left", "right")
               for part in ("j1_rad","j2_rad","j3_rad","j4_rad","j5_rad","j6_rad","gripper_fraction"))
RESIDUAL_LINEAR_JOINT = ResidualLinearRecipe("joint-control-linear", "robodojo-joint-control-v1", "dozo.joint-control-linear.v1",
                     JOINTS, (1.0,)*14, 0.04, True)
RESIDUAL_LINEAR_RECIPES = {model.name: model for model in (RESIDUAL_LINEAR_GRASP, RESIDUAL_LINEAR_JOINT)}


def predict_residual_linear(checkpoint, state, dt_s, action=None):
    """Return D continuous next-state estimates in the original telemetry units.

    weights[D,F] maps normalized features x[F] to predicted state deltas.
    Convert those deltas back to each channel's units before adding the
    measured current state; prediction does not execute a control.
    """
    spec = RESIDUAL_LINEAR_RECIPES[checkpoint["recipe"]]
    if checkpoint["schema"] != spec.schema:
        raise ValueError("Incompatible dynamics checkpoint")
    x = spec.input(state, dt_s, action)
    return [value + scale * sum(w * a for w, a in zip(row, x))
            for value, scale, row in zip(state, spec.scales, spec.checkpoint_weights(checkpoint))]


class ResidualLinearMoments:
    """Stream input X[N,F] and target Y[N,D]: accumulate X'X[F,F], Y'X[D,F], sum(Y²).

    F=5 and D=3 for the two grasp simulators. F=30 and D=14 for the native
    RoboDojo joint-command model. Y is the normalized *change* in measured
    state. These fixed-size statistics give the exact gradients and losses
    for a full batch at every epoch. The held-out split has its own moments.
    """

    def __init__(self, spec):
        # Import NumPy on the fitting path; recipe discovery and single-state prediction
        # also run in lightweight processes that never fit a model.
        import numpy as np
        f, d = len(spec.inputs), len(spec.components)
        self.count = 0
        self.xx = np.zeros((f, f), dtype=np.float64)
        self.yx = np.zeros((d, f), dtype=np.float64)
        self.yy = 0.0

    def accumulate(self, rows):
        """Reduce one nonempty block of validated (features, next_state) pairs from one split."""
        import numpy as np
        features, next_states = zip(*rows)
        x = np.asarray(features, dtype=np.float64)
        y = np.asarray(next_states, dtype=np.float64)
        # Row layout is [bias, current state, optional command, dt]. The residual
        # subtracts only the D state columns, even when commands also have width D.
        y -= x[:, 1:1 + y.shape[1]]
        self.xx += x.T @ x
        self.yx += y.T @ x
        self.yy += float(np.sum(y * y))
        self.count += len(rows)

    def gradient_step(self, weights, rate):
        import numpy as np
        # A trace bound on feature covariance scales the step across sampling intervals.
        w = np.asarray(weights, dtype=np.float64)
        step = rate / max(self.count, float(self.xx.trace()))
        return (w - step * (w @ self.xx - self.yx)).tolist()

    def loss(self, weights):
        import numpy as np
        if not self.count:
            return None
        w = np.asarray(weights, dtype=np.float64)
        total = self.yy + float(np.sum(w * (w @ self.xx - 2 * self.yx)))
        if not math.isfinite(total):
            raise ValueError("Numeric overflow in measured-state model")
        # Floating-point cancellation can produce tiny negative residuals for a perfect fit.
        return max(0.0, total) / (w.shape[0] * self.count)


def collect_moments(spec, samples):
    """Consume the reader once. Keep at most 256 prepared rows per split, independent of dataset size.

    For a grasp observation [20 mm, 2 pads, 1 contact] with dt=0.05 s, X's row
    is [1, 0.2, 1, 1, 0.5]. A next state of [25 mm, 2, 1] gives Y=[0.05, 0, 0].
    A joint block instead has X[B,30] and Y[B,14] in left-then-right arm order.
    """
    data = {split: ResidualLinearMoments(spec) for split in ("train", "validation")}
    blocks = {split: [] for split in data}
    for sample in samples():
        split = sample["split"]
        block = blocks[split]
        # Validate and copy now: a streaming reader may reuse its input buffers for the next row.
        x = spec.input(sample["state"], sample["dt_s"], sample.get("action"))
        block.append((x, spec.vector(sample["next_state"])))
        if len(block) == 256:
            data[split].accumulate(block)
            block.clear()
    for split, block in blocks.items():
        if block:
            data[split].accumulate(block)
    return data


def prepare_linear(spec, samples, checkpoint, heartbeat):
    """Fit fixed-size moments in one pass and return an exact full-batch epoch update.

    The sample reader renews the job lease during I/O. All calculations after
    preparation use small fixed matrices (at most 30x30 for the native recipes).
    """
    weights = spec.checkpoint_weights(checkpoint) if checkpoint else spec.weights()
    data = collect_moments(spec, samples)
    train, validation = data["train"], data["validation"]
    baseline = spec.weights()
    persistence = {"train_persistence_loss": train.loss(baseline),
                   "validation_persistence_loss": validation.loss(baseline)}

    def step(epoch, learning_rate):
        nonlocal weights
        weights = train.gradient_step(weights, learning_rate)
        return {**persistence, "train_loss": train.loss(weights),
                "validation_loss": validation.loss(weights)}, weights

    return step


def linear_checkpoint_fields(spec, weights):
    """Describe the exact matrix axes and physical scaling needed by predict_residual_linear()."""
    return {"inputs": spec.inputs, "targets": ["delta." + k for k in spec.components],
            "state_scales": spec.scales, "dt_scale_s": spec.dt_scale_s, "weights": weights,
            "loss_definition": "Mean squared error over normalized next-state components"}
