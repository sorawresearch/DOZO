"""Compare all valid local action bins to the pinned OpenVLA tokenizer, without weights."""

import importlib.util
from pathlib import Path
from types import SimpleNamespace
import numpy as np
from dozo.robot_learning.policies.vla.openvla.openvla_actions import decode_openvla_action

source = (
    Path(__file__).resolve().parents[1]
    / "third_party/openvla/prismatic/vla/action_tokenizer.py"
)
spec = importlib.util.spec_from_file_location("reference_tokenizer", source)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
vocab = 32000
tokenizer = module.ActionTokenizer(SimpleNamespace(vocab_size=vocab))
ids = np.arange(vocab - 256, vocab)
expected = tokenizer.decode_token_ids_to_actions(ids)
normalized, action = decode_openvla_action(
    ids, vocab, 256, {"q01": [-1] * 256, "q99": [1] * 256}
)
np.testing.assert_allclose(normalized, expected, atol=1.0e-14, rtol=0)
np.testing.assert_allclose(action, expected, atol=1.0e-14, rtol=0)
print("All 256 valid action IDs matched the pinned OpenVLA tokenizer.")
