#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
unset GAUSS_TRANSCRIPT GAUSS_PROVIDER GAUSS_MODEL GAUSS_BASE_URL GAUSS_CONTEXT_WINDOW
CLACK="${CLACK:-$HOME/.local/bin/clack}"
mkdir -p clack/build
"$CLACK" verify --strict .
"$CLACK" test .
"$CLACK" build --release -o clack/build/gauss .
test "$(clack/build/gauss --version)" = 'gauss 2.0.1'
clack/build/gauss doctor --json
python3 clack/tests/integration.py clack/build/gauss
