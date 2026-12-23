# Compatibility Shims: Claude Code, Antigravity & Pi

Gauss provides compatibility in **both directions**:
1. **Provider shims**: Drive Gauss's minimal prompt, single `bash` tool, editable `transcript.json`, and meter using your existing local `claude` or `agy` CLI logins (zero credential reading).
2. **CLI & output shims**: Accept Claude Code, Antigravity, and Pi/ParetoBench CLI flags and output schemas so existing scripts and benchmarks can drop Gauss in directly.

---

## 1. Claude Code Compatibility Shim (`--provider claude-code` / `gauss-claude`)

### How it works

- Starts a private loopback HTTP turn-relay on `127.0.0.1` (ephemeral port, random per-session path prefix, rejects browser `Origin` headers).
- Spawns the official `claude` CLI (`--input-format stream-json --output-format stream-json --tools "" --max-turns 1 --setting-sources "" --strict-mcp-config`) with an inert MCP inventory advertising only Gauss's `bash` tool.
- The relay forwards **exactly one** Anthropic Messages request per harness turn (rejecting any secondary recovery attempt with HTTP `400`), rewrites `messages` to Gauss's canonical conversation while keeping Claude Code's static initial prefix identical for cache reuse, aligns `cache_control` TTLs (preserving `1h` TTL prefixes) and enforces Anthropic's 4-breakpoint limit.
- Pre-warms the next `claude` process in the background while `bash` runs so multi-turn spawn overhead is hidden behind tool execution.

### Safety & billing guards

- **No credential access**: Gauss never reads `~/.claude` credentials. Set `GAUSS_CLAUDE_CODE_CONFIG_DIR` (or `CLAUDE_CONFIG_DIR`) if you maintain multiple Claude CLI profiles.
- **Override refusal**: Refuses to run when `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, or Bedrock/Vertex/Foundry env overrides are set, preventing accidental API billing (override with `GAUSS_CLAUDE_CODE_ALLOW_OVERRIDES=1`).
- **Account routing (optional)**: With a local credential-free account router (`GAUSS_CLAUDE_ACCOUNT_ROUTER=<path>`, `ULTRATERM_ACCOUNT_ROUTER`, or UltraTerm's `~/.ultraterm/bin/ut-provider-accounts`; `GAUSS_CLAUDE_ACCOUNT_ROUTER=off` disables), Gauss asks the router for the Claude login folder when none is set, moves to the next account after a 401/403/plan refusal, and feeds each turn's `rate_limit_event` back.
  - The native binary also moves in the middle of a turn: the next login gets the work done so far and goes on from there, at most 20 times in one turn. A login that was refused is left alone until its limit resets, or for ten minutes when Claude Code named no limit. Folders that you name, with `--config-dir <a>,<b>` or `CLAUDE_CONFIG_DIR`, are used in the same way, without the router; there the next folder is also tried when a run fails for another reason before it did anything.
  - The Node.js package moves only before the first words of an answer. It starts with an explicit `CLAUDE_CONFIG_DIR` and may go on with an account of the router, and it also leaves an account that comes to the reserve of its owner.
- **Usage-credit overage guard**: If Claude Code emits `rate_limit_event` with `isUsingOverage: true`, Gauss fails closed unless `GAUSS_CLAUDE_CODE_ALLOW_USAGE_CREDITS=1` is explicitly set. The native binary then goes on with another login, if there is one; the Node.js package ends the run.
- **Your hooks stay on in the native binary**: Claude Code loads your `CLAUDE.md`, plugins and hooks there, so your guards keep working. A hook that is meant for Claude Code's own terminal can tell such a run by `GAUSS_CLAUDE_CODE_RUN=1`. The Node.js package turns hooks off.

### Drop-in CLI usage (`gauss-claude`)

```sh
gauss-claude -p "Fix the failing parser tests" \
  --model <model-id> \
  --effort medium \
  --no-session-persistence \
  --output-format json
