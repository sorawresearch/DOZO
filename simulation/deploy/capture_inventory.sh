#!/usr/bin/env bash
# Collect diagnostics only when an operator requests them. Keep host identity local.
set -euo pipefail
umask 077
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
evidence=${1:-"$root/private/inventory"}
mkdir -p "$evidence"
{
  date -Is
  uname -srvmo
  cat /etc/os-release
  lscpu
  free -h
  for tool in nvidia-smi nvcc node docker; do
    if command -v "$tool" >/dev/null; then "$tool" --version || true; fi
  done
} > "$evidence/system.txt" 2>&1
"${DOZO_UV:-$(command -v uv || echo "$HOME/.local/bin/uv")}" pip freeze --python "$root/runtime/.venv/bin/python" > "$evidence/python.txt"
printf 'Saved the private inventory to %s.\n' "$evidence"
