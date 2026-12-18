#!/usr/bin/env bash
set -euo pipefail
DIR="$(cd -- "${BASH_SOURCE[0]%/*}" && pwd)"
vendor="$DIR/vendor/workflow-kit"

verify() (
  cd -- "$DIR/.."
  version="$(sed -n 's/^KIT_VERSION=//p' "$DIR/lane.env")"
  [[ $version =~ ^a4s@[a-f0-9]{40}$ ]] &&
    cmp -s -- "$vendor/VERSION" <(printf '%s\n' "$version") &&
    sha256sum --quiet --strict -c .dagu/vendor/workflow-kit/SHA256SUMS &&
    test -x "$vendor/bin/pi" || { echo 'Invalid workflow-kit pin, checksums or Pi executable.' >&2; return 69; }
  printf '%s\n' "$version"
)

dagu_checks() {
  local version
  version="$(verify)"
  node "$vendor/cli.mjs" dagu-gate --repo "$DIR/.." --version "$version"
}

case "${1:-all}" in
  verify) verify >/dev/null ;;
  dagu) dagu_checks ;;
  code) exec bash "$DIR/hooks/gate-code.sh" "$1" ;;
  all) bash "$DIR/hooks/gate-code.sh" code; dagu_checks ;;
  *) echo 'Usage: .dagu/gate.sh [all|code|dagu|verify]' >&2; exit 64 ;;
esac
