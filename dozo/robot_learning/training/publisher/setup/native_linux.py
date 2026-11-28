"""Install an isolated Ai2 MolmoAct2 or openpi runtime on a Linux CUDA training host."""
import argparse
import fcntl
import os
from pathlib import Path
import shutil
import subprocess
import sys

from dozo.robot_learning.training.publisher.assets import check_source, source_path
from dozo.robot_learning.training.publisher.registry import models, options
from dozo.robot_learning.training.publisher.setup.python_headers import ensure_headers


def install(model_id, home, interpreter, uv):
    model = models()[model_id]
    revision = model["source"]["revision"]
    source = source_path(home, model)
    check_source(source, revision)
    venv = home / "environments" / model_id / revision
    venv.parent.mkdir(exist_ok=True, parents=True)
    python = venv / "bin/python"
    # The offline worker uses only this venv. Network is needed here to obtain CUDA
    # wheels and pinned source dependencies. Settings below are local to the child.
    env = dict(os.environ, UV_CACHE_DIR=str(home / "cache/uv"), UV_LINK_MODE="copy",
               UV_HTTP_TIMEOUT="180", UV_HTTP_RETRIES="5", GIT_LFS_SKIP_SMUDGE="1",
               PYTHONNOUSERSITE="1", PYTHONDONTWRITEBYTECODE="1")
    def run(argv, cwd=source, **kwargs):
        subprocess.run(argv, cwd=cwd, env=env, check=True, **kwargs)
    if model_id == "pi05":
        # openpi's frozen lock pins both LeRobot v2.1 and its CUDA 12 JAX plugin.
        env["UV_PROJECT_ENVIRONMENT"] = str(venv)
        run([uv, "sync", "--frozen", "--no-dev", "--no-editable", "--python", interpreter])
        run([python, "-c", "import jax, openpi.training.config, openpi.training.data_loader; "
             "assert any(d.platform == 'gpu' for d in jax.devices()), 'JAX could not enumerate a GPU'"])
    else:
        project = source / "experiments"
        if not python.is_file():
            run([uv, "venv", "--python", interpreter, venv])
        ensure_headers(python, home / "cache")
        env["CPATH"] = os.pathsep.join([str(venv / "include/python3.12"), str(venv / "include")])
        pip = [uv, "--no-config", "pip", "install", "--python", python]
        run([*pip, "--index-url", "https://download.pytorch.org/whl/cu128",
             "torch==2.10.0", "torchvision==0.25.0", "torchaudio==2.10.0"])
        # The publisher CUDA wheel index also lists packaging 24.1; the vendored
        # LeRobot reader needs >=24.2. Resolve it from PyPI while keeping the CUDA builds exact.
        run([*pip, "--default-index", "https://pypi.org/simple",
             "--index", "https://download.pytorch.org/whl/cu128", "--index-strategy", "unsafe-best-match",
             "--constraints", str(Path(__file__).with_name("molmoact2-cu128.txt")), "torch==2.10.0+cu128", "torchvision==0.25.0+cu128", "torchaudio==2.10.0+cu128",
             "torchcodec==0.10.0", ".[train]", "./lerobot[async,libero]", "debugpy==1.8.22", "setuptools<81"], project)
        env["PYTHONPATH"] = os.pathsep.join(str(source / d) for d in model["runtime_pythonpath"])
        run([python, "-m", "launch_scripts.train_lerobot", "--help"], project)
    with (venv / "DOZO-environment.txt").open("wb") as receipt:
        run([uv, "pip", "freeze", "--python", python], stdout=receipt)
    check_source(source, revision)
    return venv


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("model", choices=("pi05", "molmoact2"))
    parser.add_argument("--home", type=Path, default=Path(options()["home"]))
    parser.add_argument("--python", help="Python 3.11 for openpi or Python 3.12 for MolmoAct2")
    parser.add_argument("--uv", default=shutil.which("uv"), help="Path to the uv executable")
    args = parser.parse_args()
    if not sys.platform.startswith("linux"):
        parser.error("Run this installer on the target Linux CUDA host.")
    if not args.uv:
        parser.error("Provide --uv or install uv in PATH.")
    home = args.home.expanduser().resolve()
    revision = models()[args.model]["source"]["revision"]
    lock_path = home / "environments" / args.model / (revision + ".setup.lock")
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    with lock_path.open("a") as guard:
        fcntl.flock(guard, fcntl.LOCK_EX)
        print(install(args.model, home, args.python or ("3.11" if args.model == "pi05" else "3.12"), args.uv))


if __name__ == "__main__":
    main()
