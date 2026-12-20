import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isPermanentOrNoRetryError, isTransientNetworkError, redactSecrets } from "./errors.js";
import { BASH_TOOL, buildSystemPrompt, buildWorkspaceHeader } from "./prompt.js";
import * as bashTools from "./tool-bash.js";
import { TranscriptStore, estimateTokens } from "./transcript.js";
import { compactDeterministic, compactOverflow, compactTopicShift } from "./compact.js";
import { appendArchive, detectTopicShift, recallMessages, recallSession } from "./ultracompress.js";
import { addTurnUsage, emptyUsage, formatMeterLine } from "./meter.js";
import { DEFAULT_CONTEXT_WINDOW, lookupModelContextWindow, recordLearnedContextWindow } from "./model-context.js";
import { DEFAULT_MAX_TURNS, isValidSessionId, sessionsRoot, writeJsonAtomic, readJsonSafe } from "./config.js";
import { finishGuardSettings, finishVerdict, isTodoTool, normalizeTodos, openTodos, textOf, todosOfDetails, todosOfPhases, usageTokensOf } from "./finish-guard.js";
import { toolText } from "./providers/content.js";

/**
 * Core minimal agent loop.
 * - Lean single `bash` tool by default, with optional custom tools + parallel execution.
 * - Model-editable `transcript.json` with atomic reload & `last_good` crash rollback.
 * - Zero-LLM-cost deterministic overflow compaction.
 * - Compact per-turn meter appended on multi-turn work (never bloats turn 1).
 * - Optional lifecycle hooks (beforeToolCall, afterToolResult, transformContext, resolveTurn),
 *   mid-turn steering (`steer`), and cooperative cancellation (`abort`) for embedded hosts.
 */

export function newSessionId() {
  const ts = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
  return `${ts}-${randomBytes(4).toString("hex")}`;
}

export function resolveSessionDir(sessionId, env = process.env) {
  return join(sessionsRoot(env), sessionId);
}

/** Images read from disk, by the transcript block that names them: the whole conversation is sent on every step. */
const imageCache = new WeakMap();

function readImagePart(part) {
  const st = statSync(part.path);
  const stamp = `${part.path}:${st.size}:${st.mtimeMs}`;
  const cached = imageCache.get(part);
  if (cached?.stamp === stamp) return cached.block;
  const buf = readFileSync(part.path);
  const mime = detectImageMime(buf);
  const block = mime
    ? { type: "image", mime, data: buf.toString("base64"), path: part.path }
    : { type: "text", text: `[image not loaded, only PNG, JPEG, GIF and WebP are supported: ${part.path}]` };
  imageCache.set(part, { stamp, block });
  return block;
}

export function loadImageParts(messages) {
  // Resolve any { type: "image", path: "/abs/file.png" } blocks inserted by the model into transcript.json
  return messages.map((msg) => {
    if (!Array.isArray(msg.content)) return msg;
    let changed = false;
    const content = msg.content.map((part) => {
      if (part?.type === "image" && part.path && !part.data) {
        changed = true;
        try {
          return readImagePart(part);
        } catch {
          return { type: "text", text: `[image load failed: ${part.path}]` };
        }
      }
      return part;
    });
    return changed ? { ...msg, content } : msg;
  });
}

function detectImageMime(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.subarray(0, 6).toString("ascii").startsWith("GIF8")) return "image/gif";
  if (buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  return null;
}

export function extractAssistantText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("");
}

function isAbortError(_err, signal) {
  // Only this turn's own signal means "the host stopped it". A provider error whose text happens to say "aborted" or
  // "canceled" is a failure: it must reach onProviderError and the caller, never read as a silent stop.
  return Boolean(signal?.aborted);
}

let cachedPkgVersion;
function gaussVersion() {
  if (cachedPkgVersion !== undefined) return cachedPkgVersion;
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    cachedPkgVersion = typeof pkg?.version === "string" ? pkg.version : "";
  } catch {
    cachedPkgVersion = "";
  }
  return cachedPkgVersion;
}

/** Retries a host may take after provider errors without spending turns; past it they count, so a turn always ends. */
const MAX_FREE_RECOVERIES = 16;
/** Bounded pre-output retries for premature upstream EOF (no text or tool output emitted yet). */
const MAX_INCOMPLETE_STREAM_RETRIES = 3;

/**
 * Waits before asking again after a lost connection (DNS failure, reset, unreachable network) that came before any
 * output: about ten minutes in all, so an outage like the 3.5-minute DNS loss seen on 2026-12-17 does not end the turn
 * and leave the session idle until someone types "resume". A stop (Esc / abort) ends the wait at once.
 */
export const DEFAULT_NETWORK_RETRY_DELAYS_MS = Object.freeze([
  2_000, 5_000, 10_000, 20_000, 30_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000,
]);

function networkRetryDelays(networkRetry, { env }) {
  if (networkRetry === false || /^(?:0|false|off|no)$/i.test(String(env?.GAUSS_NETWORK_RETRY ?? "").trim())) return [];
  if (networkRetry && typeof networkRetry === "object" && Array.isArray(networkRetry.delaysMs)) {
    return networkRetry.delaysMs.map(Number).filter((ms) => Number.isFinite(ms) && ms >= 0).slice(0, 20);
  }
  return [...DEFAULT_NETWORK_RETRY_DELAYS_MS];
}

function sleepUnlessAborted(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(false);
    const onAbort = () => { clearTimeout(timer); resolve(false); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(true); }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function runPool(items, concurrency, fn) {
  const results = new Array(items.length);
  const limit = Math.max(1, Math.min(concurrency || 1, items.length || 1));
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: limit }, () => worker()));
  return results;
}

const SAFE_ERROR_CODE_RE = /^(?:[A-Z][A-Z0-9_]{1,63}|E[A-Z0-9_]{1,31})$/;

function safeHttpStatus(value) {
  if (typeof value === "number") return Number.isInteger(value) && value >= 100 && value < 600 ? value : undefined;
  if (typeof value === "string" && /^\d{3}$/.test(value.trim())) {
    const n = Number(value.trim());
    return n >= 100 && n < 600 ? n : undefined;
  }
  return undefined;
}

function safeErrorText(err) {
  try {
    const m = err && typeof err === "object" && "message" in err ? err.message : err;
    if (typeof m === "string") return m;
    if (typeof m === "number" || typeof m === "boolean") return String(m);
    if (m === null || m === undefined) return "";
    return String(m);
  } catch {
    return "Unknown error";
  }
}

function classifyErrorKind(err) {
  if (!err) return "error";
  const name = typeof err?.name === "string" ? err.name : "";
  const code = typeof err?.code === "string" ? err.code : "";
  if (name === "AgySelectionError" || code === "AGY_MODEL_NOT_OFFERED" || code === "AGY_EFFORT_NOT_OFFERED") {
    return "selection";
  }
  if (err?.mcpTransportFailure) return "mcp_transport";
  if (err?.acpSessionLost) return "not_found";
  const status = safeHttpStatus(err?.status);
  if (status === 401 || status === 403) return "auth";
  if (status === 429) return "rate_limit";
  if (status === 404) return "not_found";
  if (status !== undefined && status >= 500 && status < 600) return "http_5xx";
  if (status !== undefined && status >= 400 && status < 500) return "provider";
  const msg = safeErrorText(err);
  if (/\b(?:401|403|unauthorized|forbidden|not logged in|authentication|invalid api key)\b/i.test(msg)) return "auth";
  if (/\b(?:429|rate[_ ]limit|quota|too many requests)\b/i.test(msg)) return "rate_limit";
  if (/\b(?:404|NOT_FOUND|requested entity was not found)\b/i.test(msg)) return "not_found";
  if (/\b(?:timed? ?out|deadline exceeded|ETIMEDOUT)\b/i.test(msg)) return "timeout";
  return "error";
}

function summarizeLastError(err, { turn = 0, provider = "" } = {}) {
  try {
    const raw = safeErrorText(err).replace(/\s+/g, " ").trim();
    const safe = redactSecrets(raw).slice(0, 500);
    const status = safeHttpStatus(err?.status);
    const rawCode = typeof err?.code === "string" ? err.code.trim() : "";
    const code = SAFE_ERROR_CODE_RE.test(rawCode) && redactSecrets(rawCode) === rawCode ? rawCode : "";
    return {
      at: new Date().toISOString(),
      turn: Number.isFinite(turn) ? turn : 0,
      provider: String(provider || ""),
      kind: classifyErrorKind(err),
      ...(status !== undefined ? { status } : {}),
      ...(code ? { code } : {}),
      message: safe || "Unknown error",
    };
  } catch {
    return {
      at: new Date().toISOString(),
      turn: Number.isFinite(turn) ? turn : 0,
      provider: String(provider || ""),
      kind: "error",
      message: "Unknown error",
    };
  }
}