```

Supported Claude Code flags include `-p/--print`, `--model`, `--effort`, `--output-format text|json|stream-json`, `-c/--continue`, `--resume`, `--no-session-persistence`, `--max-turns`, `--system-prompt`, `--system-prompt-file`, `--append-system-prompt`, `--bare`, and `--add-dir`.

---

## 2. Antigravity Compatibility Shim (`--provider agy` / `gauss-agy`)

### How it works (ACP loopback MCP bridge — primary)

- Creates a minimal ephemeral bridge agent (`tools: []`, `excludeDefaultComponents: true`, `commandExecutionPolicy: off`) removed automatically when the session closes.
- Starts a per-session loopback HTTP JSON-RPC MCP server on `127.0.0.1` authenticated by a 32-byte random Bearer token compared in constant time (`crypto.timingSafeEqual` over SHA-256 digests), with 15-second keepalive flushes during long `bash` commands.
- Spawns `agy acp --agent gauss-bridge --process-per-session --disable-telemetry`, negotiates ACP v1 with empty `clientCapabilities` (zero native fs/terminal exposure), sets `model` and `effort` via `session/set_config_option`, and intercepts every `tools/call` so Gauss executes `bash` directly through its own executor, output budgeter, and meter.
- Auto-denies any `session/request_permission` prompt that does not target Gauss's own `gauss-tools` MCP server.
- Clamps single-call `bash` execution below the HTTP MCP client deadline (default `170s`, override via `GAUSS_AGY_TOOL_TIMEOUT_S` or `maxToolTimeoutS`) with detached-job guidance (`nohup ... > LOG 2>&1 &`), and automatically closes and reopens the ACP session and MCP bridge in the same turn if an MCP transport failure still occurs.
- When Google's service breaks off, the native binary starts `agy` again and resumes the same conversation: after 300 seconds without a sign of life, or when `agy` reports a passing error in place of an answer. After three tries without any new work, or 20 in one turn, the turn ends with the reason. A used-up quota or a missing sign-in ends it at once.

### Headless fallback

Set `GAUSS_AGY_TRANSPORT=headless` to use `agy -p --input-format stream-json --output-format stream-json` instead of ACP. Gauss never passes `--dangerously-skip-permissions`.

### Models, effort and the Gemini usage meter

- `agy models` is the only source of model ids: Gauss hard-codes none. Each id is split into its ACP base id and trailing thought level (`low|medium|high|xhigh|minimal|max`), so `gauss models` shows one line per base model with the efforts it offers. Claude models served by the Google subscription are displayed as `Claude ... (Gemini)` to tell them apart from a Claude Code subscription login.
- Over ACP the model option offers base ids and `thought_level` is a separate option: Gauss sends `<base>-<effort>` as base + effort, re-picks the effort after a model switch (a new model can reset the thought level), and refuses with a named `AgySelectionError` (`AGY_MODEL_NOT_OFFERED` / `AGY_EFFORT_NOT_OFFERED`) rather than letting agy run its default model.
- `gauss usage` (or `gauss doctor`) reads `agy usage`, which is offline and spends no quota, and reports it as one meter named **Gemini** with the provider's own buckets (`Gemini Models`, `Claude and GPT models`) and their weekly / 5-hour windows, remaining percentage and reset time. It is deliberately separate from the Claude Code subscription meters: all of it is quota of the one Google/Antigravity subscription.

### Drop-in CLI usage (`gauss-agy`)

```sh
gauss-agy -p "Audit src/ for unhandled rejections" \
  --model <model-id> \
  --effort high \
  --output-format stream-json
```

Supported Antigravity flags include `-p/--print`, `--model`, `--effort`, `--conversation` / `-r`, `--input-format stream-json`, `--output-format text|json|stream-json`, `--print-timeout`, and `--mode`.

---

## 3. Pi & ParetoBench Compatibility (`--mode json`)

Passing `--mode json` emits a Pi-compatible `agent_end` JSONL event on stdout containing assistant messages, tool calls, and exact token accounting (`input`, `cacheRead`, `cacheWrite`, `output`, `reasoning`), allowing direct A/B benchmarking against Pi and Steak Pi.

---

## 4. Workspace Context Compatibility

In trusted directories (`gauss trust <dir>` or `--trust-cwd`, disabled by `--bare`), Gauss reads:
- `AGENTS.md`
- `CLAUDE.md`
- `.claude/skills/*/SKILL.md`
- `.gemini/skills/*/SKILL.md`

---

## UltraTerm UI Mode

Gauss publishes its conversation under UltraTerm's harness-neutral `ultraterm.transcript/1` contract when the launcher exports `ULTRATERM_UI_TRANSCRIPT_FILE` and `ULTRATERM_UI_SESSION_ID`. Declare it in `~/.config/ultraterm/harnesses/gauss.json`:

```json
"uiTranscript": { "schema": "ultraterm.transcript/1", "mainScreen": true, "interrupt": "escape" }
```

The file is created exclusively (0600, no symlinks), append-only, and these variables are removed from every `bash` tool's environment.
