"""Evaluate a sealed native π0.5 checkpoint on a disjoint, immutable LIBERO demonstration."""
import argparse
from dataclasses import replace
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
from tempfile import NamedTemporaryFile, TemporaryDirectory
import time
import urllib.request

from dozo.data.integrity import digest_json


def checked(path, expected):
    if path.is_symlink() or not path.is_file():
        raise ValueError(f"Missing benchmark input {path.name}. Prepare the pinned held-out episode.")
    with path.open("rb") as stream:
        actual = hashlib.file_digest(stream, "sha256").hexdigest()
    if actual != expected:
        raise ValueError(f"Benchmark input {path.name} failed its SHA-256 check.")
    return path


def inputs(cfg, home, *, prepare=False):
    directory = home / cfg["directory"]
    if prepare:
        directory.mkdir(parents=True, exist_ok=True)
    files = {}
    for key in ("episode", "instructions"):
        spec = cfg[key]
        path = directory / Path(spec["path"]).name
        if prepare and not path.exists():
            url = "https://huggingface.co/datasets/{}/resolve/{}/{}".format(cfg["dataset_repo"], cfg["dataset_revision"], spec["path"])
            with NamedTemporaryFile(dir=directory) as tmp:
                with urllib.request.urlopen(url, timeout=60) as response:
                    shutil.copyfileobj(response, tmp)
                tmp.flush()
                checked(Path(tmp.name), spec["sha256"])
                try:
                    os.link(tmp.name, path)
                except FileExistsError:
                    pass
        files[key] = checked(path, spec["sha256"])
    return files


def worker_context(protocol, parent_protocol, folder):
    from dozo.robot_learning.training.publisher.assets import check_source
    from dozo.robot_learning.training.publisher.registry import context
    model = parent_protocol["model"]
    binding = parent_protocol["binding"]
    if (model["id"] != protocol["foundation_model"] or parent_protocol["stage"] != "finetune"
            or binding["digest"] != protocol["eligible_training_dataset_sha256"]):
        raise ValueError("Select a π0.5 checkpoint trained on the verified, disjoint LIBERO episode-0 dataset.")
    home = Path(parent_protocol["home"])
    ctx = context(home, model, "finetune", binding, folder, 1)
    check_source(ctx.source, model["source"]["revision"])
    if not os.access(ctx.python, os.X_OK):
        raise ValueError("The pinned π0.5 runtime is missing.")
    files = inputs(protocol, home)
    tokenizer = checked(ctx.weights / "tokenizer/paligemma_tokenizer.model", protocol["tokenizer_sha256"])
    return ctx, files, tokenizer


def metrics(predictions, targets, timings):
    import numpy as np
    predictions, targets = (np.asarray(x, dtype=np.float64) for x in (predictions, targets))
    if (predictions.ndim != 2 or predictions.shape[1:] != (7,) or predictions.shape != targets.shape
            or not predictions.size or not np.isfinite(predictions).all() or not np.isfinite(targets).all()
            or len(timings) != len(predictions) or not np.isfinite(timings).all() or min(timings) < 0):
        raise ValueError("Expected finite native LIBERO action pairs with shape [frames, 7].")
    error = predictions - targets
    return dict(translation_rmse=float(np.sqrt(np.mean(error[:, :3] ** 2))),
                rotation_rmse=float(np.sqrt(np.mean(error[:, 3:6] ** 2))),
                gripper_accuracy=float(np.mean(np.sign(predictions[:, 6]) == np.sign(targets[:, 6]))),
                mean_inference_ms=float(np.mean(timings)))


def checkpoint_step(parent):
    # Select from the sealed file inventory. Empty or partially copied step folders are not trained weights.
    files = json.loads((parent / "artifacts.json").read_bytes())
    run = Path("checkpoint/checkpoints/pi05_libero/run")
    steps = []
    for name in files:
        path = Path(name)
        if path.is_relative_to(run):
            parts = path.relative_to(run).parts
            if len(parts) >= 3 and parts[0].isdecimal() and parts[1] == "params":
                steps.append(parts[0])
    if not steps:
        raise ValueError("Missing sealed native π0.5 model parameters.")
    return parent / run / max(steps, key=int)


