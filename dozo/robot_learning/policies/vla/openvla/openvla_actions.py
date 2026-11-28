"""Decode the action vocabulary of the original OpenVLA-7B HF checkpoint."""

import numpy as np


def decode_openvla_action(ids, vocab_size, n_action_bins, stats):
    """Decode D integer token IDs to two float64[D] action vectors.

    The first vector contains normalized bin centers. The second expresses the
    model proposal in the training dataset's axis order and units. Executing
    that proposal or measuring the resulting motion belongs to the environment.

    vocab_size is the unpadded vocabulary size used by OpenVLA.predict_action.
    q01/q99 and optional mask come from checkpoint.norm_stats[key]["action"].
    """
    ids = np.asarray(ids)
    low, high = (np.asarray(stats[key], dtype=np.float64) for key in ("q01", "q99"))
    mask = np.asarray(stats.get("mask", np.ones(low.shape, dtype=bool)))
    if (
        ids.ndim != 1
        or not ids.size
        or ids.dtype.kind not in "iu"
        or low.shape != ids.shape
        or high.shape != ids.shape
        or mask.shape != ids.shape
        or mask.dtype.kind != "b"
    ):
        raise ValueError(
            "Expected integer token IDs and one q01, q99 and mask bit per axis"
        )
    if not (np.isfinite(low).all() and np.isfinite(high).all() and (high >= low).all()):
        raise ValueError("Invalid action quantiles")
    if not (2 <= n_action_bins <= vocab_size):
        raise ValueError("Invalid action vocabulary")
    # OpenVLA allocates IDs in reverse order at the vocabulary tail. Ordinary
    # language/EOS tokens cannot stand in for missing action coordinates.
    ids = ids.astype(np.int64)
    if np.any((ids < vocab_size - n_action_bins) | (ids >= vocab_size)):
        raise ValueError("Generated sequence contains a non-action token")
    edges = np.linspace(-1, 1, n_action_bins)
    centers = (edges[1:] + edges[:-1]) / 2
    # 256 EDGES yield 255 CENTERS. Two extreme IDs can map to the same
    # last interval, as in the pinned action tokenizer and model decoder.
    normalized = centers[np.minimum(vocab_size - 1 - ids, len(centers) - 1)]
    # Example: normalized 0 maps to the midpoint of that axis's q01 and q99.
    # Unmasked axes (often a gripper channel) keep their normalized convention.
    action = np.where(mask, low + (normalized + 1) * (high - low) / 2, normalized)
    return normalized, action
