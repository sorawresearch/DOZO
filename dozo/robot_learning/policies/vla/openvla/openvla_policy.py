"""Bind OpenVLA to the managed RGB action policy interface."""

from .openvla_finetune import OpenVLARunner, finetune_openvla, load_openvla_checkpoint


finetune = finetune_openvla


def load_policy(run):
    """Load a verified adapter once and reuse its processor and weights across camera frames."""
    config, checkpoint = load_openvla_checkpoint(run)
    runner = OpenVLARunner(config, checkpoint)

    def decide(image, instruction):
        tokens = runner.tokens(image, instruction)
        normalized, action = runner.decode(tokens)
        return {"action": action.tolist(), "token_ids": list(map(int, tokens)), "normalized": normalized.tolist()}

    return decide