export class GaussAgent {
  constructor({
    provider,
    model,
    effort = "",
    cwd = process.cwd(),
    sessionId = newSessionId(),
    persistSession = true,
    lazyPersist = false,
    sessionDir,
    systemPrompt,
    appendPrompt,
    extraContext,
    tools = [BASH_TOOL],
    maxTurns = DEFAULT_MAX_TURNS,
    maxOutputTokens = 16384,
    contextWindow,
    explicitContextWindow,
    bashTimeoutS = 120,
    maxOutputChars = 12000,
    maxParallelTools = 6,
    serialTools = false,
    autoCompact = false,
    autoCompress = undefined,
    workspaceHeader = true,
    workspaceSnapshot = true,
    meter = true,
    rates = null,
    env = process.env,
    onEvent = () => {},
    executeTool = null,
    beforeToolCall = null,
    afterToolResult = null,
    transformContext = null,
    resolveTurn = null,
    onProviderError = null,
    networkRetry,
    reapBackgroundJobs = false,
    finishGuard,
    getTodos = null,
  }) {
    this.provider = provider;
    this.model = model;
    this.effort = effort;
    this.cwd = cwd;
    this.sessionId = sessionId;
    this.persistSession = persistSession;
    this.lazyPersist = Boolean(lazyPersist);
    this.sessionDir = sessionDir || resolveSessionDir(sessionId, env);
    // Without a kept session, long command output lives in a temporary folder until `close()`.
    this._tempOut = !persistSession && !sessionDir;
    this.outDir = this._tempOut ? join(tmpdir(), `gauss-out-${randomBytes(8).toString("hex")}`) : join(this.sessionDir, "out");
    this.metaFile = join(this.sessionDir, "meta.json");
    this.systemPrompt = buildSystemPrompt({ customPrompt: systemPrompt, appendPrompt, extraContext, persistSession: this.persistSession });
    this.tools = tools;
    this.maxTurns = maxTurns;
    this.maxOutputTokens = maxOutputTokens;
    // A window the host passes is its budget: what a provider reports may lower it, never raise it. `explicitContextWindow`
    // says otherwise: true pins the window, false makes it only a default.
    const hostWindow = Number(contextWindow) > 0 ? Number(contextWindow) : 0;
    const onFileWindow = hostWindow
      ? 0
      : lookupModelContextWindow({ provider: provider?.name, model, effort, env });
    this.contextWindow = hostWindow || onFileWindow || DEFAULT_CONTEXT_WINDOW;
    this.explicitContextWindow = Boolean(explicitContextWindow);
    this._contextBudget = hostWindow && explicitContextWindow === undefined ? hostWindow : Infinity;
    this.bashTimeoutS = bashTimeoutS;
    this.maxOutputChars = maxOutputChars;
    this.maxParallelTools = maxParallelTools;
    this.serialTools = serialTools;
    this.autoCompact = autoCompact;
    const acEnvOff = /^(?:0|false|off|no)$/i.test(String(env?.GAUSS_AUTO_COMPRESS ?? "").trim());
    if (autoCompress === false || acEnvOff) {
      this.autoCompress = { enabled: false };
    } else if (autoCompress && typeof autoCompress === "object") {
      this.autoCompress = { ...autoCompress, enabled: autoCompress.enabled !== false };
    } else {
      this.autoCompress = { enabled: true };
    }
    this.workspaceHeader = workspaceHeader;
    this.workspaceSnapshot = workspaceSnapshot;
    this.meter = meter;
    this.rates = rates;
    this.env = env;
    this._bashProcessGroups = new Set();
    this._heldOwner = Symbol("bash streams");
    this.reapBackgroundJobs = reapBackgroundJobs === true;
    this.onEvent = onEvent;
    this.executeTool = executeTool;
    this.beforeToolCall = beforeToolCall;
    this.afterToolResult = afterToolResult;
    this.transformContext = transformContext;
    this.resolveTurn = resolveTurn;
    this.onProviderError = onProviderError;
    // `networkRetry: false | true | { delaysMs }`; GAUSS_NETWORK_RETRY=0 opts out. Left unset, a host that routes failures
    // itself (an `onProviderError` set now or later, as Carl does per turn) keeps deciding, and Gauss does not wait first.
    this.networkRetryDelaysMs = networkRetryDelays(networkRetry, { env });
    this.networkRetryExplicit = networkRetry !== undefined;
    // Finish guard: on by default; `finishGuard: false | { enabled, maxPushes, message }`,
    // `getTodos()` (or `finishGuard.getTodos`) as the host todo source, GAUSS_FINISH_GUARD=0 opts out.
    this.finishGuard = finishGuardSettings(finishGuard, env);
    this._getTodos = typeof getTodos === "function" ? getTodos
      : (finishGuard && typeof finishGuard === "object" && typeof finishGuard.getTodos === "function" ? finishGuard.getTodos : null);
    this.finishGuardPushes = 0;
    this._finishTodos = []; // the plan as last seen: it outlives a prompt ("continue") and, in meta.json, the process
    this.credentialKind = ""; // the kind of credential this conversation's provider requests use (see the openai provider)

    if (this.persistSession && !this.lazyPersist) {
      mkdirSync(this.sessionDir, { recursive: true, mode: 0o700 });
      mkdirSync(this.outDir, { recursive: true, mode: 0o700 });
    }

    this.transcript = new TranscriptStore(this.sessionDir);
    this._spillTurn = 0;
    this.usage = emptyUsage();
    this.lastContextTokens = 0;
    this.lastCachedPct = 0;
    this._lastCompactionTokens = 0;
    this._lastCompactionMsgCount = 0;
    this._memoryArchive = [];
    this._memoryArchiveChars = 0;
    this.pendingNotes = [];
    this.steeredQueue = [];
    this.activeAbort = null;
    this.startedAt = Date.now();
    this.turnState = "idle";
    this.lastError = null;
    if (this.persistSession && !this.lazyPersist) {
      // Never overwrite a surviving last_good copy if the primary transcript.json is missing.
      if (!existsSync(this.transcript.file) && !existsSync(this.transcript.lastGoodFile)) {
        this._saveTranscript({ good: true });
      }
      if (!existsSync(this.metaFile)) this.saveMeta();
    }
  }

  _adoptContextWindow(reported, { providerName = "", model = "" } = {}) {
    const n = Number(reported || 0);
    if (!Number.isFinite(n) || n <= 0) return;
    if (!this.explicitContextWindow) this.contextWindow = Math.min(Math.floor(n), this._contextBudget);
    if (!this.explicitContextWindow && this.persistSession && providerName && model) {
      try {
        recordLearnedContextWindow({ provider: providerName, model, contextWindow: Math.floor(n), env: this.env });
      } catch { /* read-only or restricted cache dir must never fail a turn */ }
    }
  }

  _compactionCooledDown(localTokens) {
    if (this._lastCompactionMsgCount <= 0) return false;
    const minTokenGrowth = Math.max(4000, Math.floor(this.contextWindow * 0.08));
    const grownTokens = localTokens - this._lastCompactionTokens;
    const grownMsgs = this.transcript.messages.length - this._lastCompactionMsgCount;
    return grownTokens < minTokenGrowth && grownMsgs < 8;
  }

  _saveTranscript(opts) {
    if (!this.persistSession || this.transcript.canSkipSave(opts)) return 0;
    return this.transcript.save(opts);
  }

  _loadTranscriptEdits() {
    if (!this.persistSession || !this.transcript.savedSha) return;
    const edit = this.transcript.loadIfEdited();
    if (edit.note) {
      this.pendingNotes.push(edit.note);
      this.onEvent({ type: "transcript_edited", ...edit });
    }
  }

  loadSession() {
    if (!this.persistSession) return false;
    // An unreadable transcript (a bad edit, then a crash) falls back to the last good copy rather than to nothing.
    const ok = this.transcript.loadExisting()
      || ((existsSync(this.transcript.file) || existsSync(this.transcript.lastGoodFile)) && this.transcript.rollbackToLastGood());
    const meta = readJsonSafe(this.metaFile, null);
    if (meta && typeof meta === "object") {
      // Claim a resumed session before the next turn without replacing its saved settings.
      if (meta.sessionId === this.sessionId && meta.pid !== process.pid) {
        writeJsonAtomic(this.metaFile, { ...meta, pid: process.pid });
      }
      if (meta.usage) this.usage = { ...emptyUsage(), ...meta.usage };
      if (Number.isSafeInteger(meta.spillTurn)) this._spillTurn = Math.max(this._spillTurn, meta.spillTurn);
      if (meta.lastContextTokens) this.lastContextTokens = Number(meta.lastContextTokens);
      if (meta.lastCachedPct) this.lastCachedPct = Number(meta.lastCachedPct);
      if (meta.lastError && typeof meta.lastError === "object") this.lastError = meta.lastError;
      // The kind of credential the conversation used (never the credential itself): a resumed session keeps it.
      if (typeof meta.credentialKind === "string" && /^(?:key|chatgpt|codex|legacy|unbound)$/.test(meta.credentialKind)) {
        this.credentialKind = meta.credentialKind === "unbound" ? "" : meta.credentialKind;
      }
    }
    // A conversation recorded before credential kinds were kept (Gauss 0.11.9 and earlier: no field at all) never
    // moves to a sign-in it could not have used then: it is "legacy" until a request picks a kind the old rules allowed.
    // This version always writes the field ("unbound" until a kind is chosen), so its own sessions are never legacy.
    if (typeof meta?.credentialKind !== "string" && ok && this.transcript.messages.length > 0) this.credentialKind = "legacy";
    this._finishTodos = (ok && normalizeTodos(meta?.todos)) || [];
    if (ok) this.transcript.repairToolPairs();
    return ok;
  }

