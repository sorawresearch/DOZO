"""Bind Ai2's original MolmoAct2 trainer to local checkpoints and robot datasets."""
import json
import math
from pathlib import Path
import os
import re
import sys


def _check_robot_data(data, repo_id, state, action, cameras=()):
    info = data / "meta/info.json"
    if not info.is_file():
        raise ValueError(f"Missing LeRobot v3 metadata for {repo_id}.")
    meta = json.loads(info.read_bytes())
    if not isinstance(meta, dict) or not str(meta.get("codebase_version", "")).lstrip("v").startswith("3."):
        raise ValueError(f"MolmoAct2's bundled LeRobot reader expects a v3 dataset at {repo_id}.")
    for relative in ("meta/tasks.parquet", "meta/stats.json"):
        if not (data / relative).is_file():
            raise ValueError(f"{repo_id} is missing {relative}.")
    for kind in ("meta/episodes", "data"):
        if not any(p.is_file() for p in (data / kind).rglob("*.parquet")):
            raise ValueError(f"{repo_id} is missing its {kind} parquet shards.")
    features = meta.get("features")
    if not isinstance(features, dict):
        raise ValueError(f"{repo_id} must declare its features in meta/info.json.")
    for key in (*cameras, state, action):
        if not isinstance(features.get(key), dict):
            raise ValueError(f"{repo_id} is missing feature {key}.")
    for key in cameras:
        if features[key].get("dtype") not in ("image", "video"):
            raise ValueError(f"Expected an image or video feature at {repo_id}/{key}.")
        if features[key]["dtype"] == "video" and not any((data / "videos" / key).rglob("*.mp4")):
            raise ValueError(f"{repo_id} has no video files for {key}.")
    stats = json.loads((data / "meta/stats.json").read_bytes())
    for key in (state, action):
        shape = features[key].get("shape")
        if not isinstance(shape, list) or len(shape) != 1 or type(shape[0]) is not int or not 1 <= shape[0] <= 32:
            raise ValueError(f"Expected a 1–32 component vector at {repo_id}/{key}.")
        values = stats.get(key) if isinstance(stats, dict) else None
        for quantile in ("q01", "q99"):
            vector = values.get(quantile) if isinstance(values, dict) else None
            if (not isinstance(vector, list) or len(vector) != shape[0]
                    or any(type(n) not in (int, float) or not math.isfinite(n) for n in vector)):
                raise ValueError(f"{repo_id} needs {quantile} of shape {shape} for {key} in meta/stats.json.")
        if any(lo > hi for lo, hi in zip(values["q01"], values["q99"])):
            raise ValueError(f"{repo_id} has reversed q01 and q99 bounds for {key}.")


def _custom_dataset(root, repo_id):
    """Prefer the original collection layout. A single Hub snapshot can itself be the repository."""
    nested = root / repo_id
    return nested if (nested / "meta/info.json").is_file() else root


def validate(ctx):
    """Check a trusted operator binding without importing PyTorch or starting workers."""
    p = ctx.settings
    if ctx.stage not in ("pretrain", "finetune"):
        raise ValueError("MolmoAct2 supports pretraining and fine-tuning.")
    for name in ("steps", "batch_size", "microbatch", "save_interval"):
        if type(p.get(name)) is not int or p[name] < 1:
            raise ValueError(f"MolmoAct2 {name} must be a positive integer.")
    if p["batch_size"] % (ctx.gpus * p["microbatch"]):
        raise ValueError("MolmoAct2 global batch size must be divisible by GPU count times microbatch.")
    keys = {"steps", "batch_size", "microbatch", "save_interval", "mixture"}
    if ctx.stage == "pretrain" and p.get("mixture") == "pre_post_train":
        repos = ctx.required_dataset_repos
        channels = ctx.dataset_features
        if not repos or not channels:
            raise ValueError("The pre_post_train dataset manifest and channel contract are required.")
        # Resolve every constituent before a research job can acquire an accelerator.
        for repo_id in repos:
            action = channels["action_overrides"].get(repo_id, channels["action_key"])
            _check_robot_data(ctx.dataset / repo_id, repo_id, channels["state_key"], action)
    elif p.get("mixture") == "custom":
        keys.update(("repo_id", "camera_keys", "state_key", "action_key", "horizon", "setup_type", "control_mode"))
        repo_id = p.get("repo_id", "")
        if not isinstance(repo_id, str) or not re.fullmatch(r"[\w-]+/[\w-]+", repo_id, re.ASCII):
            raise ValueError("Use a local LeRobot repository ID such as lab/arm-a.")
        cameras = p.get("camera_keys")
        if not isinstance(cameras, list) or not cameras or not all(isinstance(k, str) and k for k in cameras):
            raise ValueError("Choose the named camera features used by this embodiment.")
        for name in ("state_key", "action_key", "setup_type", "control_mode"):
            if not isinstance(p.get(name), str) or not p[name].strip():
                raise ValueError(f"Set the MolmoAct2 {name} for this dataset.")
        if type(p.get("horizon")) is not int or not 1 <= p["horizon"] <= 256:
            raise ValueError("Choose an action horizon between 1 and 256 samples.")
        data = _custom_dataset(ctx.dataset, repo_id)
        _check_robot_data(data, repo_id, p["state_key"], p["action_key"], cameras)
    else:
        raise ValueError("Choose a custom LeRobot mixture or the released pretraining mixture.")
    if set(p) - keys:
        raise ValueError("Unknown MolmoAct2 training settings: " + ", ".join(sorted(set(p) - keys)))


