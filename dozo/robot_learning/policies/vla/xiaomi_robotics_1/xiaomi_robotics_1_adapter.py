"""Bind Xiaomi's pinned XR1 Lightning post-trainer to an isolated DOZO run."""
import json
import math
import os
from pathlib import Path
import shutil
import subprocess
import sys

VIEWS = ("ego", "wrist_left", "wrist_right")
ARM_POSES = tuple(f"{side}_{field}" for side in ("left", "right")
                  for field in ("ee_pos", "ee_rotm", "gripper_pos"))
STATE = (*ARM_POSES, "left_arm_joint", "right_arm_joint", "waist_pos")
ACTION = (*ARM_POSES, "waist_pos", "base_vel")


def local_file(root, name):
    """Allow only regular files supplied by the bound dataset."""
    if not isinstance(name, str) or not name:
        raise ValueError("Expected a dataset-local file path")
    path = (root / name).resolve()
    if not path.is_relative_to(root.resolve()) or not path.is_file():
        raise ValueError(f"Missing file inside the registered XR1 dataset: {name}")
    return path


def normalized_episode(file, dataset):
    episode = json.loads(file.read_bytes())
    if not isinstance(episode, dict) or type(episode.get("num_frames")) is not int or episode["num_frames"] < 1:
        raise ValueError(f"Invalid XR1 episode length in {file.name}")
    frames = episode["num_frames"]
    for group, fields in (("proprios", STATE), ("actions", ACTION)):
        values = episode.get(group)
        if not isinstance(values, dict) or any(not isinstance(values.get(field), list)
                                                or len(values[field]) != frames for field in fields):
            raise ValueError(f"Expected one {group} sample per frame in {file.name}")
    observations = episode.get("observations")
    if not isinstance(observations, dict) or set(observations) != set(VIEWS):
        raise ValueError(f"Expected the three synchronized XR1 camera views in {file.name}")
    instruction = episode.get("instruction")
    prompts = instruction.get("general", []) if isinstance(instruction, dict) else []
    if not isinstance(prompts, list) or not prompts:
        raise ValueError(f"Missing XR1 instruction in {file.name}")
    for prompt in prompts:
        names = prompt.get("images", []) if isinstance(prompt, dict) else []
        if (not isinstance(names, list) or len(names) != len(VIEWS) or any(not isinstance(n, str) for n in names)
                or set(names) != {f"observations.{v}" for v in VIEWS}):
            raise ValueError(f"XR1 instructions must reference the three registered camera views in {file.name}")
        turns = prompt.get("conversations")
        if (not isinstance(turns, list) or not turns or any(not isinstance(turn, dict)
                or not isinstance(turn.get("from"), str) or not isinstance(turn.get("value"), str) for turn in turns)):
            raise ValueError(f"Missing XR1 instruction conversations in {file.name}")
    for view in VIEWS:
        if not isinstance(observations[view], list) or not observations[view]:
            raise ValueError(f"Missing video for {view} in {file.name}")
        for segment in observations[view]:
            name = segment.get("path") if isinstance(segment, dict) else None
            if not isinstance(name, str):
                raise ValueError(f"Invalid {view} video reference in {file.name}")
            # The published annotations name data/videos/... relative to the upstream
            # checkout. Resolve that alias against the bound dataset for this run.
            path = local_file(dataset, name.removeprefix("data/"))
            segment["path"] = str(path)
    return episode


def statistics(path):
    stats = json.loads(path.read_bytes())
    for name, rows in (("mean", 30), ("std", 30), ("q01", 1), ("q99", 1)):
        value = stats.get(name) if isinstance(stats, dict) else None
        if not isinstance(value, list) or len(value) != rows or any(
            not isinstance(row, list) or len(row) != 60 or any(
                type(n) not in (int, float) or not math.isfinite(n) for n in row
            ) for row in value
        ):
            raise ValueError(f"XR1 {name} must contain a finite [{rows},60] matrix")
    return {k: stats[k] for k in ("mean", "std", "q01", "q99")}


def _annotations(dataset):
    paths = sorted((dataset / "json").rglob("*.json"))
    if not paths:
        raise ValueError("Expected XR1 annotation JSONs under json/ and MP4 views under videos/")
    for path in paths:
        try:
            yield normalized_episode(path, dataset)
        except (ValueError, RecursionError) as exc:
            raise ValueError(f"Invalid XR1 annotation {path.relative_to(dataset)}: {exc}") from exc


