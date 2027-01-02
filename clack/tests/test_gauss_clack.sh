#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
# Started from a Gauss terminal or worker, the tests would inherit its settings.
for name in $(compgen -e | grep -E '^(GAUSS|ULTRATERM)_'); do unset "$name"; done
export GAUSS_CLAUDE_ACCOUNT_ROUTER=off  # the tests bring their own accounts
export GAUSS_CONFIG_DIR=/nonexistent/gauss  # nor the settings of whoever runs them: a blocked model would fail a test
CLACK="${CLACK:-clack}"
"$CLACK" verify --strict .
"$CLACK" test .
"$CLACK" build --release --strict .
bin="$PWD/.clack-out/gauss"
version=$(awk -F'"' '/^version = / { print $2 }' clack.toml)
test "$("$bin" --version)" = "gauss $version"
"$bin" doctor | grep -Fq "$("$CLACK" --version | head -1)" || { echo "j::clack_version() does not match $("$CLACK" --version)" >&2; exit 1; }
"$bin" doctor --json
export GAUSS_BIN="$bin"
python3 tests/integration.py "$bin"
python3 tests/test_tui_pty.py "$bin"
python3 tests/test_live_chrome.py "$bin"
python3 tests/test_reload.py --bin "$bin"
python3 tests/test_v213_parity.py "$bin"
python3 tests/test_v2113_fixes.py "$bin"
for name in v217_dag_ultraplan v218_tables v219_paste_hold_delete v2114_fixes v2117_fixes; do python3 "tests/test_$name.py"; done
for name in e2e_v2 test_v2118_claude_accounts test_v2119_claude_mcp test_v2120_bridge test_v2122_persistence test_v2124_update test_v2126_fixes test_v2127_fixes test_v2129_fixes test_v2130_fixes test_v2131_fixes test_v2132_fixes test_v2133_fixes test_v2134_workers test_v2135_fixes test_v2136_fixes test_v2137_fixes test_v2138_usap_fixes test_v2139_slot3_fixes test_v233_fixes; do python3 "tests/$name.py" --bin "$bin"; done
for name in test_v234_clack_first test_v2314_audit_fixes test_v2317_audit_fixes test_audit_group_a test_audit_group_b test_backend_regressions test_mcp; do python3 "tests/$name.py" --bin "$bin"; done
for name in test_v235_model_selector test_v236_hlb test_v238_hlb_fixes test_v239_fixes test_v2319_harness_upgrades test_bare_tui test_subagents_panel test_v2312_per_provider_workers test_neutrality; do python3 "tests/$name.py"; done
