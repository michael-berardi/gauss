# Changelog

All notable changes to Gauss are documented in this file.

## [2.3.21] - 2027-01-02

### Changed
- **Clack 0.12.0 toolchain:** rebuilt and bundled with Clack 0.12.0 (bringing `clack-host` fast macOS Apple Silicon in-memory runner, pooled HTTP connections, cached lazy-DFA `std::regex`, arena-backed collections, zero-envelope SSE helpers, and `std::fs::walk`).

## [2.3.20] - 2027-01-02

### Changed
- **Native Clack-first runtime upgrades (`agy.cl`, `tools.cl`, `images.cl`, `compress.cl`, `models.cl`, `update.cl`, `request.cl`):** replaced external `head`/`tail` subprocess forks with native `std::fs::read_range`, switched image base64 encoding to built-in `std::encoding::base64::encode`, eliminated `/bin/sh` + temp-file stdin wrappers in `compress` and `models` via `std::process::run_timeout_stdin`, replaced `curl` in `update.cl` with native `std::http::send`, and updated the system prompt's `replace_once` reference to `std::fs::replace_once`.
- **Clack 0.11.0 toolchain:** rebuilt and verified with Clack 0.11.0 (which also doubles loopback TCP listen backlog to 128 and adds `std::gpu` Metal acceleration).

### Fixed
- **Loopback MCP bridge burst resilience & transport recovery (`agy.cl`):** drained up to 16 queued TCP connections per `bridge_loop` tick instead of 1 (preventing `dial tcp 127.0.0.1:<port>: connect: operation timed out` under heavy parallel tool bursts and CPU load), and recognized `rejected by transport` in `track_delivery` so failed MCP deliveries trigger Gauss's clean single reconnect.

## [2.3.19] - 2027-01-02

### Added
- **Context-overflow auto-compaction recovery (`clack/src/stream.cl`, `clack/src/agent.cl`):** HTTP 400/413/422 context-length refusals now compact the clean session transcript once and retry instead of aborting the turn, preserving ATIF-v1.7 step indices and avoiding stacked preambles while strictly excluding rate-limit errors.
- **Thinking-only reply recovery (`clack/src/stream.cl`, `clack/src/agent.cl`, `clack/src/store.cl`):** when a reasoning model emits reasoning tokens without visible text or tool calls (and did not hit the output limit), Gauss nudges up to 2 consecutive times, preserves ATIF steps, uses provider-safe non-empty history blocks, and resets the counter after useful turns.
- **Consecutive failing/empty bash doom-loop guard (`clack/src/tools.cl`):** appends a lightweight `[loop warning]` after 3+ consecutive identical single-command bash failures or empty outputs, without false positives on parallel calls or non-empty polling.
- **Cross-harness tool argument aliases (`clack/src/tools.cl`, `clack/src/images.cl`):** `bash` accepts `script` alongside `command`/`cmd` and `timeout` (seconds up to 3600, ms above 3600) alongside `timeout_s`/`timeout_ms`; `view_image` accepts `file_path`, `filePath`, `file`, and `image_path`.
- **Non-interactive quiet shell defaults (`clack/src/tools.cl`):** exports `PAGER=cat`, `GIT_PAGER=cat`, `MANPAGER=cat`, `PIP_PROGRESS_BAR=off`, and `TQDM_DISABLE=1` when unset to prevent pager hangs and progress noise without overriding user env vars.

### Changed
- **File-backed batch bash stdio (`clack/src/tools.cl`):** standard `bash` runs now redirect stdout/stderr to a GC-claimed private temp file before `exec`, so unredirected background daemons (`cmd &`) never hang the tool call or die of `SIGPIPE` after cleanup.
- **Tail-prioritized output shaping (`clack/src/tools.cl`):** collapses long terminal `\r` progress runs (`>=3` frames) transparently while keeping CRLF, short `\r` lines, and saved raw output files intact; truncates large outputs at 1/3 head + 2/3 tail on line boundaries with line-range and `grep -n`/`sed -n` hints while preserving `[... N bytes omitted; <note>]`.
- **Transient retry resilience & `max_tokens` alignment (`clack/src/stream.cl`, `clack/src/request.cl`, `clack/src/compress.cl`):** bumps default transient retries from 2 to 4 (honoring short `Retry-After` up to 60s), clamps `max_tokens` when tight to prevent strict-gateway 400s, and reserves Anthropic's default 16384 output budget plus system prompt bytes in `compress::fit_context` so compaction fires before output caps shrink.

## [2.3.18] - 2027-01-01

### Fixed
- **Allow bracketed dynamic-route paths in `usap_subagents` `ownedPaths` (`clack/src/usap.cl`):** paths containing literal `[` and `]` (such as Next.js, Astro, SvelteKit, and Click `[slug]` / `[[...catchall]]` routes) are accepted instead of being rejected as unsupported glob patterns, while `*` and `?` wildcards (outside trailing `/**`) remain rejected.
- **Commit `usap_hub` read receipts on delivered AGY bridge previews (`clack/src/agy.cl`):** when an AGY bridge `usap_hub` `wait`/`status` response exceeds the 8.7 KiB short-bridge budget and is delivered as a `bridge_summary` (with `runFile`/`outputFile` paths), Gauss now attaches and commits `mcp_receipts` once written to the open bridge socket — preventing repeated false `[finish guard]` and `[workers]` "has finished, not read yet" reminders on large worker reports.
- **Clack 0.10.13 toolchain & bundle:** rebuilt and bundled with Clack 0.10.13 (fixing borrowed-view use-after-free in `splitn`/`rsplitn` and view-returning calls).

## [2.3.17] - 2026-12-29

### Added
- **Automatic image downscaling (`clack/src/images.cl`, `clack/src/usap.cl`):** `view_image` (>3.75 MB or >8000 px) and `usap_subagents` `images:` (>20 MB or >8000 px) now automatically shrink oversized screenshots into a private viewable JPEG copy (never upscaling, cleaning up worker copies on run finish/refusal) instead of refusing them, while preserving exact validation errors for corrupt or non-image files.
- **Single-worker cancellation in `usap_hub` (`clack/src/usap.cl`):** `usap_hub` `action: "cancel"` now accepts `worker` alongside `runId` (or alone when one active run matches) to halt a single worker, cascade cancellation to its `dependsOn` dependents, and release its path claims without disrupting sibling workers or overwriting the run's outcome.

### Fixed
- **Rolling per-turn image limit (`clack/src/images.cl`):** raised the per-turn `view_image` counter ceiling from 50 to 500 so long multi-site visual QA turns are not halted prematurely while `newest_views` continues capping per-request context to 20 images / 15 MB.
- **Manual & installer reload detection (`scripts/install.sh`, `clack/src/update.cl`):** `scripts/install.sh` now writes `~/.cache/gauss/installed-version` atomically, and `update::replacement` also detects binary size changes on disk so running sessions notice updates installed outside `gauss update`.
- **Clack-first inline detector & prompt (`clack/src/config.cl`, `clack/src/request.cl`):** expanded `uses_inline_other_lang` to detect versioned Python (`python3.12`), flag clusters (`-Ic`, `-u -B -c`), stdin/pipe (`python3 -`), `env`/`sudo`/`uv run`/`npx`/`bun`/`tsx`, `perl -0pe`/`-lane`, `ruby -rjson -e`, `$()` substitutions, and `bash -c`/`-ec` without false positives on `-X`/`-W`/`-m`/`-M`; stopped suppressing the hint when `clack -e` appears alongside inline Python/Node in the same command; updated the Clack-first prompt to recommend stdin `-` for multiline or any quotes and note `std::fs::replace_once`.
- **Full test runner coverage & Linux build cleanup (`clack/tests/test_gauss_clack.sh`, `clack/tests/test_live_chrome.py`, `scripts/build-linux.sh`):** wired all 13 previously-skipped test suites plus `test_v2317_audit_fixes.py` into `test_gauss_clack.sh`; updated `test_live_chrome.py` for the 2.3.16 status timer copy; added clean signal-exit traps (`INT`/`TERM`/`HUP`) in `build-linux.sh` so interrupted builds leave no `.linux-build.*` directories.
- **Toolchain (`clack/src/j.cl`, `AGENTS.md`):** rebuilt and bundled on Clack 0.10.12.

## [2.3.16] - 2026-12-29

### Fixed
- **Status band timer copy (`clack/src/tui_chrome.cl`)**: remove the redundant word `turn` before the elapsed counter (`running 2h 30m` / `thinking 4s` instead of `running turn 2h 30m`), keeping the footer concise and compatible with terminal activity parsers.

## [2.3.15] - 2026-12-29

### Fixed
- Align root `clack.toml` version with `clack/Clack.toml` for the full signed release build (all 2.3.14 fixes included).

## [2.3.14] - 2026-12-29

### Fixed
- **Rebuilt on Clack 0.10.11** (`std::http::sse_headers`, SSE idle timeout, inferred-owner drop checks).
- **SSE `Retry-After` rate-limit cooldowns (`clack/src/stream.cl`)**: read HTTP response headers via `std::http::sse_headers` on 429/rate-limit SSE responses so header-only `Retry-After` / `x-ratelimit-reset-*` limits set accurate cooldown windows instead of falling back to defaults.
- **Cross-session USAP path claims (`clack/src/usap.cl`, `clack/src/store.cl`, `clack/src/signals.cl`)**: added OS-flocked, fail-closed cross-session `ownedPaths` claims with shutdown drain fencing so concurrent sessions cannot silently edit overlapping paths, malformed claims fail closed, and claims are held until worker threads join.
- **USAP path canonicalization & globbing (`clack/src/usap.cl`)**: properly expand `~/` and strip trailing `/**` globs and resolve symlinked parent paths before checking `ownedPaths` overlap.
- **USAP review verdicts & plain refusals (`clack/src/usap.cl`)**: catch nonzero `BLOCK` counts even on positive-leading summary lines (`Verdict: SHIP — 6 SHIP / 2 BLOCK`), classify zero-tool plain refusals as `BLOCKED` / `declined` (preserving `NO_WORK` for owned-path zero-work workers), and hold back downstream DAG dependents on `NO_WORK`, `BLOCKED`, or declined upstreams.
- **Linux worker signal isolation (`clack/src/signals.cl`)**: detect worker `/bin/sh -c` wrappers via `/proc/<pid>/cmdline` as well as `/proc/<pid>/environ` so worker process groups receive their full shutdown grace window on Linux.
- **TUI reload footer prefix (`clack/src/tui_chrome.cl`)**: prefix the reload/exit hint with `◆` so terminal pane-delivery detectors never misclassify it as a multiline user draft and delay incoming messages.

## [2.3.13] - 2026-12-28

### Fixed
- **Subagents TUI ordering (`clack/src/tui_chrome.cl`)**: always group in-progress workers first (followed by queued/waiting and stopped/failed) and place completed workers together at the bottom of the Subagents panel instead of mixing completed and running rows.

## [2.3.12] - 2026-12-28

### Fixed
- **Per-provider subagent concurrency (`clack/src/usap.cl`)**: `--max-workers` (default 8, cap 32) now applies per usage provider instead of across a single shared pool, within a shared global cap of `max(64, 4 × --max-workers)` (bounded at 128) with fair round-robin scheduling across providers and cross-provider failover re-queuing (so three providers can run 24 subagents at once, and queuing on one provider does not block workers targeting another while global capacity remains).

## [2.3.11] - 2026-12-28

The first published release with the changes of 2.3.10, which was tagged but not released.

### Fixed
- The daily cleanup also removes temporary folders of killed runs on Alpine Linux, where `ps` does not list the arguments of all processes.

## [2.3.10] - 2026-12-28

### Added
- **Images during the work:** `view_image` opens a PNG, JPEG, GIF or WebP file with every provider, Claude Code and Antigravity included. Tasks of `usap_subagents` take `images: [paths]`, checked before any worker starts, and a run records `imagesDelivered`. An image that is damaged or over 8000 pixels on a side is refused by name, and one the provider refuses is taken out so the conversation goes on.
- **Verdicts that match the review:** `FAIL`, `VISUAL FAIL`, `REJECT`, `REJECT_WITH_FIXES`, `DEFECT` and `NOT APPROVED` at the start of a report are recorded. `NO_WORK` marks a worker that called no tool and left its `ownedPaths` unchanged, and holds back what depends on it. `declined` marks a policy refusal of the provider, which is never sent on to another model.
- **Used-up routes go last:** the reset time of a limit is remembered for all sessions, so new workers start on a route that works.

### Fixed
- `usap_hub wait` without `runId` watches every running run, not only the newest one.
- A worker waits out a lost connection for up to three minutes, then hands over to the next route.
- Large command output of a worker is kept in its temporary folder and can be read until the worker ends.
- A stopped or failed worker keeps its last words and its last tool call. An aborted turn records why in `meta.json`.
- After an interrupted turn the model gets a list of older commands that may have changed something, and the file with every call.
- A long message reaches a working `agy` run as a file instead of waiting for the next turn.
- The reason of a failed step skips test titles and Node.js frames, prefers `not ok` and error names, keeps the text of a panic behind a long path, and says `cancelled` instead of `exit -1`.
- A rejected `todo` call names the fields it received.
- The daily cleanup closes turns and runs of dead sessions, and removes temporary folders of killed runs and what the Node.js releases installed.

### Changed
- Built with Clack `0.10.10`, which is also the version bundled in the release archives.

## [2.3.9] - 2026-12-28

### Fixed
- **The opened Subagents panel shows every worker:** `Ctrl+U` lists all workers of all running runs, as `Ctrl+T` does for the to-do list, instead of stopping at 10 or fewer. With both open the workers get their rows first. Only a pane with fewer rows than workers still ends in `+N more workers`, with the working ones kept in view.
- **Titles and models instead of run numbers:** a row has the job title on the left and the model on the right. `usap-…` numbers no longer stand in front of titles, in the opened header, or in the line about a finished run. A worker without a label is named by its task or the goal.
- **No repeated states:** a running worker shows only its elapsed time and a finished one only `✓`. `failed`, `cancelled`, `interrupted` and `queued` are still written out, and interrupted workers count as failed instead of looking active.

