"""Fine-tune Physical Intelligence's JAX π0.5 model on a local LIBERO-format dataset."""
import json
import os
from tempfile import TemporaryDirectory
from pathlib import Path
import sys


def validate(ctx):
    p = ctx.settings
    if ctx.stage != "finetune":
        raise ValueError("The published π0.5 recipe supports fine-tuning.")
    required = {"tuning", "steps", "batch_size", "save_interval", "seed"}
    if not required <= set(p) or set(p) - (required | {"memory_fraction"}):
        raise ValueError("Provide tuning, steps, batch_size, save_interval and seed for π0.5.")
    fraction = p.get("memory_fraction", 0.95)
    if type(fraction) not in (float, int) or not 0 < fraction < 1:
        raise ValueError("Choose a JAX GPU memory fraction between 0 and 1, exclusive.")
    if p["tuning"] not in ("lora", "full"):
        raise ValueError("Select lora or full for the π0.5 fine-tune.")
    for name in ("steps", "batch_size", "save_interval"):
        if type(p[name]) is not int or p[name] < 1:
            raise ValueError(f"π0.5 {name} must be a positive integer.")
    if type(p["seed"]) is not int or not 0 <= p["seed"] < 2**32:
        raise ValueError("Choose a 32-bit unsigned seed for π0.5.")
    if p["batch_size"] % ctx.gpus:
        raise ValueError("Global batch size must be divisible by the selected GPU count.")
    info = ctx.dataset / "meta/info.json"
    if not info.is_file() or not (ctx.dataset / "data").is_dir():
        raise ValueError("Expected a local LeRobot v2 LIBERO-format dataset with meta/info.json and data/.")
    meta = json.loads(info.read_bytes())
    if not isinstance(meta, dict) or meta.get("codebase_version") not in {"v2.0", "v2.1"}:
        raise ValueError("The pinned openpi reader requires a LeRobot v2 dataset.")
    stats = "meta/stats.json" if meta["codebase_version"] == "v2.0" else "meta/episodes_stats.jsonl"
    for relative in ("meta/episodes.jsonl", "meta/tasks.jsonl", stats):
        if not (ctx.dataset / relative).is_file():
            raise ValueError(f"The LeRobot dataset is missing {relative}.")
    if next((ctx.dataset / "data").rglob("*.parquet"), None) is None:
        raise ValueError("The LeRobot dataset is missing its episode parquet files.")
    features = meta.get("features")
    if not isinstance(features, dict):
        raise ValueError("The dataset must declare its features in meta/info.json.")
    for name, dims in (("actions", [7]), ("state", [8])):
        spec = features.get(name, {})
        if not isinstance(spec, dict) or spec.get("shape") != dims or spec.get("dtype") != "float32":
            raise ValueError(f"Expected float32 {name} with shape {dims} per sample.")
    for name in ("image", "wrist_image"):
        spec = features.get(name)
        if not isinstance(spec, dict) or spec.get("dtype") not in ("image", "video"):
            raise ValueError(f"π0.5 LIBERO needs a camera feature named {name}.")
    frames = meta.get("total_frames")
    if type(frames) is not int or frames < max(2, p["batch_size"]):
        raise ValueError("The training split needs at least two frames and one complete global batch.")


def prepare(ctx):
    validate(ctx)
    # The pinned native loader joins HF_LEROBOT_HOME and repo_id. Keep this mapping job-local.
    payload = json.dumps(dict(weights=str(ctx.weights), dataset=str(ctx.dataset), output=str(ctx.output),
                              gpus=ctx.gpus, **ctx.settings))
    return ([str(ctx.python), str(Path(__file__).resolve()), payload],
            {"HF_HUB_OFFLINE": "1", "HF_DATASETS_OFFLINE": "1", "JAX_PLATFORMS": "cuda",
             "WANDB_MODE": "disabled", "PYTHONDONTWRITEBYTECODE": "1",
             "XLA_PYTHON_CLIENT_MEM_FRACTION": str(ctx.settings.get("memory_fraction", 0.95))},
            ctx.source)


