"""Dispatch a managed GPU job to its pinned robot policy under the queue's GPU lease."""

import argparse
import json
from pathlib import Path

from dozo.robot_learning.registry import implementation, policy_spec


def finetune(config, run):
    spec = policy_spec(config, "finetune")
    trainer = implementation(spec).finetune
    return trainer(config, Path(run))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    finetune(json.loads(args.config.read_bytes()), args.output)
