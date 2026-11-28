"""A fixed-camera visual trajectory policy trained from native expert demonstrations.

The learner predicts absolute RoArm joint targets for the whole approach from one
pre-contact RGB image and the initial base joint. It makes no cube-pose, IK, camera
extrinsics or simulator-state queries at inference. A native joint drive closes the
motor loop. Moving targets after world_learning_observation require a different policy.
"""
from pathlib import Path

import numpy as np
from scipy.ndimage import label


def world_learning_observation(rgb, initial_joints, mask):
    """RGB [H,W,3] and proprioception [6] -> image centroid and base angle [3]."""
    if rgb.ndim != 3 or rgb.shape[-1] != 3 or rgb.dtype != np.uint8:
        raise ValueError("Expected an RGB uint8 observation [height,width,3].")
    red, green, blue = rgb.astype(np.float32).transpose(2, 0, 1)
    components, count = label((red > mask["min_red"]) & (green > mask["min_green"]) &
                              (blue < mask["max_blue_green_ratio"] * green) &
                              (green > mask["min_green_red_ratio"] * red))
    if not count:
        raise ValueError("The configured target color is absent from the observation.")
    counts = np.bincount(components.ravel())[1:]
    ys, xs = np.where(components == int(np.argmax(counts)) + 1)
    if not mask["area_px"][0] <= len(xs) <= mask["area_px"][1]:
        raise ValueError("The target component has an unexpected visible area.")
    return np.array([(xs.mean() + 0.5) / rgb.shape[1], (ys.mean() + 0.5) / rgb.shape[0],
                     initial_joints[0]], dtype=np.float64)


def predict_world_learning_trajectory(artifact, feature):
    """[3] -> [control frames, six joint targets] from demonstration-trained weights."""
    x = (np.asarray(feature) - artifact["mean"]) / artifact["scale"]
    weights = artifact["weights"]
    return np.einsum("i,ijk->jk", np.r_[1.0, x], weights)


def train_world_learning_policy(examples, model_path, regularization):
    """GPU ridge regression [N,4] × [N,T*6] -> [4,T,6], with an unpenalized bias."""
    import torch
    from dozo.robot_learning.algorithms.ridge import fit_ridge

    if not torch.cuda.is_available():
        raise RuntimeError("Training requires the configured CUDA device.")
    with np.load(examples, allow_pickle=False) as samples:
        features = torch.tensor(samples["features"], device="cuda", dtype=torch.float64)
        actions = torch.tensor(samples["actions"], device="cuda", dtype=torch.float64)
    if actions.ndim != 3 or actions.shape[2] != 6 or features.shape != (len(actions), 3):
        raise ValueError("Expected N camera observations and N measured demonstration sequences.")
    mean = features.mean(dim=0)
    scale = features.std(dim=0, unbiased=False).clamp(min=1e-5)
    x = torch.cat([torch.ones_like(features[:, :1]), (features - mean) / scale], dim=1)
    weights = fit_ridge(x, actions.flatten(1), regularization)
    with Path(model_path).open("xb") as stream:
        np.savez(stream, mean=mean.cpu().numpy(), scale=scale.cpu().numpy(),
                 weights=weights.reshape(4, *actions.shape[1:]).cpu().numpy(),
                 schema="dozo.visual-joint-trajectory.v1", device=torch.cuda.get_device_name(0))



if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("dataset")
    parser.add_argument("checkpoint")
    parser.add_argument("ridge", type=float)
    a = parser.parse_args()
    train_world_learning_policy(a.dataset, a.checkpoint, a.ridge)
