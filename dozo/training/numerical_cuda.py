"""Run one numerical checkpoint fine-tune on the reserved CUDA device."""
import json
import os
import subprocess

from dozo.core.paths import CONFIG_DIR


def runtime():
    """Numerical and OpenVLA jobs use the same project interpreter and device."""
    python = json.loads((CONFIG_DIR / "research/vla-monitor.json").read_bytes())["python"]
    index = json.loads((CONFIG_DIR / "simulation/workbench.json").read_bytes())["execution"]["gpu_index"]
    return python, index


def device_status(index):
    try:
        command = ["nvidia-smi", "-i", str(index), "--query-compute-apps=pid", "--format=csv,noheader,nounits"]
        probe = subprocess.run(command, check=True, timeout=3, capture_output=True, text=True)
    except (OSError, subprocess.SubprocessError):
        return {"ready": False, "message": "CUDA GPU unavailable"}
    count = len(probe.stdout.split())
    activity = "active process" if count == 1 else "active processes"
    return {"ready": not count, "message": f"GPU busy · {count} {activity}" if count else "GPU ready"}


def readiness(gpu_probe=None):
    python, index = runtime()
    if not os.access(python, os.X_OK):
        return {"ready": False, "message": "CUDA training environment unavailable"}
    return gpu_probe() if gpu_probe else device_status(index)


def prepare(spec, samples, checkpoint, heartbeat):
    """Optimize the registered linear model using CUDA float64 matrix operations.

    Input statistics X'X [F,F] and Y'X [D,F] are streamed once from verified
    samples. Both the optimizer and train/validation scores run on CUDA. Only
    scalar metrics and the published [D,F] weights return to the host.
    """
    import torch
    from dozo.robot_learning.world_models.residual_linear.residual_linear_dynamics import collect_moments
    if not torch.cuda.is_available():
        raise RuntimeError("Fine-tuning requires an available CUDA device")
    saved_weights = spec.checkpoint_weights(checkpoint)
    splits = collect_moments(spec, samples)
    def tensor(value):
        return torch.tensor(value, dtype=torch.float64, device="cuda")
    stats = {key: (tensor(m.xx), tensor(m.yx), tensor(m.yy), m.count) for key, m in splits.items()}
    weights = tensor(saved_weights)
    xx, yx, _, count = stats["train"]
    scale = torch.trace(xx).clamp_min(count)

    def score(w, data):
        covariance, cross, squared_targets, count = data
        if not count:
            return None
        residual = squared_targets + (w * (w @ covariance - 2 * cross)).sum()
        value = (residual.clamp_min(0) / (w.shape[0] * count)).item()
        return value

    baseline = torch.zeros_like(weights)
    persistence = {key + "_persistence_loss": score(baseline, data) for key, data in stats.items()}
    def step(epoch, learning_rate):
        nonlocal weights
        weights = weights - learning_rate / scale * (weights @ xx - yx)
        scores = {key + "_loss": score(weights, data) for key, data in stats.items()}
        return {**persistence, **scores, "cuda_peak_allocated_bytes": torch.cuda.max_memory_allocated()}, weights.tolist()
    return step
