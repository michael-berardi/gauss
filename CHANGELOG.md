# Changelog

All notable changes to Gauss are documented in this file.

## [0.11.9] - 2026-12-17

### Fixed
- **USAP dispatch & hub ergonomics (`src/usap.js`, `src/tui/app.js`)**:
  - Added `action: "help"` (and `op: "help"` / `"?"`) to `usap_subagents` and `usap_hub` (and included `"help"` in tool schema enums), returning a concise provider-neutral usage summary with active session defaults, dispatch fields, supported providers, and separate `provider`/`model` routing rules instead of failing.
  - Added common hub action aliases (`stop`/`abort`/`kill` → `cancel`, `ls`/`runs` → `list`, `get`/`inspect`/`check`/`poll` → `status`, `await`/`join` → `wait`) across `usap_hub`, forwarded `usap_subagents` hub calls, and TUI labels/recovery keys; returned `"usap_hub: no subagent runs yet"` instead of `unknown runId ""` when inspecting before any runs exist.
  - Fixed misleading `(or provider/model)` schema descriptions on `model` fields to state explicitly that `provider` must be passed separately when switching providers, stripped redundant same-provider prefixes (e.g. `agy/<model>` when already on `agy`, never altering gateway `openai-chat`/`openai-compatible` model IDs or silently switching providers), and preserved an actionable separate-`provider`/`model` routing hint on cross-provider slash-model worker failures even on long upstream errors.
  - Formatted invalid `usap_subagents` action/op calls as `usap_subagents <action>` in the TUI instead of `usap_subagents (0 tasks)`.
- **OpenAI Responses authentication diagnostics (`src/providers/openai.js`)**:
  - Surfaced `/login` (`gauss login`) ChatGPT sign-in guidance alongside `OPENAI_API_KEY` when authentication is missing for `https://api.openai.com/` (omitted for custom `--base-url` endpoints).

## [0.11.8] - 2026-12-16

### Fixed
- **TUI TODO & Working headers (`src/todo.js`, `src/tui/todo-panel.js`, `src/tui/app.js`)**:
  - Deduplicated redundant matching leading phase numbers (`1. 1. …`, `2. 2. …`, `3. 3) …`) in both the pinned TODO panel and `renderTodoText` while preserving non-matching titles (`Phase 1: …`).
  - Scoped `usap_subagents` burst recovery keys by normalized dispatch goal (and hub action/runId) so a retried dispatch that succeeds recovers the failed attempt instead of leaving a stale `1 failed` error pinned in the live `Working` header, while keeping unrelated failed waves visible.
  - Displayed `usap_subagents (invalid tasksJson)` instead of `(0 tasks)` when `tasksJson`/`workersJson` fails JSON parsing, and avoided repeating the tool name prefix (`usap_subagents (…): usap_subagents: …`) in failure lines.
- **USAP worker telemetry, hub visibility, JSON diagnostics & turn-budget awareness (`src/usap.js`)**:
  - Unwrapped leading shell setup/navigation prefixes (`cd … &&`, `set …;`, `export … &&`, and multi-line `cd` headers) in `compactToolHint` so active worker tool hints show the actual command (`bash:node`, `bash:git`, `bash:curl`) instead of `bash:cd`, while preserving strict secret safety.
  - Surfaced active `currentTool` (and concurrent tool counts) in `usap_hub` `status`/`wait` worker headers while workers are running.
  - Added redacted near-offset context snippets to `tasksJson`/`workersJson` JSON syntax errors and documented `SUPPORTED_PROVIDERS` directly on `usap_subagents` `provider` schema fields.
  - Added worker turn-budget disclosure in worker briefs and injected wrap-up warnings into `pendingNotes` at `maxTurns - 2` and `maxTurns - 1` so bounded workers can return concise summaries instead of hitting the turn ceiling without reporting findings.

## [0.11.7] - 2026-12-16

### Added
- **Boxed pinned USAP Subagents TUI panel (`src/tui/usap-panel.js`, `src/tui/app.js`, `src/index.js`)**:
  - Added a width-adaptive, rounded-box pinned Subagents panel above the composer with live worker telemetry (elapsed time, active tool hints, turn/tool counts, per-run grouping, separate `failed` vs `cancelled` counts, click-to-expand, `Ctrl+G` keyboard toggle, and automatic click-hint suppression when `GAUSS_NO_MOUSE=1`).
  - Exported `normalizeUsapDispatchInput`, `USAP_MAX_CONCURRENCY`, `USAP_MAX_WORKER_TURNS`, `hasActiveUsapRuns`, `renderUsapPanelRows`, `usapModelLabel`, and `usapVisualSignature` from `src/index.js`.
- **`openai-codex` provider alias (`src/providers/index.js`, `src/providers/names.js`, `src/config.js`, `src/interactive.js`)**:
  - Added `openai-codex` as a compatibility alias for the OpenAI Responses provider while keeping canonical provider identity `openai`.