## [2.3.8] - 2026-12-28

### Changed
- **ATIF-v1.7 with embedded subagent trajectories:** `--atif` / `GAUSS_ATIF_PATH` now writes `ATIF-v1.7`, automatically embedding `usap_subagents` worker trajectories into `subagent_trajectories` (with unique `trajectory_id`s and `subagent_trajectory_ref` links on parent observations, including backfilled background dispatches and bridge calls) and isolating workers from inheriting `GAUSS_ATIF_PATH`.
- **Compiler-gated Clack-first default:** Auto-enabling `clackFirst` now checks for a C compiler (`$CC`, `cc`, `clang`, `gcc`, plus Linux distro headers) without spawning a subprocess, so minimal Linux containers without a compiler never waste turns on `clack -e` while containers with a compiler enable bundled Clack automatically.
- **POSIX `/bin/sh` fallback:** The `bash` tool falls back cleanly to `/bin/sh` when `/bin/bash` is absent (such as stock Alpine containers without the `bash` package).
- **Worker limit forwarding & reply-room compaction:** Subagent workers on the same provider and model now inherit `--context-window` and `--max-output-tokens` directly on argv (without leaking across fallback routes), and local compaction reserves configured `--max-output-tokens` headroom (clamped to half the window).
- **Retry & effort reliability:** HTTP `429` responses now retry with bounded backoff alongside `5xx` errors; headless `--print` (both stdin and inline argument) buffers text until a stream completes so mid-stream drops retry cleanly without duplicate output; `--effort default` omits `reasoning_effort` / `reasoning.effort` on OpenAI endpoints.

## [2.3.7] - 2026-12-28

### Changed
- **Bundled Clack in every release archive:** `gauss-*-macos-arm64.tar.gz`, `gauss-*-linux-arm64.tar.gz`, and `gauss-*-linux-x86_64.tar.gz` now bundle the matching `clack` binary (statically linked on Linux, Developer ID signed on macOS) right alongside `gauss` with its runtime embedded inside—zero separate downloads and zero `GAUSS_NO_CLACK` opt-out.
- **Sibling `clack` discovery next to `gauss`:** Gauss locates bundled `clack` directly beside the running `gauss` executable (including unpacked directories off `PATH` such as `/opt/...`) and exposes its directory on `PATH` for `bash` tool calls automatically.
- **Unified installer & updater:** `scripts/install.sh` and `gauss update` install/upgrade both `gauss` and bundled `clack` atomically from the single SHA-256-verified release archive while preserving any strictly newer `clack` already present.

## [2.3.6] - 2026-12-28

### Added
- **Native ATIF-v1.6 trajectories:** `--atif <path>` or `GAUSS_ATIF_PATH` exports system, user and agent steps, tool calls and observations, reasoning when supplied, and per-step and total token counts. Atomic snapshots retain completed steps across context compaction. The CLI path takes precedence; no trajectory is tracked or written by default.
- **Chat Completions controls and reasoning:** `openai-chat` sends `max_tokens` for `--max-output-tokens` / `maxOutputTokens` and `reasoning_effort` for a nonempty effort. Streamed and plain replies preserve and replay assistant `reasoning_content` without printing it as answer text.
- **Unlimited turns:** `--max-turns 0` or `maxTurns: 0` removes the turn cap, including for worker attempts. The default remains 400; positive limits are capped at 1,000.

### Fixed
- Restored normal SIGPIPE handling in child shells so short pipelines and high-volume tool gates terminate. Kept steering queued on truncated bridge previews and refreshed stale idle usage after a transcript was restored without changing session order.
- **AGY MCP bridge output budgeting & zero-loss receipts:** bound AGY bridge tool and `usap_hub` replies strictly below the 10 KiB disk-spill threshold (preserving valid UTF-8 head + tail diagnostics, exit codes, and `out/` file pointers), keep head + tail in failure step journals, defer `outputShown` read receipts in `bridge_mode` until response flush completes, and preserve unread completed sibling workers inside partially cancelled runs.
- **AGY mid-turn transport outage recovery:** track ACP/bridge tool-delivery failures across the entire turn (not only zero-call turns) so bridge socket drops fail distinctly and trigger bounded work-log recovery without replaying already-executed mutations.
- **TUI failure diagnostics, retry deduplication, and turn visibility:** ignore zero-count summaries (`0 failed`, `0 errors`) when picking step failure reasons, require full-command hash identity before collapsing failed bash retries as recovered, label turn elapsed time distinctly (`turn …`), fix multi-run USAP panel header attribution & render signatures, and keep compact recent subagent outcomes visible.
- **USAP runtime & validation hardening:** reject misplaced batch-root `ownedPaths`/`readPaths` and task-level `constraints`, validate `readPaths`, reject unsupported `worker` on `usap_hub cancel`, require explicit `runId` when multiple active runs exist, retain path reservations until workers drain/reap, check persistence writes before state transitions, carry remaining wall/turn budgets across fallback attempts, surface `REQUEST_CHANGES`/`PARTIAL`/`BLOCKED` verdicts prominently, and add provider-neutral guidance preferring native `usap_subagents`/`usap_hub` over raw CLI agents in bash.
- **Tool validation, `/model` catalog parity, and finish guard:** return actionable field examples for invalid `bash` / `todo` arguments, resolve direct `/model provider/model` switches through catalog enrichment (`baseUrl`/`configDir`) on par with the interactive picker, dedupe repeated finish-guard prompts on unchanged externally blocked plans, distinguish unread worker results from running workers, and add deterministic watchdog cleanup to `test_live_chrome.py`.

### Changed
- Built with Clack `0.10.9` (and updated `clackFirst` prompt to mention `clack -e -` stdin for multiline scripts).

## [2.3.5] - 2026-12-28

### Added
- **Interactive TUI `/model` selector:** typing `/model` with no arguments now opens a live, filterable TUI selection list (↑↓/Ctrl-P/N/PgUp/PgDn to navigate, ←→/Tab to cycle reasoning effort inline, type to filter across provider/model/label/source, Ctrl-R to refresh, Enter to apply, Esc to cancel) populated from the active route, `config.json` (`models`, top-level default, and `workers`), `last-route.json`, signed-in Codex `models_cache.json`, and cached/async-probed `agy models` (plus ACP `configOptions`), all filtered by `blockedModels` with strict provider neutrality.
- **Live `/model ` completion & CLI parity:** typing `/model <query>` in the composer now shows live matching model suggestions (including `provider/...` prefixes) with Tab completion, `/model <partial>` opens the picker pre-filtered, direct switching supports `provider/model@effort`, `provider/model effort`, `antigravity` aliases, and exact catalog model IDs, and `gauss models [--json] [--refresh]` lists discovered models from the CLI.

### Changed
- Built with Clack `0.10.8`.

## [2.3.4] - 2026-12-28

### Added
- **Out-of-the-box Clack setup:** `scripts/install.sh` and first-run interactive setup automatically download, SHA-256 verify, and install Clack (plus runtime) when absent on macOS arm64 (and `gauss update --clack` installs or refreshes it on demand), while failing soft so Gauss runs standalone with zero errors on offline or clean machines without Clack.
- **Stronger Clack-first guidance & built-in bash hints:** upgraded the built-in `clackFirst` system prompt to explicitly prefer `clack -e` / `clack run` over inline `python3 -c`, `python3 - <<`, `node -e`, `perl -e`, and `ruby -e` (noting built-in `serde_json` and `std::fs`), and added non-blocking built-in `bashHints` that nudge inline non-Clack invocations back to Clack whenever `clackFirst` is active.
- **Off-PATH Clack discovery:** Gauss detects Clack installed beside `gauss` (`$GAUSS_BIN_DIR` / `~/.local/bin`) and exports that directory to child tool shells when needed, and `gauss doctor` reports the resolved `clack` binary path.

### Changed
- Built with Clack `0.10.7`.

## [2.3.3] - 2026-12-27

### Added
- **Provider-adaptive `/login`:** added interactive `/login` (with `/help` listing and Tab completion) that adapts to the active provider (`claude auth login` with the active/failed `CLAUDE_CONFIG_DIR`, `codex login` with auth reload, `agy login`, or API-key env guidance for direct HTTP providers) while cleanly suspending and restoring TUI raw mode.
- **Independent review workers:** when `kind: "review"` resolves from `workers.review`, Gauss places independent models ahead of the current session's own model (including effort-suffix variants) so a model does not self-review when other reviewers are configured.
- **Session cleanup:** at most once a day, saved sessions unused for 14 days lose their `out/` spill files, and the oldest unused ones are deleted while all sessions exceed 500 MB. Open, live and recently used sessions are never touched. `GAUSS_SESSION_TTL_DAYS` (`0` turns it off) and `GAUSS_SESSION_MAX_MB` change the limits.

### Fixed
- **Closed terminals:** SIGHUP and SIGTERM stop the turn, its commands and its workers, save the conversation, mark the turn aborted and release its lock. `nohup` is respected, and the exit status still names the signal.
- **Dead runs:** listing sessions closes worker runs and removes turn locks left by a Gauss that is gone.
- **Long answers:** built with Clack 0.10.6 so streamed SSE replies enforce a 3-minute idle timeout (reset on incoming headers, chunks, and upload progress) instead of cutting off active replies at 180 seconds; the non-streaming fallback also waits three minutes instead of one.
- **Rollback:** commands in open sessions keep working after `gauss update --rollback` to a version without shell isolation.
- **Workers:** cancelled and skipped workers record `endedAt`; quitting after `/new` or `/resume` also stops the workers of the earlier conversation.

### Changed
- **Idle cost:** finished worker runs are read once instead of on every redraw and idle tick.

## [2.3.2] - 2026-12-27

### Added
- **Bare startup:** running `gauss` with no arguments opens a fresh interactive session using the last-used terminal provider, model, and thinking effort (saved privately in `~/.config/gauss/last-route.json` with no credentials or URLs).
- **Live frame recovery:** press `Ctrl-L` to redraw the live TUI frame from home without restarting, stopping a running command, or losing a draft.

### Changed
- **TUI header:** replaced top-right shortcut hints with the right-aligned red `PARETO CYBERNETICS` wordmark (`#ff3b28` with 256-color fallback).

### Fixed
- **Terminal isolation:** isolate child tool shells from the controlling terminal (`TIOCNOTTY`) and close inherited descriptors above stdio so noisy subprocesses cannot corrupt live TUI frames, while preserving process-group timeouts, cancellation, and monotonic bridge/worker deadlines.

## [2.3.1] - 2026-12-27

### Fixed
- **Persistence & compaction:** `--no-persist` no longer writes or erases saved conversations across `/resume`, `/continue`, `/new`, `/clear`, or `sessions`; interactive `/compact`, RPC `compact`, persistent `/clear`, and `ctx prune`/`ctx compact` now acquire the turn lock, recover/catch up atomically under one lock, rebuild display history on divergent compaction, and update the context meter before saving.
- **Streaming & providers:** Gemini SSE now requires `finishReason` before accepting text or tool calls (rejecting truncated streams on EOF); AGY quiet-time detection resets on unfinished JSONL line growth; direct API worker progress reports the latest tool and flushes its initial heartbeat.
- **`gauss mcp` & subagents:** scrub `ULTRATERM_UI_TRANSCRIPT_FILE` / `ULTRATERM_UI_SESSION_ID` so MCP workers never overwrite coordinator UI transcripts; narrow foreground dispatch locking so independent background runs are not blocked; cancel only newly started runs on request cancellation; eliminate leaked/stale `.cancel-*` markers; deduplicate and drain `--events` on shutdown; enforce JSON-RPC 2.0 envelope and exact protocol-version validation; defer MCP read receipts until reply claim; resolve single-worker relative `cwd` once; deliver large worker prompts via private 0600 files instead of argv/`pipe_write`; terminate HTTP-blocked workers promptly on `SIGTERM`.
- **Reload & paths:** symlink-safe session path canonicalization so relative `GAUSS_SESSIONS_DIR` survives `/new` + `/reload`; preserve editor history across between-step reloads; fix flag-parsing phase shift and failed-swap step journaling in `reload.cl`; disambiguate same-basename UI transcripts across roots; reject `.` / `..` session IDs and empty session roots; preserve reconciled dead-session metadata on idle open; render trailing partial rows during streaming tables.
- **Toolchain:** built with Clack 0.10.4.

## [2.3.0] - 2026-12-27

