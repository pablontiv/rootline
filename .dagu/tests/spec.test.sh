#!/usr/bin/env bash
set -euo pipefail
cd -- "${BASH_SOURCE[0]%/*}/../.."
scratch="$(mktemp -d)"
trap 'rm -rf -- "$scratch"' EXIT
export DAGU_HOME="$scratch/dagu"
grep -Fxq 'EXPERIMENT_INLINE=false' .dagu/lane.env
grep -Fxq 'EXPERIMENT_REPAIR=false' .dagu/lane.env
grep -Fxq 'EXPERIMENT_LIVE_HOST=false' .dagu/lane.env
awk 'found {print} /^---$/ {found=1}' .dagu/rootline.yaml > "$scratch/rootline-attempt.yaml"
cp -- .dagu/tests/rootline-attempt.test.yaml "$scratch/"
dagu test "$scratch/rootline-attempt.yaml"
