"""Managed single-node OpenVLA LoRA training and paired held-out predictions."""
import argparse
from collections import defaultdict
from datetime import timedelta
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import time

import numpy as np

from .openvla_actions import decode_openvla_action
from dozo.data.integrity import digest_json, file_hash
from .openvla_libero import OpenVLALiberoEpisodes, encode_openvla_action, native_action, normalize


def save(path, data):
    pending = path.with_suffix(".tmp")
    with pending.open("w") as stream:
        json.dump(data, stream, indent=2, allow_nan=False)
        stream.write("\n")
        stream.flush()
        os.fsync(stream.fileno())
    pending.replace(path)


def append(path, data):
    with path.open("a") as stream:
        stream.write(json.dumps(data, allow_nan=False, separators=(",", ":")) + "\n")
        stream.flush()
        os.fsync(stream.fileno())


def verify_base(config):
    base = Path(config["checkpoint"])
    manifest = json.loads((base / "dozo-source.json").read_text())
    if (manifest["repository"] != "openvla/openvla-7b" or manifest["revision"] != config["base_revision"]
            or digest_json(manifest["files"]) != config["source_tree_sha256"]):
        raise ValueError("Base checkpoint identity differs from the pinned upstream release")
    # Small source/configs use Git blob SHA1. Large LFS weights use SHA256.
    # Verify the Python files before Transformers loads the HF custom architecture.
    for record in manifest["files"]:
        name = record["path"]
        if name in (".gitattributes", "README.md"):
            continue
        path = base / name
        if path.stat().st_size != record["size"]:
            raise ValueError("Incomplete OpenVLA base file: " + name)
        if "lfs" in record:
            valid = file_hash(path) == record["lfs"]["oid"]
        else:
            prefix = f"blob {record['size']}\0".encode()
            valid = file_hash(path, "sha1", prefix) == record["oid"]
        if not valid:
            raise ValueError("OpenVLA base file failed verification: " + name)
    return base


def load_openvla_checkpoint(run):
    run = Path(run)
    report = json.loads((run / "report.json").read_text())
    config = json.loads((run / "profile.json").read_text())
    if digest_json(config) != report["profile_sha256"]:
        raise ValueError("Saved VLA profile failed verification")
    checkpoint = run / "checkpoint"
    actual = {p.name: file_hash(p) for p in checkpoint.iterdir() if p.is_file() and not p.is_symlink()}
    required = {"adapter_model.safetensors", "adapter_config.json", "normalization.json"}
    if not required <= actual.keys() or actual != report["checkpoint_sha256"]:
        raise ValueError("LoRA checkpoint failed verification")
    return config, checkpoint


