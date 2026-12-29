# Gauss — Agent & Maintainer Rules

## Code

Gauss is one native program in pure Clack 0.10.11 (`clack/src/`). No Node.js, JavaScript, TypeScript, Rust, `package.json` or lockfiles. Keep it **strictly provider-neutral** (no built-in models, fallbacks, or personal/client names).

[Carl](https://github.com/michael-berardi/carl) runs the `gauss` command: keep `--json`, `--rpc` and session flags backward-compatible.

Before committing, run the commands in [CONTRIBUTING.md](CONTRIBUTING.md#running-tests).

## Release files

Build them with `scripts/build-release.sh <folder>` only (macOS arm64, Linux arm64 and x86_64 through `scripts/build-linux.sh`, which needs Linack or Docker), never by hand: it sets the oldest supported macOS, keeps paths of the build machine out of the binary, signs, and writes `SHA256SUMS`.