- **Paginated single-worker USAP hub retrieval (`src/usap.js`)**:
  - Added `worker`, `offset`, and `compact` parameters to `usap_hub(action:"status")` so large worker outputs can be fetched cleanly in UTF-8 byte-bounded pages without silent truncation.

### Fixed
- **USAP worker truthfulness, dispatch compatibility, routing & containment (`src/usap.js`, `src/interactive.js`, `src/lazy-tools.js`)**:
  - Classified workers hitting `maxTurnsReached` or truncated stop reasons (`max_tokens`, `length`, `incomplete`) as `failed` (preserving partial output) instead of `done`, and gave failed/cancelled workers precedence over `done` for run state.
  - Forwarded hub operations (`list`|`status`|`wait`|`cancel`) sent to `usap_subagents` without dispatch payloads, added `workers`/`workersJson` aliases, honored frozen run-level defaults (`provider`, `model`, `effort`, `cwd`, `maxTurns`, `allowBash`) with strict `allowBash:false` enforcement, and rejected non-integer/array/null numeric and non-boolean inputs before creating runs.
  - Required explicit `provider` for cross-provider worker routing (keeping slash-containing model IDs opaque on OpenAI-compatible gateways) with per-provider credential isolation, added a manager-wide concurrency semaphore with non-cooperative shutdown slot release, and resolved sole active runs unambiguously on `cancel` without `runId`.
  - Budgeted `formatRunSummary` and `formatSingleWorkerDetail` strictly in UTF-8 bytes (bounding `label`/`model`/`effort`/`error` metadata and reserving all worker headers first) so 12-worker runs never lose worker reports through ACP's 10 KiB clamp.
  - Replaced whitespace splitting in tool-hint telemetry with quote-aware shell prefix parsing (bailing conservatively on `$(`, `${`, backticks, and process substitutions), redacted worker errors via `redactSecrets`, tracked concurrent tools per worker (`activeToolCount`), composed `onEvent` safely on frozen agents, and fixed cancelled-queued duration formatting.
  - Awaited USAP worker cleanup on `/new`, validated `/resume`, `/clear`, and exit, restoring wrapped host hooks on exit.
- **Lazy-tools activation, `--long`, and MCP/ACP bridge hardening (`src/lazy-tools.js`, `src/agent.js`, `src/cli.js`, `src/providers/agy/mcp-bridge.js`, `src/providers/agy/acp-session.js`)**:
  - Refined `promptAsksForHeavyTools` to recognize literal tool names (`usap_subagents`, `usap_hub`), spaced `sub agents`, `USAPs`, `parallelize`, and multi-space phrasing while ignoring local negations and code symbol nouns; wired `--long` into resolved interactive options; added auto-activation notification; and gated ACP USAP deadline hints on an explicit `_gaussLazyUsap` marker.
  - Switched MCP bridge tool-list tracking to a SHA-256 catalog hash + explicit `hasListed` flag (detecting empty→nonempty, schema changes, and `A -> B -> A -> B` transitions, and rolling back `lastNotifiedKey` on failed SSE writes including retired `load_tools`).
  - Settled pending ACP RPCs in `AgyAcpSession.close()`, reset `_sawTranscriptUsage` per prompt, preserved steering suffixes under tight MCP output byte caps, and prevented permission approval from falling back to persistent `allow_always`.
- **Todo init IDs & Finish Guard precision (`src/todo.js`, `src/finish-guard.js`)**:
  - Supported ID-only phase entries in `todo init` (falling back to `entry.id`) and backfilled newly supplied phase/item IDs on idempotent re-init.
  - Added a narrow contextual exclusion for intentional failure-preservation clauses (`while still failing non-zero`, ``while still failing `0 pages read` ``) without exempting unresolved test/build failures, and tightened `next step` punctuation matching to horizontal whitespace so compound headings followed by bullets do not false-positive while standalone `### Next step` headings remain caught.
- **Session safety, lazy interactive persistence & TUI viewport hit-testing (`src/agent.js`, `src/cli.js`, `src/interactive.js`, `src/tui/app.js`)**:
  - Validated `--resume` session IDs with `isValidSessionId`, protected and recovered surviving `transcript.last_good.json` when `transcript.json` is missing, prevented `newSession(existingId)` overwrites, moved initial `runTurn` persistence inside `try/finally`, guarded against post-abort provider completion, handled synchronous routed `provider.close()`, added interactive-only `lazyPersist`, and filtered empty 0-message sessions before `/resume` picker limits and `--continue`.
  - Fixed TUI panel/burst click hit-testing after expand/scroll/collapse via monotonic physical `viewportScrollTop` and `_logRevision`-keyed layout caching across 4,000-entry history eviction, fixed picker truncation so the selected row always stays visible, and scoped USAP burst recovery keys per call/run.

## [0.11.6] - 2026-12-15