class OpenVLARunner:
    """The simulator supplies a training-oriented PIL RGB image and receives native [7] OSC."""
    def __init__(self, config, adapter=None, stats=None):
        import torch
        from peft import PeftModel
        from transformers import AutoModelForVision2Seq, AutoProcessor
        if not torch.cuda.is_available() or not torch.cuda.is_bf16_supported():
            raise RuntimeError("OpenVLA smoke training requires a CUDA GPU with bfloat16 support")
        base = verify_base(config)
        self.stats = json.loads((Path(adapter) / "normalization.json").read_text()) if adapter is not None else stats
        if self.stats is None:
            raise ValueError("Base inference requires the training split's normalization statistics")
        options = dict(local_files_only=True, trust_remote_code=True)
        self.processor = AutoProcessor.from_pretrained(base, **options)
        self.model = AutoModelForVision2Seq.from_pretrained(
            base, **options, torch_dtype=torch.bfloat16, device_map={"": torch.cuda.current_device()},
            low_cpu_mem_usage=True, attn_implementation="sdpa",
        )
        self.vocab = self.model.vocab_size
        self.bins = self.model.config.n_action_bins
        if adapter is not None:
            self.model = PeftModel.from_pretrained(self.model, adapter)
        self.model.eval()

    def inputs(self, image, instruction):
        import torch
        prompt = f"In: What action should the robot take to {instruction.strip().lower()}?\nOut:"
        data = self.processor(prompt, image, return_tensors="pt").to("cuda", dtype=torch.bfloat16)
        ids = data.input_ids
        # The official HF predictor inserts this Llama separator after Out:.
        if ids[0, -1].item() != 29871:
            ids = torch.cat((ids, ids.new_full((1, 1), 29871)), dim=1)
        return ids, data.pixel_values

    def tokens(self, image, instruction):
        import torch
        ids, pixels = self.inputs(image, instruction)
        with torch.inference_mode():
            sequence = self.model.generate(input_ids=ids, attention_mask=torch.ones_like(ids),
                                           pixel_values=pixels, max_new_tokens=7, do_sample=False, use_cache=True)
        return sequence[0, ids.shape[1]:].tolist()

    def decode(self, ids):
        if len(ids) != 7:
            raise ValueError("Missing action coordinates")
        normalized, _ = decode_openvla_action(ids, self.vocab, self.bins, self.stats)
        return normalized, native_action(normalized, self.stats)

    def predict(self, image, instruction):
        return self.decode(self.tokens(image, instruction))[1]

    def train_sample(self, image, instruction, raw):
        import torch
        prompt, pixels = self.inputs(image, instruction)
        targets = encode_openvla_action(normalize(raw, self.stats), self.vocab, self.bins)
        # Mask the language prompt. Supervise 7 action tokens and the end marker.
        suffix = prompt.new_tensor([[*targets, self.processor.tokenizer.eos_token_id]])
        ids = torch.cat([prompt, suffix], dim=1)
        labels = torch.cat([torch.full_like(prompt, -100), suffix], dim=1)
        output = self.model(input_ids=ids, attention_mask=torch.ones_like(ids), pixel_values=pixels,
                            labels=labels, use_cache=False, return_dict=True)
        # Visual patches precede the suffix. The causal predecessor for the first
        # action is index -9; the final two positions predict EOS and the next word.
        pred = output.logits[0, -9:-2].detach().argmax(dim=-1).cpu().numpy()
        valid = (pred >= self.vocab - self.bins) & (pred < self.vocab)
        centers = (np.linspace(-1, 1, self.bins)[:-1] + np.linspace(-1, 1, self.bins)[1:]) / 2
        dec = centers[np.minimum(self.vocab - 1 - pred[valid], len(centers) - 1)]
        return output.loss, int((targets == pred).sum()), np.abs(dec - normalize(raw, self.stats)[valid]).tolist()


def summarize(rows):
    valid = [r for r in rows if r["prediction"] is not None]
    correct = sum(sum(p == t for p, t in zip(r["predicted_tokens"], r["target_tokens"])) for r in rows)
    absolute = np.array([np.abs(np.subtract(r["prediction"], r["target"])) for r in valid])
    normalized = [np.abs(np.subtract(r["normalized_prediction"], r["normalized_target"])) for r in valid]
    return dict(samples=len(rows), valid_samples=len(valid), token_accuracy=correct/(7*len(rows)),
                action_mae=float(np.mean(normalized)) if valid else None,
                per_axis_mae=absolute.mean(axis=0).tolist() if valid else None,
                gripper_accuracy=float(np.mean(absolute[:, 6] == 0)) if valid else None,
                inference_ms=float(np.mean([r["inference_ms"] for r in rows])))


def evaluate_openvla(runner, dataset, stage, output):
    import torch
    runner.model.eval()
    rows = []
    groups = defaultdict(list)
    for key in dataset.samples("validation"):
        image, raw, instruction = dataset.read(key)
        normalized = normalize(raw, runner.stats)
        target_tokens = encode_openvla_action(normalized, runner.vocab, runner.bins).tolist()
        torch.cuda.synchronize()
        start = time.perf_counter()
        ids = runner.tokens(image, instruction)
        torch.cuda.synchronize()
        latency = 1000*(time.perf_counter() - start)
        try:
            norm_pred, pred = runner.decode(ids)
            norm_pred, pred = norm_pred.tolist(), pred.tolist()
        except ValueError:
            norm_pred = pred = None
        row = dict(task=key[0], episode=key[1], frame=key[2], stage=stage, target=raw.tolist(),
                   normalized_target=normalized.tolist(), target_tokens=target_tokens, predicted_tokens=ids,
                   prediction=pred, normalized_prediction=norm_pred, inference_ms=latency)
        append(output / "predictions.jsonl", row)
        groups[key[0]].append(row)
        rows.append(row)
    return {**summarize(rows), "by_task": {name:summarize(samples) for name,samples in groups.items()}}


