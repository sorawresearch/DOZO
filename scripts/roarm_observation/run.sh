#!/usr/bin/env bash
# Run from a workstation that can reach both hosts over SSH.
set -euo pipefail
umask 077
here=$(cd "$(dirname "$0")" && pwd)
out=$(mktemp -d "${TMPDIR:-/tmp}/roarm-observation.XXXXXXXX")
mode=()
task_mode=observe
task_metadata=""
case "${1:-}" in
    --arm-a-preview) mode=(--arm-a-preview); task_mode=preview ;;
    --agentic-arm-a)
        task_mode=agentic_grounding
        task_metadata="--name 'Arm A: locate the yellow block' --method agentic_policy_base --domain 'Hardware observation'"
        ;;
    "") ;;
    *) echo "Usage: run.sh [--agentic-arm-a | --arm-a-preview]" >&2; exit 2 ;;
esac
research=${DOZO_RESEARCH_ROOT:-/opt/dozo/current}
workcell=${DOZO_WORKCELL_ROOT:-/opt/dozo/current}
for path in "$research" "$workcell"; do
  [[ $path =~ ^/[a-zA-Z0-9._/-]+$ && $path != *..* ]] || { echo "Invalid remote installation root." >&2; exit 2; }
done
hosts=$(python3 "$here/../../web/site_config.py" --station-hosts)
read -r research_host workcell_host <<< "$hosts"
gpu="${DOZO_SSH_USER:-$USER}@$research_host"
jetson="${DOZO_SSH_USER:-$USER}@$workcell_host"
run_id=$(python3 -c 'import uuid; print(uuid.uuid4().hex)')
feed=$workcell/src/task_feed.py
# Each host can reuse an existing operator SSH session or open one for this run.
jssh() {
    ssh -o ControlMaster=auto -o "ControlPath=${DOZO_WORKCELL_SSH_SOCKET:-/tmp/dozo-j-$run_id.sock}" -o ControlPersist=60 "$jetson" "$@"
}
gssh() {
    ssh -o ControlMaster=auto -o "ControlPath=${DOZO_RESEARCH_SSH_SOCKET:-/tmp/dozo-g-$run_id.sock}" -o ControlPersist=60 "$gpu" "$@"
}
notify() {
    if ! PYTHONPATH="$here/../../web" python3 "$here/../../jetson/src/task_feed.py" summary "$out" |
        jssh "DOZO_ROOT='$workcell' python3 '$feed' event '$run_id' '$task_mode' '$1' $task_metadata"; then
        echo "Task feed unavailable for stage $1" >&2
    fi
}
finish() {
    local code=$?
    trap - EXIT INT TERM
    case "$code" in
        0) notify complete ;;
        130|143) notify cancelled ;;
        *) notify failed ;;
    esac
    return "$code"
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
notify capture
echo "Workbench task: $run_id"
echo "Local observation: $out"
jssh "DOZO_ROOT='$workcell' python3 -" < "$here/snapshot.py" | tar -xf - -C "$out"
cp "$here/observe.py" "$here/check_depth.py" "$out/"
cp "$here/../../jetson/src/arm_a_probe.py" "$here/../../jetson/src/scene_geometry.py" "$here/hover_preview.py" "$here/arm_a_calibration.py" "$out/"
notify model
remote=$(gssh "mktemp -d '$research/logs/roarm-observation-XXXXXXXX'" )
[[ "$remote" =~ ^"$research"/logs/roarm-observation-[a-zA-Z0-9]+$ ]]
echo "Research host observation: $remote"
# Send only the files produced for this run.
COPYFILE_DISABLE=1 tar --no-xattrs -C "$out" -cf - observe.py check_depth.py arm_a_probe.py scene_geometry.py hover_preview.py arm_a_calibration.py capture.json monitor-status.json cloud-meta.json cloud-rgb.jpg cloud.ply |
    gssh "tar -xf - -C '$remote'"
if [[ $task_mode == agentic_grounding ]]; then
    gssh "cd $research/runtime && DOZO_ROOT='$research' timeout 180 .venv/bin/python -m dozo.robot_learning.policies.agentic_robotics.workcell_observation --snapshot '$remote' --arm-id arm_A --target 'yellow block'" > /dev/null
    gssh "tar -cf - -C '$remote' result.json turns.jsonl" | tar -xf - -C "$out"
    if [[ $(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["selected_tool"])' "$out/result.json") == hold ]]; then
        cat "$out/result.json"
        notify hold
        exit 0
    fi
else
    gssh "cd '$remote' && DOZO_ROOT='$research' timeout 180 $research/runtime/.venv/bin/python observe.py ${mode[*]:-} > result.json && cat result.json" > "$out/result.json"
fi
cat "$out/result.json"
notify depth
gssh "cd '$remote' && $research/runtime/.venv/bin/python check_depth.py > depth.json && cat depth.json" > "$out/depth.json"
cat "$out/depth.json"

if [[ $task_mode == preview || $task_mode == agentic_grounding ]]; then
    notify hover_preview
    gssh "cd '$remote' && $research/runtime/.venv/bin/python hover_preview.py > hover.json && cat hover.json" > "$out/hover.json"
    cat "$out/hover.json"
fi
