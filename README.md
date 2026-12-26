# Gauss

Same model. Half the bill. A native open-source coding agent built for the AI logins and models you already pay for.

**53–58% lower cost** at a **100% solve rate** across Claude Sonnet, Claude Haiku, and DeepSeek V4.1 Flash. **9.6× fewer prompt tokens** before your first word. **1.2 MB native binary** vs. 324 MB for Claude Code.

[Website](https://paretocybernetics.com/projects/gauss/) · [Benchmarks](docs/benchmarks.md) · [First-Request Audit](docs/first-request.md) · [Guide](docs/guide.md) · [Releases](https://github.com/michael-berardi/gauss/releases) · [Changelog](CHANGELOG.md)

Every time you send a message, coding agents ship their own instructions and tool schemas — and re-bill you for them on every turn. Gauss sends fewer instructions and tools with each request. On 20 short coding tasks, every tested harness solved every run.

## Benchmarks

### 1. Same 100% solve rate, half the cost (ParetoBench, December 23, 2026)

20 coding tasks with hidden deterministic checkers, paired by task and repeat. Every harness solved 100% of runs; costs are list token prices:

| Model | Baseline | Gauss / run | Baseline / run | Cheaper in |
|---|---|---:|---:|---:|
| Claude Sonnet 5.6 (3×) | Claude Code 2.1.357 | **$0.0120** (**53% less**) | $0.0256 | **58/60** |
| Claude Haiku 5.5 (3×) | Claude Code 2.1.357 | **$0.0012** (**55% less**) | $0.0026 | **58/60** |
| DeepSeek V4.1 Flash (2×) | DeepSeek Harness 0.3.0 | **$0.00042** (**58% less**) | $0.00099 | **40/40** |

### 2. Lowest first-request token overhead across 8 coding agents

Tokens sent to the model in an empty project before your first prompt ([full method](docs/first-request.md)):

| Agent | First-request tokens | Overhead vs. Gauss |
|---|---:|---:|
| **Gauss 2.1.32** | **1,289** | **1.0×** |
| Pi 1.11.0 | 1,467 | 1.1× |
| OpenCode 1.19.6 | 6,958 | 5.4× |
| Codex 0.180.0 | 10,234 | 7.9× |
| Claude Code 2.1.357 | 12,330 | **9.6×** |

### 3. Native Clack footprint (macOS arm64)

- **1.2 MB native binary** vs. 42.7 MB with Node.js (**35× smaller**) — **3.1 ms startup** (16× faster) and **6.0 MB peak RAM** (6.4× leaner).

On ParetoBench's 15 hard tasks (2 repeats), Gauss solved 29/30 vs. Claude Code's 30/30 on Sonnet 5.6 at **0.63× the cost**. [All results, confidence intervals, and raw data](docs/benchmarks.md) · [ParetoBench results](https://github.com/michael-berardi/paretobench/blob/main/docs/RESULTS.md)

## Why Gauss

- **Use the logins you already pay for:** Works with Claude Code, ChatGPT/Codex, and Google Antigravity subscriptions, direct API keys (Anthropic, OpenAI, Google), or local models. Zero vendor lock-in.
- **Parallel tool execution:** Runs independent shell calls concurrently rather than waiting one by one (serial when using a Claude Code login).
- **Automatic account failover:** Rotate across multiple Claude logins mid-session on Apple silicon when one hits a rate limit.
- **Built-in zero-LLM compaction:** Long sessions compact locally in milliseconds via [UltraCompress](https://github.com/michael-berardi/ultracompress) — zero extra model calls, full searchable history.
- **Parallel subagents and finish guard:** Fan out up to 8 concurrent workers on Apple silicon (4 elsewhere) and automatically prompt the agent to finish open tasks before stopping.
- **Scriptable everywhere:** Emit structured JSON, act as a drop-in CLI replacement, or embed inside Node.js workflows.

## Install

macOS (Apple silicon macOS 14+ gets the native binary; other platforms install the Node.js 22+ build) and Linux:

```sh
curl -fsSL https://github.com/michael-berardi/gauss/releases/latest/download/install.sh | sh
```

Windows (PowerShell):

```powershell
irm https://raw.githubusercontent.com/michael-berardi/gauss/main/scripts/install.ps1 | iex
```

Add `~/.local/bin` (macOS/Linux) or `%LOCALAPPDATA%\Gauss\bin` (Windows) to your `PATH`.

## First use

Gauss never defaults to a hidden provider or model. Point it at any provider you have configured (for example, your existing Claude Code login):

```sh
gauss --provider claude-code --model MODEL
```

See the [Quick Start guide](docs/guide.md#quick-start) for ChatGPT/Codex, Antigravity, API keys, and local models.

## Compatibility and limitations

- Gauss executes commands with your own user permissions and has no built-in OS sandbox. Run untrusted code inside a container or VM. See [Security](SECURITY.md).
- Short-task benchmarks measure token efficiency on self-contained tasks; real-world savings vary with repository size and custom project instructions.

## Privacy

- Gauss collects zero telemetry and requires no Gauss account.
- Prompts, files, and command output go strictly to the model provider you choose.
- At startup, Gauss checks GitHub Releases at most once a day for a newer version; disable with `GAUSS_NO_UPDATE_CHECK=1`.
- Every network call and local file is documented in [PRIVACY.md](PRIVACY.md).

## License

[MIT](LICENSE). Built at [Pareto Cybernetics](https://paretocybernetics.com/projects/gauss/).
