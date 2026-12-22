# Gauss

[![Latest release](https://img.shields.io/github/v/release/michael-berardi/gauss?style=flat-square&label=release)](https://github.com/michael-berardi/gauss/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-green?style=flat-square)](LICENSE)
[![Clack: 0.5.1](https://img.shields.io/badge/Clack-0.5.1-2b6cb0?style=flat-square)](https://github.com/michael-berardi/clack)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-555?style=flat-square)](package.json)

**One shell tool, model-managed context, and zero dependencies — a minimal coding-agent harness.**

[Benchmarks](#benchmarks) · [Install](#install) · [Quick start](#quick-start) · [Compatibility shims](#compatibility-shims-claude-code-antigravity) · [SDK](#programmatic-sdk) · [Native binary](#native-clack-binary) · [Privacy](#privacy)

Inspired by the Bitter Lesson thesis behind Microsoft's FreeHand, **Gauss** gives the model a descriptive runtime prompt of about 50 words (about 125 in the Node.js SDK), one lean `bash` tool, direct control over its own JSON transcript, and a compact per-turn meter — then fixes the real-world bottlenecks left on the table:

- **Zero mandatory tool-description tax**: FreeHand requires a ~180-word `description` parameter on every `bash` call, burning schema input tokens and per-call output tokens. Gauss drops it.
- **Workspace known from Turn 1**: The prompt names the working directory (zero file reads, byte-for-byte cache-stable); with `--provider claude-code`, Claude Code names it. The Node.js SDK also adds one line with the top-level entries to Turn 1, which saves the first `ls`.
- **Concurrent parallel `bash` execution**: When a model emits multiple `bash` calls in a turn, Gauss executes them in parallel using fast non-login bash (`--noprofile --norc`) with deterministic process-group timeout kills and zero `$ command` output echo. With `--provider claude-code`, Claude Code itself sends them one at a time.
- **Zero-LLM-cost deterministic compaction + `gauss ctx`**: Models can prune their own `transcript.json` directly or in one safe shell command (`gauss ctx stat|prune|compact`), and overflow compaction collapses old tool outputs deterministically without an API call.
- **First-class Claude Code & Antigravity compatibility shims**: Run Gauss on your existing `claude` CLI subscription login (`--provider claude-code` / `gauss-claude`) or `agy` CLI login via ACP loopback MCP bridge (`--provider agy` / `gauss-agy`), plus direct Anthropic, OpenAI Responses, OpenAI-compatible Chat Completions, and Gemini APIs.
- **Calm, readable TUI**: Markdown replies, collapsed command bursts with exit status and timing, a live status band with context/cache/cost, multi-line composer and slash-command completion, in a muted neutral palette.
- **Native Clack binary & embeddable SDK**: From `v2.0.0`, `gauss` (`gauss-agy`, `gauss-claude`) compiles directly from [Clack](https://github.com/michael-berardi/clack) into one `1.2 MB` native executable with zero runtime dependencies (`4.3 ms` startup, `6.0 MB` peak RSS; `324 proved / 0 unproved` contracts), covering all 7 providers (`anthropic`, `openai`, `openai-chat`, `gemini`, `openai-codex`, `claude-code`, `agy`), parallel `bash`, `todo` + finish guard, `usap_subagents` / `usap_hub`, raw-mode TUI, `ultracompress` hook, `doctor`, and `--rpc`. The `gauss-harness` ESM SDK remains in `src/` as the programmatic compatibility layer powering [Carl](https://github.com/michael-berardi/carl).

## Benchmarks

The published token-cost comparison with Steak Pi was measured on 0.11.3, the Node.js version, and does not describe the native binary, so it is no longer quoted here. One difference matters for cost: with `--provider claude-code`, the native binary lets Claude Code load your own `CLAUDE.md`, memory, plugins and hooks, which can add their tokens to every run. The recorded 0.11.3 run is kept in [docs/benchmarks.md](docs/benchmarks.md). Size, startup and memory of the native binary are [below](#native-clack-binary).

If Gauss cut your token bill or simplified your agent loop, a star is the simplest way to help other developers find it. Rough edges → [open an issue](https://github.com/michael-berardi/gauss/issues).

## Install

Zero runtime dependencies — ships as a native [Clack](https://github.com/michael-berardi/clack) binary on Apple Silicon (no Node.js required; falls back to the Node.js >= 22 SDK archive on platforms without a prebuilt native binary).

macOS and Linux:

```sh
curl -fsSL https://github.com/michael-berardi/gauss/releases/latest/download/install.sh | sh
```

The installer verifies the release `SHA256SUMS`, atomically replaces `~/.local/bin/gauss`, and links `gauss-claude` and `gauss-agy` to it without interrupting running sessions. Update in place anytime with `gauss update` (`gauss update --check` exits `10` when a newer release is available).

Windows (PowerShell):

```powershell
irm https://raw.githubusercontent.com/michael-berardi/gauss/main/scripts/install.ps1 | iex
```

From a local checkout:

```sh
git clone https://github.com/michael-berardi/gauss.git
cd gauss
./bin/gauss --version
npm test
```

## Quick start

Gauss is provider-neutral and sets no default provider or model. Specify a route with flags, environment variables (`GAUSS_PROVIDER`, `GAUSS_MODEL`), or `config.json` (`gauss config` prints its path):

```sh
# Direct APIs
ANTHROPIC_API_KEY=... gauss --provider anthropic --model <model-id> -p "Fix failing tests"
OPENAI_API_KEY=...    gauss --provider openai      --model <model-id> -p "Fix failing tests"
# or your ChatGPT plan, through the sign-in the Codex CLI keeps
gauss --provider openai-codex --model <model-id>
GEMINI_API_KEY=...    gauss --provider gemini      --model <model-id> -p "Fix failing tests"

# Any OpenAI-compatible endpoint (OpenRouter, local llama.cpp, vLLM, Ollama, LiteLLM)
gauss --provider openai-chat --base-url http://127.0.0.1:8080/v1 --model <model-id>

# Interactive session (with /new, /resume, /model, /thinking, /session, /context, /compact, /copy, /export, /update, /clear)
gauss --provider claude-code --model <model-id>
```

On a light terminal background set `GAUSS_THEME=light` (detected by itself where the terminal sets `COLORFGBG`). A direct API request that fails with a server or network error is sent up to twice more; `GAUSS_MAX_RETRIES` changes that.

### Blocked models

`config.json` can list routes Gauss must not use:

```json
{ "blockedModels": [ { "match": "acme/*-mini", "reason": "No plan left; use model-y" } ] }
```

`match` ignores case, `*` matches any run of characters, and it is tried on `provider/model` and on `model` alone (`acme/*` blocks a whole provider). `reason` is optional. A blocked route is refused at start and resume, on `/model` and for every worker in a `usap_subagents` call, with the reason and the file's path. A list of the wrong shape stops Gauss from starting. With `claude-code` or `agy` and no model given, that CLI picks one, so only a provider-wide ban applies. The check covers both command lines, not SDK hosts that build their own `GaussAgent`. It guards against mistakes, not against a command that edits the file.

### Parallel workers

`usap_subagents` starts workers and `usap_hub` lists, inspects, waits for or cancels a run. Give each editor its own nonempty `ownedPaths` array: Gauss refuses a run whose paths overlap those of a run in progress and tells each worker to stay inside its own. That is guidance to the worker, not a sandbox. `background: true` returns a run ID as soon as the run is accepted, and `usap_hub({action: "wait", runId, timeout_s: 60})` waits without cancelling the run. Up to 8 workers run at once (`--max-workers`); the rest wait their turn.

### Finish guard

A turn that would end while its todo list still has open items gets another step, as long as the turn limit allows. SDK hosts can tune this: `GaussAgent` takes `finishGuard` and, for a host's own task list, `getTodos`.

## Compatibility shims (Claude Code, Antigravity)

Gauss includes both **provider shims** (using your existing CLI logins without reading credentials) and **drop-in CLI shims**:

```sh
# Claude Code subscription shim (uses local `claude` CLI login + loopback HTTP MCP bridge)
gauss-claude -p "Fix the parser bug" --model <model-id> --effort medium --output-format json

# Antigravity CLI shim (uses local `agy acp` + loopback HTTP MCP bridge)
gauss-agy -p "Summarize repo architecture" --model <model-id> --output-format json

# One JSON result on stdout, nothing saved
gauss --provider claude-code --model <model-id> --json --no-persist -p "Fix tests"
```

Verify local shim readiness anytime with `gauss doctor`. Full architecture, billing guards, and flag mappings: [docs/compatibility.md](docs/compatibility.md).

The Antigravity shim passes `--model` and `--effort` to the session as separate settings, as ACP does. The Node.js package also has `gauss models`, `gauss usage` and named errors for a model or effort the session does not offer.

## Programmatic SDK

Gauss is also an embeddable Node.js ESM engine (`gauss-harness`) with custom multi-tool definitions, parallel tool execution, host hooks (`beforeTurn`, `beforeToolCall`, `afterToolCall`, `onTextDelta`), deterministic overflow compaction, and provider reasoning-block replay. It powers [Carl](https://github.com/michael-berardi/carl), replacing 117 packages (118.1 MB) with one zero-dependency package (0.29 MB).

## Native Clack Binary

From **v2.0.0**, `gauss` is a single native [Clack](https://github.com/michael-berardi/clack) executable (`clack.toml` at the repository root) — no Node.js runtime to install, no separate `gauss-clack` name. Symlinks named `gauss-agy` and `gauss-claude` dispatch directly into `agy` and `claude-code` modes.

It includes all 7 providers (`anthropic`, `openai`, `openai-chat`, `gemini`, `openai-codex`, `claude-code`, `agy` ACP + loopback MCP bridge), parallel `bash`, `todo` + contract-verified finish guard, `usap_subagents` / `usap_hub`, interactive raw-mode TUI (`std::term`), `ultracompress` hook, `gauss ctx stat|prune|compact`, `gauss doctor`, `gauss update [--check]`, and `--rpc` JSON-RPC host mode.

| Metric (2.1.20) | Node.js SDK CLI | Native binary | Native advantage |
|---|---:|---:|---:|
| Size on disk | 990 KB JS + 39.8 MB Node | **1.2 MB** | **35× smaller with its runtime** |
| `--version` startup | 57.2 ms | **4.3 ms** | **13.3× faster** |
| Peak RSS (`--version`) | 38.7 MB | **6.0 MB** | **6.5× smaller** |
| Mock-SSE tool turn | 108.0 ms | **17.2 ms** | **6.3× faster** |
| Peak RSS (tool turn) | 54.6 MB | **8.9 MB** | **6.1× smaller** |

Both sides are release 2.1.20 with default settings, measured on macOS arm64 against a local mock provider with `clack/tests/bench_v2.py`: the median of four runs of 15 starts and 10 tool turns each. The native binary is the signed release build (`1,210,480` bytes). `clack verify --strict .` reports `324 proved, 1212 runtime checked, 0 unproved`.

Build from a checkout with [Clack 0.5.1+](https://github.com/michael-berardi/clack):

```sh
clack verify .
clack test .
clack build --release -o clack/build/gauss .
./clack/build/gauss --version
./clack/build/gauss doctor --json
python3 clack/tests/e2e_v2.py --bin clack/build/gauss
```

The `gauss-harness` Node.js ESM SDK remains in `src/` for programmatic hosts such as [Carl](https://github.com/michael-berardi/carl).

## Security

Gauss runs shell commands directly with your local user permissions and has **no built-in sandbox**. Run untrusted repositories inside a container or VM. `--tool-gate /path/to/program` lets a program of yours refuse a command before it runs; it reads the command's text, so it is a check, not a sandbox. Gauss does not load repository instruction files (`AGENTS.md`, `CLAUDE.md`) itself; the Node.js package loads them only for a directory you trust with `gauss trust`. With `--provider claude-code`, Claude Code loads its own. See [SECURITY.md](SECURITY.md).

## Updates

Run `gauss update` to install the latest release, or `/update` in a session to check for one. `gauss update --check` exits `10` when a newer release exists. The download is checked against the release's `SHA256SUMS`, and open sessions keep the version they started with. The native binary looks for updates only when you ask. Notices, automatic updates and rollback belong to the Node.js package: [docs/updates.md](docs/updates.md).

## Privacy

Gauss collects zero telemetry, sends no analytics, and runs locally with zero third-party runtime dependencies. Your prompts, files, and command outputs go only to the model provider or local CLI shim (`claude` or `agy`) you explicitly configure. The native binary contacts GitHub only when you run `gauss update` or `/update`; the Node.js package also makes at most one anonymous release check a day (`GAUSS_NO_UPDATE_CHECK=1` turns it off). Full data paths and retention bounds: [PRIVACY.md](PRIVACY.md).

---

**Works well with** [Carl](https://github.com/michael-berardi/carl) (bot gateway powered by Gauss) · [UltraCompress](https://github.com/michael-berardi/ultracompress) (session compaction) · [ParetoBench](https://github.com/michael-berardi/paretobench) (harness benchmarks) · [All projects →](https://github.com/michael-berardi)

Part of [Pareto Cybernetics](https://paretocybernetics.com/projects/gauss/): free, private, open-source tools for working with AI agents.
