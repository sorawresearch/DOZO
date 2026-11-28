"""Register CPU training recipes here. The workbench and worker use this same registry.

A recipe may stream one or more passes over a pinned version. Its step returns a
metrics dict and model state. Only its checkpoint_fields function needs to know
how to represent that model state as JSON. The queue adds identity and lineage.
"""
from __future__ import annotations

from dataclasses import dataclass
from functools import partial
from typing import Any, Callable, Iterator, Protocol

from . import numerical_cuda
from dozo.robot_learning.world_models.residual_linear.residual_linear_dynamics import RESIDUAL_LINEAR_GRASP, RESIDUAL_LINEAR_JOINT, linear_checkpoint_fields, predict_residual_linear, prepare_linear


class SampleStream(Protocol):
    def __call__(self, split: str | None = None) -> Iterator[dict]:
        """Start an independent pass over all examples, or one named split."""


EpochStep = Callable[[int, float], tuple[dict, Any]]


@dataclass(frozen=True)
class TrainingRecipe:
    id: str
    label: str
    description: str
    channel: str
    schema: str
    # Called once per claim/reclaim. checkpoint is {} or the complete saved
    # payload for this job's previous epoch or its completed parent.
    prepare: Callable[[SampleStream, dict, Callable[[], None]], EpochStep]
    checkpoint_fields: Callable[[Any], dict]
    loss_label: str = "Training and validation loss per epoch."
    prepare_cuda: Callable[[SampleStream, dict, Callable[[], None]], EpochStep] | None = None
    predict: Callable[[dict, list, float, list | None], list] | None = None


def _linear(spec, label, description):
    return TrainingRecipe(spec.name, label, description, spec.channel, spec.schema,
                          partial(prepare_linear, spec), partial(linear_checkpoint_fields, spec),
                          "Normalized mean squared error per epoch.", partial(numerical_cuda.prepare, spec), predict_residual_linear)


# Include any new numerical CPU recipe in this tuple on both the API host and
# worker. Its compatible dataset channel must also be registered by the data store.
REGISTERED = {r.id: r for r in (
    _linear(RESIDUAL_LINEAR_GRASP, "Measured-state dynamics",
            "Fit next-step lift, pad contact count and table contact from current measurements and frame interval."),
    _linear(RESIDUAL_LINEAR_JOINT, "Action-conditioned joint dynamics",
            "Use measured joint states and recorded dual-arm commands to predict the next 14D joint state."),
)}


def recipe_catalog():
    available = [{"id": r.id, "label": r.label, "description": r.description, "channel": r.channel,
                  "available": True, "inference_available": r.predict is not None, "device": "CPU", "finetune_device": "CUDA" if r.prepare_cuda else None, "loss_label": r.loss_label} for r in REGISTERED.values()]
    return available