### Fixed
- **Standalone installer locking, ownership & downgrade safety (`scripts/install.sh`, `src/update-install.js`)**:
  - Added full session/updating/pruning marker locking (with native case-canonicalized leaf paths via `fs.realpathSync.native`, preflight check before download, and exclusive writer lock across swap/launchers/rollback) so `install.sh` never replaces an active Gauss installation underneath live sessions.
  - Added ownership validation for both the install target and `.previous` rollback directory, accidental downgrade refusal (unless `GAUSS_ALLOW_DOWNGRADE=1`), and idempotent same-version reinstall without duplicating into `.previous`.
  - Guarded `startSession()` against slipping past as `"source"` when an active writer is mid-launcher-swap.
- **Durable automatic-update busy deferral & serialized cache merging (`src/update-install.js`, `src/updates.js`, `src/cli.js`, `src/interactive.js`)**:
  - Persisted `autoPendingVersion`, `autoDeferredAt`, and `autoDeferredReason` in `update-check.json` when automatic updates encounter `UpdateBusy`, surfaced pending deferrals in `gauss update --auto status`, and triggered a single deduplicated retry (under an atomic `.auto.lock` directory mutex with `.reap`-serialized stale takeover) once the last direct session closes.
  - Serialized `update-check.json` read-merge-writes under a lock so late/stale checks or prerelease responses never overwrite a newer cached release or drop pending deferral state, and aligned exit/in-TUI `/update` flows to resolve fresh cached targets.
- **Resilient `todo` shorthand, flat phases & strict 1-based bulk validation (`src/todo.js`)**:
  - Supported explicit op-as-key shorthands (`{ done: "task" }`, `{ done: ["a", "b"] }`, `start`/`drop`/`rm`/`block`/`unblock`/`append`/`init`/`clear`) and rejected non-empty objects with unrecognized keys instead of silently succeeding as read-only `view`.
  - Normalized all-flat itemless `phases` arrays (`[{ id, title }, ...]`) into a single phase preserving item IDs, validated every element in nested item/target arrays (rejecting `null`/empty entries and empty bulk lists like `{ done: [] }` atomically), accepted `list` as a bulk target alias on non-`init` mutations, and resolved 1-based numeric/zero-index checks before fuzzy substring matching.
- **Persistent terminal error diagnostics & structured tool outcomes (`src/agent.js`, `src/errors.js`, `src/compact.js`)**:
  - Persisted sanitized, redacted `lastError` records (`at`, `turn`, `provider`, `kind`, `status`, `code`, `message`) in `meta.json` on non-abort turn errors, attributing the active routed provider and attempt turn, keeping explicit aborts (`turnState: "aborted"`) separate, clearing on recovery, and guarding against non-numeric status values or secret-shaped error codes.
  - Expanded `redactSecrets` to cover alphabetic Bearer tokens (preserving English auth prose) and passwords containing special characters such as `@`.
  - Preserved structured tool outcome metadata (`exitCode`, `durationMs`, `timedOut`, `timeoutS`, `signal`, `aborted`) through `normalizeToolOutcome` and `compactDeterministic` so compacted error stubs retain accurate failure causes without being spoofed by printed stdout.
- **MCP bridge HTTP 202 for id-less JSON-RPC notifications (`src/providers/agy/mcp-bridge.js`)**:
  - Returned HTTP `202 Accepted` with an empty body for true id-less `notifications/*` requests while preserving `200 OK` JSON-RPC replies for id-bearing requests and `ping`.

## [0.11.5] - 2026-12-14

### Fixed
- **Resilient `todo` targeting, numeric steps, IDs, and MCP schema guidance (`src/todo.js`, `src/lazy-tools.js`)**:
  - Preserved optional `id` fields on phases and items across `init`/`append`/`todo.json` persistence, and resolved targets by item `id`, text/prefix/substring, loose normalized text, dotted `phase.item` (`1.2`), or 1-based numeric step (`step: 1`, `index`, `number`, `task: "#1"`) — fixing `todo done` failures like `{ op: "done", step: 1 } -> todo: task not found: ""`.
  - Added bulk target aliases (`tasks`/`steps`/`indices`/`ids`), atomic reference-based bulk `drop`/`rm` (no index-shift corruption), `update`/`mark`/`set_status` status mapping, `next`/`advance`, `clear`/`reset`, flat string-array `init`, single-active-item fallback for bare `{ op: "done" }`, and actionable error messages listing open numbered items.
  - Added concise `todo` and `usap_subagents` parameter hints directly in `load_tools` output so lazy-loaded ACP/MCP sessions never have to guess argument names.
- **Head-only `todo` guarantee (`src/interactive.js`, `src/agent.js`)**:
  - Gated lazy plan/subagent tool injection strictly on `tui.live` (interactive TTY with head) so piped/non-TTY headless invocations never receive `todo` or `load_tools`.
  - Prevented headless sessions without a `todo` tool or host `getTodos` from injecting finish-guard todo prompts even when resuming a session directory whose `meta.json` recorded earlier todos.
