#!/usr/bin/env bash
set -euo pipefail
hook="$(cd -- "${BASH_SOURCE[0]%/*}/../hooks" && pwd)/gate-code.sh"
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
export PATH="$tmp/tools:$PATH"
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export VALIDATED_BASE CANDIDATE RUN_DIR="$tmp/run"
unset BASE_COMMIT ATTEMPT_DIR

mkdir -p "$tmp/tools" "$tmp/repo"
cd -- "$tmp/repo"
git init -q
git -c user.name=Fixture -c user.email=fixture@example.invalid commit -q --allow-empty -m base
VALIDATED_BASE="$(git rev-parse HEAD)"
commit() { git add --all && git -c user.name=Fixture -c user.email=fixture@example.invalid commit -q -m fixture; }
mkdir -p cmd/rootline
touch cmd/rootline/example.go
commit
CANDIDATE="$(git rev-parse HEAD)"

cat > "$tmp/tools/nix" <<'SH'
#!/usr/bin/env bash
[[ $* == 'eval --offline --raw nixpkgs#gcc.outPath' ]] || exit 97
printf '%s\n' "$FIXTURE_GCC"
SH
chmod +x "$tmp/tools/nix"
export FIXTURE_GCC="$tmp/missing"
assert_status() {
  local expected=$1 status=0
  bash "$hook" || status=$?
  [[ $status == "$expected" ]]
  [[ -z $(git status --porcelain) ]]
}

assert_status 69
export FIXTURE_GCC="$tmp/compiler"
mkdir -p "$FIXTURE_GCC/bin"
cat > "$FIXTURE_GCC/bin/gcc" <<'SH'
#!/usr/bin/env bash
cat >/dev/null
SH
chmod +x "$FIXTURE_GCC/bin/gcc"
assert_status 10

mkdir -p docs .agents/skills/rootline
touch docs/command.md .agents/skills/rootline/SKILL.md
commit
CANDIDATE="$(git rev-parse HEAD)"
cat > "$tmp/tools/gofmt" <<'SH'
#!/usr/bin/env bash
printf 'cmd/rootline/example.go\n'
SH
chmod +x "$tmp/tools/gofmt"
assert_status 10

printf '#!/usr/bin/env bash\nexit 0\n' > "$tmp/tools/gofmt"
cat > "$tmp/tools/go" <<'SH'
#!/usr/bin/env bash
case "$*" in
  'mod tidy -diff') exit 0 ;;
  'test ./... -race -timeout=0') exit 1 ;;
  *) exit 97 ;;
esac
SH
printf '#!/usr/bin/env bash\nexit 0\n' > "$tmp/tools/golangci-lint"
chmod +x "$tmp/tools/go" "$tmp/tools/golangci-lint"
assert_status 10
