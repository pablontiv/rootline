#!/usr/bin/env bash
set -euo pipefail

prune="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../vendor/workflow-kit/cli.mjs"
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
state="$tmp/state"
mkdir -p "$tmp/bin" "$tmp/outside"
for bucket in runs pi; do
  mkdir -p "$state/$bucket/"{current,older-active,retryable,expired}
  ln -s "$tmp/outside" "$state/$bucket/symlink"
  touch "$state/$bucket/notes"
done
touch "$state/t3-thread-issue-42" "$tmp/outside/keep"
mkdir "$state/reservations"
printf 'current\n' >"$state/reservations/1"
printf 'older-active\n' >"$state/reservations/2"
printf 'expired\n' >"$state/reservations/3"
printf 'retryable\n' >"$state/reservations/4"

real_dagu="$(command -v dagu)"
export DAGU_BIN="$tmp/bin/dagu" TEST_HISTORY="$tmp/history.json" TEST_STORE="$tmp/store"
mkdir -p "$TEST_STORE/rootline/dag-runs/2026/01/02/"{dag-run_20260102_000000Z_older-active,dag-run_20260102_000001Z_current}
mkdir -p "$TEST_STORE/rootline/dag-runs/dag-run_20260101_000000Z_retryable"
cat > "$tmp/bin/dagu" <<'EOF'
#!/usr/bin/env bash
set -eu
case "$*" in
  '--context local config') printf 'DAG runs:                 %s\n' "$TEST_STORE" ;;
  '--context local history rootline --from 1970-01-01 --limit 1000 --format json') cat "$TEST_HISTORY" ;;
  *) exit 1 ;;
esac
EOF
chmod +x "$tmp/bin/dagu"

sweep() { node "$prune" prune "$state" rootline current; }
assert_expired_present() {
  [[ -d "$state/runs/expired" && -d "$state/pi/expired" && -f "$state/reservations/3" ]]
}

# Missing current or older IDs, truncated history, malformed data and a
# failed lookup must leave both buckets intact.
for history in '[{"dagRunId":"old"}]' '[{"dagRunId":"current"}]' '[{"dagRunId":"current"}, {}]' 'invalid'; do
  printf '%s\n' "$history" > "$TEST_HISTORY"
  if sweep; then exit 1; fi
  assert_expired_present
done
jq -n '[range(1000) | {dagRunId: "current"}]' > "$TEST_HISTORY"
if sweep; then exit 1; fi
assert_expired_present
rm -- "$TEST_HISTORY"
if sweep; then exit 1; fi
assert_expired_present

printf '%s\n' '[{"dagRunId":"current","status":"running"},
  {"dagRunId":"older-active","status":"running"},
  {"dagRunId":"retryable","status":"failed"}]' > "$TEST_HISTORY"
sweep & first=$!
sweep & second=$!
wait "$first"
wait "$second"
sweep
for bucket in runs pi; do
  for id in current older-active retryable; do
    [[ -d "$state/$bucket/$id" ]]
  done
  [[ ! -e "$state/$bucket/expired" && -L "$state/$bucket/symlink" && -f "$state/$bucket/notes" ]]
done
[[ -f "$state/t3-thread-issue-42" && -f "$tmp/outside/keep" ]]
[[ -f "$state/reservations/1" && -f "$state/reservations/2" && -f "$state/reservations/4" && ! -e "$state/reservations/3" ]]

# A symlinked bucket must not expose its target to deletion.
mkdir "$tmp/outside/expired"
mv -- "$state/pi" "$tmp/real-pi"
ln -s "$tmp/outside" "$state/pi"
if sweep; then exit 1; fi
[[ -d "$tmp/outside/expired" ]]

# Exercise the real CLI against the experiment layout across date partitions.
# Move a genuine run outside the default 30-day window without changing the clock.
export DAGU_HOME="$tmp/dagu" DAGU_BIN="$real_dagu"
dag="$DAGU_HOME/dags/retention-fixture.yaml"
real_state="$tmp/real-state/experiment"
mkdir -p "${dag%/*}" "$real_state/runs/"{current,older,expired}/pi/runner "$tmp/real-state/runs/expired"
{
  printf 'hist_retention_days: 365\nshell: bash\nsteps:\n  - id: noop\n    run: "true"\n'
  printf '  - id: sweep\n    run: |\n      node %q prune %q retention-fixture "$DAG_RUN_ID"\n' "$prune" "$real_state"
} > "$dag"
"$real_dagu" --context local start --quiet --only noop --run-id older "$dag"
store="$DAGU_HOME/data/dag-runs/retention-fixture/dag-runs"
older_record="$(find "$store" -type d -name 'dag-run_*_older')"
older_day="$(date -u -d '60 days ago' +%Y/%m/%d)"
mkdir -p "$store/$older_day"
mv -- "$older_record" "$store/$older_day/dag-run_${older_day//\//}_000000Z_older"
"$real_dagu" --context local start --quiet --only sweep --run-id current "$dag"
[[ -d "$real_state/runs/current/pi/runner" && -d "$real_state/runs/older/pi/runner" ]]
[[ ! -e "$real_state/runs/expired" && -d "$tmp/real-state/runs/expired" ]]
printf 'Delivery and experiment state retention checks passed.\n'