- **Pinned TUI Todo panel & burst recovery polish (`src/tui/todo-panel.js`, `src/tui/app.js`)**:
  - Preserved phase progress badges (`· done/total`) on narrow panes (e.g. 66-column matrix slots) by fitting long phase titles cleanly before truncation.
  - Prevented dangling phase headings right above `… N more rows` and cleanly terminated mid-wrap truncated task lines with a single `…`.
  - Displayed `step`/`id`/`phase` targets in `todo` tool labels and keyed `todo <op>` recovery in `burstSummary` so a succeeding retry clears the earlier failed `todo` error line.

## [0.11.4] - 2026-12-14

### Fixed
- **Antigravity ACP between-turn dynamic tool sync & stale 404 entity recovery (`src/providers/agy/index.js`, `src/providers/agy/acp-session.js`, `src/providers/agy/mcp-bridge.js`)**:
  - Detected when the toolset changes between turns (when no in-flight `tools/call` SSE stream exists to push `notifications/tools/list_changed`, such as a follow-up prompt activating lazy `todo`/`usap_subagents`/`usap_hub`) and cleanly reopened the ACP session so `agy` refreshes `tools/list` instead of deadlocking newly loaded tools.
  - Handled all MCP client `notifications/*` (including `notifications/roots/list_changed` sent by `agy acp` on every session), `prompts/list`, and `resources/read` cleanly instead of returning JSON-RPC `-32601`.
  - Treated repeat/post-threshold `load_tools` calls as idempotent across `acp-session.js`, `mcp-bridge.js`, and `agent.js` so models calling `load_tools` after lazy activation never fail with permission rejection or `Unknown Gauss tool`.
  - Added bounded single-retry ACP session recovery for stale/evicted server-side conversation entities (`NOT_FOUND (code 404): Requested entity was not found`).
- **Resilient `todo` & `usap_subagents` input normalization for MCP tool bridges (`src/todo.js`, `src/usap.js`, `src/tui/app.js`)**:
  - Accepted `set`/`create`/`replace`/`plan` aliases for `todo init`, inferred `init` when `list`/`listJson`/`phases` is supplied without `op`, accepted `phases` / `name` / `tasks` / `item` / `text` aliases and object items (`{ text | task | title }`) without producing `[object Object]`, parsed JSON-stringified `list`/`listJson`/`items`, and added clear `listJson` guidance on null array entries.
  - Preferred valid `tasksJson` in `usap_subagents` when both `tasks` (with null bridge entries) and `tasksJson` are supplied.

## [0.11.3] - 2026-12-14

### Fixed
- **USAP subagent task validation, JSON fallback, and ACP tool-deadline safety (`src/usap.js`, `src/tui/app.js`)**: Validated every `tasks` entry up front before registering a run or spawning workers so malformed/null array elements (e.g. `tasks: [null, ...]` when an MCP bridge drops nested objects) fail fast with actionable guidance instead of crashing every worker with `Cannot read properties of null (reading 'cwd')`. Added `tasksJson` (JSON-encoded string array) fallback, string-item and `prompt`/`brief`/`description` task aliases, `usap_hub` `op` alias with valid-actions error listing, abort-listener cleanup, and automatic background detachment before the provider's single-call tool deadline (`ctx.deadlineAt`, e.g. Antigravity ACP's 170 s ceiling) so long foreground fan-outs never wedge the MCP bridge.
- **Resilient `todo` op aliases and Finish Guard / ACP dynamic-tool guidance (`src/todo.js`, `src/finish-guard.js`, `src/tui/app.js`, `src/providers/agy/acp-session.js`)**: Accepted `action` as an alias for `op`, read-only aliases (`list`, `get`, `show`, `status`, `read`, `ls`, and empty `{}`) mapped cleanly to `view` without unnecessary disk writes, safe mutation aliases (`complete`/`finish` → `done`, `add` → `append`, `remove`/`delete` → `rm`), and listed all valid ops in unknown-op errors. Added a concise `todo` op hint when Finish Guard lists open todo items and noted dynamically loaded tools in the Antigravity ACP bridge agent prompt.

## [0.11.2] - 2026-12-14

### Fixed
- **TUI pinned Plan panel overhaul & composer spacing (`src/tui/todo-panel.js`, `src/tui/app.js`, `src/tui/term.js`)**: Replaced the unframed plan snippet with a zero-dependency rounded-box pinned panel (`╭───╮` / `│ ... │` / `╰───╯`) aligned to the composer width, with a dedicated blank breathing line separating the panel from the composer status band. Shows the `TODO done/total done` header, numbered phases with per-phase progress, consistent `[x] [>] [ ] [!]` markers matching tool output, strikethrough on completed items, bold emphasis on the active task, blocked reasons, 6-column hanging-indent wrapping, adaptive narrow-width hints, and bounded/expanded toggling via left-click or `Ctrl+T`.
- **Intact short-height re-bounding & accurate mouse hit-testing (`src/tui/app.js`)**: Short terminals now re-bound the panel through `heightLimit` instead of slicing off its bottom border, and screen row tracking (`lastTodoRowSpan` / `lastBurstSpans`) accounts for committed scrollback height so clicks land accurately on both fresh and scrolled screens.
- **Todo state machine & session lifecycle parity (`src/todo.js`, `src/interactive.js`)**: Added automatic promotion of the earliest pending task, idempotent `init`, single-start demotion, phase-level `done`/`drop`/`rm`, `Overall: X/Y done` footer, disk cleanup on `/clear`, and pinned plan restoration on `/resume`.

