# Gauss — Agent & Maintainer Rules

## Downstream Dependency: Carl (`michael-berardi/carl`)

**Gauss (`gauss-harness`) is the runtime engine dependency of Carl (`../carl`).**

Carl imports Gauss programmatically through `src/index.js` (`package.json` `"main"` and `"exports"`). Any breaking change to Gauss's public API, agent loop hooks, provider interfaces, transcript schema, deterministic compaction, or reasoning replay can break Carl and its live bot deployments.

### Public Contract Surface (Must Remain Backward-Compatible)

- `src/index.js` exports:
  - `GaussAgent`, `newSessionId`, `resolveSessionDir`, `loadImageParts`, `extractAssistantText`
  - `TranscriptStore`, `estimateMessageChars`, `estimateTokens`, `validateMessages`
  - `compactDeterministic`, `compactOverflow`
  - `emptyUsage`, `computeCost`, `addTurnUsage`, `fmtCount`, `formatMeterLine`
  - `BASE_SYSTEM_PROMPT`, `BASH_TOOL`, `buildSystemPrompt`, `buildWorkspaceHeader`
  - `runBashTool`, `runBashBatch`, `validateBashArgs`, `formatToolOutput`
  - `createProvider`, `SUPPORTED_PROVIDERS`, `createAnthropicProvider`, `createOpenAiChatProvider`, `createOpenAiResponsesProvider`, `createGeminiProvider`, `createClaudeCodeProvider`, `createAgyProvider`
  - `toAnthropicMessages`, `toAnthropicTools`, `toChatMessages`, `applyDefaultCacheBreakpoints`, `capCacheBreakpoints`
  - `DEFAULT_CONTEXT_WINDOW`, `contextWindowsCachePath`, `lookupModelContextWindow`, `resolveModelContextWindow`, `recordLearnedContextWindow`
- `GaussAgent` host features:
  - Custom `tools` with `execute` / `executeTool` and concurrent execution (`maxParallelTools`, `serialTools`)
  - Lifecycle hooks: `beforeToolCall` (block / mutate input), `afterToolResult`, `transformContext`, `resolveTurn`
  - Mid-turn steering (`agent.steer(text, images)`) and cooperative cancellation (`agent.abort()`)
  - In-memory mode (`persistSession: false` without touching disk) and `workspaceHeader: false`
  - Zero-LLM deterministic compaction (`compactNow()`, `compactOverflow`)
  - Pre-output network retry (`networkRetry: false | { delaysMs }`, `GAUSS_NETWORK_RETRY=0`), which stands aside whenever the host sets `onProviderError` (at construction or later) unless `networkRetry` is passed explicitly
- Provider features:
  - Explicit `apiKey` (string or async function) and `headers` on `anthropic`, `openai`, `openai-chat`, `gemini`
  - HTTP `err.status` preserved on provider errors for upstream fallback routing
  - OpenAI-compatible reasoning replay (`reasoning_content`, `reasoning`, `reasoning_text`, `reasoning_details`) scoped to the same model
  - `claude-code` multi-login `configDirs`, `workdir`, `tmpRoot`, `extraEnv`, and custom tools via inert MCP
  - `agy` ACP arbitrary declared tools via loopback MCP bridge (native tools still rejected)

### Mandatory Verification & Simultaneous Release with Carl

1. Run `npm test` — this includes `test/carl-contract.test.mjs`, which enforces the full Carl programmatic contract.
2. When `../carl` is present on disk (or elsewhere: set `CARL_DIR`), run `npm run verify:carl` (`node scripts/verify-carl.mjs`) to verify Carl's typecheck and test suite against this Gauss checkout before committing or cutting a Gauss release.
3. **Always update Carl simultaneously**: Whenever a new Gauss release (`vX.Y.Z`) is tagged/published, immediately bump `gauss-harness` in `../carl/package.json` and `../carl/package-lock.json` to that exact tag, run Carl's `npm run verify`, and release/update Carl so Carl never runs on an outdated Gauss version.
4. Keep Gauss **zero runtime dependencies** and **strictly provider-neutral** (zero built-in default models, fallbacks, or personal/client names).

## Release files

Build them with `scripts/build-release.sh <folder>` only, never by hand: it sets the oldest supported macOS, keeps paths of the build machine out of the binary, signs, and writes `SHA256SUMS`.
