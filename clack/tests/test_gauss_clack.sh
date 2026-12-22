#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
unset GAUSS_TRANSCRIPT GAUSS_PROVIDER GAUSS_MODEL GAUSS_BASE_URL GAUSS_CONTEXT_WINDOW
CLACK="${CLACK:-clack}"
"$CLACK" verify --strict .
"$CLACK" test .
"$CLACK" build --release --strict .
bin="$PWD/.clack-out/gauss"
version=$(awk -F'"' '/^version = / { print $2 }' clack.toml)
test "$("$bin" --version)" = "gauss $version"
"$bin" doctor | grep -Fq "$("$CLACK" --version | head -1)" || { echo "j::clack_version() does not match $("$CLACK" --version)" >&2; exit 1; }
"$bin" doctor --json
python3 tests/integration.py "$bin"
python3 tests/e2e_v2.py --bin "$bin"
python3 tests/test_tui_pty.py "$bin"
python3 tests/test_live_chrome.py "$bin"
python3 tests/test_v213_parity.py "$bin"
python3 tests/test_v2119_claude_mcp.py --bin "$bin"
python3 tests/test_v2120_bridge.py --bin "$bin"
