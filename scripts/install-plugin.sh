#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
TARGET_DIR="${HOME}/.gemini/config/plugins"
TARGET_LINK="${TARGET_DIR}/agy-autoresearch"

mkdir -p "$TARGET_DIR"
if [ -L "$TARGET_LINK" ] || [ -e "$TARGET_LINK" ]; then
  rm -rf "$TARGET_LINK"
fi
ln -s "$PLUGIN_ROOT" "$TARGET_LINK"

echo "✓ Installed agy-autoresearch plugin -> $TARGET_LINK"
node "$PLUGIN_ROOT/bin/agy-autoresearch.ts" doctor