def prepare(ctx):
    validate(ctx)
    project = ctx.source / "experiments"
    p = ctx.settings
    # Each torchrun worker registers the same data contract, then enters Ai2's native
    # main(). Training, FSDP, gradient accumulation and checkpoints are handled upstream.
    registration = json.dumps({k: v for k, v in p.items() if k not in ("steps", "batch_size", "microbatch", "save_interval")})
    argv = [str(ctx.python), "-m", "torch.distributed.run", "--standalone",
            f"--nproc-per-node={ctx.gpus}", str(Path(__file__).resolve()), registration,
            str(ctx.assets["qwen-tokenizer"]), str(ctx.weights),
            "dozo_native" if p["mixture"] == "custom" else "pre_post_train",
            f"--max_duration={p['steps']}", f"--global_batch_size={p['batch_size']}",
            f"--device_batch_size={p['microbatch']}", f"--save_interval={p['save_interval']}",
            f"--save_folder={ctx.output / 'checkpoints'}", "--wandb=null", "--num_workers=0",
            f"--console_log_interval={min(10, max(1, p['steps'] // 10))}",
            "--save_final_unsharded_checkpoint=true", "--frame_loading_backend=av"]
    if ctx.stage == "pretrain":
        argv.extend(["--ft_embedding=added_tokens", "--seq_len=4200", "--packing=true", "--crop_mode=resize",
                     "--ft_vlm=true", "--add_action_expert=false", "--action_format=discrete",
                     f"--discrete_action_tokenizer={ctx.assets['fast-tokenizer']}",
                     "--connector_learning_rate=5e-6", "--vit_learning_rate=5e-6", "--llm_learning_rate=1e-5",
                     "--random_camera_order=episode", "--use_annotated_task=true", "--sample_annotated_task=false"])
    else:
        # This is the documented continuous-action, action-expert-only fine-tuning recipe.
        argv.extend(["--packing=false", "--dynamic_seq_len=true", "--ft_vlm=false", "--ft_action_expert=true",
                     "--ft_embedding=none", "--lora_enable=false", "--action_expert_learning_rate=5e-5"])
    data_root = ctx.dataset
    if p["mixture"] == "custom" and _custom_dataset(ctx.dataset, p["repo_id"]) == ctx.dataset:
        # The upstream reader joins LEROBOT_DATA_ROOT and repo_id. Keep the mapping
        # in this job, outside both the sealed snapshot and the exported checkpoint.
        data_root = ctx.output.parent / "molmo-lerobot"
        link = data_root / p["repo_id"]
        link.parent.mkdir(parents=True, exist_ok=True)
        link.symlink_to(ctx.dataset.resolve(), target_is_directory=True)
    env = {"PYTHONPATH": f"{project}:{project / 'lerobot/src'}", "LEROBOT_DATA_ROOT": str(data_root),
           "HF_HOME": str(ctx.output.parent / "molmo-hf-cache"), "LEROBOT_VIDEO_BACKEND": "pyav", "HF_HUB_OFFLINE": "1", "HF_DATASETS_OFFLINE": "1",
           "TRANSFORMERS_OFFLINE": "1", "WANDB_MODE": "disabled", "PYTHONDONTWRITEBYTECODE": "1"}
    return argv, env, project


def _train():
    from launch_scripts import data_mixtures
    from launch_scripts.lerobot_utils import hf
    from launch_scripts import train_lerobot

    settings, hf.HF_BASE_TOKENIZER = json.loads(sys.argv[1]), sys.argv[2]
    if settings["mixture"] == "custom":
        def custom():
            return data_mixtures.build_single_lerobot_mixture(
                name="dozo_native", tag="dozo_native", repo_ids=[settings["repo_id"]],
                action_key=settings["action_key"], state_keys=[settings["state_key"]],
                camera_keys=settings["camera_keys"], normalize_gripper=False,
                setup_type=settings["setup_type"], control_mode=settings["control_mode"],
                action_horizon=settings["horizon"], n_action_steps=settings["horizon"],
            )
        data_mixtures.MOLMOACT2_LEROBOT_MIXTURES["dozo_native"] = custom
    else:
        # A partial pretraining mixture would silently change task and embodiment frequencies.
        raw, _ = data_mixtures.MOLMOACT2_LEROBOT_MIXTURES["pre_post_train"]()
        root = Path(os.environ["LEROBOT_DATA_ROOT"])
        for _, names, _ in raw:
            for name in names:
                repo_id = name.removeprefix("lerobot:").split("@", 1)[0]
                if not (root / repo_id / "meta/info.json").is_file():
                    raise ValueError(f"The published pretraining mixture is missing {repo_id}.")
    # The rank-zero console hook receives the measured loss and aggregated metrics
    # before number formatting. Copy the available values without synchronizing other ranks.
    from native_metrics import record
    from olmo.train.trainer import Trainer
    log_to_console = Trainer.log_metrics_to_console
    def log_metrics(self, prefix, values):
        if prefix.startswith("[step="):
            aliases = {"train/action_flow_loss": "action_flow_loss", "train/CrossEntropyLoss": "token_cross_entropy",
                       "train/Accuracy": "token_accuracy", "optim/llm_grad_norm": "llm_grad_norm",
                       "optim/action_expert_grad_norm": "expert_grad_norm",
                       "optim/action_expert_lr": "expert_lr", "optim/llm_lr": "llm_lr"}
            measured = {key: values[name] for name, key in aliases.items() if name in values}
            record(self.global_step, train_loss=self.cur_train_loss, **measured)
        return log_to_console(self, prefix, values)
    Trainer.log_metrics_to_console = log_metrics
    sys.argv = [train_lerobot.__file__, *sys.argv[3:]]
    train_lerobot.main()


if __name__ == "__main__":
    _train()
