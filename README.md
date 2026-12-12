# Gauss

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node: >=22](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)](package.json)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-informational.svg)](package.json)

**A minimal, provider-neutral coding-agent harness that beats both mainstream tool-heavy harnesses and first-generation minimal harnesses on cost and speed.**

Inspired by the Bitter Lesson thesis behind Microsoft's FreeHand, **Gauss** gives the model a ~125-word descriptive runtime prompt, one lean `bash` tool, direct control over its own JSON transcript, and a compact per-turn meter — then fixes the real-world bottlenecks left on the table:

- **Zero mandatory tool-description tax**: FreeHand requires a ~180-word `description` parameter on every `bash` call, burning schema input tokens and per-call output tokens. Gauss drops it.
- **Turn-1 workspace metadata header**: One passive `cwd` + top-level entry line in Turn 1 (zero file reads, system prompt stays byte-for-byte cache-immutable) eliminates the wasted Turn-1 `ls` round-trip.
- **Concurrent parallel `bash` execution**: When a model emits multiple `bash` calls in a turn, Gauss executes them in parallel using fast non-login bash (`--noprofile --norc`) with deterministic process-group timeout kills and zero `$ command` output echo.
- **Zero-LLM-cost deterministic compaction + `gauss ctx`**: Models can prune their own `transcript.json` directly or in one safe shell command (`gauss ctx stat|prune|drop`), and overflow compaction collapses old tool outputs deterministically in <5 ms before ever spending an API call.
- **First-class Claude Code & Antigravity compatibility shims**: Run Gauss on your existing `claude` CLI subscription login (`--provider claude-code` / `gauss-claude`) or `agy` CLI login via ACP loopback MCP bridge (`--provider agy` / `gauss-agy`), plus direct Anthropic, OpenAI Responses, OpenAI-compatible Chat Completions, and Gemini APIs.
- **Calm, readable TUI**: Markdown replies, collapsed command bursts with exit status and timing, a live status band with context/cache/cost, multi-line composer and slash-command completion, in a muted neutral palette.
- **Zero runtime dependencies & embeddable SDK**: Pure Node.js >= 22 ESM, starts in ~130 ms, strictly provider-neutral (no built-in default models, fallbacks, or vendor preferences). Also ships as the programmatic `gauss-harness` SDK (multi-tool execution, host hooks, and reasoning replay) powering [Carl](https://github.com/michael-berardi/carl).

## Benchmark results

Measured 2026-12-11 on Gauss 0.5.0 against Steak Pi 0.50.8 (Pi 1.0.4), Claude Code 2.1.346 login. Each side ran a stock upstream release with default config, changed only for model, effort, working directory and credentials (exact flags in [docs/benchmarks.md](docs/benchmarks.md)). All runs were paired and interleaved (alternating arm order per task) on identical fresh fixtures with hidden deterministic checkers from the 20-task coding suite. Cost is list-price token estimation for apples-to-apples comparison.

### Gauss vs Pi (Steak Pi): 20 coding tasks (`t1..t8, h1..h12`), Claude Sonnet 5.5 (`medium`)

| Harness | Correct | Mean time | Mean cost (list-price) | Cost vs Steak Pi | Time vs Steak Pi | Avg cache write |
|---|---:|---:|---:|---:|---:|---:|
| Steak Pi | 20/20 | 11.94 s | $0.02193 | 1.000× | 1.000× | 5,831 tok |
| **Gauss** | **20/20** | **9.82 s** | **$0.00971** | **0.443× (-55.7%)** | **0.823× (-17.7%)** | **1,375 tok** |

Cheaper on 19/20 tasks, faster on 15/20.

### Gauss vs Pi (Steak Pi): frontier model, 6 hard tasks (`h1, h2, h4, h7, h8, h10`), Claude Opus 5.5 (`high`)

| Harness | Correct | Mean time | Mean cost (list-price) | Cost vs Steak Pi | Time vs Steak Pi | Avg cache write |
|---|---:|---:|---:|---:|---:|---:|
| Steak Pi | 6/6 | 15.77 s | $0.29175 | 1.000× | 1.000× | 11,157 tok |
| **Gauss** | **6/6** | **20.21 s** | **$0.16044** | **0.550× (-45.0%)** | **1.281× (+28.1%)** | **2,581 tok** |

Cheaper on 6/6 tasks, faster on 2/6.

### Controlled ablation: Gauss vs a reimplementation of FreeHand's design (not stock FreeHand), 6 hard tasks, Claude Sonnet 5.5 (`medium`)

This is not stock FreeHand: no installable official release was available, so `scripts/run-freehand-ablation.mjs` reimplements its published design. Both arms ran over the exact same Claude Code relay transport so every delta comes strictly from harness design (prompt/tool schema, Turn-1 snapshot, non-login parallel bash, zero command echo):

| Harness | Correct | Mean time | Mean cost (list-price) | Cost vs FreeHand design | Time vs FreeHand design | Avg cache write |
|---|---:|---:|---:|---:|---:|---:|
| FreeHand design | 6/6 | 41.72 s | $0.01752 | 1.000× | 1.000× | 2,727 tok |
| **Gauss** | **6/6** | **11.92 s** | **$0.01337** | **0.763× (-23.7%)** | **0.286× (-71.4%)** | **1,758 tok** |

Cheaper on 5/6 tasks, faster on 6/6. The FreeHand-design mean time is dominated by one task (`h1`, 180 s, reproduced in two runs); on the other five tasks the arms are within a few seconds (median 14.15 s vs 11.78 s).

Time on a shared subscription route is noisy (the Sonnet suite measured 0.66× Steak Pi's time on 2026-12-09, 1.03× on an earlier run and 0.82× here); the cost ratio reproduced. Full per-task breakdowns and reproduction commands: [docs/benchmarks.md](docs/benchmarks.md).

## Install

Requires Node.js >= 22. Zero runtime dependencies.

macOS and Linux:

```sh
curl -fsSL https://raw.githubusercontent.com/michael-berardi/gauss/main/scripts/install.sh | sh
```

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
# or, with no key, your ChatGPT plan: `gauss login` (or /login in a session; shared with Steak Pi)
GEMINI_API_KEY=...    gauss --provider gemini      --model <model-id> -p "Fix failing tests"

# Any OpenAI-compatible endpoint (OpenRouter, local llama.cpp, vLLM, Ollama, LiteLLM)
gauss --provider openai-chat --base-url http://127.0.0.1:8080/v1 --model <model-id>

# Interactive session (with /model, /login, /context, /compact, /undo, /export)
# /model with no argument lists the models your sign-ins offer: pick with the arrows and Enter.
# A unique command prefix runs on Enter: /mo -> /model.
gauss --provider claude-code --model <model-id>
```

On a light terminal background set `GAUSS_THEME=light` (detected by itself where the terminal sets `COLORFGBG`). Direct APIs that are busy or unreachable are tried twice more before a turn fails; `GAUSS_MAX_RETRIES` changes that.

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

## Security

Gauss runs shell commands directly with your local user permissions and has **no built-in sandbox**. Run untrusted repositories inside a container or VM. Repository instruction files (`AGENTS.md`, `CLAUDE.md`, `.claude/skills/`, `.gemini/skills/`) are ignored unless you explicitly trust the directory with `gauss trust` (and are always ignored with `--bare`). See [SECURITY.md](SECURITY.md).

## Updates

Interactive sessions print a short notice on stderr when a newer stable release exists. Run `gauss update` to install it, `gauss update --skip` to hide that version, or `gauss update --auto on` to enable opt-in automatic updates (off by default). Details, `--check` exit codes, and rollback: [docs/updates.md](docs/updates.md).

## Privacy

Gauss collects zero telemetry, sends no analytics, and runs locally with zero third-party runtime dependencies. Your prompts, files, and command outputs go only to the model provider or local CLI shim (`claude` or `agy`) you explicitly configure. Interactive sessions make at most one anonymous GitHub release check every 24 hours (`GAUSS_NO_UPDATE_CHECK=1` disables it, and headless/CI/JSON runs never check). Full data paths and retention bounds: [PRIVACY.md](PRIVACY.md).
