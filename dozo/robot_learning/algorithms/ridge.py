"""Ridge regression for tensor features with an unpenalized leading intercept."""


def fit_ridge(features, targets, regularization):
    """Return weights [F,D] for features [N,F] and targets [N,D] on their current device."""
    import torch

    if features.ndim != 2 or targets.ndim != 2 or features.shape[0] != targets.shape[0]:
        raise ValueError("Expected features and targets with a shared sample axis")
    penalty = torch.eye(features.shape[1], device=features.device, dtype=features.dtype) * regularization
    penalty[0, 0] = 0
    return torch.linalg.solve(features.T @ features + penalty, features.T @ targets)
