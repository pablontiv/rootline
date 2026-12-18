#!/usr/bin/env bash
set -Eeuo pipefail
umask 0022
trap 'echo "Code gate infrastructure error at line $LINENO." >&2; exit 69' ERR

unavailable() {
  echo "$*" >&2
  exit 69
}

reject() {
  echo "$*" >&2
  exit 10
}

# For tools that distinguish findings from operational errors, use their
# dedicated finding code. Go checks use 1 for source and test failures.
check() {
  local finding=$1 status=0
  shift
  printf '==>' >&2
  printf ' %q' "$@" >&2
  printf '\n' >&2
  "$@" || status=$?
  case "$status" in
    0) return 0 ;;
    "$finding") reject "Candidate check failed: $*" ;;
    *) unavailable "Could not run candidate check (exit $status): $*" ;;
  esac
}

for tool in git go gofmt golangci-lint nix sh gitleaks jq env cat mkdir mktemp realpath rm; do
  command -v "$tool" >/dev/null || unavailable "Required tool unavailable: $tool"
done

repo_root="$(git rev-parse --show-toplevel)"
cd -- "$repo_root"
base="$(git rev-parse --verify "${VALIDATED_BASE:-${BASE_COMMIT:-origin/${BASE:-master}}}^{commit}")"
head="$(git rev-parse --verify HEAD)"
[[ -z ${CANDIDATE:-} || $CANDIDATE == "$head" ]] || unavailable 'HEAD differs from the validated candidate.'
git merge-base --is-ancestor "$base" "$head" || unavailable 'The candidate is not based on the validated base.'
candidate_status="$(git status --porcelain)"
[[ -z $candidate_status ]] || reject 'The candidate must be committed and clean.'

scratch="$(mktemp -d /tmp/rootline-code-gate.XXXXXXXX)"
trap 'rm -rf -- "$scratch" || exit 69' EXIT
RUN_DIR="$(realpath -m -- "${ATTEMPT_DIR:-${RUN_DIR:-$scratch}}")"
case "$RUN_DIR/" in
  "$repo_root/"*) unavailable 'The code gate needs a run directory outside the checkout.' ;;
esac
mkdir -p -- "$RUN_DIR/bin"
OUT_BIN="$RUN_DIR/bin/rootline"

gcc_path="$(nix eval --offline --raw nixpkgs#gcc.outPath)" || unavailable 'Could not resolve gcc from the offline Nix store.'
[[ -n $gcc_path && -x $gcc_path/bin/gcc ]] || unavailable 'The offline Nix gcc is unavailable.'
export CC="$gcc_path/bin/gcc"
export CGO_ENABLED=1
printf 'int main(void) { return 0; }\n' |
  "$CC" -x c - -o "$scratch/compiler-probe" || unavailable 'The offline Nix gcc could not compile and link.'

# Mirror the pre-push parity rules using Git's diff status directly.
changed() {
  local status=0
  git diff --quiet --no-renames "$base" "$head" -- "$@" || status=$?
  case "$status" in
    0) return 1 ;;
    1) return 0 ;;
    *) unavailable 'Could not inspect the candidate diff.' ;;
  esac
}

if changed cmd/rootline/; then
  changed docs/ README.md CLAUDE.md || reject 'CLI changes require a docs update.'
  changed .agents/skills/rootline/ || reject 'CLI changes require a Rootline skill update.'
fi
if changed .github/ .goreleaser.yml install.sh install.ps1 Justfile go.mod; then
  changed README.md docs/ CLAUDE.md CHANGELOG.md || reject 'CI, installer, or build changes require a docs update.'
fi

check 2 gofmt -l . > "$scratch/gofmt.out"
[[ ! -s $scratch/gofmt.out ]] || reject "Go files need formatting: $(<"$scratch/gofmt.out")"
# Compare tidy output without rewriting files in the committed checkout.
check 1 go mod tidy -diff
check 10 golangci-lint run --issues-exit-code 10
check 1 go test ./... -race -timeout=0
check 1 go test ./... -timeout=0 -coverprofile="$RUN_DIR/coverage.out"
check 1 go run github.com/pablontiv/picokit/cmd/pkcov check -profile "$RUN_DIR/coverage.out"
check 1 sh tests/installers/install-sh-test.sh
check 10 gitleaks git --no-banner --redact --exit-code=10 --log-opts="$base..HEAD"
check 1 go build -o "$OUT_BIN" ./cmd/rootline
check 1 "$OUT_BIN" validate --all docs/roadmap/ > "$RUN_DIR/roadmap-validation.log"

# Mirror the candidate CI validation fixture with independent runtime state.
mkdir -p "$scratch"/{fixture,work,home,config,cache,data,state,tmp}
cat > "$scratch/fixture/.stem" <<'STEM'
version: 2
root: true
scope:
  match: "*.md"
schema:
  title:
    type: string
    required: true
STEM
cat > "$scratch/fixture/record.md" <<'RECORD'
---
title: Candidate validation fixture
---
# Candidate validation fixture
RECORD

run_candidate() (
  cd -- "$scratch/work" || return 69
  env -i PATH=/usr/bin:/bin HOME="$scratch/home" TMPDIR="$scratch/tmp" \
    XDG_CONFIG_HOME="$scratch/config" XDG_CACHE_HOME="$scratch/cache" \
    XDG_DATA_HOME="$scratch/data" XDG_STATE_HOME="$scratch/state" "$OUT_BIN" "$@"
)
check 1 run_candidate --version
check 1 run_candidate validate --all "$scratch/fixture" > "$scratch/validation.json"
# Check the report independently of the command's exit status.
check 1 jq -eRs '
  try (fromjson |
    .version == 2 and .kind == "rootline/validate-batch" and
    (.summary | .total == 1 and .valid == 1 and .invalid == 0) and
    all(.structural[]; .errors | length == 0) and
    all(.stem_health[], .notices[]; .severity != "error")
  ) catch false
' "$scratch/validation.json"
candidate_status="$(git status --porcelain)"
[[ -z $candidate_status ]] || reject 'A code check changed the candidate checkout.'
