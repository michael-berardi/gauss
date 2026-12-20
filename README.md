# Gauss

[![Latest release](https://img.shields.io/github/v/release/michael-berardi/gauss?style=flat-square&label=release)](https://github.com/michael-berardi/gauss/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-green?style=flat-square)](LICENSE)
[![Node: >=22](https://img.shields.io/badge/node-%3E%3D22-339933?style=flat-square&logo=node.js&logoColor=white)](package.json)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-555?style=flat-square)](package.json)

**One shell tool, model-managed context, and zero dependencies — a minimal coding-agent harness.**

[Benchmarks](#benchmarks) · [Install](#install) · [Quick start](#quick-start) · [Compatibility shims](#compatibility-shims-claude-code-antigravity-pi) · [SDK](#programmatic-sdk) · [Native binary](#native-clack-binary-gauss-clack) · [Privacy](#privacy)

Inspired by the Bitter Lesson thesis behind Microsoft's FreeHand, **Gauss** gives the model a ~125-word descriptive runtime prompt, one lean `bash` tool, direct control over its own JSON transcript, and a compact per-turn meter — then fixes the real-world bottlenecks left on the table:

- **Zero mandatory tool-description tax**: FreeHand requires a ~180-word `description` parameter on every `bash` call, burning schema input tokens and per-call output tokens. Gauss drops it.
- **Turn-1 workspace metadata header**: One passive `cwd` + top-level entry line in Turn 1 (zero file reads, system prompt stays byte-for-byte cache-immutable) eliminates the wasted Turn-1 `ls` round-trip.
- **Concurrent parallel `bash` execution**: When a model emits multiple `bash` calls in a turn, Gauss executes them in parallel using fast non-login bash (`--noprofile --norc`) with deterministic process-group timeout kills and zero `$ command` output echo.
- **Zero-LLM-cost deterministic compaction + `gauss ctx`**: Models can prune their own `transcript.json` directly or in one safe shell command (`gauss ctx stat|prune|drop`), and overflow compaction collapses old tool outputs deterministically without an API call.
- **First-class Claude Code & Antigravity compatibility shims**: Run Gauss on your existing `claude` CLI subscription login (`--provider claude-code` / `gauss-claude`) or `agy` CLI login via ACP loopback MCP bridge (`--provider agy` / `gauss-agy`), plus direct Anthropic, OpenAI Responses, OpenAI-compatible Chat Completions, and Gemini APIs.
- **Calm, readable TUI**: Markdown replies, collapsed command bursts with exit status and timing, a live status band with context/cache/cost, multi-line composer and slash-command completion, in a muted neutral palette.
- **Zero runtime dependencies & embeddable SDK**: Pure Node.js >= 22 ESM, strictly provider-neutral (no built-in default models, fallbacks, or vendor preferences). Also ships as the programmatic `gauss-harness` SDK (multi-tool execution, host hooks, and reasoning replay) powering [Carl](https://github.com/michael-berardi/carl).

## Benchmarks

Verified paired A/B comparison of **Gauss 0.11.3** vs **Steak Pi 0.54.1** (Pi 1.0.4) across all 20 [ParetoBench](https://github.com/michael-berardi/paretobench) tasks (`t1`–`t8`, `h1`–`h12`) on `claude-sonnet-5-5` (`medium` effort, alternating arm order on fresh fixtures, deterministic checker requiring JSON `true`):

| Harness | Pass rate | Mean time | Mean est. cost | Total est. cost | Mean cache write | Mean cache read |
|---|---:|---:|---:|---:|---:|---:|
| **Gauss 0.11.3** | **20/20** | 10.22 s | **$0.00936** | **$0.1871** | **1,309** | **4,995** |
| Steak Pi 0.54.1 | 20/20 | 9.85 s | $0.01909 | $0.3818 | 5,000 | 14,959 |

Gauss cuts estimated token cost by **51.0%** (`0.490×` Steak Pi's cost) with **73.8% fewer cache-write tokens** and **66.6% fewer cache-read tokens** at 100% pass rate (mean elapsed time `1.038×` on the shared subscription). Full run record, setup, and per-task rows: [docs/benchmarks.md](docs/benchmarks.md).

If Gauss cut your token bill or simplified your agent loop, a star is the simplest way to help other developers find it. Rough edges → [open an issue](https://github.com/michael-berardi/gauss/issues).

## Install

Requires Node.js >= 22. Zero runtime dependencies.

macOS and Linux:

```sh
curl -fsSL https://raw.githubusercontent.com/michael-berardi/gauss/main/scripts/install.sh | sh
```

The macOS and Linux installer verifies the download, unpacks each release into its own directory (`~/.local/share/gauss/versions/<version>`), and then atomically repoints the `gauss`, `gauss-claude` and `gauss-agy` launchers in `~/.local/bin` (`~/.local/share/gauss/app` is a compatibility link to the current version). Open Gauss sessions keep running their own version; new launches use the new one. If activation fails, the launchers are restored.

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

Gauss is provider-neutral and sets no default provider or model. Specify a route with flags, environment variables (`GAUSS_PROVIDER`, `GAUSS_MODEL`), or `gauss config set`:

```sh
# Direct APIs
ANTHROPIC_API_KEY=... gauss --provider anthropic --model <model-id> -p "Fix failing tests"
OPENAI_API_KEY=...    gauss --provider openai      --model <model-id> -p "Fix failing tests"
# or, with no key, your ChatGPT plan: `gauss login` (or /login in a session; shared with Steak Pi),
# or the Codex sign-in Steak Pi already keeps (used automatically when there is no key or ChatGPT sign-in)
GEMINI_API_KEY=...    gauss --provider gemini      --model <model-id> -p "Fix failing tests"

# Any OpenAI-compatible endpoint (OpenRouter, local llama.cpp, vLLM, Ollama, LiteLLM)
gauss --provider openai-chat --base-url http://127.0.0.1:8080/v1 --model <model-id>

# Interactive session (with /new, /resume, /model, /thinking, /login, /logout, /session, /context, /compact, /copy, /undo, /export, /clear)
# /model with no argument lists the models your sign-ins offer: pick with the arrows and Enter.
# A unique command prefix runs on Enter: /mo -> /model.
gauss --provider claude-code --model <model-id>
```

On a light terminal background set `GAUSS_THEME=light` (detected by itself where the terminal sets `COLORFGBG`). Direct APIs that are busy or unreachable are tried twice more before a turn fails; `GAUSS_MAX_RETRIES` changes that.

### Parallel workers

In an interactive session, `load_tools` enables planning and parallel workers. `usap_subagents({action:"help"})` lists dispatch options. Give each editor its own nonempty `ownedPaths` array; without one the worker is instructed to inspect only. This is prompt guidance, not a sandbox. Set `allowBash:false` for a text-only worker and supply all evidence in the task. For background runs, `usap_hub({action:"wait", runId, timeout_s:60})` waits without cancelling the run. `timeoutMs` is accepted instead of `timeout_s`; waits are capped at 120 seconds and by the bridge deadline.

### Finish guard

A turn that would end with work still open (unfinished items in a todo tool, or a reply like "still not done: ...") gets one more step instead, at most 3 times per prompt. It stays quiet after errors and stops, for real external blockers (a 2FA code, a credential, an approval), and when you ask to stop or only for an answer. Turn it off with `--no-finish-guard` or `GAUSS_FINISH_GUARD=0`, or tune it with `--finish-guard-max-pushes <n>` or `"finishGuard": { "enabled", "maxPushes", "message" }` in `config.json`. SDK hosts pass `finishGuard` and, for their own task list, `getTodos` to `GaussAgent`.

## Compatibility shims (Claude Code, Antigravity, Pi)

Gauss includes both **provider shims** (using your existing CLI logins without reading credentials) and **drop-in CLI shims**:

```sh
# Claude Code subscription shim (uses local `claude` CLI login via loopback turn-relay + inert MCP)
gauss-claude -p "Fix the parser bug" --model <model-id> --effort medium --output-format json

# Antigravity CLI shim (uses local `agy acp` + loopback HTTP MCP bridge, or headless fallback)
gauss-agy -p "Summarize repo architecture" --model <model-id> --output-format stream-json

# Pi / ParetoBench JSONL compatibility
gauss --provider claude-code --model <model-id> --mode json --no-session -p "Fix tests"
```

Verify local shim readiness anytime with `gauss doctor`. Full architecture, billing guards, and flag mappings: [docs/compatibility.md](docs/compatibility.md).

The Antigravity shim keeps the model and its thinking level apart, as ACP does: `--model <base>-<effort>` (for example a catalog id ending in `-high`) selects the base model and then its `thought_level`, and an effort is re-applied after a model switch. A model or effort the session does not offer is a named error (`AGY_MODEL_NOT_OFFERED` / `AGY_EFFORT_NOT_OFFERED`), never a silent fallback to agy's default model. `gauss models` lists what the local `agy` login offers (Claude models served by the Google subscription are shown as `Claude ... (Gemini)`), and `gauss usage` shows the separate **Gemini** subscription meter parsed from `agy usage` (both the `Gemini Models` and `Claude and GPT models` quota buckets), apart from any Claude Code subscription meter. `--json` is available on both.

## Programmatic SDK

Gauss is also an embeddable Node.js ESM engine (`gauss-harness`) with custom multi-tool definitions, parallel tool execution, host hooks (`beforeTurn`, `beforeToolCall`, `afterToolCall`, `onTextDelta`), deterministic overflow compaction, and provider reasoning-block replay. It powers [Carl](https://github.com/michael-berardi/carl), replacing 117 packages (118.1 MB) with one zero-dependency package (0.29 MB).

## Native Clack Binary (gauss-clack)

Everything above is the Node.js Gauss: the `gauss` command and the `gauss-harness` SDK in `src/`. The [`clack/`](clack/) directory holds a second, independent build of the core agent loop, written in [Clack 0.4.0](https://github.com/michael-berardi/clack) and compiled to one native executable. It never starts Node.js or Python: it uses the Clack runtime, the system's libcurl and `/bin/bash`.

`gauss-clack` covers the loop itself: streaming over HTTPS/SSE to Anthropic, OpenAI (Responses and Chat Completions) and Gemini, parallel `bash` calls, a saved JSON transcript, and `ctx stat|prune|compact`. The TUI, the Claude Code and Antigravity shims, updates and the SDK hooks remain Node.js only.

| | Node.js `gauss` | `gauss-clack` |
|---|---:|---:|
| Startup | 59.67 ms | **5.00 ms** (11.9× faster) |
| Peak memory (RSS) | 38.66 MiB | **5.88 MiB** (6.6× lower) |
| Runtime to install | Node.js >= 22 | none |

Measured on macOS arm64 for release [`v1.1.0-clack`](https://github.com/michael-berardi/gauss/releases/tag/v1.1.0-clack), a Developer ID signed 201,688-byte binary. `clack verify clack` reports `27 proved, 46 runtime checked, 0 unproved` for the contracts on the todo list, the finish guard and compaction.

Download `gauss-clack-1.1.0-macos-arm64.tar.gz` and `SHA256SUMS` from that release, or build it from a checkout:

```sh
clack build --release -o clack/build/gauss-clack clack
clack/build/gauss-clack --help
clack/build/gauss-clack --provider anthropic --model "$MODEL" -p 'Describe this project'
bash clack/tests/test_gauss_clack.sh    # tests, contracts, local API fixtures, benchmark vs Node
```

Like the Node.js CLI, it selects no default provider or model, and it runs model-written commands with your permissions and no sandbox. Options and session handling: [clack/README.md](clack/README.md).

## Security

Gauss runs shell commands directly with your local user permissions and has **no built-in sandbox**. Run untrusted repositories inside a container or VM. Repository instruction files (`AGENTS.md`, `CLAUDE.md`, `.claude/skills/`, `.gemini/skills/`) are ignored unless you explicitly trust the directory with `gauss trust` (and are always ignored with `--bare`). See [SECURITY.md](SECURITY.md).

## Updates

Interactive sessions print a short notice on stderr when a newer stable release exists. Run `gauss update` to install it or `gauss update --skip` to skip that version. Updates install immediately, even while other Gauss sessions are open: those sessions keep their version, new launches get the new one, and `gauss update --rollback` switches back to the previous version. Unused versions are removed once no session uses them. Direct installer users can enable post-session updates with `gauss update --auto on` (off by default). Source checkouts are never overwritten. Details, `--check` exit codes, and rollback: [docs/updates.md](docs/updates.md).

## Privacy

Gauss collects zero telemetry, sends no analytics, and runs locally with zero third-party runtime dependencies. Your prompts, files, and command outputs go only to the model provider or local CLI shim (`claude` or `agy`) you explicitly configure. Interactive sessions make at most one anonymous GitHub release check every 24 hours (`GAUSS_NO_UPDATE_CHECK=1` disables it, and headless/CI/JSON runs never check). Full data paths and retention bounds: [PRIVACY.md](PRIVACY.md).

---

**Works well with** [Carl](https://github.com/michael-berardi/carl) (bot gateway powered by Gauss) · [UltraCompress](https://github.com/michael-berardi/ultracompress) (session compaction) · [ParetoBench](https://github.com/michael-berardi/paretobench) (harness benchmarks) · [All projects →](https://github.com/michael-berardi)

Part of [Pareto Cybernetics](https://paretocybernetics.com/projects/gauss/): free, private, open-source tools for working with AI agents.