def validate(ctx):
    if ctx.stage != "finetune":
        raise ValueError("The published XR1 recipe supports fine-tuning")
    cfg = ctx.settings
    unknown = set(cfg) - {"batch_size", "max_steps", "save_interval", "statistics"}
    if unknown:
        raise ValueError(f"Unsupported XR1 settings: {', '.join(sorted(unknown))}")
    for key in ("batch_size", "max_steps", "save_interval"):
        if key in cfg and (type(cfg[key]) is not int or cfg[key] < 1):
            raise ValueError(f"XR1 {key} must be a positive integer")
    steps = cfg.get("max_steps", 10000)
    if cfg.get("save_interval", steps) > steps:
        raise ValueError("XR1 save_interval must be at most max_steps")
    # Registration seals the whole dataset. Validate each record without retaining all episodes.
    for _ in _annotations(ctx.dataset):
        pass
    if "statistics" in cfg:
        statistics(local_file(ctx.dataset, cfg["statistics"]))


def compiler_include_path(python):
    include = python.parent.parent / "include"
    local = [str(header.parent) for header in sorted(include.glob("python*/Python.h"))]
    return os.pathsep.join([*local, str(include), *filter(None, [os.environ.get("CPATH")])])


def verify_runtime(python, source):
    """Triton builds a C extension on first forward. Verify its Python ABI without using a GPU."""
    compiler = shutil.which(os.environ.get("CC", "gcc")) or shutil.which("clang")
    if not compiler:
        raise ValueError("Install a C compiler for the XR1 Triton runtime")
    include, major, minor = subprocess.check_output([python, "-c",
        "import sys,sysconfig; print(sysconfig.get_path('include')); print(*sys.version_info[:2], sep='\\n')"],
        text=True).splitlines()
    program = (f"#include <Python.h>\n#if PY_MAJOR_VERSION != {major} || PY_MINOR_VERSION != {minor}\n"
               '#error "Python headers do not match the XR1 interpreter"\n#endif\n')
    result = subprocess.run([compiler, "-I", include, "-x", "c", "-fsyntax-only", "-"],
                            input=program, text=True, capture_output=True,
                            env={**os.environ, "CPATH": compiler_include_path(python)})
    if result.returncode:
        raise ValueError("XR1 requires C headers matching its Python interpreter for Triton. "
                         "Run dozo/robot_learning/training/publisher/setup/xiaomi_robotics_1.sh. " + result.stderr.strip())


def prepare(ctx):
    validate(ctx)
    workspace = ctx.output.parent / ".xr1"
    workspace.mkdir(parents=True, exist_ok=False)
    source = ctx.source / "xr1"
    # The native trainer writes ./assets/config.py and W&B/Hydra metadata. Its
    # working directory belongs to this run, so concurrent jobs preserve the checkout.
    env = {
        "CPATH": compiler_include_path(ctx.python),
        "PATH": os.pathsep.join((str(ctx.python.parent), os.environ.get("PATH", os.defpath))),
        "PYTHONPATH": str(source),
        "HF_HUB_OFFLINE": "1",
        "WANDB_MODE": "offline",
        "WANDB_DIR": str(workspace),
        "PYTHONDONTWRITEBYTECODE": "1",
        "MLP_WORKER_NUM": "1",
        "TOKENIZERS_PARALLELISM": "false",
        "MAX_LENGTH": "20000"
    }
    return [str(ctx.python), str(Path(__file__).resolve()), str(source), str(ctx.dataset),
            str(ctx.weights / "model_states.pt"), str(ctx.assets["qwen3-vl-processor"]),
            str(ctx.output), json.dumps(ctx.settings), str(ctx.gpus)], env, workspace


