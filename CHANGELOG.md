# Changelog

All notable changes to Gauss are documented in this file.

## [0.4.0] - 2026-12-10

### Added
- Public programmatic library entry point (`src/index.js`, `package.json` `main` and `exports`) so downstream hosts such as [Carl](https://github.com/michael-berardi/carl) can embed Gauss directly with zero third-party runtime dependencies.
- `GaussAgent` host capabilities (opt-in, preserving the minimal single-`bash` CLI default): custom tool executors with concurrent execution, `beforeToolCall` (block / mutate input), `afterToolResult`, `transformContext`, `resolveTurn`, `onProviderError` mid-turn failover recovery, mid-turn `steer()`, cooperative `abort()`, `workspaceHeader: false`, and zero-disk `persistSession: false`.
- Provider upgrades for embedded hosts: explicit `apiKey` (string or async getter), custom `headers`, HTTP `err.status` preservation, same-model OpenAI-compatible reasoning replay (`reasoning_content`, `reasoning`, `reasoning_text`, `reasoning_details`), `claude-code` multi-login `configDirs` failover and sandboxed `workdir`/`tmpRoot`, and `agy` ACP bridge support for arbitrary declared tools.
- Carl downstream compatibility contract suite (`test/carl-contract.test.mjs`) and `npm run verify:carl` (`scripts/verify-carl.mjs`) plus `AGENTS.md` dependency guardrails.

### Changed
- A `contextWindow` passed to `GaussAgent` is a ceiling: a provider's own report may lower it, never raise it. `explicitContextWindow` still pins it (`true`) or makes it a mere default (`false`, as the CLI does).
- Custom `headers` may be a function of the key in use on every HTTP provider.

### Fixed
- Agent loop: a tool named `bash` runs only when the host declares it (a host with `tools: []` ran any command a model named); lifecycle hooks no longer turn the built-in `bash` into an unknown tool; nothing starts once a turn is stopped.
- Stopping a turn finds the unanswered message itself instead of trusting its position, so a compaction in the same turn neither keeps the cancelled request nor cuts off tool results. A stop inside a host hook ends the turn before the provider is called.
- A recovered provider error no longer uses up a turn (with `maxTurns: 1` the recovery never ran); a provider-reported price is not added to the one computed from `rates`; a message steered in before the first model call reaches it; an unreadable `transcript.json` resumes from its last good copy.
- A tool call whose arguments were cut off is answered with an error instead of being run without arguments.
- HTTP providers: a connection lost mid-reply is reported as an outage (`502`); error events carry the status of their type; a refused output cap (`max_tokens`, `max_output_tokens`) is retried the way the endpoint asks; streamed `reasoning_details` are replayed as whole entries; an empty Gemini reply names its cause.
- Claude Code: a turn stopped while a login is being chosen sends nothing; context windows are learned per model; a swept temp folder is made again; inherited `ANTHROPIC_CUSTOM_HEADERS`, `CLAUDE_CODE_EXTRA_BODY`, and `CLAUDE_CODE_EFFORT_LEVEL` stay out of the CLI.
- Antigravity: a cancel the CLI never confirms no longer hangs the next turn; the bridge agent is told the host's declared tools rather than `bash`; split multi-byte characters in tool arguments survive.
- `npm run verify:carl` honours `CARL_DIR`; it was ignored, so only the contract tests ran and the command still succeeded.

## [0.3.4] - 2026-12-10

### Fixed
- Esc/abort hygiene in `GaussAgent`: interrupting a turn before any assistant reply drops the unanswered user turn from `transcript.json` so the next prompt never merges and executes the cancelled request; partial-turn aborts repair any dangling `tool_use` blocks.
- `/clear` now calls `agent.clearSession()` to reset context/cache counters, reset the status band to `ready`, and close stateful provider sessions (such as ACP) so server-side memory is genuinely cleared.
- Claude Code shim learns the active model's real `contextWindow` from `result.modelUsage` (e.g. `1M` instead of defaulting to `200k`) with zero hardcoded model IDs.
- ACP prompt-end usage clamps multi-step cumulative token counts to single-call `usage_update` occupancy so context percentage does not inflate on multi-tool turns.
- TUI polish: narrow-pane error rows preserve the stderr reason alongside a budgeted command prefix, `_meterGap` draws a compact meter bar at 4–5 spare columns (eliminating dangling middots), and `/context` matches the status band's token formatting.

## [0.3.3] - 2026-12-10

### Added
- TUI compressed pastes: multi-line and large (>400 chars) pastes show in the composer as compact numbered chips (`[paste #1 +27 lines]`, `[paste #2 +4 lines]`, `[paste #1 520 chars]`), keep small single-line pastes inline, support atomic cursor navigation and whole-chip Backspace/Delete editing around chips, and expand to the full text on submit (for the user band, model prompt, and UI transcript).
- Semantic bash burst classification (`src/tui/shell-summary.js`): classifies read-only inspection (`explored`), file writes (`files`), and execution (`commands`), unwraps shell preambles and heredoc writes (`write <path>`), ignores `grep`/`rg` exit-1 no-match noise, and tracks recovered failures when a failing command later passes.

### Fixed
- TUI duplicate frames in tmux/narrow panes: tracks exact physical live-region rows at the drawn column width, clamps every emitted row to `cols - 1` (never autowrapping), bounds the live region to terminal height, and clears in place on resize (`ESC[3J` + per-row `ESC[2K`) without `ESC[2J` / `ESC[J` pushing frames into tmux scrollback.
- TUI burst summary tautologies: homogeneous command bursts now show `N steps` (and read-only bursts `N explored`) instead of repeating `N steps · N commands`; mixed bursts show `N steps · K failed · C commands · E explored` with narrow-pane priority trimming.
- Excessive compaction loop: resets `lastContextTokens` after compaction, enforces a minimum savings floor and token/message growth cooldown, evaluates local transcript size on stateful providers so server-side occupancy never triggers per-step compaction spam, and propagates provider-reported `contextWindow` (including ACP `usage_update.size`) without double-counting occupancy-only updates into cumulative `usage.input`.
- Antigravity ACP long-turn timeouts and cancel recovery: switched `session/prompt` from a fixed 10-minute wall-clock deadline to an activity-reset idle timeout paused while bash tools execute, resolves parked MCP tool calls on Esc/abort before `session/cancel`, waits briefly and retries transient `being cancelled` responses, and recreates poisoned sessions cleanly.

## [0.3.2] - 2026-12-10

### Changed
- TUI header is one line (`◆ GAUSS` + command hints); the route already shows in the status band, and the folder and account are in `/context`.

## [0.3.1] - 2026-12-10

### Fixed
- TUI history is re-rendered at the new width after a pane resize (no torn or re-wrapped rows).
- Narrow panes keep the context meter on the band's second row; the header shows `~` for the home folder and never wraps.
- One blank row always separates history from the live area; the composer cursor sits before the placeholder.

## [0.3.0] - 2026-12-10

### Changed
- New interactive TUI (zero dependencies, main screen so terminal hosts can scroll and read it):
  - Header with workspace and route; user messages on a raised band; Markdown replies (headings, lists, quotes, code fences, inline code).
  - Collapsed tool bursts: `✓ Ran <command> · 3.1s`, `! 2 commands · 1 failed` with the failing command's last error line, `⊘ Interrupted …`.
  - Live region redrawn in place: `◆ Working · 2 steps · 3 commands` with each running command and its elapsed time, plus queued messages.
  - Status band: `◆ model · effort · status elapsed ━━━─── ◫ ctx%/window · tok · cache% · $cost`; the context meter turns amber at 70% and red at 90%.
  - Composer: multi-line editing (Shift/Alt-Enter or `\` Enter), bracketed paste as one message, ↑/↓ history, word and line editing keys, `/` command suggestions with Tab completion.
  - Muted neutral palette (truecolor with 256-color fallback; honours `NO_COLOR`).
- Rendering is coalesced at most 30 frames per second and never awaited by the agent loop.

## [0.2.0] - 2026-12-10

### Fixed
- Claude Code shim: a launch without a Claude login folder could hit a login the API refuses (`403 oauth_not_allowed_for_organization`). When a local account router is present (`GAUSS_CLAUDE_ACCOUNT_ROUTER`, `ULTRATERM_ACCOUNT_ROUTER`, or UltraTerm's `ut-provider-accounts`), Gauss now asks it for the login folder, moves to the next eligible account on a 401/403/plan refusal or an owner reserve, reports each turn's official usage reading back, and prints the move as one line. Without a router nothing changes.
- API errors show as one readable line (`Claude API 403: … (code)`) instead of raw JSON; CLI exits surface Claude Code's own error text.
- `xhigh` effort is passed to Claude Code (was silently dropped).

### Changed
- Interactive REPL: live status line (elapsed, step, thinking/writing/running N commands), per-command exit and duration, Esc stops a turn, a multi-line paste is one message, input typed during a turn is queued and kept on screen, Ctrl-C twice on an empty prompt exits.
- UltraTerm UI Mode: publishes the conversation under `ultraterm.transcript/1` when the launcher provides `ULTRATERM_UI_TRANSCRIPT_FILE`; bash tools never inherit those variables.
- Router lookup runs in parallel with relay start; owner-reserve checks run beside requests, at most once a minute.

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
