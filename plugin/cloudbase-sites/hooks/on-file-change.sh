#!/usr/bin/env bash
# Compatibility entry for hosts that still call the original shell hook.
command -v node >/dev/null 2>&1 || exit 0
HOOK_DIR="$(cd "$(dirname "$0")" && pwd)" || exit 0
exec node "$HOOK_DIR/on-file-change.mjs"
