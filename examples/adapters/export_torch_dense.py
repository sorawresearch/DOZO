"""Export the weights of an in-memory float32 PyTorch MLP to a DOZO vector manifest.

Call export_dense from the training environment. Only JSON leaves that environment.
"""

import copy
import json

import torch
from torch import nn

from dozo.integrations import adapters


def export_dense(model, contract):
    """Preserve [output,input] weight order, bias and single post-affine activations."""
    if type(model) not in (nn.Linear, nn.Sequential):
        raise ValueError("Export a plain Linear layer or a flat Sequential model.")
    modules = list(model) if type(model) is nn.Sequential else [model]
    # A hook or overridden forward can change even an otherwise standard Linear transformation.
    if any(m._forward_hooks or m._forward_pre_hooks or "forward" in vars(m) for m in [model, *modules]):
        raise ValueError("Remove forward hooks and custom forward methods before export.")
    limits, _ = adapters.profile()
    layers = []
    count = 0
    for mod in modules:
        if type(mod) in (nn.ReLU, nn.Tanh):
            if not layers or layers[-1]["activation"] != "identity":
                raise ValueError("Place at most one ReLU or Tanh after each Linear layer.")
            layers[-1]["activation"] = "relu" if type(mod) is nn.ReLU else "tanh"
            continue
        if type(mod) is not nn.Linear:
            raise ValueError(f"Unsupported layer {type(mod).__name__}.")
        if mod.weight.dtype != torch.float32 or (mod.bias is not None and mod.bias.dtype != torch.float32):
            raise ValueError("Export a float32 model.")
        # Check budgets before copying tensors from a compute device to a large Python list.
        count += mod.out_features * (mod.in_features + 1)
        if (
            count > limits["max_dense_parameters"]
            or len(layers) >= limits["max_dense_layers"]
            or max(mod.in_features, mod.out_features) > limits["max_vector_width"]
        ):
            raise ValueError("Model exceeds the installed dense runtime limits.")
        layers.append(
            {
                "weights": mod.weight.detach().cpu().tolist(),
                "bias": [0.0] * mod.out_features if mod.bias is None else mod.bias.detach().cpu().tolist(),
                "activation": "identity",
            }
        )
    result = {
        **copy.deepcopy(contract),
        "kind": "model",
        "adapter": "dense_numpy_v1",
        "parameters": {"layers": layers},
    }
    adapters.validated(result)
    if (
        len(json.dumps(result, sort_keys=True, separators=(",", ":"), allow_nan=False).encode())
        > limits["max_manifest_bytes"]
    ):
        raise ValueError("The exported manifest exceeds the request size limit.")
    return result
