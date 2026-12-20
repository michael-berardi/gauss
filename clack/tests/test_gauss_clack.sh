#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
unset GAUSS_TRANSCRIPT GAUSS_PROVIDER GAUSS_MODEL GAUSS_BASE_URL GAUSS_CONTEXT_WINDOW
CLACK="$HOME/.local/bin/clack"
mkdir -p clack/build
"$CLACK" build --release -o clack/build/gauss-clack clack
"$CLACK" test clack
"$CLACK" verify clack
"$CLACK" verify --strict clack
clack/build/gauss-clack --version
python3 clack/tests/integration.py
python3 clack/tests/bench.py