## [0.11.1] - 2026-12-14

### Fixed
- **TUI mouse click escape-sequence leak into message composer (`src/tui/app.js`)**: Intercepted raw terminal mouse reports (SGR `\x1b[<Cb;Cx;CyM/m`, X10/VT200 `\x1b[M...`, URXVT `\x1b[Cb;Cx;CyM`) and private-parameter CSI terminal reports (`\x1b[?...`, `\x1b[>...`, `\x1b[=...`) in a streaming input demuxer before Node's `readline.emitKeypressEvents` parser sees them. Previously, Node's `readline` split SGR mouse sequences after `\x1b[<` and injected `0;col;rowM0;col;rowm` literally into the message field, picker filter, or paste buffer on every terminal click. Click-to-expand on tool bursts and the pinned Plan panel now works end-to-end on real terminal streams while ignoring clicks elsewhere (and while pickers or pastes are active), with a defense-in-depth fallback in `key()`.

## [0.11.0] - 2026-12-14

### Fixed
- **Antigravity ACP 170 s bash deadline guidance & clean MCP `resources/list` (`src/agent.js`, `src/providers/agy/acp-session.js`, `src/providers/agy/mcp-bridge.js`, `src/tool-bash.js`)**: Surfaced the default 120 s / hard 170 s single-call deadline and detached-job pattern in prompt/agent guidance, answered MCP `resources/list` and `resources/templates/list` cleanly with empty lists, and improved detached-launch guidance.

## [0.10.0] - 2026-12-14

### Added
- **Zero-cost lazy Plan/Todo and USAP parallel subagents for interactive TUI (`src/todo.js`, `src/usap.js`, `src/lazy-tools.js`, `src/interactive.js`, `src/cli.js`)**:
  - Headless `gauss -p` and programmatic callers (e.g. Carl) remain 100% pure `bash`-only with zero extra tool schemas or prompt tokens.
  - Interactive TUI sessions start with `bash` plus a tiny ~25-token `load_tools` loader (zero prompt bloat) and activate `todo`, `usap_subagents`, and `usap_hub` together in one shot when `load_tools` is called, the prompt asks for parallel/tracked work, an existing session `todo.json` plan is present, 10 tool calls pass, or `--long` is passed.
  - `todo` persists phased plans to `$GAUSS_SESSION/todo.json`, feeds `finish-guard.js` automatically, and renders a live collapsible **pinned Plan panel** in the TUI (click or `Ctrl+T` to expand/collapse; zero rows when idle).
  - `usap_subagents` and `usap_hub` run bounded parallel headless `GaussAgent` workers concurrently (foreground or `background: true` with `list`/`status`/`wait`/`cancel`) with a live TUI Subagents status row while active.
- **Click-to-expand / click-to-collapse tool call steps in the TUI (`src/tui/app.js`)**:
  - Committed tool bursts stay compact by default and expand/collapse in place on left click (SGR mouse reporting, disable via `GAUSS_NO_MOUSE=1`) or `Ctrl+O`, showing each step's command, status, duration, and output preview with zero token or runtime penalty.
- **Dynamic MCP `notifications/tools/list_changed` on Antigravity ACP (`src/providers/agy/mcp-bridge.js`, `acp-session.js`, `index.js`)**:
  - Advertises `capabilities.tools.listChanged: true`, supports Streamable HTTP SSE on `tools/call`, syncs `declaredTools` dynamically, and emits `notifications/tools/list_changed` mid-turn when lazy tools activate so `agy` immediately loads the new tools without restarting the ACP session or busting prompt cache.

## [0.9.1] - 2026-12-13

### Fixed
- **Antigravity ACP 10 KiB MCP output spill / double-truncation**: Capped non-error Antigravity ACP tool output to `9,800` UTF-8 bytes (`DEFAULT_AGY_MCP_MAX_OUTPUT_BYTES`, configurable via `maxToolOutputBytes` / `GAUSS_AGY_MAX_OUTPUT_BYTES`) with UTF-8 code-point-safe head+tail truncation (`headUtf8Bytes` / `tailUtf8Bytes` in `src/text.js`, `maxBytes` / `maxOutputBytes` in `src/tool-bash.js`, and a safety clamp in `AgyAcpSession.deliverToolResults`). Tool outputs now stay below `agy`'s 10,240-byte spill-to-disk threshold so head, tail, saved output path, and `[meter ...]` arrive inline instead of being replaced with `The output was large and was saved to: ...`.
- **Antigravity ACP image delivery**: Forwarded images natively on Antigravity ACP in both `session/prompt` (`runTurn(text, { images })`) and MCP `tools/call` responses (`mcp-bridge.js`, `deliverToolResults`), including custom-tool images, steered images, and images added mid-turn by editing `$GAUSS_TRANSCRIPT` (`{"type":"image","path":"..."}`) without resetting the ACP session or busting prompt cache. Missing/unreadable image notices from edited transcripts are also surfaced immediately.
- **Antigravity ACP `bash` `timeout_s` schema ceiling**: Advertised the provider's effective `maxToolTimeoutS` (`maximum: 170` and detached-job guidance) on the `bash` tool schema sent to the model so it does not request 180–300 s blocking calls that get killed at the 170 s MCP bridge deadline.
- **Antigravity ACP parallel `tool_use` coalescing**: Drained all queued `tool_use` events in `AgyAcpSession.nextStep` even when interleaved with `usage` or other non-tool events, preserving non-tool events in order.