def evaluate(cfg, parent, output, cache):
    import numpy as np
    import pyarrow.parquet as pq
    from PIL import Image
    from dozo.robot_learning.evaluation.robot_benchmark import publish
    parent_protocol = json.loads((parent / "config.json").read_bytes())
    _, files, tokenizer = worker_context(cfg, parent_protocol, output)
    parent_report = json.loads((parent / "report.json").read_bytes())
    source = {"repo": cfg["dataset_repo"], "revision": cfg["dataset_revision"], "episode": cfg["episode"]["id"],
              "sha256": cfg["episode"]["sha256"], "frames": cfg["frames"]}
    header = dict(suite=cfg["suite"], kind="offline", label=cfg["label"], description=cfg["description"],
                  config_revision=digest_json(cfg), headline_metric=cfg["headline_metric"], data_source=source,
                  source_revision=parent_protocol["model"]["source"]["revision"],
                  training_dataset_sha256=parent_protocol["binding"]["digest"], noise_seed=cfg["noise_seed"],
                  inference_steps=cfg["denoising_steps"],
                  checkpoint={"run_id": parent.name, "report_sha256": hashlib.sha256((parent / "report.json").read_bytes()).hexdigest()})
    publish(output / "benchmark.json", dict(**header, status="running", tasks=[]))
    os.environ["OPENPI_DATA_HOME"] = str(cache)
    local = cache / "big_vision/paligemma_tokenizer.model"
    local.parent.mkdir()
    shutil.copyfile(tokenizer, local)
    from openpi.training import config
    from openpi.policies import policy_config
    # Each numeric step directory contains a complete native Orbax package and the training normalization.
    step = checkpoint_step(parent)
    tuning = parent_report["settings"]["tuning"]
    train = config.get_config("pi05_libero")
    if tuning == "lora":
        train = replace(train, model=replace(train.model, paligemma_variant="gemma_2b_lora", action_expert_variant="gemma_300m_lora"))
    elif tuning != "full":
        raise ValueError("Unknown π0.5 training method.")
    train = replace(train, data=replace(train.data, repo_id="dozo/local"))
    policy = policy_config.create_trained_policy(train, step, sample_kwargs={"num_steps": cfg["denoising_steps"]})
    tasks = {row["task_index"]: row["task"] for row in map(json.loads, files["instructions"].read_text().splitlines())}
    table = pq.read_table(files["episode"])
    predictions, targets, timings = [], [], []
    with (output / "actions.jsonl").open("x") as stream:
        for frame in cfg["frames"]:
            row = table.slice(frame, 1).to_pylist()[0]
            if row["episode_index"] != cfg["episode"]["id"] or row["frame_index"] != frame:
                raise ValueError("Observation does not match its registered episode and frame.")
            def rgb(key):
                with Image.open(io.BytesIO(row[key]["bytes"])) as im:
                    return np.asarray(im.convert("RGB"))
            obs = {"observation/image": rgb("image"), "observation/wrist_image": rgb("wrist_image"),
                   "observation/state": np.asarray(row["state"], dtype=np.float32), "prompt": tasks[row["task_index"]]}
            # Hold the flow noise fixed for each frame across checkpoints. Only the next native command is scored.
            noise = np.random.default_rng(np.random.SeedSequence([cfg["noise_seed"], frame])).standard_normal(
                (train.model.action_horizon, train.model.action_dim), dtype=np.float32)
            start = time.monotonic()
            actions = np.asarray(policy.infer(obs, noise=noise)["actions"])
            ms = (time.monotonic() - start) * 1000
            if actions.shape != (train.model.action_horizon, 7) or not np.isfinite(actions).all():
                raise ValueError("Invalid π0.5 continuous-action chunk.")
            predictions.append(actions[0].tolist())
            targets.append(row["actions"])
            timings.append(ms)
            stream.write(json.dumps({"frame": frame, "episode": row["episode_index"], "instruction": obs["prompt"],
                                     "prediction": predictions[-1], "target": targets[-1], "inference_ms": ms}, allow_nan=False) + "\n")
            stream.flush()
    summary = dict(planned_episodes=1, episodes=1, samples=len(predictions), errors=0, metrics=metrics(predictions, targets, timings))
    publish(output / "benchmark.json", dict(**header, **summary, status="completed", tasks=[dict(**cfg["tasks"][0], **summary)]))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True, type=Path)
    parser.add_argument("--prepare", action="store_true", help="Download and verify the official held-out episode and instructions.")
    parser.add_argument("--checkpoint", type=Path)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    protocol = json.loads(args.config.read_bytes())
    if args.prepare:
        from dozo.robot_learning.training.publisher.registry import options
        print(inputs(protocol, Path(options()["home"]), prepare=True))
    elif args.checkpoint and args.output:
        with TemporaryDirectory(dir=args.output.parent, prefix=".pi05-eval-") as tmp:
            evaluate(protocol, args.checkpoint, args.output, Path(tmp))
    else:
        parser.error("Provide a checkpoint and output directory or select --prepare.")
