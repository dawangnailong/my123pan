#!/usr/bin/env bash
# Launch @mozilla/firefox-mcp for this project.
# Requires: node/npx, Firefox >=153, and an external geckodriver binary (<=153;
# Firefox MCP's own webextension tools need >=158 and are not enabled here).
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

# Prefer geckodriver from PATH; fall back to /tmp/geckodriver (this machine).
if ! command -v geckodriver >/dev/null 2>&1; then
  if [ -x /tmp/geckodriver ]; then
    export PATH="/tmp:$PATH"
  else
    echo "warning: geckodriver not found in PATH or /tmp; Selenium may try to download it" >&2
  fi
fi

# Make sure a non-login shell can still find node/npx.
if ! command -v npx >/dev/null 2>&1; then
  for p in "$HOME/.nvm/versions/node/v24.22.2/bin" "$HOME/.nvm/versions/node/v22.22.2/bin"; do
    if [ -x "$p/npx" ]; then export PATH="$p:$PATH"; break; fi
  done
fi

exec npx -y @mozilla/firefox-mcp@0.11.2 \
  --headless \
  --viewport 1440x900 \
  --tool-preset developer \
  --profile-path "$ROOT/.firefox-profile" \
  --start-url "https://yun.123pan.cn/" \
  --log-file "$ROOT/.firefox-mcp/server.log" \
  "$@"