def _train(p, scratch):
    """Reuse the official train step and LIBERO transforms; only bind local input/output paths."""
    os.environ["HF_LEROBOT_HOME"] = str(scratch / "datasets")
    os.environ["OPENPI_DATA_HOME"] = str(scratch / "openpi-cache")
    from dataclasses import replace
    import runpy
    import shutil
    import numpy as np
    from openpi.shared import normalize
    from openpi.training import config, weight_loaders

    output, weights, dataset = map(Path, (p["output"], p["weights"], p["dataset"]))
    link = scratch / "datasets/dozo/local"
    link.parent.mkdir(parents=True, exist_ok=True)
    link.symlink_to(dataset, target_is_directory=True)
    # PaligemmaTokenizer uses this upstream GCS cache key. Materialize the verified
    # tokenizer under the job's private cache so an offline worker reads the exact bytes.
    local_tokenizer = scratch / "openpi-cache/big_vision/paligemma_tokenizer.model"
    local_tokenizer.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(weights / "tokenizer/paligemma_tokenizer.model", local_tokenizer)
    cfg = config.get_config("pi05_libero")
    cfg = replace(cfg, data=replace(cfg.data, repo_id="dozo/local"), exp_name="run",
                  assets_base_dir=str(scratch / "assets"), checkpoint_base_dir=str(output / "checkpoints"),
                  weight_loader=weight_loaders.CheckpointWeightLoader(str(weights / "params")),
                  batch_size=p["batch_size"], num_train_steps=p["steps"], save_interval=p["save_interval"],
                  seed=p["seed"], fsdp_devices=p["gpus"], num_workers=0, wandb_enabled=False,
                  log_interval=min(cfg.log_interval, max(1, p["steps"] // 10)))
    if p["tuning"] == "lora":
        # Keep pi05=True, its action horizon and LIBERO's delta convention. The low-memory
        # π0 recipe supplies the two supported LoRA variants and their matching freeze filter.
        model = replace(cfg.model, paligemma_variant="gemma_2b_lora", action_expert_variant="gemma_300m_lora")
        cfg = replace(cfg, model=model, freeze_filter=model.get_freeze_filter(), ema_decay=None)
    # Compute normalization only from the bound training split. Disk observations have
    # RGB uint8[H,W,3], state float32[8] and each delta action float32[7]. The native
    # reader constructs [B,10,7] action windows and the model pads the last axis to 32.
    norm = runpy.run_path("scripts/compute_norm_stats.py")
    data_cfg = cfg.data.create(cfg.assets_dirs, cfg.model)
    batches, count = norm["create_torch_dataloader"](data_cfg, cfg.model.action_horizon,
                                                     cfg.batch_size, cfg.model, cfg.num_workers)
    if count < 1:
        raise ValueError("No complete batch is available for π0.5 normalization.")
    stats = {k: normalize.RunningStats() for k in ("state", "actions")}
    for i, batch in enumerate(batches):
        for key, accum in stats.items():
            accum.update(np.asarray(batch[key]))
        if i + 1 == count:
            break
    normalize.save(cfg.assets_dirs / "dozo/local", {k: v.get_statistics() for k, v in stats.items()})
    trainer = runpy.run_path("scripts/train.py")
    main = trainer["main"]
    # The publisher reduces scalars across the JAX mesh before wandb.log. Intercept
    # that call inside this worker only. Images and disabled W&B initialization
    # still go through the original module. This retains the actual unrounded values.
    wandb = main.__globals__["wandb"]
    class MetricsBridge:
        def __getattr__(self, name):
            return getattr(wandb, name)

        def log(self, payload, *, step):
            result = wandb.log(payload, step=step)
            if "loss" in payload:
                from native_metrics import record
                # Native zero-indexed loop index 0 identifies the first completed update.
                record(step + 1, train_loss=payload["loss"], grad_norm=payload.get("grad_norm"),
                       param_norm=payload.get("param_norm"))
            return result
    main.__globals__["wandb"] = MetricsBridge()
    main(cfg)


if __name__ == "__main__":
    parameters = json.loads(sys.argv[1])
    with TemporaryDirectory(prefix=".openpi-", dir=Path(parameters["output"]).parent) as work:
        _train(parameters, Path(work))
