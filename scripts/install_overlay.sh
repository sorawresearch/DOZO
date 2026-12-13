#!/usr/bin/env bash
# Build the research release in an empty staging directory, or copy the Jetson device service.
set -euo pipefail
repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
role=${1:-}
case "$role" in
  jetson|simulation) ;;
  *) printf 'Usage: %s simulation STAGING_DIRECTORY | jetson [DEVICE_ROOT]\n' "$0" >&2; exit 2 ;;
esac
if [[ "$role" == simulation ]]; then
    # Validate the physical destination before builds or writes. This covers aliases,
    # legacy installations without receipts, and paths nested inside a live tree.
    target=$(python3 - "${2:-}" "$repo" <<'PYTHON'
from pathlib import Path
import sys

def reject(reason):
    raise SystemExit(f"{reason} For research deployment, run python3 scripts/deploy_project.py simulation --stage-only --preserve-owners.")

raw, source = sys.argv[1:]
if not raw:
    reject("The simulation overlay builder requires an explicit empty staging directory.")
target = Path(raw).resolve()
live_paths = {Path("/opt/dozo").resolve()}
markers = ("var/dozo/releases/simulation.json", "var/dozo/auth", "runtime/.venv")
for parent in (target, *target.parents):
    if parent in live_paths or any((parent / marker).exists() or (parent / marker).is_symlink() for marker in markers):
        reject("The staging directory is inside a research installation.")
if target == Path(source).resolve() or (target.exists() and (not target.is_dir() or any(target.iterdir()))):
    reject("Choose a new or empty staging directory separate from the source checkout.")
print(target)
PYTHON
)
fi
# The browser application is published on the research host.
bundle=${DOZO_WORKBENCH_DIST:-"$repo/workbench/dist"}
if [[ "$role" == simulation && ${DOZO_RELEASE_LOCKED_NPM:-0} == 1 ]]; then
    npm --prefix "$repo/workbench" ci
fi
if [[ "$role" == simulation ]] && ! python3 "$repo/workbench/bundle.py" "$bundle"; then
    if [[ -n ${DOZO_WORKBENCH_DIST:-} ]]; then exit 2; fi
    (cd "$repo/workbench" && { [[ ${DOZO_RELEASE_LOCKED_NPM:-0} == 1 ]] || npm ci; } && npm run build)
    python3 "$repo/workbench/bundle.py" "$bundle"