def openvla_dataset(config, run_directory, *, shared=None, world_size=1):
    if config.get("input") == "scene_demonstrations":
        from .openvla_scene import OpenVLASceneEpisodes
        return OpenVLASceneEpisodes(config, Path(run_directory) / "inputs", shared=shared, world_size=world_size)
    return OpenVLALiberoEpisodes(config)


def sample_indices(count, seed, rank=0, world_size=1):
    """Shard one seeded permutation stream across ranks, including epoch boundaries."""
    rng = np.random.default_rng(seed)
    offset = 0
    while True:
        for index in rng.permutation(count):
            if offset % world_size == rank:
                yield index
            offset += 1


def reduce_step(losses, hits, errors, elapsed, peak, *, torch, world_size, device):
    # Sum numerators and denominators across ranks; measure the slowest batch
    # and peak memory on one card rather than averaging resource measurements.
    totals = torch.tensor([sum(losses), len(losses), hits, sum(errors), len(errors)],
                          device=device, dtype=torch.float64)
    maxima = torch.tensor([elapsed, peak], device=device, dtype=torch.float64)
    if world_size > 1:
        torch.distributed.all_reduce(totals)
        torch.distributed.all_reduce(maxima, op=torch.distributed.ReduceOp.MAX)
    loss, n, correct, err, valid = totals.tolist()
    elapsed, peak = maxima.tolist()
    return dict(train_loss=loss/n, token_accuracy=correct/(7*n),
                action_mae=err/valid if valid else None, valid_token_fraction=valid/(7*n),
                samples_per_second=n/elapsed, peak_vram_gib=peak/2**30)


def optimize_adapter(config, output, dataset, runner, rank, world_size, device, start):
    """Optimize LoRA parameters with one disjoint sample stream per rank and one metrics writer."""
    import torch
    cuda = device.type == "cuda"
    if world_size > 1:
        runner.model = torch.nn.parallel.DistributedDataParallel(runner.model, device_ids=[rank] if cuda else None)
    parameters = [p for p in runner.model.parameters() if p.requires_grad]
    optimizer = torch.optim.AdamW(parameters, lr=config["learning_rate"], weight_decay=0.)
    keys = dataset.samples("train")
    stream = sample_indices(len(keys), config["seed"], rank, world_size)
    for step in range(1, config["steps"] + 1):
        clock = time.perf_counter()
        losses, errors, correct = [], [], 0
        for _ in range(config["accumulation_steps"]):
            ix = next(stream)
            image, raw, instruction = dataset.read(keys[ix])
            loss, hits, token_errors = runner.train_sample(image, instruction, raw)
            if not torch.isfinite(loss):
                raise ValueError("Nonfinite training loss")
            (loss / config["accumulation_steps"]).backward()
            losses.append(loss.item())
            correct += hits
            errors.extend(token_errors)
        grad = torch.nn.utils.clip_grad_norm_(parameters, config["max_grad_norm"], error_if_nonfinite=True)
        optimizer.step()
        optimizer.zero_grad(set_to_none=True)
        if cuda:
            torch.cuda.synchronize(device)
        summary = reduce_step(losses, correct, errors, time.perf_counter()-clock,
                              torch.cuda.max_memory_allocated(device) if cuda else 0,
                              torch=torch, world_size=world_size, device=device)
        if rank == 0:
            append(output / "metrics.jsonl", dict(step=step, recorded_at=time.time(), elapsed_s=time.monotonic()-start,
                   grad_norm=float(grad), learning_rate=optimizer.param_groups[0]["lr"], **summary))
    if world_size > 1:
        runner.model = runner.model.module


