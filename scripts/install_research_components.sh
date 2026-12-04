#!/usr/bin/env bash
# Called inside the private release candidate. Package installations never target a live venv.
set -euo pipefail
candidate=$1
physical=$2
mode=${3:-install}
[[ "$mode" == install || "$mode" == check ]] || exit 2
cd "$candidate"
# The protected candidate carries the same selection during installation and later verification.
selected=$(/usr/bin/python3 -I -B - "$candidate" <<'PYTHON'
from pathlib import Path
import sys
sys.path.insert(0, str(Path(sys.argv[1]) / "runtime/dozo/core"))
from research_components import installed
print(",".join(installed(sys.argv[1])))
PYTHON
)
has_component() { [[ ",$selected," == *",$1,"* ]]; }
export PYTHONDONTWRITEBYTECODE=1 UV_NO_CONFIG=1 UV_NO_PROGRESS=1
python=$candidate/runtime/.venv/bin/python
system_python=/usr/bin/python3  # Runs the release's stdlib-only maintenance scripts; never hosts an environment.
# uv owns every interpreter and environment. Its Pythons live beside the release, outside /home,
# so the sandboxed Studio service can read the interpreter behind .mujoco-venv.
uv=${DOZO_UV:-$(command -v uv || echo "$HOME/.local/bin/uv")}
[[ -x "$uv" ]] || { echo "Install uv for this account (https://docs.astral.sh/uv/) or set DOZO_UV." >&2; exit 1; }
export DOZO_UV=$uv  # The world-transfer installer below uses the same uv.
export UV_PYTHON_INSTALL_DIR=${UV_PYTHON_INSTALL_DIR:-$(dirname "$physical")/dozo-python}
python_request=${DOZO_PYTHON:-3.12}
if [[ "$mode" == install ]]; then "$uv" python install --quiet "$python_request" >&2; fi
host_python=$("$uv" python find --managed-python "$python_request") || { echo "uv has no Python $python_request in $UV_PYTHON_INSTALL_DIR." >&2; exit 1; }
for parent in "$candidate/runtime" "$candidate/runtime/.venv" "$candidate/bin" "$candidate/tools"; do
  if [[ -L "$parent" ]] || { [[ -e "$parent" ]] && [[ "$(realpath "$parent")" != "$parent" ]]; }; then
    echo "An environment parent resolves outside the research candidate: $parent" >&2; exit 1
  fi
done
if [[ ! -x "$python" ]]; then
  [[ "$mode" == install ]] || exit 1
  "$uv" venv --quiet --python "$host_python" "$candidate/runtime/.venv"
fi
"$python" -I - "$candidate/runtime/.venv" <<'PYTHON'
from pathlib import Path
import sys, sysconfig
expected = Path(sys.argv[1])
if Path(sys.prefix).resolve() != expected or not Path(sysconfig.get_path("purelib")).resolve().is_relative_to(expected):
    raise SystemExit("Research Python must use the release candidate's own virtual environment and site-packages.")
PYTHON
# Development and deployed research workers use the same direct dependency pins.
if [[ "$mode" == install ]]; then
  "$uv" pip install --quiet --python "$python" -r "$candidate/deploy/research-requirements.txt"
else
  "$python" -B - "$candidate/deploy/access-requirements.txt" "$candidate/deploy/research-requirements.txt" <<'PYTHON'
from importlib.metadata import version
from pathlib import Path
import sys
for filename in sys.argv[1:]:
    for line in Path(filename).read_text().splitlines():
        package, wanted = line.split("==")
        if version(package) != wanted:
            raise SystemExit(1)
