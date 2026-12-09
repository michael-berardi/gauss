# Changelog

All notable changes to Gauss are documented in this file.

## [0.1.0] - 2026-12-09

### Added
- Minimal provider-neutral coding-agent harness (~125-word runtime prompt, single lean `bash` tool with zero mandatory description tax, Turn-1 passive workspace header).
- Fast non-login parallel `bash` batch execution with deterministic process-group timeout cleanup, zero command echo, smart head+tail output budgeting, and disk spillover files.
- Model-editable `transcript.json` with atomic writes, SHA-256 reload detection, `transcript.last_good.json` crash rollback, tool-pair repair, and `gauss ctx stat|prune|drop` CLI helper.
- Two-stage zero-LLM-cost deterministic context compaction and compact per-turn context/cache/cost/time meter.
- Direct provider adapters for Anthropic Messages (4-breakpoint `cache_control` cap), OpenAI Responses, OpenAI-compatible Chat Completions, and Google Gemini.
- Claude Code compatibility shim (`--provider claude-code` + `gauss-claude` drop-in CLI) with loopback turn-relay, inert MCP tool inventory, background worker pre-warming, override refusal, and usage-credit overage guard.
- Antigravity compatibility shim (`--provider agy` + `gauss-agy` drop-in CLI) with `agy acp` loopback HTTP MCP bridge (constant-time Bearer auth + keepalive flushes) and headless stream-json fallback.
- Pi / ParetoBench JSONL compatibility (`--mode json`), interactive REPL with `/model`, `/context`, `/compact`, `/undo`, `/export`, and Update Contract v1 (`gauss update`).
- Paired A/B benchmark suite (`scripts/bench-vs-pi.mjs`) and FreeHand controlled ablation (`scripts/run-freehand-ablation.mjs`).