def run(source, dataset, checkpoint, processor, output_root, settings, gpus):
    """Prepare native configuration and then replace this supervised PID with torchrun."""
    work = Path.cwd()
    (work / "assets").mkdir()
    local_processor = work / "Qwen/Qwen3-VL-4B-Instruct"
    local_processor.parent.mkdir()
    # XR1's official code resolves this literal Hub ID. The run-local directory
    # selects the pinned config/processor without downloading another VLM.
    local_processor.mkdir()
    receipt = json.loads((processor / ".dozo-weights.json").read_bytes())
    for item in receipt["files"]:
        source_file = local_file(processor, item["path"])
        destination = local_processor / source_file.relative_to(processor.resolve())
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source_file, destination)
    configs = work / "configs"
    shutil.copytree(source / "configs", configs, ignore=shutil.ignore_patterns("__pycache__"))
    episodes = work / "episodes"
    episodes.mkdir()
    for index, record in enumerate(_annotations(dataset)):
        (episodes / f"{index:08d}.json").write_text(json.dumps(record, separators=(",", ":")))
    if "statistics" in settings:
        stats = statistics(local_file(dataset, settings["statistics"]))
    else:
        output = work / "normalize.json"
        subprocess.run([sys.executable, str(source / "tools/compute_normalize.py"),
                        str(episodes), "-o", str(output)], check=True)
        stats = statistics(output)
    # The official JsonDataset packs actions as [B,30,60] and current state as
    # [B,1,60]. Bind only these training episodes and their matching statistics.
    data = {"data": {"type": "BaseDataModule", "params": {"type": "json", "max_steps": "${trainer.max_steps}",
            "train_datasets": {"batch_size": settings.get("batch_size", 1), "action_length": 30,
                               "paths": [str(episodes)], **stats}}}}
    (configs / "data/dozo.yaml").write_text("# @package _global_\n" + json.dumps(data))
    steps = settings.get("max_steps", 10000)
    entrypoint = [str(source / "tools/train.py")]
    if os.environ.get("DOZO_METRICS_PATH"):
        entrypoint = [str(Path(__file__).resolve()), "--observe", str(source / "tools/train.py")]
    args = [sys.executable, "-m", "torch.distributed.run", "--standalone", "--nnodes=1",
            f"--nproc-per-node={gpus}", *entrypoint, "--config-path", str(configs),
            "data=dozo", "model=posttrain", "trainer.project=dozo", "trainer.exp_name=finetune",
            "trainer.default_root_dir=" + json.dumps(str(output_root)), f"trainer.max_steps={steps}",
            f"trainer.save_interval={settings.get('save_interval', steps)}",
            "model.params.pretrained=" + json.dumps(str(checkpoint))]
    os.execv(sys.executable, args)


def training_observer():
    """Register a rank-zero observer in the isolated Lightning environment."""
    from lightning import Callback
    from native_metrics import record

    class RankZeroMetrics(Callback):
        last_step = 0

        def on_train_batch_end(self, trainer, pl_module, outputs, batch, batch_idx):
            step = trainer.global_step
            if not trainer.is_global_zero or step <= self.last_step:
                return
            self.last_step = step
            # These are the current rank-zero batch scalars logged by BaseRunner.
            # The published recipe accumulates one batch per optimizer update.
            values = trainer.callback_metrics
            names = ("loss", "loss_mse", "loss_freq", "loss_l1", "loss_score", "token")
            metrics = {name: float(values[f"train/{name}"]) for name in names if f"train/{name}" in values}
            if "lr" in values:
                metrics["learning_rate"] = float(values["lr"])
            if metrics:
                record(step, **metrics)

    return RankZeroMetrics()


def observe_training(native_script):
    """Use the publisher's complete trainer setup and add one read-only Lightning callback."""
    import hydra
    from lightning import Trainer
    from runpy import run_path
    native_prepare = run_path(native_script)["prepare"]

    @hydra.main(config_path=None, config_name="config", version_base=None)
    def train(config):
        # The native factory constructs data, model, strategy, checkpointing and W&B.
        cfg, data, model, loggers = native_prepare(config)
        cfg.trainer.callbacks.append(training_observer())
        checkpoint = cfg.trainer.pop("ckpt_path", None)
        Trainer(**cfg.trainer, logger=loggers).fit(model=model, datamodule=data, ckpt_path=checkpoint)

    train()


if __name__ == "__main__":
    if sys.argv[1:2] == ["--observe"]:
        native_script = sys.argv[2]
        del sys.argv[1:3]
        observe_training(native_script)
    else:
        run(*map(Path, sys.argv[1:6]), json.loads(sys.argv[6]), int(sys.argv[7]))
