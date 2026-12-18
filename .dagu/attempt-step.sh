#!/usr/bin/env bash
# Dagu consumes JSON outputs for normal candidate outcomes. Only infrastructure
# failures fail the step; base_moved and rejection are finalized by attempt finish.
set -euo pipefail
rc=0
node "$DAGU_DIR/vendor/workflow-kit/cli.mjs" attempt "$@" \
  --lane "$DAGU_DIR/lane.env" --lane-path "$DAGU_DIR" --run-id "$RUN_ID" \
  --attempt-id "$ATTEMPT_ID" --max-attempts "$MAX_ATTEMPTS" || rc=$?

# Retain the latest evidence in Dagu's root artifacts UI as well as the
# authoritative per-attempt archives. Neither location is a Pi session grant.
if [[ -n ${ROOT_ARTIFACTS:-} ]]; then
  logs=()
  case "$1" in
    begin) logs=(gate.log diff.md qa.log ci.log) ;;
    inspect) logs=(gate.log diff.md) ;;
    install|gate) logs=(gate.log) ;;
    verify-qa) logs=(qa.log) ;;
    deliver) logs=(ci.log) ;;
  esac
  dir="${DAGU_DIR%/*}/attempts/$ATTEMPT_ID"
  mkdir -p -- "$ROOT_ARTIFACTS"
  for log in "${logs[@]}"; do
    if [[ -f $dir/$log ]]; then cp --remove-destination -- "$dir/$log" "$ROOT_ARTIFACTS/$log"; fi
  done
fi
case "$rc" in
  10|11) exit 0 ;;
  *) exit "$rc" ;;
esac
