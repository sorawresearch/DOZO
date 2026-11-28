#!/usr/bin/env bash
# Called inside the private release candidate. Package installations never target a live venv.
set -euo pipefail
candidate=$1
physical=$2
mode=${3:-install}
[[ "$mode" == install || "$mode" == check ]] || exit 2
cd "$candidate"
export PYTHONDONTWRITEBYTECODE=1 PIP_DISABLE_PIP_VERSION_CHECK=1 PIP_NO_INPUT=1
python=$candidate/runtime/.venv/bin/python
system_python=/usr/bin/python3
host_python=${DOZO_PYTHON:-$system_python}
for parent in "$candidate/runtime" "$candidate/runtime/.venv" "$candidate/bin" "$candidate/tools"; do
  if [[ -L "$parent" ]] || { [[ -e "$parent" ]] && [[ "$(realpath "$parent")" != "$parent" ]]; }; then
    echo "An environment parent resolves outside the research candidate: $parent" >&2; exit 1
  fi
done
if [[ ! -x "$python" ]]; then
  [[ "$mode" == install ]] || exit 1
  "$host_python" -m venv "$candidate/runtime/.venv"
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
  "$python" -I -m pip install -r "$candidate/deploy/research-requirements.txt"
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
  # A minimal Ubuntu interpreter can create an isolated venv without ensurepip.
  # The release-owned pip resolves wheels for the target interpreter and installs only into it.
  "$interpreter" -m venv --without-pip "$fresh"
  "$python" -m pip --python "$fresh/bin/python" install -r "$lock"
  "$fresh/bin/python" -B -c "$probe"
  # pip and venv generate console scripts containing the absolute build directory.
  "$system_python" "$candidate/deploy/deploy_project.py" _rebase-venv "$fresh" "$fresh" "$physical/$rel"
  if [[ -e "$envdir" || -L "$envdir" ]]; then mv -T -- "$envdir" "$fresh.previous"; fi
  if [[ "$rel" == .mujoco-venv ]]; then chmod 755 "$fresh"; fi  # DynamicUser runs Studio.
  mv -T -- "$fresh" "$envdir"
  if [[ -e "$fresh.previous" || -L "$fresh.previous" ]]; then rm -rf -- "$fresh.previous"; fi
}
install_locked_env .mujoco-venv "$host_python" "$candidate/mujoco/requirements.lock.txt" 'import sys; sys.path.insert(0, "mujoco"); import studio; assert studio.mj.MjModel.from_xml_string("<mujoco/>").nq == 0'
install_locked_env tools/scene-usd "$system_python" "$candidate/runtime/dozo/scenes/requirements.lock.txt" 'from pxr import Usd; import PIL, numpy, cv2; assert hasattr(cv2.aruco, "CharucoDetector")'

node_supported() {
  local version
  version=$("$1" --version) || return 1
  "$system_python" "$candidate/runtime/dozo/assistant/node_version.py" "$candidate/configs/assistant/assistant.json" "$version"
}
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

# Upstream packages and their reviewed Git tree are shared across release candidates.
# A successful check reuses the existing installation and performs no network fetch.
if [[ "$mode" == install ]]; then
  PYTHONPATH="$candidate/runtime" "$python" -m dozo.scenes.astra install
else
  PYTHONPATH="$candidate/runtime" "$python" -m dozo.scenes.astra astra-e2e schemas >/dev/null
fi
