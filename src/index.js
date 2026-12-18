/**
 * Public programmatic API for Gauss (`gauss-harness`).
 *
 * Downstream consumers (including Carl, https://github.com/michael-berardi/carl)
 * depend on these exports. Keep them backward-compatible and covered by
 * `test/carl-contract.test.mjs`.
 */

export {
  GaussAgent,
  newSessionId,
  resolveSessionDir,
  loadImageParts,
  extractAssistantText,
} from "./agent.js";

export {
  BASE_SYSTEM_PROMPT,
  BASH_TOOL,
  buildSystemPrompt,
  buildWorkspaceHeader,
  workspaceName,
} from "./prompt.js";

export {
  TranscriptStore,
  estimateMessageChars,
  estimateTokens,
  validateMessages,
} from "./transcript.js";

export {
  compactDeterministic,
  compactOverflow,
  compactTopicShift,
} from "./compact.js";

export {
  ULTRACOMPRESS_MARK,
  ARCHIVE_FILENAME,
  DEFAULT_ARCHIVE_MAX_BYTES,
  extractVccSections,
  parsePreviousVccBrief,
  mergeVccSections,
  buildVccTranscript,
  buildVccBrief,
  archivePathFor,
  appendArchive,
  loadArchive,
  recallMessages,
  recallSession,
  DEFAULT_AUTO_COMPRESS,
  detectTopicShift,
} from "./ultracompress.js";

export {
  emptyUsage,
  computeCost,
  addTurnUsage,
  fmtCount,
  formatMeterLine,
  renderContextBar,
} from "./meter.js";

export {
  formatToolOutput,
  validateBashArgs,
  runBashTool,
  runBashBatch,
  reapProcessGroups,
  reapProcessGroupsSync,
} from "./tool-bash.js";

export {
  SUPPORTED_PROVIDERS,
  createProvider,
} from "./providers/index.js";

export {
  createAnthropicProvider,
  toAnthropicMessages,
  toAnthropicTools,
  parseAnthropicSseChunk,
  applyAnthropicEvent,
} from "./providers/anthropic.js";

export {
  createOpenAiChatProvider,
  createOpenAiResponsesProvider,
  toChatMessages,
} from "./providers/openai.js";

export {
  createGeminiProvider,
} from "./providers/gemini.js";

export {
  createClaudeCodeProvider,
  checkClaudeAuth,
  checkClaudeOverrides,
  mapToolName,
  unmapToolName,
} from "./providers/claude-code/index.js";

export {
  createAgyProvider,
  listAgyModels,
  AGY_EFFORT_LEVELS,
  parseAgyModels,
  listAgyModelCatalog,
  groupAgyModels,
  AGY_METER_ID,
  AGY_METER_LABEL,
  parseAgyUsage,
  readAgyUsage,
  formatAgyUsageMeters,
  DEFAULT_AGY_MCP_TOOL_TIMEOUT_S,
} from "./providers/agy/index.js";

export {
  MAX_CACHE_BREAKPOINTS,
  collectCacheBreakpoints,
  capCacheBreakpoints,
  applyDefaultCacheBreakpoints,
} from "./providers/cache-control.js";

export {
  openUiTranscript,
  UI_ENV_KEYS,
} from "./ui-transcript.js";

export {
  DEFAULT_CONTEXT_WINDOW,
  packageVersion,
  loadConfig,
  saveConfigPatch,
  requireRoute,
} from "./config.js";

export {
  contextWindowsCachePath,
  lookupModelContextWindow,
  resolveModelContextWindow,
  recordLearnedContextWindow,
} from "./model-context.js";

export {
  FINISH_GUARD_MARK,
  GAUSS_FINISH_GUARD,
  GAUSS_FINISH_GUARD_ENV,
  FINISH_GUARD_ENV,
  FINISH_GUARD_DEFAULT_MAX_PUSHES,
  FINISH_GUARD_DEFAULT_MESSAGE,
  openTodos,
  openWorkPhrases,
  isExternalBlocker,
  isOperatorStop,
  isProviderErrorBanner,
  isErrorTurn,
  usageTokensOf,
  finishGuardSettings,
  finishVerdict,
  todosOfPhases,
  todosOfDetails,
  normalizeTodos,
  operatorText,
  textOf,
} from "./finish-guard.js";

export { TODO_TOOL_SCHEMA, applyTodoOp, createTodoTool, loadTodoState, saveTodoState, renderTodoText, todoCounts } from "./todo.js";
export { USAP_DISPATCH_SCHEMA, USAP_HUB_SCHEMA, USAP_MAX_CONCURRENCY, USAP_MAX_WORKER_TURNS, normalizeUsapDispatchInput, createUsapManager } from "./usap.js";
export { hasActiveUsapRuns, renderUsapPanelRows, usapModelLabel, usapVisualSignature } from "./tui/usap-panel.js";
export { LOAD_TOOLS_NAME, LOAD_TOOLS_SCHEMA, LAZY_CALL_THRESHOLD, createLazyToolset, promptAsksForHeavyTools } from "./lazy-tools.js";
