"""Provision a research host or register an immutable native dataset for a workspace."""
import argparse
import json
import os
from pathlib import Path

import subprocess
from tempfile import NamedTemporaryFile

from dozo.core.paths import CONFIG_DIR

from . import assets, registry


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--root", type=Path, default=CONFIG_DIR.parent, help="DOZO installation containing workspace bindings")
    sub = cli.add_subparsers(dest="cmd", required=True)
    sub.add_parser("list")
    for name in ("prepare", "runtime", "bind", "status"):
        cmd = sub.add_parser(name)
        cmd.add_argument("model")
        if name == "prepare":
            cmd.add_argument("--stage", choices=registry.STAGES)
            cmd.add_argument("--source-only", action="store_true")
        if name == "status":
            cmd.add_argument("--workspace", required=True)
            cmd.add_argument("--stage", required=True, choices=registry.STAGES)
            cmd.add_argument("--dataset", help="Registered dataset ID")
        if name == "bind":
            cmd.add_argument("--stage", required=True, choices=registry.STAGES)
            cmd.add_argument("--workspace", required=True)
            cmd.add_argument("--id", required=True)
            cmd.add_argument("--label", required=True)
            cmd.add_argument("--dataset", type=Path, required=True)
            cmd.add_argument("--settings", type=Path, help="JSON containing the selected adapter's settings")
    args = cli.parse_args()
    models = registry.models()
    if args.cmd == "list":
        for m in models.values():
            print(m["id"], ", ".join(m["stages"]) or m["availability_note"])
        return
    model = models.get(args.model)
    if not model or not model["stages"]:
        cli.error("There is no released training integration for that model")
    cfg = registry.options()
    home = Path(cfg["home"])
    if args.cmd == "status":
        from dozo.training.gpu_devices import inventory
        result = registry.preflight(args.root.resolve(), args.workspace, model, args.stage,
                                    args.dataset, devices=inventory(refresh=True), home=home)
        print(json.dumps(result, indent=2))
        return
    if args.cmd == "prepare":
        print("Verified trainer", assets.prepare_source(home, model), flush=True)
        if args.source_only:
            return
        recipes = [model["stages"][args.stage]] if args.stage in model["stages"] else model["stages"].values()
        if args.stage and args.stage not in model["stages"]:
            cli.error("This release does not support the requested stage")
        wanted = {i for r in recipes for i in (r["weight"], *r.get("required_weights", []))}
        for weight in model["weights"]:
            if weight["id"] in wanted:
                rec = assets.prepare_weight(home, model, weight, cfg["download_workers"])
                print("Verified weights", weight["id"], len(rec["files"]), rec["inventory_sha256"], flush=True)
        return
    if args.cmd == "runtime":
        source = assets.source_path(home, model)
        assets.check_source(source, model["source"]["revision"])
        venv = home / "environments" / model["id"] / model["source"]["revision"]
        modules = model.get("runtime_imports") or ["torch"]
        probe = "import importlib,sys; [importlib.import_module(x) for x in sys.argv[1:]]"
        env = {**os.environ, "PYTHONNOUSERSITE": "1", "PYTHONDONTWRITEBYTECODE":"1",
               "PYTHONPATH": os.pathsep.join(str(source / subdir) for subdir in model.get("runtime_pythonpath", []))}
        subprocess.run([venv / "bin/python", "-c", probe, *modules], cwd=source, env=env, check=True)
        verify = getattr(registry.adapter(model), "verify_runtime", None)
        if verify:
            verify(venv / "bin/python", source)
        from dozo.training.vla_runs import write
        write(venv / ".dozo-runtime.json", {"revision": model["source"]["revision"], "modules": modules,
                                           "adapter_probe": verify is not None})
        print("Verified runtime", venv)
        return
    if not registry.ID.fullmatch(args.id) or args.stage not in model["stages"] or not args.label.strip():
        cli.error("Choose a stable dataset ID, label and supported stage")
    dest = registry.binding_directory(args.root.resolve(), args.workspace, args.model, args.stage)
    dest.mkdir(parents=True, exist_ok=True)
    folder = args.dataset.resolve(strict=True)
    settings = json.loads(args.settings.read_bytes()) if args.settings else {}
    if not isinstance(settings, dict):
        cli.error("Native settings must be a JSON object")
    document = dict(id=args.id, label=args.label, model=args.model, stage=args.stage, workspace=args.workspace,
                    path=str(folder), settings=settings, digest=registry.dataset_identity(folder))
    ctx = registry.context(home, model, args.stage, document, dest, model["stages"][args.stage].get("min_gpus", 1))
    registry.adapter(model).validate(ctx)
    path = dest / (args.id + ".json")
    with NamedTemporaryFile(dir=dest, mode="w") as stage:
        json.dump(document, stage, indent=2)
        stage.flush()
        os.fsync(stage.fileno())
        try:
            os.link(stage.name, path)
        except FileExistsError:
            if json.loads(path.read_bytes()) != document:
                cli.error("The binding already exists. Use a new ID for changed data or settings.")
    print("Registered native dataset", args.id, document["digest"])


if __name__ == "__main__":
    main()
