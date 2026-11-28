"""Run one admitted native trainer inside the VLA supervisor's process group."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import time

from dozo.training.vla_runs import metric_history, write
from . import registry


def train(protocol, folder):
    model = protocol["model"]
    stage = protocol["stage"]
    recipe = model["stages"][stage]
    binding = registry.with_parameters(recipe, protocol["binding"], protocol.get("parameters", {}))
    count = int(os.environ["DOZO_TRAINING_WORLD_SIZE"])
    native = folder / "native"
    native.mkdir()
    ctx = registry.context(Path(protocol["home"]), model, stage, binding, native, count)
    registry.verify_inputs(model, binding, ctx)
    argv, extra, cwd = registry.adapter(model).prepare(ctx)
    # Only repository-owned adapters build argv. Browser requests select published IDs.
    env = {**os.environ, **extra, "PYTHONNOUSERSITE": "1", "DOZO_METRICS_PATH": str(folder / "metrics.jsonl")}
    # Safe-path mode omits the entry script directory, including in torchrun workers.
    # Expose our metric writer and only the source paths declared by the pinned adapter.
    adapter_dir = str(Path(__file__).resolve().parent)
    env["PYTHONPATH"] = os.pathsep.join(filter(None, (adapter_dir, extra.get("PYTHONPATH"))))
    with (folder / "native.log").open("ab") as log:
        start = time.monotonic()
        subprocess.run(argv, cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=log,
                       stderr=subprocess.STDOUT, check=True)
    weights = {p for pattern in recipe["checkpoint_globs"] for p in native.glob(pattern)
               if p.is_file() and not p.is_symlink() and p.resolve().is_relative_to(native.resolve()) and p.stat().st_size}
    if not weights:
        raise ValueError("The native trainer exited without its registered weight artifacts")
    # Native checkpoint formats retain tokenizer, normalization, optimizer shards and schema.
    # A trained package must remain portable and must never expose data from the source
    # cache through a symlink. Training adapters keep temporary inputs in the run parent.
    if any(p.is_symlink() for p in native.rglob("*")):
        raise ValueError("The native output contains symbolic links; publish a self-contained checkpoint")
    native.rename(folder / "checkpoint")
    history_file = folder / "metrics.jsonl"
    history = metric_history(history_file, finalized=True) if history_file.is_file() else []
    measured = {k: v for k, v in history[-1].items() if k != "step"} if history else {}
    write(folder / "report.json", dict(model=model["label"], stage=stage, method=model["id"],
          base_revision=next(w["revision"] for w in model["weights"] if w["id"] == recipe["weight"]),
          source_revision=model["source"]["revision"], dataset_id=binding["id"], dataset_sha256=binding["digest"],
          metrics=measured, settings=binding["settings"], checkpoint_files=len(weights), elapsed_s=time.monotonic() - start))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    train(json.loads(args.config.read_bytes()), args.output.resolve())