## [0.9.0] - 2026-12-13

### Added
- Built-in UltraCompress deterministic VCC compaction, lossless BM25 recall (`gauss ctx recall`), and automatic topic-shift auto-compress (`src/ultracompress.js`, `src/compact.js`, `src/agent.js`, `--no-auto-compress`) with 100% parity against UltraCompress V6.1 tuned thresholds and automatic stateful provider reset on task shifts.
- Live prompt cache hit percentage on Antigravity ACP (`readAgyTranscriptUsageDelta` in `src/providers/agy/acp-session.js`) surfaced in the per-turn meter, TUI status band (`% cache`), `/context`, and `/session` with Steak Pi cumulative cache ratio parity.
- Hold-delete (>1.3 s) input clear in the TUI composer (`HOLD_DELETE_CLEAR_MS = 1300` in `src/tui/app.js`).
- Support for `/model <provider>/<model> [effort]` slash syntax.

### Fixed
- `/new`, `/clear`, and `/resume` now wipe the terminal viewport and scrollback cleanly via `tui.reset()` and redraw a fresh `GAUSS` header so starting a new session looks like a brand-new session; `/clear` also resets session token usage and cache stats.
- `/compact` now falls back to Stage 2 UltraCompress VCC compaction on text-heavy multi-turn conversations, updates `lastContextTokens` on stateful providers, and persists metadata.
- `/export` now supports file paths containing spaces and reports write errors cleanly.

## [0.8.0] - 2026-12-13

### Added
- Non-blocking in-TUI update banner (`↑ Update available: Gauss <new> (you have <cur>) · run /update`) rendered directly above the status band and prompt composer whenever a newer non-skipped release is available.
- Seamless `/update` slash command inside interactive sessions (`/update` picker with **Update now**, **Skip**, and **Remind me later**, plus `/update now`, `/update check`, `/update skip`, and `/update auto on|off|status`). Updating from inside TUI cleanly closes the session, releases the active-session lock, and runs the verified updater directly in the same terminal.

## [0.7.0] - 2026-12-13

### Added
- Interactive slash commands `/new`, `/resume`, `/thinking` (`/effort`), `/copy`, `/session`, and `/logout`, plus `gauss logout`, case-insensitive slash-command matching, prompt previews in the `/resume` picker, and overflow hints on `/` completion.
- Async Antigravity catalog and usage probes (`listAgyModelCatalogAsync`, `readAgyUsageAsync`) and `provider.offeredEfforts` on live Antigravity ACP sessions.

### Fixed
- `/model` now probes `agy usage` and `agy models` asynchronously in parallel with a 20s timeout and a non-blocking `Loading models…` status hint instead of freezing the TUI event loop sequentially with an 8s timeout.
- Mid-session `/thinking` (and model/effort updates) now propagate to live Antigravity ACP sessions via `session/set_config_option`; `/thinking` validates against the active session's offered thought levels and keeps the live ACP session open if an unsupported level is rejected.
- `GAUSS_AGY_TRANSPORT=headless` now invokes `agy` with `--output-format stream-json -p=<prompt>` and parses native `agy` `event` (`init`, `step_update`, `result`) NDJSON streams, preserving multi-turn `--conversation` continuity and surfacing `ERROR` results cleanly.
- `gaussConfigDir`, `gaussCacheDir`, `gaussDataDir`, `defaultInstallDir`, and `installKind` now honor `env.HOME` / `env.USERPROFILE` instead of bypassing custom environments with `os.homedir()`.

## [0.6.2] - 2026-12-12

### Fixed
- The macOS and Linux installer checks the downloaded app before replacing the current one. If activation fails, it restores the existing app and launchers.

## [0.6.1] - 2026-12-12

### Fixed
- Direct OpenAI Responses requests keep a stable cache key within each session. Caller-supplied headers still take precedence.
- The model picker filters out signed-out providers and asks you to disambiguate an ID offered by multiple providers.
- The benchmark runner now checks both command success and the verdict printed by the checker. It saves each measurement as it finishes. Prior comparisons have been withdrawn.
- `gauss update` now installs verified direct releases and offers opt-in automatic updates after sessions. Global npm and Homebrew upgrades go through the matching manager. Checkouts and project dependencies are not replaced. Rollback cleanup allows parallel sessions, while installs and rollbacks require an idle installation.

