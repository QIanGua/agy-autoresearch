#!/usr/bin/env bash
set -euo pipefail

# Locate a Node.js >= 22.18 binary even in non-interactive desktop/IDE shells
# where ~/.zshrc (mise/nvm/volta/homebrew) may not be sourced.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_ROOT="${PLUGIN_ROOT:-$(cd "$SCRIPT_DIR/.." && pwd)}"

is_supported_node() {
  local bin="$1"
  [ -x "$bin" ] || return 1
  "$bin" -e 'const [maj, min] = process.versions.node.split(".").map(Number); process.exit(maj > 22 || (maj === 22 && min >= 18) ? 0 : 1);' >/dev/null 2>&1
}

find_node() {
  local candidate
  if command -v node >/dev/null 2>&1; then
    candidate="$(command -v node)"
    if is_supported_node "$candidate"; then
      printf '%s\n' "$candidate"
      return 0
    fi
  fi

  local candidates=(
    "${HOME}/.local/share/mise/shims/node"
    "${HOME}/.volta/bin/node"
    "/opt/homebrew/bin/node"
    "/usr/local/bin/node"
  )
  for candidate in "${candidates[@]}"; do
    if is_supported_node "$candidate"; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done

  if [ -d "${HOME}/.nvm/versions/node" ]; then
    for candidate in $(ls -1d "${HOME}/.nvm/versions/node"/*/bin/node 2>/dev/null | sort -Vr); do
      if is_supported_node "$candidate"; then
        printf '%s\n' "$candidate"
        return 0
      fi
    done
  fi

  return 1
}

NODE_BIN="$(find_node || true)"
if [ -z "$NODE_BIN" ]; then
  echo "ERROR: agy-autoresearch requires Node.js >= 22.18.0 (not found in PATH, mise, nvm, volta, or homebrew)." >&2
  exit 1
fi

if [ $# -lt 1 ]; then
  echo "Usage: $0 <relative-script-path> [args...]" >&2
  exit 1
fi

TARGET="$1"
shift
case "$TARGET" in
  /*) SCRIPT_PATH="$TARGET" ;;
  *)  SCRIPT_PATH="${PLUGIN_ROOT}/${TARGET}" ;;
esac

exec "$NODE_BIN" "$SCRIPT_PATH" "$@"
