#!/usr/bin/env bash
set -euo pipefail

freeze="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../vendor/workflow-kit/cli.mjs"
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
export REPO_ROOT="$tmp/repo" WORKTREE="$tmp/checkout"
export DAGU_DIR="$REPO_ROOT/.dagu/state/runs/current/dagu"
mkdir -p "${DAGU_DIR%/*}" "$WORKTREE/.dagu/bin" "$REPO_ROOT/.dagu/"{worktrees,bin}
printf 'loaded revision\n' > "$REPO_ROOT/.dagu/bin/helper"
chmod +x "$REPO_ROOT/.dagu/bin/helper"
printf 'fetched revision\n' > "$WORKTREE/.dagu/bin/helper"
touch "$REPO_ROOT/.dagu/worktrees/live-checkout"

# A failed copy must leave no final snapshot to skip on retry.
if REPO_ROOT="$tmp/missing" node "$freeze" freeze 2>/dev/null; then exit 1; fi
[[ ! -e "$DAGU_DIR" ]]
node "$freeze" freeze
[[ ! -e "$DAGU_DIR/state" && ! -e "$DAGU_DIR/worktrees" ]]
[[ -x "$DAGU_DIR/bin/helper" && $(<"$DAGU_DIR/bin/helper") == 'loaded revision' ]]
printf 'new loaded revision\n' > "$REPO_ROOT/.dagu/bin/helper"
node "$freeze" freeze
[[ $(<"$DAGU_DIR/bin/helper") == 'loaded revision' ]]
printf 'Workflow snapshot checks passed.\n'