## [0.6.0] - 2026-12-12

### Added
- `/login` in a session and `gauss login` on the command line: Sign in with ChatGPT (OpenAI's documented "ChatGPT plan usage" flow: dynamic client registration, PKCE, `chatgpt.tokens.use.direct`) straight from Gauss. The sign-in is stored in the same owner-only `auth.json` entry Steak Pi uses, so one sign-in serves both.
- `/model` with no argument opens a selection list of the models your sign-ins offer (the ChatGPT account catalog from `GET /v1/models`, the agy catalog, and the current model). Type to filter, arrows to move, Enter to pick; models with effort levels then offer an effort list. `/model <id>` picks the provider whose catalog lists the id; `/model <provider> <model> [effort]` still works.
- A slash-command prefix with exactly one match runs on Enter (`/mo` or `/mod` runs `/model`); `/model <prefix>` completes from the loaded model list, and Tab completes too.

### Fixed
- An expired ChatGPT sign-in is renewed automatically with its refresh token instead of failing with "sign-in expired". Renewal runs under Steak Pi's own `auth.json.lock`, re-reads the file inside the lock and keeps every other entry, so Gauss and Steak Pi never revoke each other's rotated refresh tokens. A refused renewal names the cause and says to run `/login`.

## [0.5.1] - 2026-12-12

### Added
- `--provider openai` at `api.openai.com` now falls back to the ChatGPT-subscription sign-in that Steak Pi stores (`openai` OAuth entry in `~/.pi/agent/auth.json`, or `$PI_CODING_AGENT_DIR/auth.json`) when no API key is configured, so a ChatGPT plan can run GPT models in Gauss with no second login. The file must be owner-only; an expired sign-in fails with a named error. The token is read-only, never logged, and never sent to a custom `--base-url`. Public export `readChatGptOAuthKey`.

## [0.5.0] - 2026-12-11

### Added
- `gauss models [--json]`: lists the models the local `agy` login offers from `agy models`, grouped by ACP base model with the thought levels each one supports. Claude models served by the Google/Antigravity subscription are displayed as `Claude ... (Gemini)` so they are never confused with a Claude Code subscription login.
- `gauss usage [--json]`: parses `agy usage` into a separate **Gemini** subscription meter (the provider's `Gemini Models` and `Claude and GPT models` buckets with their weekly / 5-hour windows, remaining percentage and reset time), kept apart from Claude Code subscription meters. `gauss doctor` now shows the same meter and the agy model count.
- Public exports `parseAgyModels`, `listAgyModelCatalog`, `groupAgyModels`, `AGY_EFFORT_LEVELS`, `parseAgyUsage`, `readAgyUsage`, `formatAgyUsageMeters`, `AGY_METER_ID` and `AGY_METER_LABEL`.

### Fixed
- Antigravity ACP model selection now maps an effort-suffixed id (`<base>-<effort>`) to the session's base model option plus its separate `thought_level` option, re-picks effort after a model switch, and refuses an unoffered model or effort with a named `AgySelectionError` (`AGY_MODEL_NOT_OFFERED` / `AGY_EFFORT_NOT_OFFERED`) instead of letting agy silently run its default Gemini model.

## [0.4.7] - 2026-12-11

### Fixed
- Host tools now receive the provider single-call tool cap (`maxToolTimeoutS`) and the call deadline (`deadlineAt`) in their execute `ctx`, so a host bash tool (Carl) can clamp its own command below the agy MCP deadline with the same detached-work guidance.
- The agy false-positive guard for `gauss-tools` load failures compares the whole delivered tool result, not only its first 8,000 characters, so a failing command that prints the phrase late in long output no longer restarts a healthy session.

## [0.4.6] - 2026-12-11

### Fixed
- Antigravity ACP (`agy`) provider now clamps single-call `bash` timeouts below the HTTP MCP client deadline (default `170s`, configurable via `maxToolTimeoutS` / `GAUSS_AGY_TOOL_TIMEOUT_S` / `GAUSS_AGY_MCP_TIMEOUT_S`, including per-call deadlines for queued parallel calls) and returns a clear tool result instructing the model to run long work detached (`nohup CMD > LOG 2>&1 &`) and poll instead of hanging past the client deadline.
- Antigravity ACP loopback MCP bridge and session now detect HTTP MCP transport failures (aborted/closed/errored `tools/call` streams) and ACP-reported `gauss-tools` load/deadline failures, closing the broken ACP session/bridge and reopening a fresh one with conversation history so the next tool call works in the same turn.

## [0.4.5] - 2026-12-11

### Added
- `--session-id <id>` (and `--session-id=<id>`) CLI flag for launchers to pin a deterministic session directory (`<sessionsRoot>/<id>/meta.json` and `transcript.json`), strictly validated against path traversal and written immediately on startup with `pid` and live `turnState` (`idle` | `running` | `final` | `aborted` | `error` | `max_turns`).

### Changed
- Raised default `maxTurns` from `100` to `500` so long autonomous multi-step sessions no longer truncate prematurely at step 100.
- Interactive TUI and `GaussAgent` no longer silently display `✓ complete` when `maxTurns` is reached: Gauss now records `turnState: "max_turns"`, emits an explicit notice/error state, and cleanly closes any wedged stateful provider session (e.g. Antigravity ACP with a parked tool call) so subsequent messages work immediately.

## [0.4.4] - 2026-12-11

### Added
- Built-in finish guard (`src/finish-guard.js`, enabled by default with `maxPushes: 3`, cap `20`) that keeps turns going when open todos or unfinished work phrases remain before stopping, while respecting operator stop requests, genuine external blockers (2FA, credentials, payment/approval, legal sign-off), provider/API error turns, and `maxTurns`. Opt out via `--no-finish-guard`, `GAUSS_FINISH_GUARD=0|false|off|no`, config `finishGuard: false`, or `new GaussAgent({ finishGuard: false })`; tune via `--finish-guard-max-pushes <N>`.

## [0.4.3] - 2026-12-11

### Fixed
- Antigravity ACP sessions now prefix generated `tool_use_id`s with a per-session random nonce (`agy_tc_<nonce>_<seq>`) so recreated or resumed sessions never collide with earlier transcript IDs, and `deliverToolResults()` deduplicates by `tool_use_id` (keeping the newest result) and guards missing parked entries instead of crashing with `Cannot read properties of undefined (reading 'resolve')`.

## [0.4.2] - 2026-12-10

### Fixed
- Startup and `/model` switches now resolve each model's actual context window from on-file model catalogs (`~/.config/gauss/models.json`, `~/.pi/agent/models.json`, `~/.pi/agent/models-store.json`, provider probe caches, and Gauss's own learned provider-reported cache at `~/.cache/gauss/context-windows.json`) instead of defaulting every model to 200k before turn 1.
- Unlisted models with no on-file context window now default to 1,000,000 tokens (`DEFAULT_CONTEXT_WINDOW`) instead of 200,000, while still adopting any provider-reported window on the first turn and persisting it (bounded to 256 entries, 0600) for future startups.

## [0.4.1] - 2026-12-10

### Added
- Requests to `opencode.ai` (by hostname) carry `x-opencode-session` and `x-opencode-client: gauss`; a header you set yourself stands.
- The CLI tries a busy (408, 429, 5xx, 529) or unreachable endpoint twice more, honouring `retry-after` up to 30 s (`GAUSS_MAX_RETRIES`, config `maxRetries`). Embedded hosts opt in with the provider option `maxRetries`; the default stays 0, so their own fallbacks run at once.
- A light colour scheme (`GAUSS_THEME=light`, or `COLORFGBG`).

### Changed
- Startup: `node:http` and the shims load on first use, and `--version` and `gauss ctx` load neither the agent nor the TUI. Importing Gauss adds about half as much to a process as before.
- `/undo` removes files made since the snapshot, no longer resets your staging area, and says how to take it back. Snapshots reuse one git index instead of re-reading the workspace and leaving a whole index behind every turn.
- A step that only checks for transcript edits no longer reads and hashes the file; images named in the transcript are read once; streamed responses are scanned once, whatever size their chunks are.
- Anthropic requests also mark where the previous request was cached, so a step with more than 20 blocks of parallel calls still finds it; trimming to four markers never gives up the newest message.

### Fixed
- `gauss -p` to a pipe cut replies off at 64 KB when the reader was slow. Ctrl-C (and SIGTERM, SIGHUP) left the running command behind. It also stops when its reader goes away.
- `--no-session` left command output and undo snapshots in the data folder.
- Errors: a multi-line API error overwrote the band and composer; JSON and HTML bodies are now one sentence, and keys quoted in them are redacted at the source.
- Context overflow folded away what the user had asked since the first message. It also pruned results of the newest parallel calls before the model saw them, and could split a call from its results in an edited transcript.
- Transcript repair kept results without a call, and duplicates; providers refuse both. Messages edited to plain string content were dropped. Half an emoji, from any cut, made every later request invalid.
- Bash: `cmd &` held its call until the timeout, which then killed it; a NUL or a command over the OS argument limit ended the whole turn; output over 2 GB read as empty, and over 2 MB was reported with the wrong size.
- OpenAI-compatible: parallel calls under one stream index were merged into one broken call; a stream cut off in a tool call ran it, and a cut-off reply passed for a whole one; the last event's usage was lost without a closing blank line.
- TUI: escape sequences in model, command and error text reached the terminal; code blocks and typed text lost their indentation; emoji were measured too narrow and wrapped rows; the cursor could split an emoji; Esc took half a second; dragging the window edge replayed the conversation at every step; a block cut off by Esc inverted all Markdown after the next resize; pasted CRLF doubled; history discarded the draft; `/compact` reported twice.
- `/model` sent another provider the configured base URL and API key. `maxParallelTools` was read from the configuration but not applied; non-numeric number flags broke the run; `gauss ctx` was not on the PATH when installed under a folder with spaces.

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