### Added
- **`gauss mcp`:** an MCP server on stdio that gives another agent program `usap_subagents` and `usap_hub`, with the same schemas, worker kinds and engine as a Gauss session. `--session <id>` keeps runs across a restart, `--data <dir>` chooses where, and `--events <file>` records background runs that finish. Closing the server stops its workers and marks their runs `interrupted`. See [the guide](docs/guide.md#gauss-mcp).

## [2.2.4] - 2026-12-26

### Changed
- **TUI chrome:** remove the leading `◆` diamond prefix from the top `GAUSS` header, the model name in the status band, and the bottom active-phase indicator (`thinking` / `running` / `responding`).

## [2.2.3] - 2026-12-26

### Fixed
- **Terminal:** repaint only changed live rows when the layout stays put. Moving the cursor or changing focus no longer redraws the panels, status bar and draft. Keep the input line steady across streamed newlines even without a task panel.
- **Streamed tables:** keep the header visible while waiting for its separator, and commit pending tables before a tool or the end of a turn.
- **Worker reports:** include the final turn, tool count and latest command even for fast calls. Preserve partial replies on failure without using their words to decide whether to retry another route.
- **Toolchain:** built with Clack 0.10.2.

## [2.2.2] - 2026-12-26

### Fixed
- **USAP worker error output:** keep both the first 1 KB and the trailing lines (within 4096 bytes) instead of dropping everything after the first 4 KB, so final crash/error lines are never lost behind verbose stderr or unparsed output.
- **Session metadata:** automatically reconcile dead `"turnState":"running"` entries in `meta.json` to `"aborted"` when listing or opening sessions if the recorded Gauss PID is no longer alive (preserving `updatedAtMs` and session ordering).
- **Antigravity ACP:** reset the quiet-timeout timer whenever live transcript scanning observes new bytes, preventing false 300-second timeouts during long high-effort thinking turns while still timing out genuinely silent stalls.
- **Mousewheel input:** add regression coverage confirming SGR/X10 wheel reports are cleanly consumed without leaking escape bytes while left clicks continue to toggle drawers.
- **Toolchain:** built with Clack 0.10.1.

## [2.2.1] - 2026-12-26

### Added
- **Reload in this terminal** with `/reload` or Ctrl-R. Saved sessions pick up an updater install automatically at a safe pause, without repeating commands or losing unread helper results. A direct provider can resume after a tool batch; external CLIs finish their turn first.
- **Visual resume:** `/resume`, `/continue` and startup show the conversation, steps, task list and usage. A bounded, private screen snapshot preserves presentation without adding to model input.
- **Clack and Clackium by default when available.** Gauss checks `PATH` once at startup. It prefers Clack for scripting and new CLIs, and Clackium for headless QA and extraction. `gauss doctor` shows both preferences. Set `clackFirst` or `clackiumFirst` to `false` to turn either off. The four tools are unchanged.

### Fixed
- **Terminal:** no more tall blank gap above the Subagents and TODO boxes after live step rows shrink during a long turn.
- **Terminal:** eliminate live-area flicker during streaming, wrapping output, resize replays, and box updates (in-place wrapped overwrites, smooth box anchoring across newlines, 40 FPS stream coalescing, and accurate emoji-cluster/CSI/OSC column widths).
- **Long conversations:** retain recent follow-up requests when shortening a long tool loop. Keep them in order without carrying over obsolete reminders or orphaning tool results.
- **Codex:** restore the per-conversation prompt-cache routing key across tool calls and resume.
- **macOS startup and tool calls:** the 2.2.0 random-number helper called itself instead of `arc4random`. This build includes the correction.
- **Antigravity:** when an answer reports only resource tools instead of `gauss-tools` and no Gauss tool has run, reconnect once with the original request. A second failure is reported as an error rather than success. Failed agent setup also cleans up its temporary directory.
- **To-dos:** accept `tasks` within a phase and `ids` for batch changes. Direct API step summaries now show `action` as well as `op`.
- **Worker runs:** shorter IDs are easier to copy. Unknown IDs return up to three recent IDs without acting on a guess. Old IDs still work.
- **Terminal:** keep the input line on screen between turns. Match bash hints against the original command, and stop suggesting a higher timeout at the limit.
- **Direct API connections:** show the transport error when the connection fails before any response headers arrive.

## [2.2.0] - 2026-12-26

### Added
- **Optional `instructions` and `bashHints` in `config.json` (`clack/src/config.cl`, `clack/src/request.cl`, `clack/src/tools.cl`)**: `instructions` appends cache-stable standing instructions to Gauss's core system prompt across every provider and USAP worker; `bashHints` appends deduplicated non-blocking `[hint]` lines to matching `bash` results using case-insensitive `*` globs (`match` and optional `unless`). Stock configs without these keys add zero prompt bytes.

### Removed
- **The Node.js version and the `gauss-harness` package** (`src/`, `bin/`, `package.json` and their tests). Gauss is now one native program, built with Clack 0.10.0.
- **Windows** and Macs without Apple silicon: there is no native build for them. Stay on 2.1.40 there.

### Changed
- Releases carry native programs for macOS (Apple silicon) and Linux (arm64, x86_64); `install.sh` installs only those.
- A program that used `gauss-harness` as a library runs the `gauss` command instead (`--json`, `--rpc`).

## [2.1.40] - 2026-12-25

### Changed
- **Built on Clack 0.10.0 (`clack/src/j.cl`)**; building from source now asks for Clack 0.10.0 or later.

## [2.1.39] - 2026-12-25

### Fixed
- **Automatic recovery from mid-turn Antigravity ACP `INVALID_ARGUMENT (code 400)` (`clack/src/agy.cl`, `clack/src/agent.cl`, `clack/src/request.cl`)**: when Antigravity returns a generic mid-stream `INVALID_ARGUMENT (code 400): Request contains an invalid argument.` during `session/prompt` (such as oversized combined `todo` + `usap_subagents` turns), Gauss now resumes the ACP session once with guidance to split large tool calls, and if that fails again or no steps were recorded, hands off cleanly to a fresh ACP conversation with the recorded work log instead of aborting the turn. Specific field/schema 400s and setup errors still fail fast.
- **Live USAP worker progress in `usap_hub status` and `list` (`clack/src/agent.cl`, `clack/src/agy.cl`, `clack/src/claude_code.cl`, `clack/src/usap.cl`)**: USAP workers (`GAUSS_WORKER=1`) now stream throttled live progress heartbeats (`pid`, `turns`, `toolCalls`, `lastTool`, `updatedAt`, plus `maxTurns`) into the run state so parents can monitor running workers without polling `ps`/`lsof`.
- **Incremental and per-worker `usap_hub wait`, plus newest-first `list` (`clack/src/usap.cl`, `clack/src/request.cl`)**: `usap_hub(action: "wait", worker: "<label>")` now validates the worker upfront, wakes as soon as that worker finishes, and returns its filtered result; `usap_hub(action: "wait", any: true)` wakes as soon as any additional worker finishes. `usap_hub(action: "list")` now sorts newest runs first and supports `activeOnly: true`.
- **Proactive USAP worker turn-budget warnings (`clack/src/usap.cl`, `clack/src/claude_code.cl`, `clack/src/agy.cl`, `clack/src/agent.cl`)**: bounded workers (`maxTurns`) now receive their turn budget in the worker prompt and receive `[turn budget]` warnings at 3 turns and 1 turn remaining before hitting `--max-turns`.
- **`todo` accepts `set` / `write` / `reset` aliases (`clack/src/tools.cl`)**: `todo({ action: "set", items|todos|phases: [...] })` now maps to `replace` (and single-item `set` maps to `update`) instead of rejecting with `there is no op "set"`.
- **Built on Clack 0.9.1 (`clack/src/j.cl`)**.

## [2.1.38] - 2026-12-25

### Fixed
- **Antigravity ACP sessions now see the `gauss-tools` MCP tool arguments (`clack/src/agy.cl`, `clack/src/request.cl`)**: `agy` lazy-loads MCP tools behind `call_mcp_tool` without showing their JSON schemas to the model. Gauss now appends a compact, cache-stable parameter guide (including configured `workers` kinds for parent sessions, while keeping workers free of delegation tools) to the `agy` ACP system prompt.
- **Run-level USAP defaults and tilde paths now apply to every worker (`clack/src/usap.cl`, `clack/src/claude_code.cl`)**: run-level `kind`, `provider`, `model`, `effort`, `configDir`, `baseUrl`, `cwd`, and `maxTurns` passed on `usap_subagents` are inherited by tasks that do not override them instead of being silently dropped. Leading `~` / `~/` in `configDir`, `cwd`, and `--config-dir` now expands to `$HOME`.
- **`usap_hub` and `usap_subagents` help, aliases, and shorthand parity (`clack/src/usap.cl`, `clack/src/request.cl`, `clack/src/agy.cl`, `clack/src/tools.cl`)**: `usap_hub` now supports `action: "help"` and common action aliases (`ls`/`runs`, `get`/`inspect`/`check`/`poll`/`tail`/`logs`/`output`/`results`, `await`/`join`, `stop`/`abort`/`kill`, `routes`/`models`/`usage`/`?`) and validates `action` before checking for existing runs. `usap_subagents` now accepts `{ action: "help" }` (and hub forwarding), single-worker `{ task, ... }` shorthand, `workers`/`workersJson` aliases, `readPaths`, `timeoutMs`, and gives a clear usage error when no tasks are provided.
- **Antigravity ACP re-reads `configOptions` after a model switch (`clack/src/agy.cl`)**: `session/set_config_option` now applies `model` first and refreshes `configOptions` from its response so `thought_level`/`effort` is applied accurately for the newly selected model.

## [2.1.37] - 2026-12-25

### Changed

- Rebuilt on Clack 0.9.0. The commands work as before.

## [2.1.36] - 2026-12-25

### Fixed
- **A command no longer spills its own text over the screen (`clack/src/usap.cl`)**: with a Claude Code or Antigravity login, and for commands behind `--tool-gate`, a command that crashed or ran on a full disk left its whole text on the terminal, over the conversation. That was the shell around the command naming it in an error. This shell no longer writes to the terminal, nor do the ones around Claude Code, Antigravity and helpers.
- **On a full disk the model learns what happened (`clack/src/tools.cl`)**: a command that ran keeps its exit status, with a note that its output may be cut. One that could not run says so and names the likely cause. Until now both ended with "the command ended without a status".

## [2.1.35] - 2026-12-24

### Fixed
- **A killed worker no longer stays running until the six-hour limit (`clack/src/usap.cl`)**: when a worker process died without writing its exit marker, Gauss kept waiting on the closed pipe, holding its worker slot and `ownedPaths` until `GAUSS_WORKER_LIMIT_MS`. Gauss now detects end-of-stream on the worker pipe and marks the worker failed immediately.
- **A worker stopped at its limit keeps its last words and cost (`clack/src/usap.cl`, `clack/src/agent.cl`)**: halting a worker at the time limit now preserves the worker's reported token usage and tail of its partial output instead of discarding both.
- **Background worker launches report immediate setup failures (`clack/src/usap.cl`)**: `usap_subagents` with `background: true` now waits briefly for startup so immediate errors (such as a missing API key or bad route) show up right away instead of returning `queued`. Blocked routes in a named route's fallback tail are skipped before launch, and `antigravity` normalizes to `agy` on the fallback path.
- **Finish guard omits completed tasks and stops repeating across turns (`clack/src/agent.cl`, `clack/src/tools.cl`, `src/finish-guard.js`)**: in native Gauss, `[finish guard]` lists only unfinished tasks instead of repeating already-done items and remembers reminded lists across turns in a session so an unchanged list does not re-nag every turn. Both native Gauss and the Node package (`src/finish-guard.js`) recognize confirmation wording and dated limit resets on blocked tasks.
- **`--continue` and `gauss sessions` follow last-updated time (`clack/src/config.cl`, `src/cli.js`)**: session listing now sorts by `updatedAtMs` / `updatedAt` rather than folder name (so UUID session names no longer outrank newer timestamped ones), `--continue` skips empty zero-message sessions, and the Node CLI no longer falls into `Date.parse(0)` on native sessions.
- **Live Claude Code input feeder exits cleanly on pipe EOF (`clack/src/claude_code.cl`)**: if Gauss exits without sending `end` and has not yet been reaped, the feeder shell now tells an immediate pipe EOF apart from its five-second idle timeout and breaks cleanly instead of looping and leaving an orphaned child process behind.

## [2.1.34] - 2026-12-24

### Added
- **You choose the models of helpers (`clack/src/usap.cl`)**: lists of routes under `workers` in `config.json`. The model picks a list by name with `kind`. When a route is at its limit, signed out or does not offer the model, the next one takes over, and the run says what was tried. Until now a helper without a named model ran on the model of the conversation, often the most expensive one, and a used-up limit ended it.
- **Runs show what helpers cost**: provider, tokens, cost and the time they ended.
- **`constraints` on a run** reaches every helper, and fields Gauss does not know are named in the answer (`ignoredFields`).

### Fixed
- **The model knows when to use helpers (`clack/src/request.cl`)**: the instructions named the tool but never said when it pays. With providers that load no instructions of yours, long work with independent parts was done one after the other.
- **No result of a helper is lost (`clack/src/agent.cl`)**: a run with `-p` that ended its turn too early stopped its own helpers. The model is now told to fetch their results first. After a stopped turn, the next message says which helpers still work and which have finished.
- **Waiting costs one request (`clack/src/usap.cl`)**: a wait without a time ended after 30 seconds, and a run in the foreground after two minutes, each with another request to ask again. Both now last until the helpers are done, you write, or the longest time a call may take is over.
- **Helpers no longer get the tools for helpers**, which they cannot use.
- **A key goes only to its own provider (`clack/src/config.cl`)**: an address set for one provider also applied to another one named with `-m`, `/model` or by a helper, which then sent its own key there. `--base-url`, `--api-key` and `--api-key-env` now hold for the provider Gauss starts with, `GAUSS_BASE_URL` and `GAUSS_API_KEY_ENV` for `GAUSS_PROVIDER` or else that one, and `baseUrl` and `apiKeyEnv` in `config.json` for the provider the file names. `/model` picks up the address and the key of the new provider. A helper on the provider of the conversation gets the key of the conversation.

### Changed
- The descriptions of the tools are shorter. The first request is as large as before (1,289 tokens).

## [2.1.33] - 2026-12-23

### Fixed
- **The keyboard stays with Gauss (`clack/src/tui.cl`)**: a command that started an interactive shell, such as `zsh -ic`, could take the terminal and end without giving it back. No key arrived after that: no message, no Esc, no Ctrl+C, and at the prompt Gauss could close. Gauss now takes its terminal back before it reads a key, also from a command that still runs, and restores the mode of the terminal if the command changed it. A shell that put Gauss in the background keeps the terminal.
- **An attached image shows once (`clack/src/images.cl`)**: a dropped screenshot stood in the message as its full path and again as `[image: name]`. The label now stands where the path was. The model still gets the path and the image.

## [2.1.32] - 2026-12-23

### Fixed
- **A task that waits for something outside no longer draws reminders (`clack/src/tools.cl`)**: the native version reminded the model of every open task, also of one marked blocked because of a missing approval, a sign-in or a limit that ends at a stated time. Each reminder was a full request that could change nothing. Such a task now stays on the list and the turn may end, as in the Node.js version. A task blocked for any other reason, or by a limit without its end, still draws them.
- **A used-up quota counts as such a limit (`src/finish-guard.js`)**: "out of quota for 71 h" was not recognized by the Node.js version, only "rate limit" and "cooldown" were.

## [2.1.31] - 2026-12-23

### Fixed
- **`--max-turns` holds on a Claude login (`clack/src/claude_code.cl`)**: it was never passed on, so a run there had no limit. It is passed on when you, a config file or a worker's `maxTurns` names one; without one there is still none.
- **A run that reaches its limit keeps what it said (`clack/src/agent.cl`)**: `--json` gave an empty text with `max_turns`. It now holds the last words of the model. A worker that reached its limit is reported as failed, with those words.
- **Reminders of open tasks end (`clack/src/agent.cl`)**: a model that left its list as it was got the same reminder until the turn limit, each time as a full request. After three without a change of the list, the turn ends.

### Added
- **`--json` tells what a run did**: `requests` (model requests, where the provider tells), `toolCalls`, and `cacheWrite1h` in `usage`, the part of the cache writes with the one-hour lifetime, which costs more. A run on a Claude login used to look like one turn.

### Changed
- **The default turn limit is 400 instead of 48 (`clack/src/main.cl`)**: long work on an API key stopped halfway.

## [2.1.30] - 2026-12-23

### Fixed
- **A break of Google's service no longer costs an Antigravity run its work (`clack/src/agy.cl`)**: when no answer came for five minutes, the turn or worker failed and everything it had done was lost to it. Gauss now starts `agy` again, resumes the same conversation and goes on. In a terminal one line says so. It tries three times without any new work, and 20 times in one turn, before it gives up and names the reason.
- **An error of Antigravity is no longer taken for an answer (`clack/src/agy.cl`)**: "failed to construct executor" or "Individual quota reached" came back as the finished reply of a worker. An error that passes by itself is tried again; a used-up quota fails at once and says so.
- **A command or a wait of more than five minutes reaches Claude again (`clack/src/claude_code.cl`)**: Claude Code gave up on it after 300 seconds, so the model read an error while Gauss showed the call as finished. Gauss now tells it to wait for as long as the call takes.
- **Workers are no longer stopped after 60 minutes (`clack/src/usap.cl`)**: longer work was cut off and reported as "interrupted or timed out". The limit is now six hours and only there for a worker that hangs, `GAUSS_WORKER_LIMIT_MS` changes it, and the report says whether the limit or a stop ended the worker.
- **The model sees which providers a worker can have (`clack/src/request.cl`)**: it guessed names like `claude`, and the call was refused. A missing worker folder is now named in the error.
- **A quoted image path copied from a narrow pane still attaches the image (`clack/src/images.cl`)**: the line breaks of the pane were part of the path, so the model never saw the picture.

## [2.1.29] - 2026-12-23

### Fixed
- **A failed step no longer repeats its "Thinking" line (`clack/src/tui_chrome.cl`)**: while the only step so far had failed, its line was up to five columns too long for the pane. It wrapped, and each redraw left one more copy above it. The line now fits and ends with "failed".
- **No live line can wrap (`clack/src/tui.cl`)**: lines in the live area were cut to the pane only below 60 columns. They are now cut at every width.

## [2.1.28] - 2026-12-23

### Changed
- **Built with Clack 0.6.2 (`clack/src/j.cl`)**: decimal numbers are rounded after each step again, as before Clack 0.6.

## [2.1.27] - 2026-12-23

### Changed
- **Built with Clack 0.6.1 (`clack/src/j.cl`)**: the native program is 1.2 MB instead of 1.5 MB.
- **Measured again (`docs/benchmarks.md`)**, now with Claude Sonnet 5.6 and the newest Claude Code.
- **A finished worker's report is shown in full once (`clack/src/usap.cl`)**: every look at a run repeated all reports so far, which filled the model's memory. After the first time it is cut to 200 characters; asking for that worker by name gives all of it. `list` names runs and workers, without reports.
- **A change to the to-do list answers with the change (`clack/src/tools.cl`)**: what changed, the task in progress, and how many are open and done. It repeated the whole list after every step. `list` still gives everything.

### Fixed
- **A login that is being renewed is tried again (`clack/src/claude_code.cl`)**: "OAuth session expired and could not be refreshed" ended the turn when no other login was left. Often another program is renewing the same login at that moment. Gauss now waits five seconds and tries once more in each turn, and one line says so.
- **An error can be read to its end (`clack/src/tui_chrome.cl`)**: it was cut to one row, before the cause. It now takes up to six.

## [2.1.26] - 2026-12-22

### Added
- **A Claude login at its limit hands over in the middle of a turn (`clack/src/claude_code.cl`, `clack/src/agent.cl`)**: "You've hit your weekly limit" ended the turn, and the next message went to the same login and failed again. Gauss now takes the next login of the account router, or of the list in `--config-dir`, gives it the work done so far, and goes on, at most 20 times in one turn. One line says so. A login that is spent is left alone until its limit resets, one that is signed out for ten minutes, and the router hears of the limits that Claude Code reports. When no login is left, the error says so and why.
- **No paid usage credits without your word (`clack/src/claude_code.cl`)**: when a plan is used up and Claude Code would go on with paid credits, the native binary now stops that run, as the Node.js package does, and moves on as above. `GAUSS_CLAUDE_CODE_ALLOW_USAGE_CREDITS=1` allows them.

### Changed
- **A command may take up to 600 s (`clack/src/core.cl`, `clack/src/tools.cl`)**: every provider had the 170 s that only Antigravity needs. The default stays 120 s, and the tools name the limit of their provider.
- **A wait for workers ends when you write (`clack/src/usap.cl`)**: your message waited until the wait was over. A wait may now take as long as a command; it was cut at 120 s without a word.
- **The model is told that it runs in Gauss (`clack/src/request.cl`)**: `CLAUDE.md` files and hooks written for Claude Code made it look for a to-do list or a subagent tool that is not there. Hooks stay on; one that should not run here can check `GAUSS_CLAUDE_CODE_RUN=1`.

### Fixed
- **A readable README (`README.md`, `docs/guide.md`)**: the README says what Gauss is and how to start; everything else is in a guide. It named three SDK hooks that do not exist; the guide names the real ones.
- **Token counts are right while Claude works (`clack/src/claude_code.cl`)**: the output count showed a small part of the real one until the turn ended, and stayed wrong after a stop. A stopped turn now has its cost as well.
- **A message that starts with a slash reaches the model (`clack/src/claude_code.cl`)**: typed while Claude works, `/review the last change` ran as a command of Claude Code, and the model never saw it.
- **A refused call says what was wrong (`clack/src/tools.cl`, `clack/src/usap.cl`)**: too many workers names their number and the limit, and a to-do call names the task it did not find.

## [2.1.25] - 2026-12-22

### Changed
- **Built with Clack 0.5.3 (`clack/src/j.cl`, `scripts/build-release.sh`)**: Gauss works as before. `gauss doctor` and context files named Clack 0.5.1 whatever the binary was built with; a release now stops unless that name is the compiler's own version.

## [2.1.24] - 2026-12-22

### Added
- **`gauss update --rollback` goes back to the version before the last update (`clack/src/update.cl`, `scripts/install.sh`)**: the native binary kept none. It stays beside the new one as `gauss.previous`, and what was rolled back is not offered again.
- **A native session says when there is a newer release (`clack/src/update.cl`)**: one note, at most once a day. The check is one anonymous request a day, in a process of its own, so no start waits for it. `gauss update --skip` silences that release; `GAUSS_NO_UPDATE_CHECK=1` or `"updates": {"check": false}` turns the check off, and a run with `-p`, `--json` or `CI` never makes one.
- **`gauss update --auto on` installs new releases by itself**: off unless you turn it on. An update that fails leaves the installed version and says why in `~/.cache/gauss/update.log`.

### Changed
- **`gauss update` starts a download once before it installs it (`clack/src/update.cl`)**: a program that cannot run on this computer, like the Mac binary of 2.1.22 before macOS 27, is refused and the installed one stays.
- **In a terminal `gauss update` shows the notes of the release and asks first**. In a script it installs at once, as before.

### Fixed
- **A file named `gauss` in the project never runs in place of Gauss (`clack/src/usap.cl`)**: started by its name alone, Gauss took such a file in the working folder for itself and started its workers with it. It now looks where the shell found it.
- **Without a home folder nothing is installed into the project (`clack/src/update.cl`)**: with an empty `HOME`, `gauss update` put the program into `.local/bin` of the working folder. It now stops and says why.
- **The installer tries a program before it installs it, like the update does (`scripts/install.sh`)**: a download that does not start here changes nothing, and the replaced version stays beside the new one. A relative `GAUSS_BIN_DIR` no longer leaves broken `gauss-agy` and `gauss-claude` links.

## [2.1.23] - 2026-12-22

### Fixed
- **The Mac binary starts on macOS 14 and later again (`scripts/build-release.sh`)**: the one of 2.1.22 asked for macOS 27. It is otherwise the same program. The release files now come from a script that refuses a binary for a newer macOS, one that holds a path of the computer it was built on, and one of another version.

## [2.1.22] - 2026-12-22

### Added
- **A conversation outlives a crash or a power cut in the middle of a turn (`clack/src/store.cl`, `clack/src/agent.cl`)**: Gauss saved the conversation when a turn ended, so a turn of several hours was lost with the computer. Every remark, tool call and result now goes to `steps.jsonl` beside `transcript.json` as it happens. `--resume` puts the steps of a cut-off turn back, and says which command was still running. The file is removed when the turn is saved. It holds for every provider.
- **A terminal finds its conversation again (`clack/src/ui_transcript.cl`, `src/ui-transcript.js`)**: the transcript that Gauss writes for UltraTerm names its conversation, and a resumed one goes on in the same file. UltraTerm 5.3.3 reopens each terminal with it.
- **`blockedModels` in `config.json` bans models (`clack/src/config.cl`, `src/config.js`)**: a list of `{ "match", "reason" }` entries. Gauss refuses a matching route when a session starts or resumes, on `/model`, and for workers: one blocked task in a `usap_subagents` call starts none of them, and a worker process refuses its own route. A list of the wrong shape stops Gauss with the key and the file named. Without the key nothing changes. A ban on one name of a provider holds for its other names.
- **`--max-output-tokens` (`clack/src/main.cl`, `clack/src/request.cl`)**, also `GAUSS_MAX_OUTPUT_TOKENS` and `maxOutputTokens` in `config.json`, sets the longest Anthropic reply for models and gateways that allow less than the 16384 tokens Gauss asks for.

### Fixed
- **Runs and locks of a Gauss that is gone are over (`clack/src/usap.cl`, `clack/src/store.cl`)**: after a restart, workers of the lost process stayed `running` for good and kept their files claimed. A process number that another Gauss got after the restart, or a lock file that a power cut emptied, no longer keeps a conversation closed.
- **A second Gauss on the same conversation leaves the first one's workers alone (`clack/src/usap.cl`)**: they were cancelled when the second one ended.
- **Two Gausses never work on one conversation at once (`clack/src/store.cl`)**: when several found the lock of a Gauss that was gone, more than one could take it.
- **A turn starts from what is saved, not from what was read when Gauss opened (`clack/src/agent.cl`)**: when another Gauss had gone on with the conversation, its turns were overwritten.
- **A gateway gets the whole name of a model (`clack/src/config.cl`)**: `--provider openai-chat --model anthropic/<model>` lost the part before the slash. Without `--provider`, `-m <provider>/<model>` now wins over the provider in `config.json` and `GAUSS_PROVIDER`, as in the Node.js package.
- **A direct API turn survives a broken tool call (`clack/src/stream.cl`)**: arguments that are not JSON ended the turn. The model now gets an error for that call and goes on.
- **A reply cut at the output limit goes on (`clack/src/agent.cl`)**: up to three times, and the parts come back as one answer. Anthropic replies may be 16384 tokens long instead of 4096.
- **Two messages of one speaker in a row go out as one turn (`clack/src/request.cl`)** for Anthropic and Gemini, because some gateways refuse them apart.
- **`transcript.json` is replaced whole or not at all (`clack/src/store.cl`)**: it is written beside the old file, flushed to the disk and then renamed.
- **`todo` takes a list for any operation (`clack/src/tools.cl`)**: `update` with `todos`, or `done` with `list`, was refused. A list of ids may hold them as text.
- **A worker on a provider that does not exist is refused before it starts (`clack/src/usap.cl`)**, with the names that do exist. An unknown `runId` says where to find the right one.
- **A long worker answer is kept whole (`clack/src/usap.cl`)**: everything after 16 KB was dropped without a word. The run now shows the start and the end and names the file with the whole answer.
- **Words before a refused tool list are no longer taken for the answer (`clack/src/agy.cl`)**.
- **The boxes hold still in a narrow pane (`clack/src/tui_chrome.cl`)**: ten seconds into a turn the status row became two rows and one again whenever `running` changed to `thinking`, and everything above it moved.

### Changed
- **Direct API models finish the same work for about 70% less (`clack/src/request.cl`)**: the instructions ask for relative paths, few round trips and a short answer in a one-shot run, and no longer ask for one programming language. On twelve ParetoBench tasks that were not used to write them, with DeepSeek V4.1 Flash, three runs each and all correct: $0.00032 per run against $0.00100 for 2.1.21, run side by side. In a terminal the answer still says what you need to know.
- **A conversation over a megabyte is sent at once (`clack/src/stream.cl`)**: curl first asked the server whether it may send, and waited a second when none answered, as many local servers and gateways do.
- **Anthropic reads the conversation so far from its cache (`clack/src/request.cl`)**, not only the instructions and tools.
- **A long session costs less per step (`clack/src/ui_transcript.cl`)**: each step rewrote the whole terminal transcript. It is one append now. With a 2 MB transcript a step writes 101 KB instead of 4.4 MB, uses a third of the CPU time, and peak memory is 14 MB instead of 78 MB.

## [2.1.21] - 2026-12-21

### Added
- **`--tool-gate <program>` asks a program before every `bash` command (`clack/src/main.cl`, `clack/src/tools.cl`)**: Gauss runs `<program> tool-gate bash <command> <folder>` and starts the command only if it exits 0. Anything else, including a missing program, stops the command, and what the program printed is what the model reads. It holds for every provider and for workers. The program may take up to 65 minutes, so it can ask a person. The Node.js package does not have the option.

### Fixed
- **A picture or a long text sent during a `claude-code` turn arrives (`clack/src/claude_code.cl`)**: Gauss 2.1.20 gave Claude Code its input through a named pipe. Claude Code stops hearing one when a message is larger than the pipe's buffer, so a pasted log or a screenshot stayed on the screen and was never read, and so did every message after it. The input is a plain pipe now. A 1.8 MB screenshot sent in the middle of a turn is answered at the next step.
- **An `agy` turn no longer ends when the model guesses a tool name (`clack/src/agy.cl`, `src/providers/agy/`)**: models try names such as `read_file`, `view_image` or `list_tools`. Gauss refused the permission, and `agy` ends the whole turn at a refusal, so the work was lost. Such a call now gets the list of real tools as its answer. After a refused native tool, or a turn that ends without a word, the session is asked to go on, at most twice; the tokens and cost of every round are counted.
- **A tool request that names another server is refused in every form (`clack/src/agy.cl`)**: a request with an empty `args` field hid the server's name.
- **A pane of three rows or fewer no longer hangs (`clack/src/tui_chrome.cl`)**: Gauss looked for a box size that fits and never found one.
- **An `agy` worker whose parent is gone ends quietly, and progress said before a later list update is no longer taken for the answer (`clack/src/agy.cl`)**.
- **`agy ACP failed` names the cause (`clack/src/agy.cl`)**: it asked you to check three settings whatever had happened. It now says what did: `agy` ended early and what it printed, it stayed silent, it opened no session, the model gave no answer and the stop reason, or which refused tool ended the turn.
- **The Node.js package recovers when a tool request dies before Gauss sees it (`src/providers/agy/acp-session.js`)**: the sentence `server name gauss-tools failed to load` was returned as the answer.
- **`todo` accepts a plain `items` list, with or without an `op`, and phases given as `items` (`clack/src/tools.cl`)**: a plain list was refused as an ambiguous task. Each item may carry its own `status` and `phase`.
- **A command that cannot start ends at once (`clack/src/tools.cl`)**: with `claude-code`, `agy` and workers, a command longer than the system allows, or one whose folder is gone, kept the turn waiting until the time limit. The model now reads why it did not start.
- **Escape stops everything the model asked for in that step (`clack/src/tools.cl`)**: with several calls at once, the to-do list was still changed and workers were still started after the commands had been stopped.
- **`stream transport failed` carries the network error (`clack/src/stream.cl`)**.

### Changed
- **The to-do box opens to the whole list (`clack/src/tui_chrome.cl`)**: a click or `Ctrl+T` used to hide the list. Closed, the box now shows the six tasks around the current one; expanded, it shows all of them, or as many as the pane has rows for. A finished list closes to its header.
- **Workers have their own limit (`clack/src/usap.cl`)**: `--max-workers`, 8 by default. They shared the limit of 4 for `bash` commands, so the fifth worker waited however little the others did.

## [2.1.20] - 2026-12-21

### Fixed
- **Tool calls longer than 60 seconds work with `claude-code` (`clack/src/agy.cl`)**: the loopback MCP bridge sent no response headers until a tool finished, and Claude Code drops a request that shows none after 60 s, so the model got `The operation timed out.` instead of the result. For every tool except `todo`, clients that accept an event stream now get the headers at once, a keep-alive comment every 15 s, and the result when it is ready. The advertised 120 s default and 170 s cap now hold.
- **A running command no longer blocks the bridge (`clack/src/agy.cl`)**: the bridge ran every call itself, so a long command also held up `todo` and `usap_hub`. Calls now run beside it within limits: `bash` obeys `--max-parallel`, worker dispatches run one at a time so two runs cannot claim the same `ownedPaths`, and at most 64 calls may be open. Claude Code still sends `bash` calls one at a time, because it only parallelizes tools declared read-only and `bash` is not.
- **A client that stops reading or hangs up cannot stall Gauss (`clack/src/agy.cl`, `clack/src/claude_code.cl`)**: replies are written only as fast as the client reads and are dropped after 2 s without progress, so other calls and cancels go through meanwhile. A message typed during a tool call goes, in order, to a call that is still connected, and a CLI that closes its output while a tool runs no longer locks up the turn.
- **MCP cancellation stops the command (`clack/src/agy.cl`, `clack/src/tools.cl`)**: `notifications/cancelled` was accepted and ignored.
- **Long thinking and long tools no longer end a turn (`clack/src/claude_code.cl`, `clack/src/agy.cl`)**: Gauss stopped a Claude Code run after 180 s without output, although the CLI prints nothing while the model thinks or a tool runs. The limit is now 15 minutes of silence with no tool running. The 5-minute `agy` limit also no longer counts tool time.
- **Context and usage are live and survive a stop or an error (`clack/src/claude_code.cl`, `clack/src/agy.cl`, `clack/src/stream.cl`)**: `claude-code` turns showed `0%` context until they ended and then reported the sum of every model call as the context size. The meter now follows the last prompt, totals count each message once, and a stopped or failed turn keeps the tokens it used, with or without the TUI.
- **A session saved by an older Gauss opens with its real context size (`clack/src/store.cl`)**: 2.1.19 and older saved the tokens of a whole `claude-code` run as the context, so a short conversation read `100%` full for good. Such a number is replaced with the size of the conversation when the session opens. Nothing was cut or compressed because of it.
- **A message sent while Gauss works is a normal message (`clack/src/claude_code.cl`, `clack/src/agy.cl`, `clack/src/tui_chrome.cl`)**: it was announced as `Steering queued` and handed to the model inside the output of a command, where Claude could take it for text planted by a web page and leave it. It now appears in the conversation like any other message. A running `claude-code` turn receives it as a real user message at its next step, and `agy` receives it under a random mark that only the system prompt names. The model is told to answer it at once and to do the work before it finishes. A message the model did not take, or that no step is left for, starts the next turn. Slash commands wait for the end of the turn.
- **Progress remarks stay out of the finished answer (`clack/src/agent.cl`, `clack/src/claude_code.cl`, `clack/src/agy.cl`)**: at the end of a long `claude-code` or `agy` turn, everything the model had said between its tool calls was printed as one block. Only the answer is shown now, plus the direct reply to a message sent during the turn. The conversation file keeps the remarks and the newest tool calls, so the next turn still knows what was done.
- **Escape works while a direct API sends nothing (`clack/src/stream.cl`)**: it took effect only when the server sent its next event or the connection timed out.
- **A cancelled worker stops completely (`clack/src/usap.cl`)**: Gauss killed only the worker itself, so its Claude Code process ran on and its temporary files stayed. The worker is now told to stop, ends its CLI and removes its files first. A command it was running stops too: it could finish later and overwrite newer work.
- **The worker and to-do boxes hold still (`clack/src/tui_chrome.cl`)**: in a short pane the to-do box disappeared and came back every time a step started or ended, most visibly with the worker box expanded. A box that does not fit now shows fewer rows and keeps its size.
- **An interrupted turn is remembered (`clack/src/agent.cl`, `clack/src/agy.cl`)**: with `claude-code` and `agy`, a turn that was stopped or failed left nothing in the conversation, so the next message met a model that knew nothing of the work. The conversation now keeps what the model had said and its newest tool calls with their results, up to 16 KB each, and shortening the history keeps them together with the request they belong to. Error text from the provider or from a worker stays out.
- **`claude-code` turns use the prompt cache (`clack/src/claude_code.cl`, `clack/src/request.cl`)**: the instructions named the working folder ahead of everything else, so every new folder wrote the whole prompt to the cache again, and the conversation went out as one block, so every turn did. The folder is left to Claude Code, which names it at the end, and each turn is a block of its own: only what is new is written. In a two-turn test, the second turn wrote 3,000 tokens instead of 12,200. System messages are no longer sent twice.
- **Attached images reach `claude-code` (`clack/src/claude_code.cl`, `clack/src/images.cl`)**: the native build sent only the file path. It now sends the newest 20 pictures of the conversation.
- **Commands get normal pipe behavior (`clack/src/main.cl`)**: Gauss ignored `SIGPIPE`, and every command inherited that, so `ls | head` could print `Broken pipe` and count as failed.
- **A failed step names its error or its exit status (`clack/src/tui_chrome.cl`)**: when no line looked like an error, the first line of normal output was shown as one. A Python traceback now shows its exception.
- **`GAUSS_SESSION` names the running session (`clack/src/config.cl`)**: commands could see an older session's folder inherited from the program that started Gauss.
- **Panes narrower than 40 columns draw correctly (`clack/src/tui.cl`, `clack/src/tui_chrome.cl`)**: Gauss laid out for 40 columns in any narrower pane, so rows wrapped and the status band was drawn twice. The minimum is now 20, and every row is cut to the pane.
- **`gauss doctor` names the Clack release it was built with**: it always said 0.4.1. The test suite now compares it with the compiler.
- **The source archive unpacks to `gauss/` again**: 2.1.18 and 2.1.19 used a versioned folder, which `install.sh` could not find on platforms without a native binary.
- **Direct API requests survive a brief server or network failure (`clack/src/stream.cl`)**: one failed request ended the turn, or a whole worker. It is now sent up to twice more when nothing of the reply was shown yet (`GAUSS_MAX_RETRIES`, 0 turns it off). Rate limits and refused requests still fail at once.
- **A failed stream says why (`clack/src/stream.cl`)**: the provider's code and message were dropped and only `stream error` was left. Anything that looks like a key is hidden.
- **A worker on the wrong provider says so (`clack/src/usap.cl`)**: a task that names another model but no `provider` runs on the session's provider. When such a worker exits with an error, the message now says so, and so does the tool description.
- **`/update` no longer ends the session (`clack/src/update.cl`)**: when a newer release existed or the check failed, it closed Gauss. It now shows the answer and stays open.
- **README and `docs/updates.md`**: options, notices and commands that only the Node.js package has are no longer described as part of the native binary, and size, startup, memory and speed were measured again with this release. The Steak Pi cost comparison is no longer quoted: it was measured on the Node.js version 0.11.3 and does not describe the native binary.
- **`scripts/bench-vs-pi.mjs --gauss-bin`** runs the benchmark with the native binary.

## [2.1.19] - 2026-12-21

### Fixed
- **Attach Gauss's loopback HTTP MCP bridge to native Clack `claude-code` runs (`clack/src/claude_code.cl`, `clack/src/agy.cl`, `clack/src/stream.cl`)**: native `gauss --provider claude-code` previously passed `--tools ""` and `--strict-mcp-config` with no `--mcp-config`, leaving Claude Code with zero tools (`bash`, `todo`, `usap_subagents`, `usap_hub`) even though Gauss's system prompt instructed it to use `bash`. It now reuses the authenticated loopback HTTP MCP listener (`agy::bridge_start` / `drain_bridge` / `bridge_end`), writes a per-turn `--mcp-config` (with object-map `headers`) and `--system-prompt-file`, passes `--allowedTools` for the four `mcp__gauss-tools__*` tools, streams live tool/todo/cancel events via the bridge, prevents double-execution of MCP-handled `tool_use` blocks (while keeping legacy mock-CLI `tool_use` round trips intact), separates multi-turn assistant text chunks with blank lines, prevents account failover/retry after any MCP tool has executed (avoiding duplicate side effects), prefers `stderr` diagnostics over partial assistant text on nonzero exit, and deletes the temp MCP dir on exit.
- **Cancel in-flight MCP `bash` commands via `bridge_cancel` (`clack/src/tools.cl`)**: `run_jobs()` now executes single-job bridge bash calls through a cancellable pipe polling `bridge_cancel` (80 ms), letting Escape abort running `claude-code` and `agy` MCP bash commands promptly instead of blocking until the 170 s timeout.

## [2.1.18] - 2026-12-21

### Fixed
- **Route `claude-code` logins through the optional local account router in native Clack Gauss (`clack/src/claude_code.cl`, `clack/src/main.cl`)**: restores parity with Node Gauss (`src/providers/claude-code/accounts.js`) by consulting `GAUSS_CLAUDE_ACCOUNT_ROUTER`, `ULTRATERM_ACCOUNT_ROUTER`, or `~/.ultraterm/bin/ut-provider-accounts` when neither `GAUSS_CLAUDE_CODE_CONFIG_DIR`, `CLAUDE_CONFIG_DIR`, nor `--config-dir` is set (disable with `GAUSS_CLAUDE_ACCOUNT_ROUTER=off`). Previously, native `gauss --provider claude-code` ignored the router and always spawned `claude` against the default login directory, failing with `Failed to authenticate: OAuth session expired and could not be refreshed` when the default login was retired or signed out. Fails closed if the router offers no account or repeats an excluded account, and fails over across eligible accounts (up to 4 attempts) on auth/plan errors.
- **Recognize expired OAuth session errors as account-auth failures (`clack/src/claude_code.cl`, `src/providers/claude-code/accounts.js`)**: `is_auth_error()` and `isAccountAuthError()` now match `Failed to authenticate`, `OAuth session expired`, and `could not be refreshed` so both native and Node Gauss automatically fail over to the next eligible routed account.

## [2.1.17] - 2026-12-21

### Fixed
- **Detach `bash` tool stdin from parent TTY (`clack/src/tools.cl`)**: `command()` now redirects `</dev/null` on `/bin/bash --noprofile --norc -c`, preventing child processes from inheriting Gauss's live raw-mode terminal (`isatty(0)` is now always `false`, fixing `clack test` panics in `prompt_line_without_terminal_reads_plain_lines` and preventing child commands from hanging on or stealing TUI keystrokes while preserving heredoc stdin).
- **Smart 60/40 head+tail truncation & actionable timeout diagnostics (`clack/src/store.cl`, `clack/src/tools.cl`, `clack/src/request.cl`)**: outputs over 16 KiB now preserve both head (9.6 KiB) and UTF-8-safe tail (6.4 KiB) around an omission marker with the saved `out/` path so compiler errors and tracebacks at the end are immediately visible; timed-out commands report their timeout ceiling and detach hint; `timeout_s` is exposed in the `bash` tool schema alongside `timeout_ms`.
- **TUI failure burst parity & cleaner command summaries (`clack/src/tui_chrome.cl`, `clack/src/tui.cl`)**: retried commands whose later call succeeds are counted as `recovered` instead of lingering as `failed`; `grep`/`rg` no-match exits are treated as non-errors; collapsed and live bursts show the **most recent** unrecovered failures (with `… +N more failed` when >3 fail) and cap long command labels on narrow panes so the error reason stays visible; `first_error_snippet` recognizes timeouts/missing-path errors and skips `cargo:rerun-if-changed=` lines; `summarize_shell_cmd` strips dangling unclosed quotes on multi-line `-c` invocations (e.g. `python3 -c (+18 lines)`).

## [2.1.16] - 2026-12-21

### Fixed
- Rebuilt macOS release binaries with `MACOSX_DEPLOYMENT_TARGET=14.0` and Developer ID signing (`Clack 0.5.1`), restoring complete JS SDK tree in release archives.

## [2.1.15] - 2026-12-21

### Changed
- Rebuilt native Gauss binary on Clack v0.5.1.

## [2.1.14] - 2026-12-21

### Fixed
- **Orphaned USAP workers auto-exit when parent Gauss exits (`clack/src/usap.cl`, `clack/src/store.cl`, `clack/src/agent.cl`, `clack/src/stream.cl`, `clack/src/agy.cl`, `clack/src/claude_code.cl`)**: USAP workers now receive `GAUSS_PARENT_PID` and cooperatively abort active HTTP/SSE streams, ACP/CLI pipes, and turn loops within <500ms if their parent Gauss process dies (preventing reparented `PPID=1` workers from burning tokens after a pane closes).
- **Immediate Escape cancel during AGY `usap_hub wait` (`clack/src/agy.cl`, `clack/src/usap.cl`)**: AGY's loopback MCP bridge now passes a per-session cancel marker touched before thread join, unblocking `usap::wait_run` in <50ms on Escape instead of freezing the TUI for up to `timeoutSeconds`.
- **Actionable USAP diagnostics & per-task provider overrides (`clack/src/usap.cl`, `clack/src/request.cl`)**: workers hitting `max-turns` or exiting `0` with empty text now report their exact `stopReason` and turn count instead of opaque `GAUSS_EXIT:0`; multi-line worker stderr is accumulated (capped at 4 KiB) instead of overwritten by only the last line; `tasks: [null]` returns an actionable `tasksJson` fallback hint; and tasks accept optional `configDir` / `baseUrl` overrides while remaining strictly provider-neutral.
- **Split-ESC reassembly for mouse clicks & focus events + smarter error snippets (`clack/src/tui_chrome.cl`)**: trailing bare `\x1b` bytes are buffered in `ctrl_carry` with a 250ms idle window (60ms mid-turn) and reassembled through `process_input_controls`, preventing dropped split SGR clicks/FocusOut events and false interrupts under load; `first_error_snippet` now prefers traceback/error lines over leading stdout banners.

## [2.1.13] - 2026-12-21

### Fixed
- **Restored click-to-expand on thinking steps, committed tool bursts, TODO list, and USAP Subagents panel (`clack/src/tui_chrome.cl`, `clack/src/tui.cl`, `clack/src/stream.cl`)**: re-enabled SGR mouse reporting (`\x1b[?1000h\x1b[?1006h`, opt-out via `GAUSS_NO_MOUSE=1`), added split-safe SGR/X10/URXVT mouse & private-CSI filtering before the composer editor (zero leaked escape bytes), restored viewport row-span hit-testing for committed bursts, live `◆ Thinking` / `◆ Working` bursts (click or `Ctrl+O`), the rounded TODO panel (click or `Ctrl+T`), and the USAP Subagents panel (click or `Ctrl+U`).
- **Unfocused terminal cursor defect (`clack/src/tui_chrome.cl`, `src/tui/app.js`)**: enabled DECSET 1004 focus reporting (`\x1b[?1004h` / `\x1b[?1004l`), immediately hide the hardware cursor (`\x1b[?25l`) on FocusOut (`\x1b[O`) and restore (`\x1b[?25h`) on FocusIn (`\x1b[I`) or input so inactive panes never display an unfocused hollow square box, and restored the 2-space composer placeholder gap (`╰─   Message`) matching Node Gauss and `ut-coordinator`.
- **AGY ACP crash on retired `load_tools`, opaque ACP errors & stderr isolation (`clack/src/agy.cl`)**: allowed `gauss-tools/load_tools` in ACP permission checks and return an idempotent already-loaded MCP response instead of rejecting permission and cancelling the AGY cascade; preserved JSON-RPC error messages/codes and redirected `agy` stderr to a private session temp file so child warnings never corrupt the TUI and failures name their exact cause.
- **USAP worker stderr TUI ghost-row corruption & `claude-code` auth error surfacing (`clack/src/usap.cl`, `clack/src/claude_code.cl`)**: redirected USAP worker stderr (`2>&1`) so failed workers never write directly into the parent's live TUI terminal (preventing cursor-row drift and duplicated `◆ Thinking` ghost rows) and report their actual error detail instead of blank `GAUSS_EXIT:1 `; captured `<synthetic>` / `api_error` / stderr messages in `claude_code.cl`.
- **Backslash continuation command labels & macOS `setpgid` EPERM race (`clack/src/tui.cl`, Clack runtime)**: `summarize_shell_cmd` now skips bare trailing `\` after `cd ... && \` continuations instead of displaying `Running \ (+1 line)`, and rebuilding against the patched Clack runtime eliminates intermittent `Operation not permitted [exit -1]` failures on concurrent bash tool calls.

## [2.1.12] - 2026-12-21

### Fixed
- **Zero ANSI TUI leakage in non-TUI modes (`clack/src/tui_chrome.cl`, `clack/src/agent.cl`)**: guarded `commit`, `commit_raw_row`, `render_note`, `render_user_band`, `render_assistant`, `flush_stream_partial`, and `end_turn_steering` on `cfg.tui`, checked `cfg.has("stream_log_idx")` before treating it as `>= 0`, and removed unconditional raw-mode escape sequences from `agent::fail()` so `--json`, `-p`, `--rpc`, and error exits stay completely clean on PTYs.
- **BMP emoji & regional-indicator width in GFM tables and narrow panes (`clack/src/tui.cl`)**: added `Emoji_Presentation=Yes` BMP code points (e.g., `✅`, `❌`, `⚡`, `⭐`) and regional indicators as width `2` in `cp_width()`, fixing misaligned table right borders and phantom narrow-pane line wraps.
- **Word-wrapped user message bands & no leading blank line on streamed replies (`clack/src/tui_chrome.cl`)**: `user_band_text` now wraps at word boundaries when a space exists past the first third of a line (while still hard-wrapping unbroken tokens), and leading blank lines before streamed assistant replies/tables are suppressed.
- **Immediate cooperative Escape cancellation during streaming (`clack/src/stream.cl`)**: added a `cancel_ch` channel between `wait_worker_cancel` and `http_response` to freeze output immediately, close the active SSE stream on the next event, skip fallback HTTP requests, and transition cleanly to `stopped` without emitting a spurious `"provider returned an empty response"` error.
- **Standard readline `Ctrl+U` kill-line when no USAP panel is active (`clack/src/tui_chrome.cl`)**: `Ctrl+U` now falls through to clearing the composer buffer (including paste chips) when there are no active USAP runs, while keeping USAP panel toggling intact whenever a run panel is visible.
- **Strict provider neutrality for `openai-codex` (`clack/src/main.cl`)**: removed the hardcoded default model fallback and fail closed with `specify --model <id>` when `--model` is omitted.

## [2.1.2] - 2026-12-20

### Fixed
- **Zero floating cursor artifacts & live working composer (`clack/src/tui_chrome.cl`)**: idle and active turns now share one synchronized composer/status-band renderer (`\x1b[?2026h...\x1b[?25h\x1b[?2026l`), keeping `╰─  Message` visible and cursor parked inside the composer while thinking/responding/running tools, with live elapsed seconds (`◆ thinking 1s`) and mid-turn steering drafts preserved seamlessly across turn completion.
- **Native Escape cancel & immediate provider interrupt (`clack/src/tui_chrome.cl`, `clack/src/stream.cl`, `clack/src/agy.cl`, `clack/src/claude_code.cl`)**: bare `Escape` (as well as `Ctrl-C`) cancels an active turn immediately (matching Node Gauss and UltraTerm `cancelKeys`), killing in-flight provider pipes cleanly with `■ stopped` and no spurious error banner.
- **Full semantic history replay on terminal resize (`clack/src/tui_chrome.cl`)**: resizing in tmux/UltraTerm replays the header, user bands, tool summaries, replies, TODO panel, and status band cleanly at the new width without duplicating `◆ GAUSS` or wrapping lines.
- **AGY transcript + ACP usage, 1.05M context window & `$cost` telemetry (`clack/src/agy.cl`, `clack/src/stream.cl`, `clack/src/config.cl`, `clack/src/tui_chrome.cl`)**: parses Antigravity `PLANNER_RESPONSE` transcript deltas (deduplicated by `step_index`) with ACP `usage_update` fallback, reports `1.05M` for 1,048,576-token models, tracks cumulative `tok`, `% cache`, and provider/rate-computed `$cost` across turns, and renders responsive 1-line/2-line status bands.

## [2.1.1] - 2026-12-20

### Fixed
- **Fresh sessions never hijack inherited `GAUSS_TRANSCRIPT` (`clack/src/main.cl`)**: `defaults()` no longer auto-resumes an inherited `$GAUSS_TRANSCRIPT` from parent shells/tmux sessions; `GAUSS_TRANSCRIPT` is now used only by `gauss ctx` when no path argument is supplied.
- **Zero-duplication terminal resize & collapsed completed TODOs (`clack/src/tui_chrome.cl`)**: tracks exact rendered physical row widths across live terminal resizes (`100 -> 66 -> 52` cols) so shrinking panes never leave orphaned TODO box fragments, cleanly reflows idle turn-0 screens on resize, and collapses all-done TODO plans (`done == total`) to a compact 1-line summary.
- **Mid-turn steering queue (`clack/src/tui_chrome.cl`, `clack/src/agent.cl`, `clack/src/stream.cl`, `clack/src/main.cl`)**: keeps raw mode across the interactive session (eliminating `TCSAFLUSH` input drops between turns), non-blockingly captures steering messages typed while Gauss is streaming or running tools, displays `◇ Steering queued: …`, injects them into the active turn before the next model step or `end_turn`, and preserves half-typed drafts.
- **UltraTerm UI Mode JSONL transcript (`clack/src/ui_transcript.cl`)**: publishes chained `ultraterm.transcript/1` JSONL rows when `ULTRATERM_UI_TRANSCRIPT_FILE` + `ULTRATERM_UI_SESSION_ID` are set, and scrubs UI env vars so child `bash` tools never inherit them. `196 proved / 0 unproved` contracts.

## [2.1.0] - 2026-12-20

Full visual TUI & CLI parity for the native Clack Gauss binary.

### Added
- **Node-identical native Clack TUI (`clack/src/tui_chrome.cl`)**: exact muted neutral truecolor & 256-color DARK/LIGHT palette (`GAUSS_THEME`, `COLORFGBG`, `COLORTERM`, `NO_COLOR`), `◆ GAUSS` top header with right-aligned hints, full-width raised user message band (`#1e2127` / `#e9ebef`), `◆ model · effort ━━━━──── ◫ pct%/ctx · tok · cache` status band, rounded `╭─ TODO (done/total) ───╮` panel box, compact muted tool burst rows, themed Markdown rendering, synchronized-output (`\x1b[?2026h`) `╰─  Message` composer with live slash-command suggestions and Tab completion, and full interactive slash commands (`/help`, `/new`, `/resume`, `/model`, `/thinking`, `/session`, `/context`, `/compact`, `/copy`, `/export`, `/update`, `/clear`, `/quit`).
- **Full CLI flag & config parity (`clack/src/config.cl`, `clack/src/main.cl`)**: automatic `~/.config/gauss/config.json` loading (`GAUSS_CONFIG_DIR` / `XDG_CONFIG_HOME`), `-m/--model <provider/model>` shorthand, `--thinking`/`--effort`, `--api-base`, `--api-key-env`, `-C/--cwd`, `-c/--continue`, `-r/--resume`, `--session-id`, `--no-session`, `--context-window`, `sessions` & `config` subcommands, and `todo(op="replace", todos=[...])` support.
- **Verification**: `182 proved / 0 unproved` compile-time contracts (`clack verify --strict`), 23 Clack unit tests, 5 real-PTY interactive TUI parity tests (`clack/tests/test_tui_pty.py`), 16 E2E tests, 10 integration tests, and 571 Node SDK tests; 556 KB signed native binary with `3.4 ms` median startup (`15.5×` faster than Node.js).

## [2.0.1] - 2026-12-20

- Native `gauss update [--check]` self-updater with SHA-256 verification and atomic install.
- Zero-Node native `install.sh` preferring prebuilt Apple Silicon Clack binaries with Node fallback.

## [2.0.0] - 2026-12-20

- Definitive native Clack Gauss binary covering all 7 providers (`anthropic`, `openai`, `openai-chat`, `gemini`, `openai-codex`, `claude-code`, `agy`), parallel `bash`, `todo` + finish guard, `usap_subagents` / `usap_hub`, raw-mode TUI, `ultracompress` hook, `doctor`, and `--rpc`.

## [1.0.0] - 2026-12-19

Audited across 48 hours of live Gauss sessions and active UltraTerm slots (independently by Gemini 4 Neon and GPT-6.3 Astra), patched, and hardened through repeated adversarial GPT-6.3 Astra reviews.

### Fixed
- **Antigravity ACP error banners never succeed silently (`src/providers/agy/index.js`, `src/providers/agy/acp-session.js`, `src/finish-guard.js`)**: explicit API/gRPC failure status banners (such as `⚠ INVALID_ARGUMENT (code 400): ...`, including multiline and trailing banners) are now detected and rejected even after thinking/token usage, retain structured HTTP status and secret redaction, drop the poisoned ACP session, and are buffered before `onDelta` so rejected error text never streams to hosts or blocks Carl fallback routing. Explicit non-error status text (e.g. `SUCCESS (code 200)`, `OK (code 200)`) is never falsely rejected.
- **ACP history replay preserves original goal, constraints, and atomic tool groups (`src/providers/agy/index.js`)**: when an ACP session reopens mid-conversation above the 120K-character replay ceiling, replay now deterministically preserves the original operator goal, recent operator constraints (excluding synthetic `[harness]`/`[compacted]` reminders), and atomic assistant+tool groups (compacting paired results rather than slicing off tool calls), while keeping the full prompt strictly within budget and emitting an omission notice.
- **Pre-output recovery for premature upstream EOF & USAP partial progress retention (`src/providers/anthropic.js`, `src/providers/claude-code/relay.js`, `src/errors.js`, `src/agent.js`, `src/usap.js`)**: premature stream closures (`incompleteStreamError`) before any output now get bounded pre-output retries sharing the single retry budget (while standing aside whenever a host supplies `onProviderError` and never retrying permanent 4xx/TLS/`noRetry` errors); `NETWORK_CODES` now covers Undici timeouts, premature stream close, and HTTP/2 stream resets. Failed USAP workers (both thrown errors and failed stop reasons) now preserve bounded partial progress from their transcript and recent tool calls alongside the error without marking done.
- **Strict byte caps & accurate large-spill metadata (`src/tool-bash.js`, `src/agent.js`)**: large spills (>2 MiB) reserve exit/timeout footer space before single-pass `readEnds()` previewing so failing large outputs report true file size instead of double-truncating; all `runBashTool` return paths (including early validation/abort/deadline exits and provider caps) strictly enforce `maxOutputBytes`.
- **In-memory worker isolation (`src/agent.js`, `src/prompt.js`, `src/tool-bash.js`)**: `persistSession: false` agents (such as USAP workers) no longer advertise nonexistent `$GAUSS_TRANSCRIPT` paths in the prompt or workspace header and strip inherited `GAUSS_TRANSCRIPT`/`GAUSS_SESSION` from bash child environments.
- **Pinned TODO panel & TUI rendering polish (`src/tui/todo-panel.js`, `src/tui/app.js`, `src/agent.js`)**: narrow panes and tight viewport caps always keep the active `[>]` (or first open) task visible instead of hiding it behind wrapped completed/pending rows; fully completed plans collapse to a compact 1-line summary inside the box (expandable via click/Ctrl+T). `tool_end` carries explicit `timedOut`/`timeoutS`/`aborted` metadata so `errorLine()` surfaces `timed out after Ns` without misclassifying historical stdout; live running commands reserve elapsed-timer cells down to very narrow widths; identical live frames skip redundant PTY redraws.
- **Finish Guard external wait recognition (`src/finish-guard.js`)**: explicitly `blocked` todo items with non-negated external rate-limit/cooldown/detached-job waits and validated positive PID, clock time, date, or duration evidence are recognized as external blockers without weakening guard enforcement on vague or unbacked excuses.
- **Early-crash ACP temp-dir GC & session metadata (`src/providers/agy/acp-session.js`, `src/session-gc.js`, `src/agent.js`)**: `gauss-agy-*` temp directories carry `.gauss-owner.json` validated alongside live `acp.log.<PID>` files during `sweepTempDirs()`, `meta.json` records Gauss `version`, and test suites isolate cache/temp directories so `npm test` never pollutes `~/.cache/gauss`.

## [0.11.12] - 2026-12-19

Audited, optimized, and cross-reviewed by GPT-6.3 Astra and Claude Opus 5.5 across core runtime, providers, bash execution, TUI, and disk/memory efficiency.

### Fixed
- **Truncated OpenAI tool calls never execute (`src/providers/openai.js`)**: incomplete Chat Completions (`finish_reason: "length"`) and Responses (`status: "incomplete"`) tool calls—including calls with absent or empty arguments—are now rejected before execution instead of running with empty `{}`.
- **Transcript edit rollback preserves completed tool results (`src/agent.js`, `src/transcript.js`)**: rolling back a rejected transcript edit now retains the pre-edit unsaved tail and repairs assistant/tool_result pairs before retrying, and monotonic dirty tracking prevents skipped saves after remove-plus-append sequences that leave array length unchanged.
- **Overlapping turns guarded (`src/agent.js`, `src/providers/agy/acp-session.js`)**: concurrent `runTurn`/`prompt` calls on the same `GaussAgent` are rejected cleanly instead of clobbering `activeAbort` or ACP's single event waiter (parallel tool execution within a turn is unchanged). Partial ACP temp directories are cleaned up if initialization fails.
- **USAP cancellation & concurrency cap (`src/usap.js`)**: timed-out non-cooperative workers remain in a draining registry so global concurrency slots are not bypassed after `cancelAll`, with a bounded draining ceiling so permanently hung workers cannot wedge slots forever.
- **Provider process & abort hygiene (`src/providers/agy/headless.js`, `src/providers/claude-code/index.js`, `src/providers/claude-code/relay.js`)**: pre-aborted signals no longer spawn AGY headless processes or leak abort listeners, interrupted partials propagate instead of returning `end_turn`, and the Claude Code shim tracks/kills active workers on `close()` with a startup watchdog before the CLI contacts the relay.
- **Update cache lock reliability (`src/updates.js`, `src/update-install.js`)**: all update-cache mutations serialize under the shared lock with stale `.lock.reap` cleanup and bounded lock age recovery against PID reuse.
- **Atomic plan persistence (`src/todo.js`)**: `todo.json` is now written atomically via temp file + rename so a crash mid-write cannot corrupt the plan or disable the finish guard.
- **Bash result metadata & spill-failure fallback (`src/tool-bash.js`)**: timeout and cancellation results now include compatible `aborted` and `timeoutS` fields, spill-file open failures fall back losslessly in memory without duplicating chunks, and capped outputs never misreport full output or leak the cap footer into head previews.
- **TUI click-target drift after trimming (`src/tui/app.js`)**: collapsed tool burst click targets now track the block object instead of shifting indices when history trims past 4,500 entries.

### Performance & Disk Efficiency
- **Bounded bash output spills & no tiny useless files (`src/tool-bash.js`, `src/agent.js`)**: small non-truncated commands (up to ~64 KiB) stay in memory instead of writing tens of thousands of tiny `out/` files; spilled files are capped at 32 MiB by default (`GAUSS_MAX_SAVED_BYTES` / `maxSavedBytes`) while continuing to drain child pipes cleanly. Agent-scoped `closeHeldStreams()` cleanly closes held background writers on `agent.close()` without affecting sibling agents.
- **Safe automatic session & temp-dir cleanup (`src/session-gc.js`, `src/cli.js`)**: interactive CLI sessions run a conservative, throttled background sweep removing `out/` spill directories from inactive sessions older than 14 days (`GAUSS_SESSION_TTL_DAYS`, `0` disables) and stale dead-PID `gauss-out-*` / `gauss-agy-*` temp directories, while always preserving transcripts, snapshots, UltraCompress archives, live PIDs, active/resumed sessions, and in-memory `persistSession: false` mode.
- **Incremental TUI layout (`src/tui/app.js`)**: streaming new lines updates row counts incrementally instead of re-measuring all 4,000 history entries on every line (~1.06 ms -> ~0.002 ms per line).
- **Reduced transcript write amplification (`src/transcript.js`, `src/agent.js`)**: skips redundant unchanged disk rewrites and uses linear `splice()` for archive trimming.

## [0.11.11] - 2026-12-18

### Fixed
- **Updates install while Gauss sessions are open (`src/update-install.js`, `src/updates.js`, `scripts/install.sh`)**: `gauss update`, auto-update and `install.sh` used to refuse whenever any Gauss session was open ("Another Gauss session is running. Close it before updating"), so on a machine that always has sessions open an update never installed.
  - On macOS and Linux each release now lives in its own directory, `~/.local/share/gauss/versions/<version>/`, which never changes once it is live.
  - The launchers point straight at the current version, `app` becomes a link to it, and `install.json` records the current and previous version.
  - An update installs beside the others and switches the links atomically. Open sessions keep running their own version, since Node loads their code from that version's directory, and new sessions start on the new one. Only another update, rollback or cleanup blocks it.
  - A version is deleted only when it is neither current nor the rollback version and no live session runs from it.
  - An installation in the old single-directory layout is migrated: the first update installs into `versions/` and points the launchers there, and the old `app` directory is moved into `versions/` once no session runs from it.
  - `gauss update --rollback` switches back to the previous version. It refuses a version older than 0.11.11, since older releases cannot run beside others safely.
  - Paths are taken in their on-disk spelling (case-insensitive macOS volumes).
  - A custom install named other than `app` keeps its own `<name>.versions/`, state and locks, so sibling installs never prune each other.
  - A failed rollback never leaves a launcher pointing at a missing directory.
  - Windows, Homebrew, npm and managed installs behave as before.
  - Gauss 0.11.10 and earlier still refuse while sessions are open, so the first move onto this version is `install.sh` (which works with sessions open) or closing all sessions once.
- **No orphaned background jobs (`src/tool-bash.js`, `src/cli.js`, `src/agent.js`)**: jobs that bash commands start in the background (`nohup wrangler dev &`, preview servers, headless browsers) used to outlive the session and pile up, holding CPU, memory and repository files.
  - The Gauss CLI now stops them when it exits.
  - A job started as `GAUSS_KEEP_JOB=1 nohup CMD &` is kept, and `GAUSS_KEEP_DETACHED=1` keeps them all.
  - Only processes this Gauss process started are signalled. A group whose leader is still running must have the same start time; otherwise a member must carry the process's job marker. An unrelated program that reuses one of their ids is never touched.
  - Library hosts such as Carl keep their jobs unless they pass `reapBackgroundJobs: true` to `GaussAgent`.
  - The system prompt says so.
- **Interactive sessions no longer stop at 500 steps (`src/cli.js`)**: a long task used to end with "Stopped after max turns (500)" and wait for the operator to type "continue". An interactive session now works until the task is done (Esc stops it). A cap applies only when one is set (`--max-turns`, `GAUSS_MAX_TURNS`, config `maxTurns`) and to unattended runs (`-p`, JSON or RPC), which keep 500.
- **USAP (`src/usap.js`)**: `usap_hub` status before anything was dispatched answers "no subagent runs yet" without flagging the call as an error.

## [0.11.10] - 2026-12-18

From an audit of every Gauss session in the previous 48 hours (64 sessions, about 15,000 messages), done separately by Opus 5.5 and GPT-6.3 Astra.

### Fixed
- **GPT models on the Codex sign-in (`src/providers/codex-auth.js`, `src/providers/openai.js`, `src/providers/chatgpt-auth.js`)**: with no API key and no Sign-in-with-ChatGPT credential, the `openai` (and `openai-codex`) provider now uses the Codex sign-in Steak Pi keeps (the `openai-codex` entry of `<PI_CODING_AGENT_DIR or ~/.pi/agent>/auth.json`, or of the agent folder the local provider-account router names for `codex`) on the ChatGPT Codex Responses backend. Every USAP dispatch to an OpenAI model had failed with "OpenAI API key missing" even though that sign-in existed. Renewal happens under Steak Pi's `auth.json.lock`, re-reads inside the lock and writes the rotated tokens back. The token goes only to the Codex backend and never to a custom `--base-url`. A session stays on the kind of credential it started on (API key, ChatGPT sign-in or Codex sign-in), also after `/model` replaces the provider: if it goes away mid-session (signed out elsewhere, or a key callback returning nothing), the request fails instead of continuing on another kind. Concurrent first requests of one session cannot bind two kinds, and the kind is kept in the session's `meta.json` (never the credential), recorded before a request goes out, so a resumed session keeps it even when its first request failed. This version always writes the field (`unbound` until a kind is chosen). A conversation recorded by an older Gauss (no field at all) may use a key or the ChatGPT sign-in as before, never the Codex sign-in. The agent's own record is the only one used for its conversation, so two conversations that share a session id never share a binding, and overlapping turns of one conversation cannot bind two kinds. A conversation bound to a sign-in is refused on a route that cannot use it (another endpoint, the caller's own headers) instead of being sent there without its credential. The kind recorded is the credential that actually authenticates the request: a caller's own `Authorization` header (a plain object or a native `Headers`) counts as a key at any endpoint, is used instead of any sign-in, makes a missing configured key no error, and is redacted from error messages like any key (the whole header value and its credential, for any scheme, collected from what is actually sent whoever chose it; a Basic credential's user and password too, split at the first colon; known credentials are removed whatever their length). A header function is still called once, with the key chosen, and can authenticate a request even when the ChatGPT sign-in has expired. A refusal (`response.refusal.*`) is kept as text and reported with `stopReason: "refusal"`, so a USAP worker that was refused is `failed`, not `done`. `/model` follows the session's recorded kind over what the environment offers now. Which of the operator's Codex accounts serves a request stays the account router's choice, as with Claude logins. `/model` offers only the models of the sign-in a session is bound to. A caller that sets headers of its own (anything but absent headers or an empty plain object) keeps full control of authentication and is never switched to the Codex sign-in. With only a Codex sign-in, `/model` offers the models the shared catalogue (`models.json`) lists for `openai-codex`, plus the current model when the session is on the Responses route at its default endpoint. Sign-in models are not offered when the session's `openai` route points at a custom endpoint (`https://api.openai.com/v1` itself counts as the default), Codex catalogue models not when an API key would take precedence, and "current" in the picker means the exact provider. A model or USAP worker switched to another provider inherits the session's endpoint and key only when it is the same provider: a Responses (`openai`) model never inherits an `openai-chat` gateway, and the other way round. There, the system prompt leads the input as a developer message so prompt caching holds across turns. Output-cap refusals are remembered per endpoint and model. Error events from the stream are redacted with the token in use, for Gemini too.
- **Gemini (`src/providers/gemini.js`)**: text stopped by a filter (`SAFETY`, `RECITATION`, ...) ends as `content_filter`, and text with no (or an unspecified) finish reason is a cut-off stream; neither counts as a finished answer.
- **Shared sign-in store safety (`src/providers/chatgpt-auth.js`, `src/providers/codex-auth.js`, `src/providers/claude-code/accounts.js`; also for the existing ChatGPT sign-in)**:
  - Stores are read, locked and written at their real path, as Steak Pi's proper-lockfile does. A symlinked `auth.json` shares Steak Pi's lock and is never replaced by a plain file.
  - The lock is refreshed every 2 s, well inside the 10 s after which Steak Pi's sync lock calls it stale. Before, the 10 s refresh let Steak Pi take it over mid-renewal.
  - A renewal starts only while the lock is held. The new store is staged and synced, then, right before the rename, the lock must still be ours and the stored sign-in must still be the one that was renewed. Otherwise the staged file is discarded. A lock another process took over is never removed.
  - A stopped turn no longer cuts a token exchange short. The exchange has its own 60 s bound, and the turn is only checked before sending. Before, a stop at that moment discarded the rotated token and spent the stored one, signing both tools out.
  - Some renewals may already have rotated the token at the provider: the reply was reset, timed out, cut short or unreadable; the server answered 5xx; or the new token could not be saved. These are reported as uncertain. The process never sends that refresh token again until the store holds a different one, and the turn does not retry. A renewal that never left the machine (DNS failure, refused connection, connect timeout, also on every address tried) may be retried.
  - One renewal per stored refresh token per process: a second caller shares the first one's outcome (joining before the lock) instead of sending the same token again. Exiting waits (up to 60 s) for a renewal in flight, so a rotated token is saved before the process ends. While it waits, a first stop only says so and the next one quits (in `gauss -p`, the second stop waits and the third quits).
  - Store files are written in full (a short write no longer truncates the shared store).
  - A Steak Pi store is an error, never a reason to use another account, when it is not an owner-only regular file, cannot be parsed, holds an unusable Codex entry, or sits behind a link (its own or its folder's) whose target is gone. A damaged ChatGPT sign-in store or entry is reported, never replaced by the Codex sign-in. The provider-account router runs in the caller's environment. Each provider instance reuses its answer for a minute, only for the same router program and environment, and resolves the folder it named again on every use.
  - A stale lock that cannot be removed is waited for within the deadline instead of being spun on.
  - Only known OAuth error codes are repeated in errors.
- **Network drops no longer end a turn (`src/agent.js`, `src/errors.js`)**: a lost connection before any output (DNS `ENOTFOUND`/`EAI_AGAIN`, reset, refused, unreachable) is retried for about ten minutes (2, 5, 10, 20 and 30 s, then every 60 s), with a notice each time; a stop ends the wait at once. Previously a 3.5-minute DNS outage ended a turn and the session sat idle for 13 hours until someone typed "resume". The retry never runs after output has streamed or for HTTP answers. A host that routes provider errors itself (`onProviderError`, set at construction or later, as Carl does per turn) keeps deciding. Options: `networkRetry: false | { delaysMs }`, or `GAUSS_NETWORK_RETRY=0`. A reply whose connection drops before any text arrives is retried the same way (also through the Claude Code relay), unless the provider had already sent a refusal or an HTTP error status (that refusal is the answer). None of these is retried: certificate, TLS-setup and credential failures, any HTTP status in the cause chain, an error event the provider itself sent, an uncertain token renewal, or a bare "fetch failed". A message the operator steers in during the wait goes out with the repeated call. A finish-guard push that is then stopped is removed wherever it sits. An earlier reply no longer stands in for a failed guard follow-up once the operator has said something since; when it does stand, the turn is recorded as final. USAP counts a repeated call as one worker turn, and turn-budget notes follow accepted turns only. New export: `isTransientNetworkError` in `src/errors.js`.
- **One request at a time per Claude Code provider (`src/providers/claude-code/index.js`)**: an overlapping `complete()` waits for the one before it (or for its own stop) instead of changing the shared login, warmed worker, prompt prefix and relay files under it. Before, it could send another call's prompt on the wrong login or with the wrong system prompt. Each request keeps the `configDirs` logins named when it was made. `close()` drops requests still waiting, also one whose login was still being chosen, and shuts down a relay that was still starting. No worker is prewarmed while a request runs.
- **Claude account selection is never skipped (`src/providers/claude-code/accounts.js`)**: a router selection that failed (for example during a network outage) is asked again on the next call instead of counting as resolved. Before, the retried call went out on the default Claude login, an account the router never chose. Concurrent first calls share one selection. When a move away from a refused account, or one at its owner's reserve, fails, that account is not used again (unless another move already landed on a working account, which is kept and settled), even when it is the pinned `CLAUDE_CONFIG_DIR` login: the next request selects afresh, still excluding it. A failed move is not reported again once a later selection has replaced that account. While a move away from the current account (at its owner's reserve) is under way, requests wait for it instead of going out on that account. After a reserve check fails (also the very first one, for an account the selection declared a reserve for), the next request checks again before anything is sent. Usage reports and refusals are charged to the account a request actually ran on, and two moves away from the same account at once both land on the next one. An account the session moved away from is never taken back, even if the router offers it again, and a request that starts while a move is under way waits for it. A login's captured native prompt prefix and warmed worker are dropped whenever the login changes. Going from explicit `configDirs` logins back to the router drops the last explicit login, its warmed worker and its prompt prefix.
- **No session switch under a running turn (`src/agent.js`)**: `switchSession()`, `newSession()` and `clearSession()` (and `/new`, `/clear`, also when typed during a turn, wherever they sit in the input queue) are refused while a turn runs (new `agent.busy`), so a late reply can no longer land in, and bind, another conversation.
- **UTF-8 in the bash tool (`src/tool-bash.js`)**: a command shell started with no locale now gets `LC_CTYPE` set to UTF-8 (`en_US.UTF-8` on macOS; `C.UTF-8` on Linux where available). Without it, `/usr/bin/pbcopy` put Mac Roman mojibake (`‚Äî` for `—`) on the user's clipboard. `LANG`, `LC_ALL` and `LC_CTYPE` set by the user are left alone.
- **`todo` accepts TodoWrite-shaped input (`src/todo.js`)**: six real calls had failed on these shapes. The rules are kept deliberately simple:
  - A `todos` list (or such a list under `items`/`tasks` with a replace-like op or `mode`) is the whole plan, as with TodoWrite. It replaces the plan with the statuses it states. An entry without a status keeps the status of the task with the same id, or the same exact text.
  - A `todos` list of `{ phase, items }` replaces the plan phase by phase, with the same status rules (an unstated status is first looked up by the same text within the same phase).
  - Under `items`/`tasks` with no op, a list of task objects (text alone is enough) replaces the plan only when the plan is empty or the list has an entry for every task (one entry per task). Otherwise the call is refused: send `todos` to replace, or `op:"update"` to change some tasks. Nothing is guessed.
  - Every `update`/`mark`/`set_status` call (lists, one object, typed `ids`/`steps`/`indices`, a single task, or a whole `phase`) sets statuses and never deletes: `cancelled` marks tasks dropped. With no op, a `status` beside its targets (the first non-blank of `status`/`state`), or a list of references without text, is an update too. Each listed task gets its own status (`status`/`state` or `done:true`) or the top-level one. Every reference must resolve: id fields by id only, `step`/`index` by position, text by the usual matching, all fields on one entry to the same task, and every task (ids and dotted steps included) inside the requested and the entry's own `phase`, which must agree. Phase lists inside an update are refused. Otherwise nothing changes. An update with an empty list and no other target is refused, never applied to the current task. Empty default values that some models fill into every optional field (`items: []` or `"[]"`, `task: ""`, `phase: ""`) are ignored by every op, and a blank `op` never hides the `action` beside it. An update whose only target lists are empty (also `"[]"` or `null`) is refused. `ids`/`steps`/`indices` in an update are typed references like a listed update: an id is never read as a position, and `cancelled` marks a task dropped instead of deleting it. Bulk ops (done, start, block, unblock, drop, rm) resolve their lists the same typed way, and a single object under a list key is a one-entry list.
  - Unknown statuses and duplicate ids are refused before anything changes. Several fields naming one task (an id and its text) must agree, each read by its own kind; a text field (also alone) names a task by its exact text first, while the generic `task`/`item` field keeps its old meaning. A text or id field that names a whole phase exactly (its id or title), with no phase of its own, means that phase; a step that is gone never widens into its phase. Phase ids in a phased `todos` list must be unique. A whole plan (`listJson`, `phases`, `todos`; also JSON-encoded, with a shorthand op, or behind a blank `op`) next to an op other than init is refused. A status never deletes a task: `cancelled` without `op:"update"` and its targets is refused, and `mode:"replace"` counts only next to a plan list. In an update, a single `task` next to a list must be one of the listed tasks.
  - Matching fixes that apply to every op: loose text matching now needs whole words ("ship" no longer matches "membership"), never matches a task whose text is merely inside a longer request ("Run tests offline" no longer lands on "Run tests"), and treats letters of every script as text (a task in Chinese no longer matches any text). An exact id or text that exists only outside a requested phase is refused instead of matched loosely inside it. A numeric phase selector (`"1"`, `"#2"`, `"phase 1"`) is a position before any partial title match (`"1"` no longer means "Release v1.0"). A step that is not there (`"1.2"`, `"step 3"`) names no task instead of becoming a text search, so repeating a positional removal never lands on another task. A task target means a whole phase only when it is that phase's exact name or id (every phase id before any title), and `content`/`target`/`name`/`label`/`description` (every field that can carry a task's text) name a task in every op (a list under one of them in an update is refused). A dotted step such as `"1.1"` must lie inside a requested `phase`, and bulk ops now resolve their targets within a requested `phase` too. A non-empty `todos` list (flat or phased) next to another op is refused. An empty one, as some models fill every optional field, is ignored. Otherwise the other ops behave as in 0.11.9.
  - The schema advertises `todos`, `op` is optional, and op aliases are accepted.
- **USAP dispatch and hub (`src/usap.js`, `src/lazy-tools.js`, `src/interactive.js`)**:
  - A single top-level `task` (or `prompt`) is a one-worker dispatch. The goal comes from `goal`, `routeReason`, `description`, or the task's first line.
  - New hub aliases: `tail`/`logs`/`log`/`output`/`result(s)`/`show`/`view` map to `status`, and `routes`/`models`/`providers`/`usage`/`options` map to `help`. Unknown actions list the valid ones.
  - A hub action combined with work to dispatch (`goal`, `task`, `tasks`) is refused as ambiguous on both tools, instead of cancelling the only run, and a blank `action` never hides the `op` beside it. The action fields no longer use enums, so the aliases pass strict validators. The one-worker shorthand's `ownedPaths`/`readPaths` are in the schema.
  - `wait` honours `timeoutMs`, capped at 120 s. It used to be dropped, so waits returned after 60 s.
  - A worker that runs out of turns gets one tool-free wrap-up call, and its summary becomes the output instead of `[stopped after max turns (N)]`. If the API refuses a tool-free request because it needs tool definitions, the call is repeated once with the worker's tools offered (a reply that still tries to call a tool, writes one out as markup, or is cut off (output limit or context window), filtered or failed, is no summary and is discarded). Any other error is not repeated. Any tool call during the wrap-up is blocked, never run. The worker shows as running until the summary is in, then `failed` (or `cancelled` if it was stopped meanwhile). 57 workers had ended this way in 48 hours.
  - The default worker budget rises from 24 to 48 turns (max 128).
  - Workers with `allowBash:false` get a tool-free system prompt with no workspace header. A tool-free worker that answers with literal tool-invocation markup on a line of its own (`<invoke …>`, also inside `<function_calls>` or after prose, but not quoted in a ``` or ~~~ code fence) is reported `failed`, not `done`.
  - The dispatch schema and the loader message state that workers without `ownedPaths` are told to stay read-only, and point to `action:"help"` for routing.
- **Bash timeouts (`src/tool-bash.js`)**: a command killed at its own `timeout_s` now adds one line saying the timeout covers the whole command, to check partial work, and to raise, split or detach (`nohup … &`) it. The same 120 s kill had repeated three times in a row. A stop at the bridge deadline keeps its existing note.
- **`gauss doctor` (`src/cli.js`)**: a Claude Code login counts only on an affirmative `claude auth status` answer (`loggedIn: true`, or a "Logged in as/using" line). `loggedIn: false` used to count as ok. When the default login is signed out, doctor checks the logins the local account router hands out, so a working routed setup is no longer reported as unavailable. A new `openai:` line shows which of `OPENAI_API_KEY`, ChatGPT sign-in and Codex sign-in are available. A login pinned with `GAUSS_CLAUDE_CODE_CONFIG_DIR` is the one checked first.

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
