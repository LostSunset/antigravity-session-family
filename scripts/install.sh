#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TARGET_DIR="${HOME}/.gemini/config/plugins/session-family"

echo "[1/3] Building single-file MCP App UI..."
(
  cd "$REPO_ROOT"
  [ -d node_modules ] || npm install
  npm run build
)

echo "[2/3] Syncing plugin to ${TARGET_DIR}..."
mkdir -p "$TARGET_DIR"
for item in plugin.json mcp_config.json hooks.json package.json README.md assets rules skills server hooks dist node_modules; do
  if [ -e "${REPO_ROOT}/${item}" ]; then
    rm -rf "${TARGET_DIR}/${item}"
    cp -R "${REPO_ROOT}/${item}" "${TARGET_DIR}/${item}"
  fi
done

echo "[3/3] Installed session-family plugin to ${TARGET_DIR}"