PYTHON
fi
"$python" -B -c 'import h5py, numpy, PIL, scipy'
# Existing non-core environments may share files with the running installation. Replace a
# missing or outdated environment as a directory; never run pip against its shared inodes.
install_locked_env() {
  local rel=$1 interpreter=$2 lock=$3 probe=$4 envdir="$candidate/$1"
  if [[ -x "$envdir/bin/python" ]] && "$envdir/bin/python" -B - "$lock" "$probe" <<'PY'
from importlib.metadata import version
from pathlib import Path
import sys
for line in Path(sys.argv[1]).read_text().splitlines():
    package, wanted = line.split("==")
    if version(package) != wanted:
        raise SystemExit(1)
exec(sys.argv[2])
PY
  then return; fi
  [[ "$mode" == install ]] || return 1
  local fresh
  mkdir -p "$(dirname "$envdir")"
  fresh=$(mktemp -d "$(dirname "$envdir")/.dozo-env.XXXXXXXX")
  # uv resolves wheels for the target interpreter and installs only into the fresh environment.
  "$uv" venv --quiet --python "$interpreter" "$fresh"
  "$uv" pip install --quiet --python "$fresh/bin/python" -r "$lock"
  "$fresh/bin/python" -B -c "$probe"
  # Console scripts and activation files contain the absolute build directory.
  "$system_python" "$candidate/deploy/deploy_project.py" _rebase-venv "$fresh" "$fresh" "$physical/$rel"
  if [[ -e "$envdir" || -L "$envdir" ]]; then mv -T -- "$envdir" "$fresh.previous"; fi
  if [[ "$rel" == .mujoco-venv ]]; then chmod 755 "$fresh"; fi  # DynamicUser runs Studio.
  mv -T -- "$fresh" "$envdir"
  if [[ -e "$fresh.previous" || -L "$fresh.previous" ]]; then rm -rf -- "$fresh.previous"; fi
}
if has_component studio; then
  install_locked_env .mujoco-venv "$host_python" "$candidate/mujoco/requirements.lock.txt" 'import sys; sys.path.insert(0, "mujoco"); import studio; assert studio.mj.MjModel.from_xml_string("<mujoco/>").nq == 0'
fi
if has_component usd; then
  install_locked_env tools/scene-usd "$host_python" "$candidate/runtime/dozo/scenes/requirements.lock.txt" 'from pxr import Usd; import PIL, numpy, cv2; assert hasattr(cv2.aruco, "CharucoDetector")'
fi

node_supported() {
  local version
  version=$("$1" --version) || return 1
  "$system_python" "$candidate/runtime/dozo/assistant/node_version.py" "$candidate/configs/assistant/assistant.json" "$version"
}
install_assistant() {
  node=
  for executable in "$candidate/bin/node" "$(command -v node || true)"; do
    if [[ -x "$executable" ]] && node_supported "$executable"; then
      node=$executable; break
    fi
  done
  if [[ "$mode" == check ]]; then
    [[ "$node" == "$candidate/bin/node" ]] || exit 1
  elif [[ -z "$node" ]]; then
    # Download the exact standalone Node binary and check the publisher's SHA-256 list.
    version=v22.23.1
    archive="node-$version-linux-x64.tar.xz"
    download=$(mktemp -d)
    trap 'rm -rf -- "$download"' EXIT
    for name in SHASUMS256.txt "$archive"; do
      curl --fail --silent --show-error --location --proto '=https' "https://nodejs.org/dist/$version/$name" -o "$download/$name"
    done
    (cd "$download" && awk -v file="$archive" '$2 == file { print; found=1 } END { exit !found }' SHASUMS256.txt | sha256sum -c -)
    tar -xOJf "$download/$archive" "node-$version-linux-x64/bin/node" > "$download/node"
    install -m 755 "$download/node" "$candidate/bin/.dozo-node-new"
    mv -Tf -- "$candidate/bin/.dozo-node-new" "$candidate/bin/node"
  elif [[ "$node" != "$candidate/bin/node" ]]; then
    ln -s -- "$node" "$candidate/bin/.dozo-node-new"
    mv -Tf -- "$candidate/bin/.dozo-node-new" "$candidate/bin/node"
  fi
  node_supported "$candidate/bin/node"
  "$candidate/bin/node" --check "$candidate/runtime/dozo/assistant/runtime/dist/ra-worker.mjs"
}
if has_component assistant; then install_assistant; fi

# Upstream packages and their reviewed Git tree are shared across release candidates.
# A successful check reuses the existing installation and performs no network fetch.
if ! has_component astra; then exit 0; fi
if [[ "$mode" == install ]]; then
  PYTHONPATH="$candidate/runtime" "$python" -m dozo.scenes.astra install
else
  PYTHONPATH="$candidate/runtime" "$python" -m dozo.scenes.astra astra-e2e schemas >/dev/null
fi
