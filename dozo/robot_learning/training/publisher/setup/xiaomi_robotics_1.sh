#!/usr/bin/env bash
# Install the publisher's XR1 environment for Linux x86_64, Python 3.12 and CUDA 12.6.
# From the DOZO checkout: bash dozo/robot_learning/training/publisher/setup/xiaomi_robotics_1.sh
# Requires uv (on PATH or in ~/.local/bin), curl, gcc/g++, a CUDA 12.6 toolkit and a compatible driver.
set -euo pipefail

# Locate the import root in both the checkout and the installed research overlay.
repo=$(cd "$(dirname "$0")" && pwd -P)
while [[ ! -f "$repo/dozo/core/paths.py" ]]; do
    if [[ "$repo" == / ]]; then echo 'Cannot locate the DOZO Python packages.' >&2; exit 1; fi
    repo=$(dirname "$repo")
done
cd "$repo"
config_root=$(python3 -c 'from dozo.core.paths import CONFIG_DIR; print(CONFIG_DIR)')
runtime_config="$config_root/research/foundation-runtime.json"
model_config="$config_root/research/foundation/xiaomi-robotics-1.json"
config_value() { python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))[sys.argv[2]])' "$1" "$2"; }
root=$(config_value "$runtime_config" home)
model_id=$(config_value "$model_config" id)
revision=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["source"]["revision"])' "$model_config")
source_tree="$root/sources/$model_id/$revision"
envdir="$root/environments/$model_id/$revision"
cache="$root/cache"
export CUDA_HOME="${CUDA_HOME:-/usr/local/cuda-12.6}"
export PATH="$CUDA_HOME/bin:$PATH"
export UV_CACHE_DIR="$cache/uv"
export UV_HTTP_TIMEOUT=240 DS_BUILD_OPS=0 PYTHONDONTWRITEBYTECODE=1
python_bin="${PYTHON_BIN:-python3.12}"
uv_bin="${UV_BIN:-$(command -v uv || echo "$HOME/.local/bin/uv")}"

if [[ "$(uname -sm)" != "Linux x86_64" || "$("$python_bin" -c 'import sys; print(sys.version_info[:2] == (3, 12))')" != "True" ]]; then
    echo 'This setup targets Linux x86_64 and CPython 3.12.' >&2
    exit 1
fi
if ! "$CUDA_HOME/bin/nvcc" --version | grep -q 'release 12.6,'; then
    echo 'Set CUDA_HOME to the CUDA 12.6 toolkit directory.' >&2
    exit 1
fi
if [[ "$(git -C "$source_tree" rev-parse HEAD)" != "$revision" || -n "$(git -C "$source_tree" status --porcelain --untracked-files=all)" ]]; then
    echo 'Prepare the pinned clean trainer with python -m dozo.robot_learning.training.publisher prepare xiaomi-robotics-1 --source-only.' >&2
    exit 1
fi
mkdir -p "$(dirname "$envdir")" "$cache/wheels"
# This lock is shared by retried provisioning attempts for the same environment.
exec 9>"$envdir.setup.lock"
flock 9
if [[ ! -x "$envdir/bin/python" ]]; then "$uv_bin" venv --python "$python_bin" "$envdir"; fi
# Triton compiles a small CUDA/Python C extension on the first optimizer or policy call.
python3 "$repo/dozo/robot_learning/training/publisher/setup/python_headers.py" "$envdir/bin/python" "$cache"
install() { "$uv_bin" pip install --python "$envdir/bin/python" "$@"; }
# On this 3090 the user already cached the matching 1 GiB cuDNN wheel in uv's
# default cache. A cache miss simply delegates dependency selection to PyTorch.
user_cache="${XDG_CACHE_HOME:-$HOME/.cache}/uv"
if [[ -d "$user_cache/wheels-v6/pypi/nvidia-cudnn-cu12" && ! -d "$envdir/lib/python3.12/site-packages/nvidia/cudnn" ]]; then
    "$uv_bin" --cache-dir "$user_cache" pip install --offline --no-deps --python "$envdir/bin/python" 'nvidia-cudnn-cu12==9.10.2.21' ||
        echo 'No compatible cuDNN cache entry; resolving the official PyTorch dependencies.'
fi
install --index-url https://download.pytorch.org/whl/cu126 'torch==2.8.0+cu126' 'torchvision==0.23.0+cu126'
install 'setuptools<81' wheel packaging ninja
# The built DeepSpeed Linux distribution declares NVML after the build step.
install --no-build-isolation -r "$source_tree/xr1/assets/requirements.txt" 'nvidia-ml-py==13.615.71'

# This official binary matches PyTorch 2.8 cxx11 ABI, CUDA 12, and CPython 3.12.
wheel_name='flash_attn-2.8.3+cu12torch2.8cxx11abiTRUE-cp312-cp312-linux_x86_64.whl'
digest='f25da18657a87fc83dc1bfb8b7751b82246e9db355510226b674fd437c34b5fb'
wheel="$cache/wheels/$wheel_name"
if [[ ! -f "$wheel" ]]; then
    part=$(mktemp "$cache/wheels/flash-attn.XXXXXXXX")
    trap 'rm -f "$part"' EXIT
    curl --fail --location --silent --show-error --retry 3 "https://github.com/Dao-AILab/flash-attention/releases/download/v2.8.3/$wheel_name" -o "$part"
    echo "$digest  $part" | sha256sum --check
    mv "$part" "$wheel"
fi
echo "$digest  $wheel" | sha256sum --check
install --no-deps "$wheel"
"$envdir/bin/python" -m dozo.robot_learning.training.publisher runtime "$model_id"