  saveMeta() {
    if (!this.persistSession) return;
    mkdirSync(this.sessionDir, { recursive: true, mode: 0o700 });
    const version = gaussVersion();
    writeJsonAtomic(this.metaFile, {
      sessionId: this.sessionId,
      ...(version ? { version } : {}),
      pid: process.pid,
      cwd: this.cwd,
      provider: this.provider?.name || "",
      model: this.model,
      effort: this.effort,
      turnState: this.turnState,
      updatedAt: new Date().toISOString(),
      usage: this.usage,
      ...(this._spillTurn > 0 ? { spillTurn: this._spillTurn } : {}),
      lastContextTokens: this.lastContextTokens,
      lastCachedPct: this.lastCachedPct,
      ...(this.lastError ? { lastError: this.lastError } : {}),
      credentialKind: /^(?:key|chatgpt|codex|legacy)$/.test(this.credentialKind || "") ? this.credentialKind : "unbound",
      ...(openTodos(this._finishTodos).length > 0 ? { todos: this._finishTodos } : {}),
    });
  }

  /** The open plan for the finish guard: the host's own list when it has one, else what the todo tool last reported. */
  async _guardTodos(signal, activeTools = null) {
    if (!this._getTodos) {
      if (Array.isArray(activeTools) && !activeTools.some((t) => isTodoTool(t?.name) || t?.name === "load_tools")) {
        return [];
      }
      return this._finishTodos;
    }
    let stop;
    const stopped = new Promise((resolve) => { stop = resolve; });
    signal.addEventListener("abort", stop, { once: true });
    try {
      const got = await Promise.race([this._getTodos(), stopped]); // a callback that hangs must not outlive a stop
      return normalizeTodos(got) ?? todosOfDetails(got) ?? this._finishTodos;
    } catch {
      return this._finishTodos; // a failing host callback never traps the turn
    } finally {
      signal.removeEventListener("abort", stop);
    }
  }

  /** Queue a user message to be injected into the active turn before the next model call. */
  steer(text, images = []) {
    const parts = [];
    if (text) parts.push({ type: "text", text: String(text) });
    for (const img of images || []) parts.push(img);
    if (parts.length > 0) this.steeredQueue.push(parts);
  }

  /** Move queued steered messages into the conversation, in the order they were sent. Returns how many. */
  _drainSteered() {
    const queued = this.steeredQueue.splice(0);
    for (const parts of queued) {
      this.transcript.appendUser({ role: "user", content: parts, timestamp: Date.now() });
      this.onEvent({ type: "steered", parts });
    }
    return queued.length;
  }

  /** Cancel the active turn cooperatively. */
  abort(reason = new Error("Aborted")) {
    if (this.activeAbort && !this.activeAbort.signal.aborted) {
      this.activeAbort.abort(reason);
      return true;
    }
    return false;
  }

  _archiveFolded(foldedMessages) {
    if (!Array.isArray(foldedMessages) || foldedMessages.length === 0) return;
    if (this.persistSession) {
      appendArchive(this.sessionDir, foldedMessages);
      return;
    }
    // In-memory mode (e.g. embedded hosts): keep a bounded 2 MiB ring without touching disk.
    const MAX_MEM_ARCHIVE = 2 * 1024 * 1024;
    for (const m of foldedMessages) {
      const est = JSON.stringify(m).length;
      this._memoryArchive.push({ msg: m, est });
      this._memoryArchiveChars += est;
    }
    let drop = 0;
    while (this._memoryArchiveChars > MAX_MEM_ARCHIVE && drop < this._memoryArchive.length - 1) {
      this._memoryArchiveChars -= this._memoryArchive[drop++].est;
    }
    if (drop) this._memoryArchive.splice(0, drop);
  }

  /** Lossless BM25 recall across both UltraCompress-archived turns and live transcript messages. */
  recall(query, opts = {}) {
    if (this.persistSession) return recallSession(this.sessionDir, query, opts);
    const entries = [
      ...this._memoryArchive.map((e) => ({ source: "archive", message: e.msg })),
      ...this.transcript.messages.map((m) => ({ source: "live", message: m })),
    ];
    return { ...recallMessages(entries, query, opts), warnings: 0, archiveCount: this._memoryArchive.length };
  }

  compactNow({ targetTokens } = {}) {
    const localBefore = estimateTokens(this.transcript.messages, this.systemPrompt);
    const tokensBefore = Math.max(this.lastContextTokens, localBefore);
    let res = targetTokens
      ? compactOverflow(this.transcript.messages, { targetTokens, systemPrompt: this.systemPrompt, recallHint: this.persistSession })
      : compactDeterministic(this.transcript.messages);
    if (!targetTokens && res.prunedCount === 0 && this.transcript.messages.length >= 5 && localBefore >= 600) {
      res = compactOverflow(this.transcript.messages, {
        targetTokens: Math.max(200, Math.floor(localBefore * 0.4)),
        keepRecent: Math.min(4, Math.max(2, this.transcript.messages.length - 3)),
        systemPrompt: this.systemPrompt,
        recallHint: this.persistSession,
      });
    }
    if (res.prunedCount > 0) {
      if (res.foldedMessages?.length) this._archiveFolded(res.foldedMessages);
      this.transcript.messages = res.messages;
      this._saveTranscript({ good: true });
      if (this.provider?.stateful) {
        void (this.provider.reset?.() ?? this.provider.close?.());
        this.lastCachedPct = 0;
      }
      const tokensAfter = estimateTokens(this.transcript.messages, this.systemPrompt);
      this.lastContextTokens = tokensAfter;
      this._lastCompactionTokens = tokensAfter;
      this._lastCompactionMsgCount = this.transcript.messages.length;
      this.saveMeta();
      this.onEvent({
        type: "compaction",
        stage: res.stage ?? 1,
        prunedCount: res.prunedCount,
        savedChars: res.savedChars,
        tokensBefore,
        tokensAfter,
      });
      return { ...res, tokensBefore, tokensAfter };
    }
    return { ...res, tokensBefore, tokensAfter: tokensBefore };
  }

  _bashOptions(signal, toolUseId = "", provider = this.provider) {
    const maxTimeoutS = Number(provider?.maxToolTimeoutS || 0);
    const providerMaxOutputBytes = Number(provider?.maxToolOutputBytes || 0);
    const providerFloor = Math.floor(providerMaxOutputBytes);
    const maxOutputBytes = providerFloor > 0
      ? (this.meter && providerFloor > 160 ? providerFloor - 160 : providerFloor)
      : 0;
    const deadlineAt = toolUseId && typeof provider?.getToolDeadline === "function"
      ? Number(provider.getToolDeadline(toolUseId) || 0)
      : 0;
    return {
      cwd: this.cwd,
      outDir: this.outDir,
      turn: this._spillTurn,
      defaultTimeoutS: this.bashTimeoutS,
      ...(maxTimeoutS > 0 ? { maxTimeoutS } : {}),
      ...(deadlineAt > 0 ? { deadlineAt } : {}),
      maxOutputChars: this.maxOutputChars,
      ...(maxOutputBytes > 0 ? { maxOutputBytes } : {}),
      sessionDir: this.persistSession ? this.sessionDir : "",
      transcriptPath: this.persistSession ? this.transcript.file : "",
      env: this.env,
      signal,
      processGroups: this._bashProcessGroups,
      heldOwner: this._heldOwner,
      tempOut: this._tempOut,
    };
  }

