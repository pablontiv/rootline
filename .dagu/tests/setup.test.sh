#!/usr/bin/env bash
set -euo pipefail
dir="$(cd -- "${BASH_SOURCE[0]%/*}/.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
export DAGU_HOME="$tmp/dagu"
unset DAGU_DAGS_DIR
link="$DAGU_HOME/dags/rootline.yaml"
setup() { node "$dir/setup.mjs"; }

setup
[[ $(readlink "$link") == "$dir/rootline.yaml" ]]
output="$(setup)"
[[ -z $output ]]
[[ ! -e $DAGU_HOME/dags/rootline-experiment.yaml && ! -L $DAGU_HOME/dags/rootline-experiment.yaml ]]

rm -- "$link"
printf 'foreign\n' > "$link"
if setup; then exit 1; fi
[[ ! -L $link && $(<"$link") == foreign ]]

rm -- "$link"
ln -s "$tmp/foreign.yaml" "$link"
if setup; then exit 1; fi
[[ $(readlink "$link") == "$tmp/foreign.yaml" ]]

export DAGU_DAGS_DIR="$tmp/custom"
setup
[[ $(readlink "$DAGU_DAGS_DIR/rootline.yaml") == "$dir/rootline.yaml" ]]
