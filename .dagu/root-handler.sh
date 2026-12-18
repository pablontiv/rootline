#!/usr/bin/env bash
set -euo pipefail

# Handlers must work before a snapshot exists and without any step outputs.
# Use the frozen kit when possible. Cleanup recovers the reservation by run ID.
lane="$DAGU_DIR"
if [[ ! -f $lane/vendor/workflow-kit/cli.mjs ]]; then
  lane="$BOOTSTRAP"
  bash "$lane/gate.sh" verify
fi
unset ISSUE_NUM
if [[ $1 == infrastructure && ${REQUESTED_ISSUE:-} =~ ^[1-9][0-9]*$ && ! -f ${DAGU_DIR%/*}/reservation.json ]]; then
  export ISSUE_NUM="$REQUESTED_ISSUE"
fi
exec node "$lane/vendor/workflow-kit/cli.mjs" "$ENGINE" "$@" --lane "$lane/lane.env" --lane-path "$lane"