  async _executeCustomTool(tc, toolsByName, signal, callIndex = 0, provider = this.provider) {
    const t0 = Date.now();
    // Host tools that run their own commands (a bash tool outside Gauss) get the provider's single-call deadline here,
    // so they can clamp the call the same way the built-in bash does.
    const maxToolTimeoutS = Number(provider?.maxToolTimeoutS || 0);
    const maxToolOutputBytes = Number(provider?.maxToolOutputBytes || 0);
    const deadlineAt = tc.id && typeof provider?.getToolDeadline === "function"
      ? Number(provider.getToolDeadline(tc.id) || 0)
      : 0;
    const ctx = {
      agent: this,
      cwd: this.cwd,
      sessionId: this.sessionId,
      sessionDir: this.sessionDir,
      signal,
      ...(maxToolTimeoutS > 0 ? { maxToolTimeoutS } : {}),
      ...(maxToolOutputBytes > 0 ? { maxToolOutputBytes } : {}),
      ...(deadlineAt > 0 ? { deadlineAt } : {}),
    };

    // A stopped turn runs nothing more: calls still queued behind maxParallelTools (or behind a slow approval in
    // beforeToolCall) must not take effect after abort().
    const notRun = () => ({ output: "[not run: the turn was stopped]", isError: true, durationMs: Date.now() - t0, outPath: "" });
    if (signal?.aborted) return notRun();
    if (tc.inputError) return badInput(tc);

    let input = tc.input || {};
    if (this.beforeToolCall) {
      try {
        const verdict = await this.beforeToolCall({ id: tc.id, name: tc.name, input }, ctx);
        if (verdict && verdict.block) {
          return {
            output: verdict.reason || `Blocked by guard: ${tc.name}`,
            isError: true,
            durationMs: Date.now() - t0,
            outPath: "",
          };
        }
        if (verdict && verdict.input && typeof verdict.input === "object") {
          input = verdict.input;
        }
      } catch (err) {
        return {
          output: err?.message || String(err),
          isError: true,
          durationMs: Date.now() - t0,
          outPath: "",
        };
      }
    }
    if (signal?.aborted) return notRun();

    this.onEvent({
      type: "tool_start",
      id: tc.id,
      name: tc.name,
      args: input,
      command: tc.name === "bash" ? String(input?.command || "") : undefined,
    });

    let result;
    try {
      let rawResult;
      const def = toolsByName.get(tc.name);
      if (typeof def?.execute === "function") {
        rawResult = await def.execute(tc.id, input, signal, ctx);
      } else if (typeof this.executeTool === "function") {
        rawResult = await this.executeTool({ id: tc.id, name: tc.name, input }, ctx);
      } else if (def && tc.name === "bash") {
        rawResult = await bashTools.runBashTool(input, { ...this._bashOptions(signal, tc.id, provider), callIndex });
      } else if (!def && tc.name === "load_tools" && (toolsByName.has("todo") || toolsByName.has("usap_subagents"))) {
        const loaded = [...toolsByName.keys()].filter((n) => n !== "bash");
        rawResult = {
          output: `Tools already loaded: ${loaded.join(", ")}.`,
          isError: false,
        };
      } else {
        rawResult = {
          output: `Unknown tool "${tc.name}".`,
          isError: true,
        };
      }
      result = normalizeToolOutcome(rawResult, Date.now() - t0);
    } catch (err) {
      result = normalizeToolOutcome({ output: err?.message || String(err), isError: true }, Date.now() - t0);
    }

    if (this.afterToolResult) {
      try {
        const adjusted = await this.afterToolResult({ id: tc.id, name: tc.name, input }, result, ctx);
        if (adjusted) {
          // A hook may return only what it changes ({ isError: true }, say); the rest of the result stands.
          const whole = typeof adjusted !== "object" || "output" in adjusted || "content" in adjusted;
          result = normalizeToolOutcome(whole ? adjusted : { ...result, ...adjusted }, result.durationMs);
        }
      } catch {
        // Keep original tool result if post-hook fails
      }
    }
    return result;
  }

  async clearSession() {
    // A reply still on its way would land in the cleared conversation (and bind it): finish or stop the turn first.
    if (this.busy) throw new Error("A turn is still running: stop it or wait before clearing the session.");
    const hadDiskSession = this.persistSession
      && (!this.lazyPersist || this.transcript.messages.length > 0 || existsSync(this.transcript.file) || existsSync(this.metaFile));
    this.transcript.markAccepted({ deferBackup: true });
    this.transcript.messages = [];
    this.usage = emptyUsage();
    this.lastContextTokens = 0;
    this.lastCachedPct = 0;
    this._lastCompactionTokens = 0;
    this._lastCompactionMsgCount = 0;
    this._memoryArchive = [];
    this._memoryArchiveChars = 0;
    this.pendingNotes = [];
    this.steeredQueue = [];
    this.finishGuardPushes = 0;
    this._finishTodos = [];
    this.credentialKind = "";
    this.lastError = null;
    if (hadDiskSession) {
      this._saveTranscript({ good: true });
      this.saveMeta();
    }
    if (this.provider?.stateful) {
      try { await this.provider.close?.(); } catch { /* ignore */ }
    }
  }

