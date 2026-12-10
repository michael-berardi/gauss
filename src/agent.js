import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BASH_TOOL, buildSystemPrompt, buildWorkspaceHeader } from "./prompt.js";
import { runBashBatch } from "./tool-bash.js";
import { TranscriptStore, estimateTokens } from "./transcript.js";
import { compactDeterministic, compactOverflow } from "./compact.js";
import { addTurnUsage, emptyUsage, formatMeterLine } from "./meter.js";
import { sessionsRoot, writeJsonAtomic, readJsonSafe } from "./config.js";

/**
 * Core minimal agent loop.
 * - Single `bash` tool with concurrent parallel execution when multiple calls are emitted.
 * - Model-editable `transcript.json` with atomic reload & `last_good` crash rollback.
 * - Zero-LLM-cost deterministic overflow compaction.
 * - Compact per-turn meter appended on multi-turn work (never bloats turn 1).
 */

export function newSessionId() {
  const ts = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
  return `${ts}-${randomBytes(4).toString("hex")}`;
}

export function resolveSessionDir(sessionId, env = process.env) {
  return join(sessionsRoot(env), sessionId);
}

export function loadImageParts(messages) {
  // Resolve any { type: "image", path: "/abs/file.png" } blocks inserted by the model into transcript.json
  return messages.map((msg) => {
    if (!Array.isArray(msg.content)) return msg;
    let changed = false;
    const content = msg.content.map((part) => {
      if (part?.type === "image" && part.path && !part.data) {
        try {
          const buf = readFileSync(part.path);
          const mime = detectImageMime(buf);
          if (mime) {
            changed = true;
            return { type: "image", mime, data: buf.toString("base64"), path: part.path };
          }
        } catch {
          changed = true;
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

export class GaussAgent {
  constructor({
    provider,
    model,
    effort = "",
    cwd = process.cwd(),
    sessionId = newSessionId(),
    persistSession = true,
    sessionDir,
    systemPrompt,
    appendPrompt,
    extraContext,
    tools = [BASH_TOOL],
    maxTurns = 100,
    maxOutputTokens = 16384,
    contextWindow = 200000,
    explicitContextWindow = false,
    bashTimeoutS = 120,
    maxOutputChars = 12000,
    maxParallelTools = 6,
    autoCompact = false,
    workspaceSnapshot = true,
    meter = true,
    rates = null,
    env = process.env,
    onEvent = () => {},
  }) {
    this.provider = provider;
    this.model = model;
    this.effort = effort;
    this.cwd = cwd;
    this.sessionId = sessionId;
    this.persistSession = persistSession;
    this.sessionDir = sessionDir || resolveSessionDir(sessionId, env);
    this.outDir = join(this.sessionDir, "out");
    this.metaFile = join(this.sessionDir, "meta.json");
    this.systemPrompt = buildSystemPrompt({ customPrompt: systemPrompt, appendPrompt, extraContext });
    this.tools = tools;
    this.maxTurns = maxTurns;
    this.maxOutputTokens = maxOutputTokens;
    this.contextWindow = contextWindow;
    this.explicitContextWindow = explicitContextWindow;
    this.bashTimeoutS = bashTimeoutS;
    this.maxOutputChars = maxOutputChars;
    this.maxParallelTools = maxParallelTools;
    this.autoCompact = autoCompact;
    this.workspaceSnapshot = workspaceSnapshot;
    this.meter = meter;
    this.rates = rates;
    this.env = env;
    this.onEvent = onEvent;

    mkdirSync(this.sessionDir, { recursive: true, mode: 0o700 });
    mkdirSync(this.outDir, { recursive: true, mode: 0o700 });

    this.transcript = new TranscriptStore(this.sessionDir);
    this.usage = emptyUsage();
    this.lastContextTokens = 0;
    this.lastCachedPct = 0;
    this._lastCompactionTokens = 0;
    this._lastCompactionMsgCount = 0;
    this.pendingNotes = [];
    this.startedAt = Date.now();
  }

  _adoptContextWindow(reported) {
    const n = Number(reported || 0);
    if (!Number.isFinite(n) || n <= 0) return;
    if (!this.explicitContextWindow) this.contextWindow = Math.floor(n);
  }

  _compactionCooledDown(localTokens) {
    if (this._lastCompactionMsgCount <= 0) return false;
    const minTokenGrowth = Math.max(4000, Math.floor(this.contextWindow * 0.08));
    const grownTokens = localTokens - this._lastCompactionTokens;
    const grownMsgs = this.transcript.messages.length - this._lastCompactionMsgCount;
    return grownTokens < minTokenGrowth && grownMsgs < 8;
  }

  loadSession() {
    const ok = this.transcript.loadExisting();
    const meta = readJsonSafe(this.metaFile, null);
    if (meta && typeof meta === "object") {
      if (meta.usage) this.usage = { ...emptyUsage(), ...meta.usage };
      if (meta.lastContextTokens) this.lastContextTokens = Number(meta.lastContextTokens);
    }
    if (ok) this.transcript.repairToolPairs();
    return ok;
  }

  saveMeta() {
    if (!this.persistSession) return;
    writeJsonAtomic(this.metaFile, {
      sessionId: this.sessionId,
      cwd: this.cwd,
      provider: this.provider.name,
      model: this.model,
      effort: this.effort,
      updatedAt: new Date().toISOString(),
      usage: this.usage,
      lastContextTokens: this.lastContextTokens,
    });
  }

  compactNow() {
    const res = compactDeterministic(this.transcript.messages);
    if (res.prunedCount > 0) {
      this.transcript.messages = res.messages;
      this.transcript.save({ good: true });
      const afterTokens = estimateTokens(this.transcript.messages, this.systemPrompt);
      if (!this.provider?.stateful) this.lastContextTokens = afterTokens;
      this._lastCompactionTokens = afterTokens;
      this._lastCompactionMsgCount = this.transcript.messages.length;
      this.onEvent({ type: "compaction", stage: 1, prunedCount: res.prunedCount, savedChars: res.savedChars });
    }
    return res;
  }

  async clearSession() {
    this.transcript.messages = [];
    this.transcript.save({ good: true });
    this.lastContextTokens = 0;
    this.lastCachedPct = 0;
    this._lastCompactionTokens = 0;
    this._lastCompactionMsgCount = 0;
    this.pendingNotes = [];
    this.saveMeta();
    if (this.provider?.stateful) {
      await this.provider.close?.();
    }
  }

  async runTurn(userText, { signal, images = [] } = {}) {
    const turnStart = Date.now();
    const turnStartIdx = this.transcript.messages.length;
    const isFirstTurn = turnStartIdx === 0;

    // On turn 1, attach the 1-line workspace metadata header to the user message
    // (never to system prompt, keeping system prompt 100% cache-immutable).
    const parts = [];
    if (isFirstTurn) {
      const header = buildWorkspaceHeader(this.cwd, this.transcript.file, {
        includeSnapshot: this.workspaceSnapshot,
      });
      parts.push({ type: "text", text: `${header}\n\n${userText}` });
    } else {
      parts.push({ type: "text", text: userText });
    }
    for (const img of images) parts.push(img);

    this.transcript.messages.push({ role: "user", content: parts });
    this.transcript.save({ good: true });

    let finalText = "";
    let step = 0;

    try {
    while (step < this.maxTurns) {
      signal?.throwIfAborted();
      step += 1;

      // Adopt any external/model edit to transcript.json
      const editCheck = this.transcript.loadIfEdited();
      if (editCheck.note) {
        this.pendingNotes.push(editCheck.note);
        this.onEvent({ type: "transcript_edited", ...editCheck });
      }

      // Deterministic compaction when autoCompact is on or nearing context window overflow.
      // For stateful providers (server-managed conversation history), check local transcript size
      // so server occupancy never triggers an endless compaction loop on every step.
      const localTokens = estimateTokens(this.transcript.messages, this.systemPrompt);
      const estTokens = this.provider?.stateful
        ? localTokens
        : Math.max(this.lastContextTokens, localTokens);
      const overflowLimit = Math.floor(this.contextWindow * 0.90);
      const autoLimit = Math.floor(this.contextWindow * 0.72);
      const hardCeiling = Math.floor(this.contextWindow * 0.98);
      const shouldCompact = estTokens > overflowLimit || (this.autoCompact && estTokens > autoLimit);
      if (shouldCompact && (estTokens > hardCeiling || !this._compactionCooledDown(localTokens))) {
        const compacted = compactOverflow(this.transcript.messages, {
          targetTokens: Math.floor(this.contextWindow * 0.65),
          systemPrompt: this.systemPrompt,
        });
        if (compacted.prunedCount > 0 && (compacted.stage > 1 || compacted.savedChars >= 2000)) {
          this.transcript.messages = compacted.messages;
          this.transcript.save({ good: true });
          const afterTokens = estimateTokens(this.transcript.messages, this.systemPrompt);
          if (!this.provider?.stateful) this.lastContextTokens = afterTokens;
          this._lastCompactionTokens = afterTokens;
          this._lastCompactionMsgCount = this.transcript.messages.length;
          this.onEvent({ type: "compaction", ...compacted });
        } else {
          this._lastCompactionTokens = localTokens;
          this._lastCompactionMsgCount = this.transcript.messages.length;
        }
      }

      // Attach any pending harness notes to the latest tool result or user message (never creating dangling roles)
      if (this.pendingNotes.length > 0) {
        const noteBlock = this.pendingNotes.splice(0).join("\n");
        const last = this.transcript.messages.at(-1);
        if (last?.role === "tool") {
          last.content = `${last.content}\n${noteBlock}`;
        } else if (last?.role === "user" && Array.isArray(last.content)) {
          last.content.push({ type: "text", text: noteBlock });
        } else {
          this.transcript.messages.push({ role: "user", content: [{ type: "text", text: noteBlock }] });
        }
      }

      const messagesForModel = loadImageParts(this.transcript.messages);
      this.onEvent({ type: "turn_start", turn: this.usage.turns + 1, step });

      let response;
      try {
        response = await this.provider.complete({
          systemPrompt: this.systemPrompt,
          messages: messagesForModel,
          tools: this.tools,
          model: this.model,
          effort: this.effort,
          maxOutputTokens: this.maxOutputTokens,
          cwd: this.cwd,
          signal,
          onDelta: (delta) => this.onEvent({ type: "delta", ...delta }),
          onNotice: (text) => this.onEvent({ type: "notice", text }),
        });
      } catch (err) {
        // If the model corrupted transcript.json and the API rejected it, roll back cleanly once
        if (this.transcript.editPending && this.transcript.rollbackToLastGood()) {
          this.pendingNotes.push(`[harness] API rejected your edited transcript.json (${err.message}); rolled back to last good state.`);
          this.onEvent({ type: "transcript_rollback", error: err.message });
          continue;
        }
        throw err;
      }

      this.transcript.markAccepted();
      this._adoptContextWindow(response.usage?.contextWindow || this.provider?.contextWindow);
      const accounted = addTurnUsage(this.usage, response.usage || {}, this.rates);
      if (accounted.contextTokens > 0) {
        this.lastContextTokens = accounted.contextTokens;
        this.lastCachedPct = accounted.cachedPct;
      }

      const content = Array.isArray(response.content) ? response.content : [];
      const assistantMsg = { role: "assistant", content };
      this.transcript.messages.push(assistantMsg);

      const text = extractAssistantText(content);
      if (text) finalText = text;

      const toolCalls = content.filter((b) => b && b.type === "tool_use");
      this.onEvent({
        type: "turn_end",
        turn: this.usage.turns,
        stopReason: response.stopReason,
        usage: response.usage,
        totalUsage: { ...this.usage },
        toolCount: toolCalls.length,
        text,
        content,
      });

      if (toolCalls.length === 0) {
        this.transcript.save({ good: true });
        this.saveMeta();
        return {
          text: finalText,
          usage: { ...this.usage },
          turns: this.usage.turns,
          sessionId: this.sessionId,
          messages: this.transcript.messages,
        };
      }

      // Save before executing tools so the model can inspect/edit transcript.json during bash calls
      this.transcript.save({ good: true });

      // Tell stateful providers (e.g. Claude Code warm pool) they can pre-warm the next worker while bash runs
      this.provider.prewarm?.({ model: this.model, effort: this.effort, systemPrompt: this.systemPrompt, tools: this.tools });

      const bashCalls = [];
      const nonBashResults = new Map();

      for (let i = 0; i < toolCalls.length; i++) {
        const tc = toolCalls[i];
        this.usage.tools += 1;
        if (tc.name === "bash") {
          bashCalls.push({ index: i, tc, args: tc.input || {} });
        } else {
          nonBashResults.set(i, {
            output: `Unknown tool "${tc.name}". Only \`bash\` is available.`,
            isError: true,
            outPath: "",
          });
        }
      }

      const batchResults = await runBashBatch(
        bashCalls.map((b) => ({ args: b.args })),
        {
          cwd: this.cwd,
          outDir: this.outDir,
          turn: this.usage.turns,
          defaultTimeoutS: this.bashTimeoutS,
          maxOutputChars: this.maxOutputChars,
          maxConcurrency: this.maxParallelTools,
          sessionDir: this.sessionDir,
          transcriptPath: this.transcript.file,
          env: this.env,
          signal,
          onStart: (cmd, callIndex) => this.onEvent({ type: "tool_start", name: "bash", command: cmd, id: bashCalls[callIndex]?.tc.id }),
        },
      );

      const allResults = new Array(toolCalls.length);
      bashCalls.forEach((b, j) => { allResults[b.index] = batchResults[j]; });
      for (const [idx, res] of nonBashResults.entries()) allResults[idx] = res;

      // Append tool results in exact tool_use order; attach the 1-line compact meter to the last result
      const meterLine = this.meter
        ? formatMeterLine({
            turn: this.usage.turns,
            contextTokens: this.lastContextTokens || estimateTokens(this.transcript.messages, this.systemPrompt),
            contextWindow: this.contextWindow,
            cachedPct: this.lastCachedPct,
            totalCostUsd: this.usage.costUsd,
            elapsedMs: Date.now() - turnStart,
          })
        : "";

      for (let i = 0; i < toolCalls.length; i++) {
        const tc = toolCalls[i];
        const r = allResults[i];
        const isLast = i === toolCalls.length - 1;
        const contentText = isLast && meterLine ? `${r.output}\n${meterLine}` : r.output;
        this.transcript.messages.push({
          role: "tool",
          tool_use_id: tc.id,
          name: tc.name,
          content: contentText,
          is_error: Boolean(r.isError),
          out_path: r.outPath || undefined,
        });
        this.onEvent({
          type: "tool_end",
          id: tc.id,
          name: tc.name,
          exitCode: r.exitCode ?? 0,
          durationMs: r.durationMs ?? 0,
          isError: Boolean(r.isError),
          outPath: r.outPath || "",
          output: r.output,
        });
      }

      // Check if any bash call edited transcript.json mid-turn; if not, persist the new tool results
      const midEdit = this.transcript.loadIfEdited();
      if (midEdit.note) {
        this.pendingNotes.push(midEdit.note);
        this.onEvent({ type: "transcript_edited", ...midEdit });
      }
      this.transcript.save({ good: !this.transcript.editPending });
      this.saveMeta();
    }

    // Reached maxTurns
    this.transcript.save({ good: true });
    this.saveMeta();
    return {
      text: finalText || `[stopped after max turns (${this.maxTurns})]`,
      usage: { ...this.usage },
      turns: this.usage.turns,
      sessionId: this.sessionId,
      messages: this.transcript.messages,
      maxTurnsReached: true,
    };
    } catch (err) {
      // Keep transcript clean on Esc/abort or mid-turn error:
      // - If aborted before any assistant reply was recorded, drop the unanswered user turn
      //   so a follow-up prompt never merges and executes the cancelled request.
      // - Otherwise repair any dangling tool_use blocks so the next API request stays valid.
      if (signal?.aborted && this.transcript.messages.length === turnStartIdx + 1) {
        this.transcript.messages.length = turnStartIdx;
      } else {
        this.transcript.repairToolPairs();
      }
      this.transcript.save({ good: true });
      this.saveMeta();
      throw err;
    }
  }

  async close() {
    await this.provider?.close?.();
  }
}
