"""A single-task baseline that fits seven action components using mean camera color and a bias."""
import json
from pathlib import Path

import numpy as np


def rgb_features(image):
    """Map one upright uint8 RGB exposure [H,W,3] to four dimensionless features."""
    return np.append(np.asarray(image, dtype=np.float64).mean(axis=(0, 1)) / 255.0, 1.0)


class RGBLinearPolicy:
    @staticmethod
    def finetune(config, run):
        import torch
        from dozo.core.records import write_json
        from dozo.robot_learning.datasets.scene_demonstrations import SceneDemonstrations
        from dozo.scenes.action_schema import ACTION_SCHEMA

        if not torch.cuda.is_available():
            raise RuntimeError("The RGB linear trainer requires a CUDA allocation")
        samples = SceneDemonstrations(config, run / "inputs")
        pairs = [samples.read(key) for key in samples.samples("train")]
        instructions = {instruction for _, _, instruction in pairs}
        if len(instructions) != 1 or config["base_revision"] != "neutral-open-v1":
            raise ValueError("This single-task baseline requires the neutral-open-v1 initialization")
        x = torch.tensor(np.stack([rgb_features(image) for image, _, _ in pairs]), device="cuda")
        y = torch.tensor(np.stack([action for _, action, _ in pairs]), device="cuda")
        # W[4,7] starts with zero motion and an open jaw. Each update alters this same prior.
        w = torch.zeros((4, 7), dtype=x.dtype, device=x.device)
        w[-1, -1] = -1
        w.requires_grad_()
        if type(config["steps"]) is not int or config["steps"] < 1 or not 0 < config["learning_rate"] <= 1:
            raise ValueError("Expected positive steps and a learning rate in (0,1]")
        optimizer = torch.optim.SGD([w], lr=config["learning_rate"])
        with (run / "metrics.jsonl").open("x") as log:
            for step in range(1, config["steps"] + 1):
                optimizer.zero_grad()
                loss = (x @ w - y).square().mean()
                loss.backward()
                optimizer.step()
                log.write(json.dumps({"step": step, "train_loss": loss.item()}, allow_nan=False) + "\n")
                log.flush()
        samples.verify_sources()
        checkpoint = run / "checkpoint"
        checkpoint.mkdir()
        write_json(checkpoint / "rgb_linear.json", {"instruction": instructions.pop(), "weights": w.detach().cpu().tolist()})
        write_json(checkpoint / "normalization.json", {"action_schema": ACTION_SCHEMA})
        write_json(run / "report.json", {"steps": config["steps"], "training_samples": len(pairs),
                                          "device": torch.cuda.get_device_name(), "dataset_sha256": config["scene_input"]["manifest_sha256"],
                                          "metrics": {"last_training_loss": loss.item()}})

    @staticmethod
    def load_policy(run):
        record = json.loads((Path(run) / "checkpoint/rgb_linear.json").read_bytes())
        weights = np.asarray(record["weights"], dtype=float)
        if weights.shape != (4, 7) or not np.isfinite(weights).all():
            raise ValueError("Expected finite RGB policy weights [4,7]")

        def decide(image, instruction):
            if instruction != record["instruction"]:
                raise ValueError("The instruction differs from the demonstrated task")
            action = rgb_features(image) @ weights
            action[-1] = -1.0 if action[-1] < 0 else 1.0
            return {"action": action.tolist()}

        return decide