def train_rank(config, output, rank, world_size, shared=None):
    import torch
    from peft import LoraConfig, PeftModel, get_peft_model
    from transformers import set_seed
    start = time.monotonic()
    output = Path(output)
    output.mkdir(parents=True, exist_ok=True)
    if (config["schema_version"] != 1 or min(config["steps"], config["accumulation_steps"], config["lora_rank"]) < 1
            or not 0 < config["learning_rate"] < 1 or not config["lora_targets"]):
        raise ValueError("Invalid LoRA smoke profile")
    set_seed(config["seed"])
    if rank == 0:
        save(output / "profile.json", config)
    dataset = openvla_dataset(config, output, shared=shared, world_size=world_size)
    if rank == 0:
        save(output / "dataset.json", dataset.manifest)
        save(output / "normalization.json", dataset.stats)
    runner = OpenVLARunner(config, stats=dataset.stats)
    if rank == 0:
        baseline = evaluate_openvla(runner, dataset, "base", output)
        save(output / "baseline.json", baseline)
    peft_cfg = LoraConfig(r=config["lora_rank"], lora_alpha=config["lora_alpha"], target_modules=config["lora_targets"],
                          lora_dropout=config["lora_dropout"], bias="none")
    runner.model = get_peft_model(runner.model, peft_cfg).train()
    optimize_adapter(config, output, dataset, runner, rank, world_size, torch.device("cuda",rank), start)
    if rank:
        return
    checkpoint = output / "checkpoint"
    runner.model.save_pretrained(checkpoint, safe_serialization=True)
    save(checkpoint / "normalization.json", dataset.stats)
    # Reload the on-disk adapter into the original, unmerged frozen base before
    # computing held-out metrics; this exercises the actual serving checkpoint.
    base = runner.model.unload()
    runner.model = PeftModel.from_pretrained(base, checkpoint).eval()
    adapted = evaluate_openvla(runner, dataset, "adapted", output)
    dataset.verify_sources()
    report = dict(schema_version=1, model="openvla/openvla-7b", method="LoRA", base_revision=config["base_revision"],
                  profile_sha256=digest_json(config), dataset_sha256=file_hash(output / "dataset.json"),
                  normalization_sha256=file_hash(output / "normalization.json"), steps=config["steps"],
                  training_samples=len(dataset.samples("train")), validation_samples=len(dataset.samples("validation")),
                  elapsed_s=time.monotonic()-start,
                  hardware=torch.cuda.get_device_name(), dtype="bfloat16",
                  world_size=world_size, parallelism="ddp" if world_size > 1 else "single",
                  global_examples_per_step=config["accumulation_steps"] * world_size,
                  evaluation={"base": baseline, "adapted": adapted},
                  checkpoint_sha256={p.name:file_hash(p) for p in sorted(checkpoint.iterdir()) if p.is_file()},
                  metrics_sha256=file_hash(output / "metrics.jsonl"), predictions_sha256=file_hash(output / "predictions.jsonl"))
    report["trainable_parameters"] = sum(p.numel() for name,p in runner.model.named_parameters() if "lora_" in name)
    save(output / "report.json", report)
    load_openvla_checkpoint(output)


def distributed_rank(rank, world_size, rendezvous, config, output, shared=None):
    import torch
    from torch import distributed as dist
    torch.cuda.set_device(rank)
    dist.init_process_group("nccl", init_method=rendezvous, rank=rank, world_size=world_size,
                            timeout=timedelta(seconds=int(os.environ["DOZO_TRAINING_TIMEOUT_S"])))
    try:
        train_rank(config, output, rank, world_size, shared)
    finally:
        if shared is not None:
            shared.close()
        dist.destroy_process_group()


def finetune_openvla(config, output):
    import torch
    output = Path(output)
    output.mkdir(parents=True, exist_ok=True)
    if (output / "profile.json").exists():
        raise FileExistsError("Use a fresh job directory for a new training run")
    world_size = int(os.environ.get("DOZO_TRAINING_WORLD_SIZE", "1"))
    if world_size == 1:
        return train_rank(config, output, 0, 1)
    if world_size < 2 or world_size != torch.cuda.device_count() or not torch.distributed.is_nccl_available():
        raise RuntimeError("Distributed OpenVLA requires one visible CUDA device per rank and NCCL")
    # Spawn keeps descendants in the supervised native process group. A fresh
    # file rendezvous also avoids exposing a TCP initialization port on this host.
    with TemporaryDirectory(dir=output) as temp:
        rendezvous = (Path(temp).resolve() / "rendezvous").as_uri()
        from dozo.robot_learning.datasets.shared_scene_frames import prepare_shared_scene_frames
        with prepare_shared_scene_frames(config, output, temp, world_size) as shared:
            torch.multiprocessing.spawn(distributed_rank, args=(world_size, rendezvous, config, output, shared),
                                        nprocs=world_size, join=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    finetune_openvla(json.loads(args.config.read_text()), args.output)



if __name__ == "__main__":
    main()
