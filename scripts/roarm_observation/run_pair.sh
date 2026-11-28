#!/usr/bin/env bash
# Run a single matched perception experiment. Both decisions are observation-only.
set -euo pipefail
umask 077
here=$(cd "$(dirname "$0")" && pwd)
method=agentic_policy_base
adapter="$here/observe.py"
policy_args=--yellow
if [[ $# -gt 0 ]]; then
    if [[ $# != 4 || $1 != --method || $3 != --adapter || ! -f $4 || ! $2 =~ ^[A-Za-z0-9][A-Za-z0-9._+\ -]{0,59}$ ]]; then
        echo "Usage: run_pair.sh [--method NAME --adapter PYTHON_FILE]" >&2
        exit 2
    fi
    method=$2
    adapter=$4
    policy_args=
fi
out=$(mktemp -d "${TMPDIR:-/tmp}/workcell-pair.XXXXXXXX")
id=$(python3 -c 'import uuid;print(uuid.uuid4().hex)')
research=${DOZO_RESEARCH_ROOT:-/opt/dozo/current}
workcell=${DOZO_WORKCELL_ROOT:-/opt/dozo/current}
for path in "$research" "$workcell"; do
  [[ $path =~ ^/[a-zA-Z0-9._/-]+$ && $path != *..* ]] || { echo "Invalid remote installation root." >&2; exit 2; }
done
hosts=$(python3 "$here/../../web/site_config.py" --station-hosts)
read -r research_host workcell_host <<< "$hosts"
gpu="${DOZO_SSH_USER:-$USER}@$research_host"
arm="${DOZO_SSH_USER:-$USER}@$workcell_host"
jssh(){ ssh -o ControlMaster=auto -o ControlPersist=60 -o "ControlPath=/tmp/dozo-j-$id.sock" "$arm" "$@"; }
gssh(){ ssh -o ControlMaster=auto -o ControlPersist=60 -o "ControlPath=/tmp/dozo-g-$id.sock" "$gpu" "$@"; }
event(){
    local payload='{"motor_commands":0}'
    if [[ $1 == complete ]]; then payload=$(cat "$out/comparison.json"); fi
    if ! printf '%s' "$payload" | jssh "python3 /opt/dozo/src/task_feed.py event '$id' matched '$1' --name 'Localize the yellow block' --method '$method' --domain 'Simulation to hardware observation'"; then
        echo "Could not publish task stage $1" >&2
    fi
}
finish(){
    local code=$?
    trap - EXIT INT TERM
    case "$code" in
        0) event complete ;;
        130|143) event cancelled ;;
        *) event failed ;;
    esac
    return "$code"
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
event capture
remote=$(gssh "mktemp -d '$research/logs/workcell-pair-XXXXXXXX'" )
[[ "$remote" =~ ^"$research"/logs/workcell-pair-[a-zA-Z0-9]+$ ]]
inner=$research/logs/${remote##*/}
python=$research/runtime/.venv/bin/python
echo "Research host evidence: $remote"
echo "Local evidence: $out"
snapshot(){
    jssh "DOZO_ROOT='$workcell' python3 -" <"$here/snapshot.py" | gssh "mkdir '$remote/$1' && tar -xf - -C '$remote/$1'"
}
snapshot reference
cp "$adapter" "$out/adapter.py"
python3 - "$out" "$method" "$id" <<'PYMETA'
import hashlib,json,sys
from pathlib import Path
folder=Path(sys.argv[1])
(folder/"experiment.json").write_text(json.dumps(dict(
    run_id=sys.argv[3], method=sys.argv[2], task="Localize the yellow block",
    adapter_sha256=hashlib.sha256((folder/"adapter.py").read_bytes()).hexdigest())))
PYMETA
COPYFILE_DISABLE=1 tar --no-xattrs -cf - -C "$out" adapter.py experiment.json -C "$here" verify_pair.py render_workcell.py -C "$here/../../jetson/src" scene_geometry.py |
    gssh "cd '$remote' && tar -xf -"
event sim_render
gssh "cd '$remote' && timeout 300 $research/bin/dozo-container '$inner/render_workcell.py' '$inner' >isaac.log 2>&1 && test -s sim/render.json"
event sim_policy
gssh "cd '$remote' && DOZO_ROOT='$research' timeout 180 '$python' adapter.py $policy_args --input sim > sim/result.json"
event sim_verify
gssh "cd '$remote' && '$python' verify_pair.py sim > sim/check.json"
event real_capture
snapshot real
event real_policy
gssh "cd '$remote' && DOZO_ROOT='$research' timeout 180 '$python' adapter.py $policy_args --input real > real/result.json"
event compare
gssh "cd '$remote' && '$python' verify_pair.py real > comparison.json && cat comparison.json" > "$out/comparison.json"
gssh "cd '$remote' && tar -cf - sim/cloud-rgb.jpg real/cloud-rgb.jpg sim/result.json real/result.json sim/render.json" | tar -xf - -C "$out"
if ! COPYFILE_DISABLE=1 tar --no-xattrs -C "$out" -cf - sim/cloud-rgb.jpg real/cloud-rgb.jpg |
    jssh "mkdir -m700 $workcell/captures/tasks/$id && tar -xf - -C $workcell/captures/tasks/$id"; then
    echo "Evidence retained on the research host; task thumbnails unavailable" >&2
fi
cat "$out/comparison.json"
