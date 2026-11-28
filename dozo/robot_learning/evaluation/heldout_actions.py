"""Paired offline evaluation on a training run's verified held-out demonstrations."""
import json
import math

from dozo.data.integrity import digest_json


def frame_metrics(rows):
    """Translation and rotation errors use the coordinate units of the checkpoint dataset."""
    valid = [r for r in rows if r["prediction"] is not None]
    n = len(rows)
    hits = sum(sum(a == b for a, b in zip(r["target_tokens"], r["predicted_tokens"])) for r in rows)
    def rms(first):
        squared = sum((r["prediction"][i] - r["target"][i])**2 for i in range(first, first+3) for r in valid)
        return math.sqrt(squared / (3 * len(valid))) if valid else None
    return dict(token_accuracy=hits / (7*n) if n else None,
                valid_action_fraction=len(valid) / n if n else None,
                translation_rmse=rms(0), rotation_rmse=rms(3),
                gripper_accuracy=sum(r["prediction"][-1] == r["target"][-1] for r in valid) / len(valid) if valid else None,
                mean_inference_ms=sum(r["inference_ms"] for r in rows) / n if n else None)


def paired_summary(cfg, samples, checkpoint):
    def measure(rows):
        base, tuned = ([r for r in rows if r["stage"] == stage] for stage in ("base", "adapted"))
        identity = lambda r: (r["task"], r["episode"], r["frame"])
        if (not base or [identity(r) for r in base] != [identity(r) for r in tuned] or
                len(set(map(identity, base))) != len(base) or
                any(b["target"] != t["target"] for b,t in zip(base, tuned))):
            raise ValueError("Paired inference must cover identical unique held-out frames and targets")
        n_episodes = len({(r["task"],r["episode"]) for r in tuned})
        return dict(planned_episodes=n_episodes, episodes=n_episodes, samples=len(tuned),
                    errors=sum(r["prediction"] is None for r in tuned),
                    metrics=frame_metrics(tuned), base_metrics=frame_metrics(base))
    tasks = [dict(id=t["id"], label=t["label"], description=t["id"].replace("_", " "),
                  **measure([r for r in samples if r["task"] == t["id"]])) for t in cfg["tasks"]]
    return dict(suite=cfg["suite"], label=cfg["label"], description=cfg["description"], kind="offline",
                status="completed", tasks=tasks, checkpoint=checkpoint, config_revision=digest_json(cfg), **measure(samples))


def run_heldout(cfg, config, parent, adapter, out, checkpoint):
    from peft import PeftModel
    from dozo.robot_learning.policies.vla.openvla.openvla_finetune import OpenVLARunner, evaluate_openvla, openvla_dataset
    from dozo.data.integrity import file_hash
    from .robot_benchmark import publish

    names = [t["id"] for t in cfg["tasks"]]
    if cfg["split"] != "validation" or names != config["tasks"]:
        raise ValueError("The offline suite does not match this checkpoint's evaluation tasks and split.")
    data = openvla_dataset(config, parent)
    recorded = json.loads((parent / "report.json").read_text())
    if (file_hash(parent / "dataset.json") != recorded["dataset_sha256"] or
            data.manifest != json.loads((parent / "dataset.json").read_text()) or
            data.stats != json.loads((adapter / "normalization.json").read_text())):
        raise ValueError("Held-out files, frame selection, or action normalization changed after training.")
    publish(out / "benchmark-protocol.json", cfg)
    publish(out / "benchmark.json", dict(suite=cfg["suite"], label=cfg["label"], kind="offline",
                                         status="running", tasks=[], checkpoint=checkpoint))
    predictions = out / "predictions.jsonl"
    with predictions.open("x"):
        pass
    # Same 7B base and normalization. Reload the actual saved LoRA parameters
    # before making fresh predictions on exactly the same frame IDs.
    runner = OpenVLARunner(config, stats=data.stats)
    evaluate_openvla(runner, data, "base", out)
    runner.model = PeftModel.from_pretrained(runner.model, adapter).eval()
    evaluate_openvla(runner, data, "adapted", out)
    data.verify_sources()
    actions = out / "actions.jsonl"
    predictions.rename(actions)
    rows = [json.loads(line) for line in actions.read_text().splitlines()]
    publish(out / "benchmark.json", paired_summary(cfg, rows, checkpoint))
    return True