fi
python3 "$repo/web/site_config.py" >/dev/null
case "$role" in
  simulation)
    mkdir -p "$target/bin" "$target/deploy" "$target/var/visualization/live"
    mkdir -p "$target/mujoco/description/meshes" "$target/mujoco/description/urdf"
    mkdir -p "$target/deploy/workcell" "$target/deploy/isaac"
    cp -p "$repo"/simulation/isaac/*.py "$target/deploy/isaac/"
    cp -p "$repo/scripts/roarm_observation/"{observe,render_workcell,verify_pair}.py "$repo/jetson/src/scene_geometry.py" "$target/deploy/workcell/"
    desc="$repo/third_party/roarm_ws/src/roarm_main/roarm_description"
    cp -p "$desc/package.xml" "$target/mujoco/description/"
    cp -R "$desc/meshes/roarm_m3" "$target/mujoco/description/meshes/"
    cp -R "$desc/urdf/roarm_m3" "$target/mujoco/description/urdf/"
    cp -p "$repo"/simulation/mujoco/*.py "$repo/simulation/mujoco/requirements.lock.txt" "$target/mujoco/"
    cp -p "$repo/web/mujoco.html" "$target/var/visualization/live/"
    cp -p "$repo"/simulation/bin/* "$target/bin/"
    find "$repo/simulation/deploy" -maxdepth 1 -type f -exec cp -p {} "$target/deploy/" \;
    # Keep package structure as tracks grow. Only authored runtime files belong in an overlay.
    python3 "$repo/scripts/stage_modules.py" "$target"
    mkdir -p "$target/deploy/plugins/radial-step"
    cp -p "$repo/examples/adapters/radial-step/"{pyproject.toml,setup.cfg,LICENSE,dozo_radial_step.py} "$target/deploy/plugins/radial-step/"
    cp -p "$repo/scripts/"{install_bundled_adapter,provision_gateway_tls,deploy_project,research_backup,research_release_health,research_deploy}.py "$target/deploy/"
    cp -p "$repo/dozo/core/research_components.py" "$target/deploy/"
    cp -p "$repo/scripts/install_research_components.sh" "$target/deploy/"
    cp -p "$repo/dozo/scenes/requirements.lock.txt" "$target/runtime/dozo/scenes/"
    cp -p "$repo/web/site_config.py" "$target/deploy/"
    cp -p "$repo/web/site_config.py" "$target/mujoco/"
    mkdir -p "$target/mujoco/dozo/core"
    cp -p "$repo/dozo/core/"{node_policy,records}.py "$target/mujoco/dozo/core/"
    # Studio has a separate interpreter and cannot fall back to the research package.
    (cd "$target/mujoco" && python3 -IB -c 'import sys; sys.path.insert(0, "."); from dozo.core.node_policy import read_policy')
    cp -p "$repo/scripts/"{check_cuda_training,verify_scene_training,verify_scene_policy}.py "$target/deploy/"
    cp -p "$repo/scripts/roarm_observation/"{collect_tcp,tcp_sample,arm_a_calibration,snapshot}.py "$repo/scripts/roarm_observation/collect_tcp.html" "$repo/jetson/src/scene_geometry.py" "$target/deploy/"
    cp -p "$repo/web/"*.py "$target/deploy/"
    # The research assistant's agent worker runs with Node.js only, outside the public workbench folder.
    (
      cd "$repo/dozo/assistant/runtime"
      if [[ ${DOZO_RELEASE_LOCKED_NPM:-0} == 1 || ! -d node_modules ]]; then npm ci; fi
      npm run build
    )
    worker_dist="$target/runtime/dozo/assistant/runtime/dist"
    mkdir -p "$worker_dist"
    install -m 644 "$repo/dozo/assistant/runtime/dist/"{ra-worker.mjs,ra-worker-licenses.md} "$worker_dist/"
    cp -p "$repo/web/preview.html" "$target/var/visualization/live/index.html"
    ;;
  jetson)
    target=${2:-/opt/dozo/current}
    python3 "$repo/scripts/stage_modules.py" "$target" --station
    mkdir -p "$target/configs/project" "$target/var/telemetry"
    cp -p "$repo/configs/project/site.json" "$target/configs/project/"
    mkdir -p "$target/src" "$target/bin" "$target/environment" "$target/captures/live"
    cp -p "$repo/scripts/roarm_observation/snapshot.py" "$target/src/"
    find "$repo/jetson/src" -maxdepth 1 -type f -exec cp -p {} "$target/src/" \;
    find "$repo/jetson/bin" -maxdepth 1 -type f -exec cp -p {} "$target/bin/" \;
    cp -p "$repo/web/"{workbench_http,workbench_project,site_config,telemetry_archive,host_io,access_gateway,lab_tls,security_policy}.py "$target/src/"
    cp -p "$repo"/jetson/environment/* "$target/environment/"
    cp -p "$repo/web/preview_server.py" "$target/src/preview_server.py"
    ;;
esac
mkdir -p "$target/environment" "$target/docs" "$target/configs/project"
cp -p "$repo/configs/project/site.example.yaml" "$target/configs/project/"
cp -p "$repo/"{LICENSE,THIRD_PARTY.md} "$target/"
cp -p "$repo/configs/project/"{security,resource-access,versions}.json "$target/configs/project/"
if [[ "$role" == simulation ]]; then cp -p "$repo/web/access-requirements.txt" "$target/deploy/"; fi
# Both roles install the linked operator chapters. Keep project plans and local notes out.
cp -p "$repo"/docs/{architecture,configuration,site-setup,project-operations,foundation-training,gateway-https,roarm-observation,scene-studio,world-transfer,photo-reconstruction,world-learning,physical-station,integrations,inference-adapters}.{en,zh-CN}.md "$target/docs/"
cp -p "$repo"/docs/{agent-deployment,compute,data-training,experiment-records,grasp-protocol,mujoco-grasp,research,research-config,research-assistant,arena-ingestion,robot-benchmarks,rsi,studies,training-benchmarks,workbench}.{en,zh-CN}.md "$target/docs/"
cp -p "$repo"/docs/{deployment,monitoring-metrics,monitoring-metrics.zh-CN,contributing.zh-CN,deployment-guide.zh-CN,jetson-monitor,remote-access,source-map}.md "$target/docs/"
cp -R "$repo/docs/handbook" "$target/docs/"
python3 "$repo/scripts/export_guides.py" "$target/docs"
python3 "$repo/scripts/stage_modules.py" "$target" --units "$role"
if [[ "$role" == jetson ]]; then
    printf 'Copied the workcell device service and configuration to %s.\n' "$target"
    printf 'On the Jetson, run %s/bin/install-workcell-review as the workcell service account to install the task feed and desktop review link.\n' "$target"
    exit 0
fi
mkdir -p "$target/workbench"
# Pin the entry page before copying its immutable assets. A concurrent rebuild
# must never publish an index whose referenced JavaScript or CSS is missing.
next_index=$(mktemp "$target/workbench/.index.XXXXXXXX")
trap 'rm -f "$next_index"' EXIT
install -m 644 "$bundle/index.html" "$next_index"
python3 - "$next_index" "$bundle" <<'PYTHON'
from html.parser import HTMLParser
import json
from pathlib import Path
import shutil
import sys

index = Path(sys.argv[1])
bundle = Path(sys.argv[2])
for name in json.loads((bundle / "bundle.json").read_bytes())["files"]:
    if name != "index.html":
        target = index.parent / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(bundle / name, target)

class EntryAssets(HTMLParser):
    def handle_starttag(self, tag, attrs):
        for key, value in attrs:
            if key in {"src", "href"} and value and value.startswith("/workbench/assets/"):
                asset = index.parent / value.removeprefix("/workbench/")
                if not asset.is_file() or not asset.stat().st_size:
                    raise SystemExit(f"Missing built asset {asset.name}")
EntryAssets().feed(index.read_text())
PYTHON
cp -p "$bundle/bundle.json" "$target/workbench/bundle.json"
mv "$next_index" "$target/workbench/index.html"
python3 "$repo/workbench/bundle.py" "$target/workbench"
printf 'Prepared the research overlay in %s. See docs/project-operations.en.md for publication.\n' "$target"