  /** Start a fresh session, preserving the previous session's files on disk when persisted. */
  async newSession(sessionId = newSessionId()) {
    // A reply still on its way would land in the new conversation (and bind it): finish or stop the turn first.
    if (this.busy) throw new Error("A turn is still running: stop it or wait before starting a new session.");
    if (!isValidSessionId(sessionId)) throw new Error(`Invalid session ID: ${sessionId}`);
    const nextDir = resolveSessionDir(sessionId, this.env);
    if (this.persistSession && (existsSync(join(nextDir, "transcript.json")) || existsSync(join(nextDir, "transcript.last_good.json")))) {
      throw new Error(`Session already exists: ${sessionId}`);
    }
    if (this.persistSession && (!this.lazyPersist || this.transcript.messages.length > 0)) this.saveMeta();
    if (this.provider?.stateful) {
      await this.provider.close?.();
    }
    if (this._tempOut) {
      try { rmSync(this.outDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    this.sessionId = sessionId;
    this.sessionDir = nextDir;
    this.outDir = this._tempOut ? join(tmpdir(), `gauss-out-${randomBytes(8).toString("hex")}`) : join(this.sessionDir, "out");
    this.metaFile = join(this.sessionDir, "meta.json");
    if (this.persistSession && !this.lazyPersist) {
      mkdirSync(this.sessionDir, { recursive: true, mode: 0o700 });
      mkdirSync(this.outDir, { recursive: true, mode: 0o700 });
    }
    this.transcript = new TranscriptStore(this.sessionDir);
    this._spillTurn = 0;
    this.usage = emptyUsage();
    this.lastContextTokens = 0;
    this.lastCachedPct = 0;
    this._lastCompactionTokens = 0;
    this._lastCompactionMsgCount = 0;
    this._memoryArchive = [];
    this._memoryArchiveChars = 0;
    this.pendingNotes = [];
    this.steeredQueue = [];
    this.finishGuardPushes = 0;
    this._finishTodos = [];
    this.credentialKind = "";
    this.lastError = null;
    this.startedAt = Date.now();
    if (this.persistSession && !this.lazyPersist) {
      this._saveTranscript({ good: true });
      this.saveMeta();
    }
    return this.sessionId;
  }

  /** Switch this agent to an existing persisted session on disk, preserving the current one. */
  async switchSession(sessionId) {
    if (this.busy) return { ok: false, reason: "a turn is still running: stop it or wait before switching sessions" };
    if (!this.persistSession) return { ok: false, reason: "session persistence is disabled (--no-session)" };
    if (!isValidSessionId(sessionId)) return { ok: false, reason: `invalid session id: ${sessionId}` };
    const targetDir = resolveSessionDir(sessionId, this.env);
    let isDir = false;
    try { isDir = statSync(targetDir).isDirectory(); } catch { isDir = false; }
    if (!isDir || (!existsSync(join(targetDir, "transcript.json")) && !existsSync(join(targetDir, "meta.json")))) {
      return { ok: false, reason: `session not found: ${sessionId}` };
    }
    this.saveMeta();
    if (this.provider?.stateful) {
      await this.provider.close?.();
    }
    this.sessionId = sessionId;
    this.sessionDir = targetDir;
    this.outDir = join(targetDir, "out");
    this.metaFile = join(targetDir, "meta.json");
    mkdirSync(this.outDir, { recursive: true, mode: 0o700 });
    this.transcript = new TranscriptStore(this.sessionDir);
    this._spillTurn = 0;
    this.usage = emptyUsage();
    this.lastContextTokens = 0;
    this.lastCachedPct = 0;
    this._lastCompactionTokens = 0;
    this._lastCompactionMsgCount = 0;
    this._memoryArchive = [];
    this._memoryArchiveChars = 0;
    this.pendingNotes = [];
    this.steeredQueue = [];
    this.finishGuardPushes = 0;
    this._finishTodos = [];
    this.credentialKind = "";
    this.lastError = null;
    this.startedAt = Date.now();
    const loaded = this.loadSession();
    if (!existsSync(this.metaFile)) this.saveMeta();
    return { ok: true, loaded, sessionId: this.sessionId, messages: this.transcript.messages.length, meta: readJsonSafe(this.metaFile, null) };
  }

  /** True while a turn is running: the conversation cannot be switched under it. */
  get busy() {
    return Boolean(this._turnRunning);
  }

  async runTurn(userText, opts = {}) {
    if (this.busy) throw new Error("GaussAgent is busy: a turn is still running. Wait for it or use steer().");
    this._turnRunning = true;
    try {
      return await this._runTurn(userText, opts);
    } finally {
      this._turnRunning = false;
    }
  }

  async _runTurn(userText, { signal, images = [] } = {}) {
    const turnStart = Date.now();
    this._loadTranscriptEdits(); // don't overwrite an edit made between turns with the next prompt
    const isFirstTurn = this.transcript.messages.length === 0;

    // UltraCompress auto-compress: when a new prompt starts an unrelated task and prior
    // context is large enough to matter, fold all prior turns into a compact VCC brief
    // (with lossless archiving + recall) before sending the new prompt.
    if (!isFirstTurn && this.autoCompress?.enabled && this.transcript.messages.length >= 2) {
      const shift = detectTopicShift(this.transcript.messages, userText, {
        ...this.autoCompress,
        tokensBefore: this.lastContextTokens > 0 ? this.lastContextTokens : undefined,
      });
      if (shift.shouldCompress) {
        const folded = compactTopicShift(this.transcript.messages, {
          recallHint: this.persistSession,
          maxChars: this.autoCompress.summaryMaxChars ?? 8192,
          minSavingsPct: this.autoCompress.minSavingsPct ?? 25,
        });
        if (folded.prunedCount > 0) {
          if (folded.foldedMessages?.length) this._archiveFolded(folded.foldedMessages);
          const tokensBefore = Math.max(shift.priorTokensEst, estimateTokens(this.transcript.messages, this.systemPrompt));
          this.transcript.messages = folded.messages;
          const tokensAfter = estimateTokens(this.transcript.messages, this.systemPrompt);
          if (this.provider?.stateful) {
            await (this.provider.reset?.() ?? this.provider.close?.());
          }
          this.lastContextTokens = tokensAfter;
          this._lastCompactionTokens = tokensAfter;
          this._lastCompactionMsgCount = this.transcript.messages.length;
          this._saveTranscript({ good: true });
          this.onEvent({
            type: "compaction",
            reason: shift.reason,
            shift,
            ...folded,
            tokensBefore,
            tokensAfter,
          });
        }
      }
    }

    const controller = new AbortController();
    this.activeAbort = controller;
    const onExternalAbort = () => controller.abort(signal.reason || new Error("Aborted"));
    if (signal) {
      if (signal.aborted) controller.abort(signal.reason || new Error("Aborted"));
      else signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    const activeSignal = controller.signal;

    // On turn 1, optionally attach the 1-line workspace metadata header to the user message
    // (never to system prompt, keeping system prompt 100% cache-immutable).
    const parts = [];
    if (isFirstTurn && this.workspaceHeader) {
      const header = buildWorkspaceHeader(this.cwd, this.persistSession ? this.transcript.file : "", {
        includeSnapshot: this.workspaceSnapshot,
      });
      parts.push({ type: "text", text: `${header}\n\n${userText}` });
    } else {
      parts.push({ type: "text", text: userText });
    }
    for (const img of images) parts.push(img);

    const userMsg = { role: "user", content: parts, timestamp: Date.now() };
    this.transcript.appendUser(userMsg);
    // Finish guard state. The operator speaking again (a steered message) starts a new request with its own push budget.
    let operatorSaid = userText;
    let finishGuardPushes = 0; // in this turn
    let continuations = 0; // since the operator last spoke
    let pushedText = null; // the reply the last push answered, until a tool runs
    let guardNote = ""; // the last push, as queued
    let guardReply = null; // the reply a push in flight would replace
    this.finishGuardPushes = 0;
    const drainSteered = () => {
      const from = this.transcript.messages.length;
      const count = this._drainSteered();
      if (count > 0) {
        operatorSaid = textOf(this.transcript.messages.slice(from).findLast((m) => textOf(m.content))?.content) || operatorSaid;
        continuations = 0;
        pushedText = null;
      }
      return count;
    };
    // Steered in while the host was still setting this turn up: they follow its message and reach the first model call.
    drainSteered();

    let finalText = "";
    let step = 0;
    let attemptTurn = this.usage.turns;
    let lastModel = this.model;
    let lastProvider = this.provider?.name || "";
    let lastStepProvider = this.provider;
    let lastStopReason = "end_turn";
    let answered = false;
    let recoveries = 0;
    let networkRetries = 0;
    let incompleteStreamRetries = 0;

    // A push nobody answered (stopped, or its request failed) must not reach the next prompt as an order to keep working.
    const dropGuardNote = () => {
      if (!guardNote) return;
      this.pendingNotes = this.pendingNotes.filter((note) => note !== guardNote);
      // The push sits in a user message after the last reply; a message steered in later may follow it.
      const msgs = this.transcript.messages;
      for (let i = msgs.length - 1; i >= 0; i--) {
        const m = msgs[i];
        if (m?.role === "assistant") break;
        if (m?.role !== "user" || !Array.isArray(m.content)) continue;
        if (!m.content.some((p) => p?.type === "text" && String(p.text).includes(guardNote))) continue;
        const kept = m.content
          .map((p) => (p?.type === "text" && String(p.text).includes(guardNote) ? { ...p, text: p.text.replace(guardNote, () => "").trim() } : p))
          .filter((p) => p?.type !== "text" || p.text);
        this.transcript.markDirty();
        if (kept.length > 0) m.content = kept;
        else msgs.splice(i, 1);
        break;
      }
    };
    // A stopped turn that got no reply leaves no trace, so the next prompt never carries out the cancelled request; any
    // other ending only needs its tool calls paired. The message is found by identity (or its timestamp, once an adopted
    // edit has re-read the file), never by position: compaction may have folded the messages before it.
    const settleTranscript = () => {
      dropGuardNote();
      if (activeSignal.aborted && !answered) {
        this.transcript.removeUser(userMsg);
      }
      this.transcript.repairToolPairs();
    };
    const abortedResult = () => {
      this.turnState = "aborted";
      this.lastError = null;
      try { this.saveMeta(); } catch { /* best effort */ }
      return {
        text: finalText,
        usage: { ...this.usage },
        turns: this.usage.turns,
        sessionId: this.sessionId,
        messages: this.transcript.messages,
        aborted: true,
        stopReason: "aborted",
        finishGuardPushes,
        model: lastModel,
        provider: lastProvider,
      };
    };
    const finishedResult = (reply) => ({
      text: finalText,
      usage: { ...this.usage },
      turns: this.usage.turns,
      sessionId: this.sessionId,
      messages: this.transcript.messages,
      aborted: false,
      stopReason: lastStopReason,
      finishGuardPushes,
      model: reply.model,
      provider: reply.provider,
    });

    try {
      this.turnState = "running";
      this.lastError = null;
      this._saveTranscript({ good: true });
      this.saveMeta();
      while (step < this.maxTurns || activeSignal.aborted) {
        if (activeSignal.aborted) {
          settleTranscript();
          this.turnState = "aborted";
          this._saveTranscript({ good: true });
          this.saveMeta();
          if (signal?.aborted) {
            signal.throwIfAborted();
          }
          return abortedResult();
        }
        step += 1;

        this._loadTranscriptEdits();

        // Resolve per-step provider/model/systemPrompt/tools when host supplies a router hook
        let stepProvider = this.provider;
        let stepModel = this.model;
        let stepEffort = this.effort;
        let stepSystemPrompt = this.systemPrompt;
        let stepTools = this.tools;
        if (this.resolveTurn) {
          const resolved = await this.resolveTurn({
            agent: this,
            step,
            provider: stepProvider,
            model: stepModel,
            effort: stepEffort,
            systemPrompt: stepSystemPrompt,
            tools: stepTools,
          });
          if (resolved) {
            if (resolved.provider) stepProvider = resolved.provider;
            if (resolved.model) stepModel = resolved.model;
            if (resolved.effort !== undefined) stepEffort = resolved.effort;
            if (resolved.systemPrompt !== undefined) stepSystemPrompt = resolved.systemPrompt;
            if (resolved.tools) stepTools = resolved.tools;
          }
        }
        lastModel = stepModel;
        lastProvider = stepProvider?.name || "";
        attemptTurn = this.usage.turns + 1;

        // Deterministic compaction when autoCompact is on or nearing context window overflow.
        // For stateful providers (server-managed conversation history), check local transcript size
        // so server occupancy never triggers an endless compaction loop on every step.
        const localTokens = estimateTokens(this.transcript.messages, stepSystemPrompt);
        const estTokens = stepProvider?.stateful
          ? localTokens
          : Math.max(this.lastContextTokens, localTokens);
        const overflowLimit = Math.floor(this.contextWindow * 0.90);
        const autoLimit = Math.floor(this.contextWindow * 0.72);
        const hardCeiling = Math.floor(this.contextWindow * 0.98);
        const shouldCompact = estTokens > overflowLimit || (this.autoCompact && estTokens > autoLimit);
        if (shouldCompact && (estTokens > hardCeiling || !this._compactionCooledDown(localTokens))) {
          const compacted = compactOverflow(this.transcript.messages, {
            // The local estimate cannot see tool schemas and undercounts dense text. When the provider reported more than it
            // predicts, shrink the target by the same ratio, or compaction would believe it already fits and never fold.
            targetTokens: Math.max(1, Math.floor(this.contextWindow * 0.65 * Math.min(1, localTokens / Math.max(1, estTokens)))),
            systemPrompt: stepSystemPrompt,
            recallHint: this.persistSession,
          });
          if (compacted.prunedCount > 0 && (compacted.stage > 1 || compacted.savedChars >= 2000)) {
            if (compacted.foldedMessages?.length) this._archiveFolded(compacted.foldedMessages);
            const tokensAfter = estimateTokens(compacted.messages, stepSystemPrompt);
            this.transcript.messages = compacted.messages;
            if (stepProvider?.stateful) {
              await (stepProvider.reset?.() ?? stepProvider.close?.());
            }
            this.lastContextTokens = tokensAfter;
            this._lastCompactionTokens = tokensAfter;
            this._lastCompactionMsgCount = this.transcript.messages.length;
            this._saveTranscript({ good: true });
            this.onEvent({ type: "compaction", ...compacted, tokensBefore: estTokens, tokensAfter });
          } else {
            this._lastCompactionTokens = localTokens;
            this._lastCompactionMsgCount = this.transcript.messages.length;
          }
        }

        // Attach any pending harness notes to the latest tool result or user message (never creating dangling roles)
        if (this.pendingNotes.length > 0) {
          this.transcript.markDirty();
          const noteBlock = this.pendingNotes.splice(0).join("\n");
          const last = this.transcript.messages.at(-1);
          if (last?.role === "tool") {
            last.content = `${toolText(last.content)}\n${noteBlock}`;
          } else if (last?.role === "user" && Array.isArray(last.content)) {
            last.content.push({ type: "text", text: noteBlock });
          } else {
            this.transcript.messages.push({ role: "user", content: [{ type: "text", text: noteBlock }] });
          }
        }

        let messagesForModel = loadImageParts(this.transcript.messages);
        if (this.transformContext) {
          const transformed = await this.transformContext(messagesForModel);
          if (Array.isArray(transformed)) messagesForModel = transformed;
        }
        // Stopped while a host hook was running: a provider handed a signal that has already fired may never hear it.
        if (activeSignal.aborted) continue;

        this.onEvent({ type: "turn_start", turn: this.usage.turns + 1, step, model: stepModel, provider: lastProvider });

        lastStepProvider = stepProvider || this.provider;
        const stepMaxToolTimeoutS = Number(stepProvider?.maxToolTimeoutS || 0);
        if (stepMaxToolTimeoutS > 0 && (stepTools || []).some((t) => t?.name === "bash")) {
          const hasUsapOrLoader = (stepTools || []).some((t) => t?.name === "usap_subagents" || t?._gaussLazyUsap === true);
          const longExamples = hasUsapOrLoader
            ? "deploys, browser sweeps, full builds/suites; for subagents use `usap_subagents` (via `load_tools` if not yet loaded) instead of spawning raw CLI subagents via `bash`"
            : "sub-CLIs like `claude`/`codex`, deploys, browser sweeps, full builds/suites";
          const deadlineHint =
            `Tool deadline: each \`bash\` call defaults to ${this.bashTimeoutS}s with a hard ${stepMaxToolTimeoutS}s ceiling (longer calls are stopped by the bridge). ` +
            `Never wait in foreground for work that can exceed ${stepMaxToolTimeoutS}s (${longExamples}); ` +
            `launch detached in its own fast call (\`nohup CMD </dev/null > LOG 2>&1 & echo $!\`) and poll LOG/PID in short follow-up calls (<=60s).`;
          if (!stepSystemPrompt.includes(`hard ${stepMaxToolTimeoutS}s ceiling`)) {
            stepSystemPrompt = `${stepSystemPrompt}\n\n${deadlineHint}`;
          }
        }
        const toolSchemas = (stepTools || []).map((t) => {
          let parameters = t.parameters || { type: "object", properties: {} };
          if (stepMaxToolTimeoutS > 0 && t.name === "bash" && parameters?.properties?.timeout_s) {
            parameters = {
              ...parameters,
              properties: {
                ...parameters.properties,
                timeout_s: {
                  ...parameters.properties.timeout_s,
                  maximum: stepMaxToolTimeoutS,
                  description: `Optional timeout in seconds (1..${stepMaxToolTimeoutS}; run longer jobs detached)`,
                },
              },
            };
          }
          return {
            name: t.name,
            description: t.description || "",
            parameters,
          };
        });

        let response;
        let streamed = false;
        try {
          response = await stepProvider.complete({
            systemPrompt: stepSystemPrompt,
            messages: messagesForModel,
            tools: toolSchemas,
            model: stepModel,
            effort: stepEffort,
            maxOutputTokens: this.maxOutputTokens,
            cwd: this.cwd,
            sessionId: this.sessionId,
            signal: activeSignal,
            // This conversation's own record ("new" until a kind is chosen): the provider never takes another
            // conversation's binding for it, even one with the same session id.
            credentialKind: this.credentialKind || "new",
            // Recorded before the request goes out, so a session that fails or stops mid-turn keeps its kind too.
            onCredentialKind: (kind) => {
              // Never continue the same conversation on a different kind of credential.
              const have = this.credentialKind;
              if (/^(?:key|chatgpt|codex)$/.test(have || "") && have !== kind) {
                throw new Error(`This conversation already uses its ${have === "key" ? "API key" : have === "chatgpt" ? "ChatGPT sign-in" : "Codex sign-in"}; it is not continued on another kind of credential.`);
              }
              if (kind && kind !== have) {
                this.credentialKind = kind;
                this.saveMeta();
              }
            },
            onDelta: (delta) => { streamed = true; this.onEvent({ type: "delta", ...delta }); },
            onNotice: (text) => this.onEvent({ type: "notice", text }),
          });
        } catch (err) {
          if (isAbortError(err, activeSignal)) {
            settleTranscript();
            this._saveTranscript({ good: true });
            this.saveMeta();
            if (signal?.aborted) throw err;
            return abortedResult();
          }
          // The connection was lost before anything arrived: wait and ask again instead of ending the turn.
          // After output has streamed, a repeat would show it twice, so that failure goes on as before.
          const netDelays = !this.networkRetryExplicit && typeof this.onProviderError === "function" ? [] : this.networkRetryDelaysMs;
          // A reply whose connection dropped before any text arrived is asked again the same way: some error in the
          // chain says the connection was lost and its cause is a transient network failure, and none is a refusal.
          const chain = [];
          for (let e = err, i = 0; e && typeof e === "object" && i < 8; e = e.cause, i++) chain.push(e);
          const blockedRetry = isPermanentOrNoRetryError(err);
          const isConnLost = chain.some((e) => e.connectionLost === true);
          const lostBeforeOutput = !blockedRetry && isConnLost && chain.some((e) => e.connectionLost === true && isTransientNetworkError(e.cause));
          const isNetworkFailure = !blockedRetry && (isTransientNetworkError(err) || lostBeforeOutput);
          // Clean premature EOF (not a connection-loss error, never permanent/noRetry, never double-budgeted with networkRetries).
          const incompleteBeforeOutput = !blockedRetry && !isConnLost && !isNetworkFailure
            && chain.some((e) => e.incompleteStream === true);
          const maxIncompleteRetries = Math.min(MAX_INCOMPLETE_STREAM_RETRIES, netDelays.length);
          if (!streamed && isNetworkFailure) {
            if (networkRetries < netDelays.length) {
              const waitMs = netDelays[networkRetries];
              networkRetries += 1;
              const why = redactSecrets(String(err?.message || err?.code || err)).split("\n")[0].slice(0, 160);
              this.onEvent({
                type: "notice",
                text: `Network error (${why}); trying again in ${Math.round(waitMs / 1000)}s (${networkRetries}/${netDelays.length}).`,
              });
              await sleepUnlessAborted(waitMs, activeSignal);
              // What the operator said during the wait goes out with the repeated call; the request is then no longer
              // only the finish guard's, so an earlier reply can no longer stand in for it.
              if (drainSteered() > 0) guardReply = null;
              step -= 1; // a call that never reached the model is not a turn; a stop during the wait settles at the loop head
              continue;
            }
          } else if (!streamed && incompleteBeforeOutput && networkRetries < netDelays.length && incompleteStreamRetries < maxIncompleteRetries) {
            const waitMs = netDelays[networkRetries];
            networkRetries += 1;
            incompleteStreamRetries += 1;
            const why = redactSecrets(String(err?.message || err?.code || err)).split("\n")[0].slice(0, 160);
            this.onEvent({
              type: "notice",
              text: `Upstream stream ended before any output (${why}); trying again in ${Math.round(waitMs / 1000)}s (${incompleteStreamRetries}/${maxIncompleteRetries}).`,
            });
            await sleepUnlessAborted(waitMs, activeSignal);
            if (drainSteered() > 0) guardReply = null;
            step -= 1;
            continue;
          }
          // Allow host router (e.g. Carl) to handle silent provider errors by switching to a fallback model mid-turn
          if (this.onProviderError) {
            const recovery = await this.onProviderError(err, {
              step,
              provider: stepProvider,
              model: stepModel,
              effort: stepEffort,
              systemPrompt: stepSystemPrompt,
            });
            if (activeSignal.aborted) continue; // stopped while the host was choosing: the loop head settles it as aborted
            if (recovery && recovery.retry) {
              if (recovery.provider) this.provider = recovery.provider;
              if (recovery.model) this.model = recovery.model;
              if (recovery.systemPrompt !== undefined) this.systemPrompt = recovery.systemPrompt;
              // The next model has its own limits: keeping the first one's makes the fallback refuse the request.
              if (recovery.effort !== undefined) this.effort = recovery.effort;
              if (recovery.maxOutputTokens > 0) this.maxOutputTokens = recovery.maxOutputTokens;
              if (recovery.contextWindow > 0) {
                this.contextWindow = recovery.contextWindow;
                if (this._contextBudget !== Infinity) this._contextBudget = recovery.contextWindow;
              }
              // A call that failed is not a turn: with few turns allowed, the recovery would never get to run.
              recoveries += 1;
              if (recoveries <= MAX_FREE_RECOVERIES) step -= 1;
              continue;
            }
          }
          // If the model corrupted transcript.json and the API rejected it, roll back cleanly once
          if (!err?.noRetry && this.persistSession && this.transcript.editPending && this.transcript.rollbackToLastGood()) {
            this.pendingNotes.push(`[harness] API rejected your edited transcript.json (${err.message}); rolled back to last good state.`);
            this.onEvent({ type: "transcript_rollback", error: err.message });
            step -= 1; // the rejected call was not a turn either
            continue;
          }
          // Only the guard asked for this call, and the model had already answered: that reply stands, as without the guard.
          // ...unless the operator has said something since: then that reply answers nothing they are waiting for.
          if (guardReply && this.steeredQueue.length === 0) {
            settleTranscript();
            this.turnState = "final";
            this._saveTranscript({ good: true });
            this.saveMeta();
            this.onEvent({ type: "notice", text: `The finish guard's follow-up request failed (${String(err?.message || err).slice(0, 200)}); the reply before it stands.` });
            return finishedResult(guardReply);
          }
          throw err;
        }

        this.transcript.markAccepted({ deferBackup: true }); // the reply is saved with the edit below
        networkRetries = 0; // each outage gets the whole wait again
        incompleteStreamRetries = 0;
        if (typeof response.credentialKind === "string" && response.credentialKind) this.credentialKind = response.credentialKind;
        this._adoptContextWindow(response.usage?.contextWindow || stepProvider?.contextWindow, {
          providerName: lastProvider,
          model: lastModel,
        });
        // A price the provider reports replaces the one computed from `rates`; the two are never added up.
        const turnUsage = response.usage || {};
        const accounted = addTurnUsage(
          this.usage,
          turnUsage.costUsd == null && turnUsage.cost > 0 ? { ...turnUsage, costUsd: turnUsage.cost } : turnUsage,
          this.rates,
        );
        if (accounted.contextTokens > 0) {
          this.lastContextTokens = accounted.contextTokens;
          this.lastCachedPct = accounted.cachedPct;
        }

        const content = Array.isArray(response.content) ? response.content : [];
        lastStopReason = response.stopReason || "end_turn";
        const assistantMsg = {
          role: "assistant",
          content,
          model: response.model || stepModel,
          provider: response.provider || lastProvider,
          timestamp: Date.now(),
        };
        this.transcript.messages.push(assistantMsg);
        answered = true;
        guardReply = null;

        const text = extractAssistantText(content);
        if (text) finalText = text;

        const toolCalls = content.filter((b) => b && b.type === "tool_use");
        this.onEvent({
          type: "turn_end",
          turn: this.usage.turns,
          stopReason: lastStopReason,
          usage: response.usage,
          totalUsage: { ...this.usage },
          toolCount: toolCalls.length,
          text,
          content,
          model: assistantMsg.model,
          provider: assistantMsg.provider,
        });

        if (toolCalls.length === 0) {
          if (activeSignal.aborted) {
            continue;
          }
          if (drainSteered() > 0) {
            this._saveTranscript({ good: true });
            continue;
          }
          // Finish guard: a reply that leaves the request open gets the verdict as a harness note and another step.
          if (this.finishGuard.enabled && !activeSignal.aborted && continuations < this.finishGuard.maxPushes) {
            const todos = await this._guardTodos(activeSignal, toolSchemas);
            // Stopped or steered while the host was looking its todos up.
            if (activeSignal.aborted) continue;
            if (drainSteered() > 0) {
              this._saveTranscript({ good: true });
              continue;
            }
            const reply = textOf(content);
            // The same words again, with no tool run in between: another push would only get them a third time.
            const repeated = reply.trim() === pushedText;
            const verdict = repeated ? { block: false } : finishVerdict({
              todos,
              finalText: reply,
              lastUserText: operatorSaid,
              continuations,
              maxPushes: this.finishGuard.maxPushes,
              message: this.finishGuard.message,
              assistantError: Boolean(response.isError || response.error),
              lastStopReason,
              errorMessage: response.errorMessage || (typeof response.error === "string" ? response.error : ""),
              // Thinking shows that the model ran, so zero usage means "not reported" and a generic banner is its own
              // words; an explicit status-code banner still counts as an error.
              usageTokens: content.some((b) => b && b.type !== "text") ? undefined : usageTokensOf(response.usage),
            });
            // With no step left a reply ends the turn as it would without the guard, unless a push is what used them up.
            if (verdict.block && step >= this.maxTurns && finishGuardPushes > 0) break;
            if (verdict.block && step < this.maxTurns) {
              finishGuardPushes += 1;
              continuations += 1;
              this.finishGuardPushes = finishGuardPushes;
              pushedText = reply.trim();
              guardReply = assistantMsg;
              guardNote = `[harness] ${verdict.reason}`; // marked as the harness's: compaction carries on only what the user said
              this.pendingNotes.push(guardNote);
              this._saveTranscript({ good: true });
              this.onEvent({
                type: "finish_guard",
                pushes: continuations,
                finishGuardPushes,
                reason: verdict.reason,
                maxPushes: this.finishGuard.maxPushes,
              });
              this.onEvent({ type: "notice", text: `finish guard: work is still open, continuing (${continuations}/${this.finishGuard.maxPushes})` });
              continue;
            }
          }
          this.turnState = "final";
          this._saveTranscript({ good: true });
          this.saveMeta();
          return finishedResult(assistantMsg);
        }

        // Spill files outlive clearSession() and the usage counter. All calls in this batch share one sequence number.
        this._spillTurn = Math.max(this._spillTurn + 1, this.usage.turns);

        // Save before executing tools so the model can inspect/edit transcript.json during bash calls
        this._saveTranscript({ good: true });

        // Tell stateful providers (e.g. Claude Code warm pool) they can pre-warm the next worker while tools run
        stepProvider.prewarm?.({ model: stepModel, effort: stepEffort, systemPrompt: stepSystemPrompt, tools: toolSchemas });

        const toolsByName = new Map((stepTools || []).map((t) => [t.name, t]));
        const hasCustomHandlers = Boolean(
          this.executeTool
          || this.beforeToolCall
          || this.afterToolResult
          || (stepTools || []).some((t) => typeof t?.execute === "function"),
        );

        let allResults;
        if (hasCustomHandlers) {
          for (const _tc of toolCalls) this.usage.tools += 1;
          const concurrency = this.serialTools ? 1 : this.maxParallelTools;
          allResults = await runPool(toolCalls, concurrency, (tc, idx) =>
            this._executeCustomTool(tc, toolsByName, activeSignal, idx, stepProvider),
          );
        } else {
          const bashCalls = [];
          const nonBashResults = new Map();
          for (let i = 0; i < toolCalls.length; i++) {
            const tc = toolCalls[i];
            this.usage.tools += 1;
            if (tc.inputError) {
              nonBashResults.set(i, badInput(tc));
            } else if (tc.name === "bash" && toolsByName.has("bash")) {
              // Only a declared `bash` runs: a host that offers no tools must never have one run because a model named it.
              bashCalls.push({ index: i, tc, args: tc.input || {} });
            } else {
              nonBashResults.set(i, {
                output: `Unknown tool "${tc.name}". ${toolsByName.has("bash") ? "Only \`bash\` is" : "No tool is"} available.`,
                isError: true,
                outPath: "",
              });
            }
          }

          const batchResults = await bashTools.runBashBatch(
            bashCalls.map((b) => ({
              args: b.args,
              deadlineAt: typeof stepProvider?.getToolDeadline === "function" ? Number(stepProvider.getToolDeadline(b.tc.id) || 0) : 0,
            })),
            {
              ...this._bashOptions(activeSignal, "", stepProvider),
              maxConcurrency: this.maxParallelTools,
              onStart: (cmd, callIndex) => this.onEvent({ type: "tool_start", name: "bash", command: cmd, id: bashCalls[callIndex]?.tc.id }),
            },
          );

          allResults = new Array(toolCalls.length);
          bashCalls.forEach((b, j) => { allResults[b.index] = batchResults[j]; });
          for (const [idx, res] of nonBashResults.entries()) allResults[idx] = res;
        }

        // Append tool results in exact tool_use order; attach the 1-line compact meter to the last result
        const meterLine = this.meter
          ? formatMeterLine({
              turn: this.usage.turns,
              contextTokens: this.lastContextTokens || estimateTokens(this.transcript.messages, stepSystemPrompt),
              contextWindow: this.contextWindow,
              cachedPct: this.lastCachedPct,
              totalCostUsd: this.usage.costUsd,
              elapsedMs: Date.now() - turnStart,
            })
          : "";

        for (let i = 0; i < toolCalls.length; i++) {
          const tc = toolCalls[i];
          const r = allResults[i];
          // The plan for the finish guard: a todo tool's result details, or the list the call itself carried.
          if (isTodoTool(tc.name) && !r.isError) {
            const plan = todosOfDetails(r.details) ?? normalizeTodos(tc.input?.todos) ?? todosOfPhases(tc.input?.phases);
            if (plan) this._finishTodos = plan;
          }
          const isLast = i === toolCalls.length - 1;
          const stepMaxBytes = Number(stepProvider?.maxToolOutputBytes || 0);
          let contentText = r.output;
          if (isLast && meterLine) {
            const withMeter = `${r.output}\n${meterLine}`;
            contentText = stepMaxBytes > 0 && Buffer.byteLength(withMeter, "utf8") > stepMaxBytes ? r.output : withMeter;
          }
          const outcome = {};
          if (typeof r.exitCode === "number" && Number.isFinite(r.exitCode)) outcome.exitCode = r.exitCode;
          if (typeof r.durationMs === "number" && Number.isFinite(r.durationMs)) outcome.durationMs = r.durationMs;
          if (r.timedOut) outcome.timedOut = true;
          if (typeof r.timeoutS === "number" && Number.isFinite(r.timeoutS) && r.timeoutS > 0) outcome.timeoutS = r.timeoutS;
          if (typeof r.signal === "string" && r.signal) outcome.signal = r.signal;
          if (r.aborted) outcome.aborted = true;
          const toolMsg = {
            role: "tool",
            tool_use_id: tc.id,
            name: tc.name,
            content: contentText,
            is_error: Boolean(r.isError),
            out_path: r.outPath || undefined,
            ...(Object.keys(outcome).length > 0 ? { outcome } : {}),
          };
          if (Array.isArray(r.images) && r.images.length > 0) {
            toolMsg.images = r.images;
          }
          this.transcript.messages.push(toolMsg);
          this.onEvent({
            type: "tool_end",
            id: tc.id,
            name: tc.name,
            exitCode: r.exitCode ?? 0,
            durationMs: r.durationMs ?? 0,
            isError: Boolean(r.isError),
            ...(typeof r.timedOut === "boolean" ? { timedOut: r.timedOut } : {}),
            ...(typeof r.timeoutS === "number" && Number.isFinite(r.timeoutS) && r.timeoutS > 0 ? { timeoutS: r.timeoutS } : {}),
            ...(r.aborted ? { aborted: true } : {}),
            outPath: r.outPath || "",
            output: r.output,
            details: r.details,
          });
        }

        pushedText = null; // tools ran: whatever the model says next, it did something

        // If any user message was steered in while tools were running, append it before the next model call
        drainSteered();

        this._loadTranscriptEdits(); // a tool may have changed the file since the pre-execution save
        this._saveTranscript({ good: !this.transcript.editPending });
        this.saveMeta();
      }

      // Reached maxTurns: settle any stateful provider session (e.g. agy ACP with a parked tool call)
      // so the next user message starts cleanly instead of hanging, and record turnState="max_turns".
      if (lastStepProvider && lastStepProvider !== this.provider && lastStepProvider.stateful && typeof lastStepProvider.close === "function") {
        try { await lastStepProvider.close(); } catch { /* ignore */ }
      }
      if (this.provider?.stateful && typeof this.provider.close === "function") {
        try { await this.provider.close(); } catch { /* ignore */ }
      }
      this.turnState = "max_turns";
      this._saveTranscript({ good: true });
      this.saveMeta();
      const maxTurnsMsg = `Stopped after max turns (${this.maxTurns}). Send a message to continue or raise --max-turns.`;
      this.onEvent({ type: "notice", text: maxTurnsMsg });
      return {
        text: finalText || `[stopped after max turns (${this.maxTurns})]`,
        usage: { ...this.usage },
        turns: this.usage.turns,
        sessionId: this.sessionId,
        messages: this.transcript.messages,
        maxTurnsReached: true,
        aborted: false,
        stopReason: lastStopReason,
        finishGuardPushes,
        model: lastModel,
        provider: lastProvider,
      };
    } catch (err) {
      // Keep transcript clean on mid-turn errors, so the next API request stays valid.
      settleTranscript();
      this.turnState = activeSignal.aborted ? "aborted" : "error";
      this.lastError = activeSignal.aborted
        ? null
        : summarizeLastError(err, { turn: attemptTurn, provider: lastProvider || this.provider?.name || "" });
      try { this._saveTranscript({ good: true }); } catch { /* original error wins */ }
      try { this.saveMeta(); } catch { /* original error wins */ }
      // agent.abort() ends a turn with a result, also when the stop surfaced as an error from a host hook.
      if (activeSignal.aborted && !signal?.aborted) return abortedResult();
      throw err;
    } finally {
      if (signal) signal.removeEventListener("abort", onExternalAbort);
      if (this.activeAbort === controller) this.activeAbort = null;
      // Messages steered into a turn that stopped or failed stay in the conversation, in the order they were sent. Left in
      // the queue they would surface inside some later turn, after that turn's own message.
      if (this._drainSteered() > 0) {
        try { this._saveTranscript({ good: true }); } catch { /* the turn's own outcome wins */ }
      }
    }
  }

  async close() {
    // Background jobs this agent's bash calls left running end with it when the host asks for that
    // (`reapBackgroundJobs: true`); the Gauss CLI ends every one of its own when it exits.
    bashTools.closeHeldStreams?.(this._bashProcessGroups, this._heldOwner);
    if (this.reapBackgroundJobs) await bashTools.reapProcessGroups(this._bashProcessGroups, { env: this.env });
    if (this._tempOut) rmSync(this.outDir, { recursive: true, force: true });
    await this.provider?.close?.();
  }
}

/** The result of a call whose arguments never parsed: running it with none would do something nobody asked for. */
function badInput(tc) {
  return { output: `[not run: ${tc.inputError}]`, isError: true, durationMs: 0, outPath: "" };
}

function extraOutcomeFields(raw) {
  return {
    ...(typeof raw.timedOut === "boolean" ? { timedOut: raw.timedOut } : {}),
    ...(typeof raw.timeoutS === "number" && Number.isFinite(raw.timeoutS) && raw.timeoutS > 0 ? { timeoutS: raw.timeoutS } : {}),
    ...(typeof raw.signal === "string" && raw.signal ? { signal: raw.signal } : {}),
    ...(raw.aborted ? { aborted: true } : {}),
  };
}

function normalizeToolOutcome(raw, durationMs = 0) {
  if (!raw || typeof raw !== "object") {
    return { output: String(raw ?? ""), isError: false, durationMs, outPath: "" };
  }
  const extra = extraOutcomeFields(raw);
  const plain = typeof raw.output === "string" ? raw.output : typeof raw.content === "string" ? raw.content : undefined;
  if (plain !== undefined) {
    return {
      output: plain,
      isError: Boolean(raw.isError),
      durationMs: raw.durationMs ?? durationMs,
      exitCode: raw.exitCode ?? (raw.isError ? 1 : 0),
      outPath: raw.outPath || "",
      images: raw.images,
      details: raw.details,
      ...extra,
    };
  }
  if (Array.isArray(raw.content)) {
    const texts = raw.content.filter((c) => c?.type === "text").map((c) => String(c.text ?? ""));
    const images = raw.content
      .filter((c) => c?.type === "image" && c.data)
      .map((c) => ({ type: "image", mime: c.mime || c.mimeType || "image/png", data: c.data }));
    return {
      output: texts.join("\n"),
      isError: Boolean(raw.isError),
      durationMs: raw.durationMs ?? durationMs,
      exitCode: raw.exitCode ?? (raw.isError ? 1 : 0),
      outPath: raw.outPath || "",
      images: images.length ? images : undefined,
      details: raw.details,
      ...extra,
    };
  }
  return { output: JSON.stringify(raw), isError: Boolean(raw.isError), durationMs, outPath: "", ...extra };
}
