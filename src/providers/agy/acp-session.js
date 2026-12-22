import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, fstatSync, mkdirSync, mkdtempSync, openSync, readSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { createMcpBridge, MCP_SERVER_NAME } from "./mcp-bridge.js";
import { messageText } from "./text.js";
import { headUtf8Bytes, tailUtf8Bytes } from "../../text.js";
import { AGY_EFFORT_LEVELS } from "./models.js";

export { messageText };

/**
 * Antigravity CLI ACP session (`agy acp`).
 *
 * - Runs a minimal ephemeral bridge agent (`tools: []`, `excludeDefaultComponents: true`,
 *   `commandExecutionPolicy: off`) so `agy` has zero native file/shell tools and routes
 *   all tool calls through Gauss's loopback HTTP MCP bridge.
 * - Uses `agy`'s own cached sign-in; never reads or copies credentials.
 */

const AGENT_NAME = "gauss-bridge";
/** Default single-call bash timeout ceiling on ACP, safely below agy HTTP MCP client deadlines (~180s). */
export const DEFAULT_MCP_TOOL_TIMEOUT_S = 170;
/** Default max UTF-8 bytes per non-error MCP tool result, safely below agy's 10 KiB (10,240B) spill-to-disk threshold. */
export const DEFAULT_MCP_MAX_OUTPUT_BYTES = 9_800;

const IMAGE_NOTICE_RE = /^\[(?:image load failed:|image not loaded,)/;

function imageKey(img) {
  const mime = img.mimeType || img.mime || "image/png";
  const digest = createHash("sha256").update(String(img.data || "")).digest("hex").slice(0, 16);
  return `${img.path || ""}:${mime}:${digest}`;
}

function normalizeImages(images) {
  if (!Array.isArray(images)) return [];
  const out = [];
  for (const img of images) {
    if (img && typeof img.data === "string" && img.data) {
      out.push({
        data: img.data,
        mimeType: img.mimeType || img.mime || "image/png",
        ...(img.path ? { path: img.path } : {}),
      });
    }
  }
  return out;
}

/** Clamp a non-error MCP text payload to `maxBytes` UTF-8 bytes while preserving any trailing note verbatim. */
function clampMcpOutputBytes(body, suffix, maxBytes, outPath = "") {
  const combined = suffix ? `${body}${suffix}` : body;
  if (!maxBytes || maxBytes <= 0 || Buffer.byteLength(combined, "utf8") <= maxBytes) return combined;
  const suffixBytes = suffix ? Buffer.byteLength(suffix, "utf8") : 0;
  if (suffix && suffixBytes >= maxBytes) {
    return tailUtf8Bytes(suffix, maxBytes);
  }
  const bodyBudget = Math.max(0, maxBytes - suffixBytes);
  if (bodyBudget < 128) {
    if (!suffix) return headUtf8Bytes(body, maxBytes);
    const totalBytes = Buffer.byteLength(body, "utf8");
    const saved = outPath ? ` · full: ${outPath}` : ` (${totalBytes}B)`;
    const notice = headUtf8Bytes(`[output omitted${saved}]`, bodyBudget);
    return `${notice}${suffix}`;
  }
  const totalBytes = Buffer.byteLength(body, "utf8");
  const saved = outPath ? ` · full output (${totalBytes}B): ${outPath}` : ` (${totalBytes}B total)`;
  const markerMaxBytes = Buffer.byteLength(`\n... [${body.length} chars omitted${saved}] ...\n`, "utf8");
  const avail = Math.max(0, bodyBudget - markerMaxBytes);
  if (avail <= 0) {
    return `${headUtf8Bytes(`... [${body.length} chars omitted${saved}] ...`, bodyBudget)}${suffix}`;
  }
  const headBudget = Math.floor(avail * 0.6);
  const tailBudget = Math.max(0, avail - headBudget);
  const head = headUtf8Bytes(body, headBudget);
  let tail = tailUtf8Bytes(body, tailBudget);
  if (head.length + tail.length >= body.length) {
    tail = tailUtf8Bytes(tail, Math.max(0, tailBudget - 16));
  }
  const omitted = Math.max(0, body.length - head.length - tail.length);
  return `${head}\n... [${omitted} chars omitted${saved}] ...\n${tail}${suffix}`;
}

const MCP_FAILURE_RE = new RegExp(
  `server name\\s+${MCP_SERVER_NAME}\\s+failed to load`
  + `|failed to read body:\\s*context deadline exceeded`
  + `|mcp\\b[^\\n]*(?:context deadline exceeded|failed to load|connection refused|broken pipe|unexpected eof|transport closed)`,
  "i",
);

export function isMcpTransportErrorText(text) {
  return typeof text === "string" && MCP_FAILURE_RE.test(text);
}

// The model's whole answer is that the bridge is down. The bridge may never have seen the request that failed (the client
// gave up while connecting), so this sentence can be the only sign of it.
const MCP_DOWN_ANSWER_RE = new RegExp(`^\\W*(?:error:?\\s*)?server name\\s+${MCP_SERVER_NAME}\\s+failed to load\\W*$`, "i");

const STALE_SESSION_RE = /requested entity was not found|\bNOT_FOUND\b[^.\n]*(?:404|entity)|can't add this prompt/i;

export function isStaleSessionErrorText(text) {
  return typeof text === "string" && STALE_SESSION_RE.test(text);
}

function extractFailureText(value, depth = 0) {
  if (!value || depth > 4) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.map((v) => extractFailureText(v, depth + 1)).filter(Boolean).join("\n");
  }
  if (typeof value === "object") {
    const parts = [];
    for (const key of ["error", "message", "text", "rawOutput", "content"]) {
      if (value[key] !== undefined && value[key] !== null) {
        const s = extractFailureText(value[key], depth + 1);
        if (s) parts.push(s);
      }
    }
    return parts.join("\n");
  }
  return "";
}

function createBridgeAgentDir(toolNames, { maxToolTimeoutS = 0 } = {}) {
  const usapRule = toolNames.includes("usap_subagents")
    ? " For parallel or delegated subtasks, always prefer `usap_subagents` (and `usap_hub`) over spawning raw CLI subagents via `bash`."
    : toolNames.includes("load_tools")
      ? " For multi-step plans or parallel subagents, call `load_tools` to activate `todo` and `usap_subagents` instead of spawning raw CLI subagents via `bash`."
      : "";
  const deadlineRule = maxToolTimeoutS > 0
    ? ` Single-call bash ceiling is ${maxToolTimeoutS}s; launch longer commands detached in a fast call (\`nohup CMD </dev/null > LOG 2>&1 & echo $!\`) and poll LOG/PID in short calls.`
    : "";
  const agentMd = `---
name: ${AGENT_NAME}
description: "Gauss ACP bridge: zero native tools; use only Gauss MCP tools"
tools: []
excludeDefaultComponents: true
mainAgent: true
subagent: false
commandExecutionPolicy: off
---
You are operating inside the Gauss minimal agent harness. Use only \`call_mcp_tool\` for tools exposed by the ${MCP_SERVER_NAME} MCP server${toolNames.length ? ` (${toolNames.join(", ")}${toolNames.includes("load_tools") ? ", plus any tools loaded via load_tools" : ""})` : ""}. Do not call \`list_resources\`, \`read_resource\`, \`manage_task\`, or any native file, shell, browser, or subagent tool.${usapRule}${deadlineRule}
`;
  const dir = mkdtempSync(join(tmpdir(), "gauss-agy-"));
  try {
    const agentsDir = join(dir, ".agents", "agents", AGENT_NAME);
    mkdirSync(agentsDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(agentsDir, "agent.md"), agentMd, { mode: 0o600 });
    writeFileSync(join(dir, ".gauss-owner.json"), JSON.stringify({ pid: process.pid, createdAt: Date.now() }), { mode: 0o600, flag: "wx" });
    try { chmodSync(dir, 0o700); } catch { /* ignore */ }
    return { dir, agentName: AGENT_NAME, logFile: join(dir, "acp.log") };
  } catch (err) {
    // Not yet assigned to the session: close() cannot remove it.
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* original error wins */ }
    throw err;
  }
}

function killGroup(child) {
  if (!child?.pid) return;
  try {
    if (process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
    else child.kill("SIGKILL");
  } catch {
    try { child.kill("SIGKILL"); } catch { /* ignore */ }
  }
}

/**
 * True only when an ACP permission request is for one of the tools Gauss itself serves over its loopback MCP bridge.
 *
 * A tool name alone proves nothing: agy's native tools may share one ("bash", "edit"), and titles and arguments carry text
 * the model wrote ("run: echo gauss-tools"). Accepted are the bridge's full wire name, an MCP call naming this server, or
 * agy's own whole "MCP Tool <name>" title with a declared tool. With the server named, any tool name passes: the bridge runs
 * only declared tools and answers other names with the list, while a refusal makes agy end the whole turn.
 */
export function isDeclaredBridgeCall(toolCall, declaredTools) {
  if (!toolCall || !declaredTools?.size) return false;
  const wire = new RegExp(`^mcp_{1,2}${MCP_SERVER_NAME}_{1,2}(.+)$`);
  const name = typeof toolCall.name === "string" ? toolCall.name.trim() : "";
  const title = typeof toolCall.title === "string" ? toolCall.title.trim() : "";
  const args = toolCall.args ?? toolCall.rawInput ?? {};
  const server = typeof args?.ServerName === "string" ? args.ServerName : "";

  const byName = wire.exec(name);
  // agy ends the whole turn when a call is refused; the bridge answers unknown names itself. With single underscores the
  // server could be another one whose name only starts like ours, so there the tool has to be a declared one.
  if (byName) return name.startsWith(`mcp__${MCP_SERVER_NAME}__`) || declaredTools.has(byName[1]);
  if (/^mcp_/i.test(name)) return false; // another MCP server's tool
  if (server && server !== MCP_SERVER_NAME) return false;
  const isMcpCall = name ? /^(?:call_mcp_tool|mcp_tool|mcp)$/i.test(name) : /^MCP Tool\b/.test(title);
  if (server && isMcpCall && typeof args.ToolName === "string") return true; // our server: same reason
  // agy titles an MCP call "MCP Tool <name>"; only the whole title counts, and never for a differently named tool.
  if (name && !isMcpCall && !declaredTools.has(name)) return false;
  const byTitle = /^MCP Tool\s+([A-Za-z0-9_.-]+)$/.exec(title);
  if (!byTitle) return false;
  const inner = wire.exec(byTitle[1]);
  return declaredTools.has(inner ? inner[1] : byTitle[1]);
}

function extractText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content?.text || "";
  return content.map((b) => (b?.type === "text" && typeof b.text === "string" ? b.text : "")).join("");
}

function parseContextWindow(options) {
  for (const opt of Array.isArray(options) ? options : []) {
    const id = String(opt?.id || "");
    const cat = String(opt?.category || "").toLowerCase();
    if (!/context|window/i.test(id) && cat !== "model_config") continue;
    const raw = String(opt?.currentValue ?? "").trim().toLowerCase();
    const m = /^(\d+(?:\.\d+)?)\s*([km])?$/.exec(raw);
    if (!m) continue;
    const tokens = Number(m[1]) * (m[2] === "k" ? 1_000 : m[2] === "m" ? 1_000_000 : 1);
    if (Number.isFinite(tokens) && tokens > 0) return Math.floor(tokens);
  }
  return 0;
}

function parseConfigOptions(options) {
  const out = {
    modelOptionId: null, effortOptionId: null, models: [], efforts: [],
    modelCurrent: "", effortCurrent: "", contextWindow: parseContextWindow(options),
  };
  for (const opt of Array.isArray(options) ? options : []) {
    const id = String(opt?.id || "");
    const cat = String(opt?.category || "").toLowerCase();
    const vals = [];
    for (const entry of opt?.options || []) {
      if (entry?.options) {
        for (const sub of entry.options) vals.push({ id: String(sub.value ?? sub.id ?? ""), value: sub.value ?? sub.id });
      } else {
        vals.push({ id: String(entry.value ?? entry.id ?? ""), value: entry.value ?? entry.id });
      }
    }
    if (cat === "model" || id.toLowerCase().includes("model")) {
      out.modelOptionId = id;
      out.models = vals;
      out.modelCurrent = String(opt?.currentValue ?? "");
    } else if (cat === "thought_level" || cat === "effort" || /effort|reason|think/i.test(id)) {
      out.effortOptionId = id;
      out.efforts = vals;
      out.effortCurrent = String(opt?.currentValue ?? "");
    }
  }
  return out;
}

/** A model or effort the ACP session will not run; named so a caller can tell it from a transport failure. */
export class AgySelectionError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "AgySelectionError";
    this.code = code;
  }
}

function optionValue(entry) {
  return String(entry?.value ?? entry?.id ?? "");
}

function matchOption(list, wanted) {
  const lower = String(wanted).toLowerCase();
  return list.find((o) => optionValue(o).toLowerCase() === lower);
}

/**
 * Resolve a requested model against the ACP session's offered model option values.
 *
 * ACP offers BASE model ids and a separate `thought_level` option, so `<base>-<effort>` maps to base + effort.
 * A model the session does not offer is a named error:
 * sending it anyway would let agy silently keep its default model.
 */
export function acpModelSelection(options, model) {
  const wanted = String(model || "").trim();
  if (!wanted) return null;
  const models = options?.models || [];
  if (!options?.modelOptionId || models.length === 0) {
    throw new AgySelectionError("AGY_MODEL_NOT_OFFERED", `agy ACP session offers no model option, so it cannot run model "${wanted}"`);
  }
  const exact = matchOption(models, wanted);
  if (exact) return { value: optionValue(exact), baseId: optionValue(exact), effort: "" };
  const offeredEfforts = (options.efforts || []).map((e) => optionValue(e).toLowerCase());
  const levels = [...new Set([...AGY_EFFORT_LEVELS, ...offeredEfforts])].sort((a, b) => b.length - a.length);
  const lower = wanted.toLowerCase();
  for (const level of levels) {
    const suffix = `-${level}`;
    if (!level || !lower.endsWith(suffix) || wanted.length <= suffix.length) continue;
    const match = matchOption(models, wanted.slice(0, -suffix.length));
    if (match) return { value: optionValue(match), baseId: optionValue(match), effort: level };
  }
  throw new AgySelectionError(
    "AGY_MODEL_NOT_OFFERED",
    `agy does not offer model "${wanted}" in this session (offered: ${models.map(optionValue).join(", ")})`,
  );
}

/** Resolve a requested thinking level against the session's `thought_level` option; `off` means the lowest level. */
export function acpEffortSelection(options, effort) {
  const wanted = String(effort ?? "").trim().toLowerCase();
  if (!wanted) return null;
  const normalized = wanted === "off" || wanted === "none" ? "low" : wanted;
  const efforts = options?.efforts || [];
  if (!options?.effortOptionId || efforts.length === 0) {
    throw new AgySelectionError("AGY_EFFORT_NOT_OFFERED", `agy ACP session offers no thinking level, so it cannot run effort "${effort}"`);
  }
  const match = matchOption(efforts, normalized);
  if (!match) {
    throw new AgySelectionError(
      "AGY_EFFORT_NOT_OFFERED",
      `agy does not offer effort "${effort}" for this model (offered: ${efforts.map(optionValue).join(", ")})`,
    );
  }
  return { value: optionValue(match) };
}

class AsyncQueue {
  constructor() {
    this.items = [];
    this.waiter = null;
    this.ended = false;
  }
  push(item) {
    this.items.push(item);
    const w = this.waiter;
    this.waiter = null;
    w?.();
  }
  end() {
    this.ended = true;
    const w = this.waiter;
    this.waiter = null;
    w?.();
  }
  next(signal) {
    if (this.items.length) return Promise.resolve(this.items.shift());
    if (this.ended) return Promise.resolve({ kind: "end" });
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        this.waiter = null;
        reject(new Error("Antigravity ACP turn cancelled"));
      };
      if (signal?.aborted) { onAbort(); return; }
      this.waiter = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve(this.items.length ? this.items.shift() : { kind: "end" });
      };
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}


const AGY_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TRANSCRIPT_CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_TRANSCRIPT_SCAN_BYTES = 64 * 1024 * 1024;

function posNum(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Incrementally read exact per-step granular usage (`input`, `cacheRead`, `output`)
 * from agy's local session transcript (`PLANNER_RESPONSE` lines), deduplicated by
 * `step_index`. Returns null when unavailable so callers fall back to ACP `usage_update`.
 */
export function readAgyTranscriptUsageDelta(sessionId, cursor, env = process.env) {
  if (!AGY_UUID_RE.test(String(sessionId || ""))) return null;
  const home = String(env?.HOME || "").trim() || homedir();
  if (!home) return null;
  const transcriptPath = join(home, ".gemini", "antigravity-cli", "brain", sessionId, ".system_generated", "logs", "transcript.jsonl");
  let fd;
  try {
    fd = openSync(transcriptPath, "r");
    const size = fstatSync(fd).size;
    if (size < cursor.offset) {
      cursor.offset = 0;
      cursor.seenSteps.clear();
    }
    if (size - cursor.offset <= 0) return null;
    let input = 0;
    let cacheRead = 0;
    let output = 0;
    let lastOccupancy = 0;
    let matched = 0;
    let scanned = 0;
    while (cursor.offset < size && scanned < MAX_TRANSCRIPT_SCAN_BYTES) {
      const remaining = size - cursor.offset;
      const toRead = Math.min(remaining, TRANSCRIPT_CHUNK_BYTES, MAX_TRANSCRIPT_SCAN_BYTES - scanned);
      if (toRead <= 0) break;
      const buf = Buffer.allocUnsafe(toRead);
      const bytesRead = readSync(fd, buf, 0, toRead, cursor.offset);
      if (bytesRead <= 0) break;
      const slice = buf.subarray(0, bytesRead);
      const lastNewline = slice.lastIndexOf(0x0a);
      if (lastNewline < 0) {
        if (bytesRead < TRANSCRIPT_CHUNK_BYTES) break;
        cursor.offset += bytesRead;
        scanned += bytesRead;
        continue;
      }
      const advance = lastNewline + 1;
      const chunk = slice.subarray(0, advance).toString("utf8");
      cursor.offset += advance;
      scanned += advance;
      for (const line of chunk.split("\n")) {
        if (!line || !line.includes("PLANNER_RESPONSE")) continue;
        let parsed;
        try { parsed = JSON.parse(line); } catch { continue; }
        if (parsed?.type !== "PLANNER_RESPONSE") continue;
        if (typeof parsed.step_index === "number" && Number.isFinite(parsed.step_index)) {
          if (cursor.seenSteps.has(parsed.step_index)) continue;
          cursor.seenSteps.add(parsed.step_index);
        }
        const stepIn = posNum(parsed.input_tokens);
        const stepCacheRead = posNum(parsed.cache_read_tokens);
        const stepOut = posNum(parsed.output_tokens);
        if (stepIn === 0 && stepCacheRead === 0 && stepOut === 0) continue;
        input += stepIn;
        cacheRead += stepCacheRead;
        output += stepOut;
        lastOccupancy = stepIn + stepCacheRead + stepOut;
        matched += 1;
      }
    }
    if (matched === 0) return null;
    return {
      input,
      cacheRead,
      cacheWrite: 0,
      output,
      reasoning: 0,
      contextTokens: lastOccupancy,
    };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

export class AgyAcpSession {
  constructor({
    command = "agy",
    env = process.env,
    maxToolTimeoutS = DEFAULT_MCP_TOOL_TIMEOUT_S,
    maxToolOutputBytes = DEFAULT_MCP_MAX_OUTPUT_BYTES,
  } = {}) {
    this.command = command;
    this.env = env;
    const cap = Number(maxToolTimeoutS);
    this.maxToolTimeoutS = Number.isFinite(cap) && cap > 0 ? cap : 0;
    const outCap = Number(maxToolOutputBytes);
    this.maxToolOutputBytes = Number.isFinite(outCap) && outCap > 0 ? Math.floor(outCap) : 0;
    this._sentImageKeys = new Set();
    this._sentImageNoticeKeys = new Set();
    this.child = null;
    this.bridge = null;
    this.agentDir = null;
    this.sessionId = null;
    this.rpcSeq = 0;
    this.pendingRpc = new Map();
    this.events = new AsyncQueue();
    this.parked = new Map();
    this.toolPrefix = randomBytes(4).toString("hex");
    this.toolSeq = 0;
    this.promptInFlight = false;
    this.promptDonePromise = null;
    this.poisoned = false;
    this.mcpFailed = false;
    this.mcpFailureReason = "";
    this._lastDeliveredTexts = [];
    this._turnTexts = [];
    this.contextWindow = 0;
    this.lastOccupancy = 0;
    this._transcriptCursor = { offset: 0, seenSteps: new Set() };
    this._sawTranscriptUsage = false;
    this.closed = false;
    this.failed = false;
    this.stderr = "";
    this.declaredTools = new Set();
    this._retiredLoader = false;
    this.options = { modelOptionId: null, effortOptionId: null, models: [], efforts: [], modelCurrent: "", effortCurrent: "", contextWindow: 0 };
    this._configInitialized = false;
    this._lastRequestedEffort = "";
  }

  _send(obj) {
    if (!this.child?.stdin?.writable) throw new Error("agy ACP stdin is closed");
    this.child.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  _touchRequests() {
    for (const w of this.pendingRpc.values()) w.touch?.();
  }

  _request(method, params, { timeoutMs = 45_000, idle = false, isIdlePaused = null, signal } = {}) {
    if (signal?.aborted) return Promise.reject(new Error(`agy ACP request "${method}" cancelled`)); // its abort event has passed
    const id = ++this.rpcSeq;
    return new Promise((resolve, reject) => {
      let timer = null;
      let settled = false;
      const cleanup = () => {
        if (timer) { clearTimeout(timer); timer = null; }
        signal?.removeEventListener("abort", onAbort);
      };
      const arm = () => {
        if (settled) return;
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          if (settled) return;
          if (idle && isIdlePaused?.()) {
            arm();
            return;
          }
          settled = true;
          cleanup();
          this.pendingRpc.delete(id);
          reject(new Error(`agy ACP request "${method}" timed out after ${timeoutMs}ms${idle ? " of inactivity" : ""}`));
        }, timeoutMs);
        timer.unref?.();
      };

      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        this.pendingRpc.delete(id);
        reject(new Error(`agy ACP request "${method}" cancelled`));
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      this.pendingRpc.set(id, {
        resolve: (v) => { if (settled) return; settled = true; cleanup(); resolve(v); },
        reject: (e) => { if (settled) return; settled = true; cleanup(); reject(e); },
        touch: idle ? () => arm() : null,
      });
      arm();
      try {
        this._send({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        if (!settled) {
          settled = true;
          cleanup();
          this.pendingRpc.delete(id);
          reject(err);
        }
      }
    });
  }

  _notify(method, params) {
    try { this._send({ jsonrpc: "2.0", method, params }); } catch { /* ignore */ }
  }

  async start({ model, effort, cwd, tools, systemPrompt, signal }) {
    this.declaredTools = new Set((tools || []).map((t) => t?.name).filter((n) => typeof n === "string" && n));
    this.bridge = createMcpBridge({
      tools,
      onCall: (call) => this._parkTool(call),
      onTransportFailure: ({ reason }) => this._onMcpTransportFailure(reason),
    });
    const mcpServer = await this.bridge.start();
    this.agentDir = createBridgeAgentDir([...this.declaredTools], { maxToolTimeoutS: this.maxToolTimeoutS });

    const args = [
      "acp",
      "--agent", this.agentDir.agentName,
      "--process-per-session",
      "--disable-telemetry",
      "--log-file", this.agentDir.logFile,
      "--add-dir", cwd,
    ];

    this.child = spawn(this.command, args, {
      cwd: this.agentDir.dir,
      env: { ...this.env, STEAK_PI_ACP_HOST: "1", DO_NOT_TRACK: "1" },
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });

    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (d) => { this.stderr = (this.stderr + d).slice(-8192); });

    this.child.stdin.on("error", () => {}); // EPIPE from a process that has gone; its exit fails the turn

    const rl = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      this._onRpcMessage(msg);
    });

    this.child.once("error", (err) => {
      this._failAll(new Error(`Failed to start ${this.command} acp: ${err.message}`));
    });
    this.child.once("exit", (code, sig) => {
      if (!this.closed) {
        this._failAll(new Error(`agy acp exited (${sig || code})${this.stderr.trim() ? `: ${this.stderr.trim().slice(-300)}` : ""}`));
      }
    });

    const init = await this._request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "gauss", title: "Gauss Harness", version: "0.1.0" },
    }, { signal });

    if (!init || Number(init.protocolVersion) !== 1) {
      throw new Error(`agy ACP protocol mismatch: got ${init?.protocolVersion ?? "none"}`);
    }
    if (!init.agentCapabilities?.mcpCapabilities?.http) {
      throw new Error("agy ACP did not advertise HTTP MCP support");
    }

    const created = await this._request("session/new", {
      cwd,
      mcpServers: [mcpServer],
      _meta: {
        antigravity: {
          systemPrompt: {
            append: systemPrompt || `Use only the ${MCP_SERVER_NAME} MCP tools.`,
          },
        },
      },
    }, { signal });

    if (!created?.sessionId) throw new Error("agy ACP session/new returned no sessionId");
    this.sessionId = created.sessionId;
    this.options = parseConfigOptions(created.configOptions);
    if (this.options.contextWindow > 0) this.contextWindow = this.options.contextWindow;

    await this.applyConfig({ model, effort, signal });
  }

  /**
   * Apply model and/or thinking-effort selection to the live ACP session.
   * Safe to call both on session startup and before subsequent prompts when `/thinking`
   * or a host router changes the active effort or model mid-session.
   */
  async applyConfig({ model, effort, signal } = {}) {
    if (!this.sessionId) return;
    // Resolve before switching anything: an unsupported model or effort must refuse, never leave agy on its default.
    const modelSelection = acpModelSelection(this.options, model);
    const effortBeforeSwitch = this.options.effortCurrent;
    const isInitial = !this._configInitialized;
    const needModelSwitch = Boolean(
      modelSelection && (isInitial || modelSelection.value !== this.options.modelCurrent),
    );

    if (needModelSwitch) {
      const resp = await this._request("session/set_config_option", {
        sessionId: this.sessionId,
        configId: this.options.modelOptionId,
        value: modelSelection.value,
      }, { signal });
      if (Array.isArray(resp?.configOptions)) {
        this.options = parseConfigOptions(resp.configOptions);
        if (this.options.contextWindow > 0) this.contextWindow = this.options.contextWindow;
      } else {
        this.options.modelCurrent = modelSelection.value;
      }
    }

    // Re-pick effort after a model switch (a new model may reset thought_level), honor an effort suffix,
    // and propagate `/thinking off` (non-empty -> empty transition) to the lowest offered level.
    const requestedEffort = String(effort ?? "").trim();
    const clearedEffort = !isInitial && Boolean(this._lastRequestedEffort) && !requestedEffort && !modelSelection?.effort;
    const desiredEffort = requestedEffort
      || modelSelection?.effort
      || (clearedEffort ? "off" : "")
      || (needModelSwitch ? effortBeforeSwitch : "");
    const effortSelection = acpEffortSelection(this.options, desiredEffort);
    const needEffortSwitch = Boolean(
      effortSelection && (isInitial || needModelSwitch || effortSelection.value !== this.options.effortCurrent),
    );
    if (needEffortSwitch) {
      const resp = await this._request("session/set_config_option", {
        sessionId: this.sessionId,
        configId: this.options.effortOptionId,
        value: effortSelection.value,
      }, { signal });
      if (Array.isArray(resp?.configOptions)) {
        this.options = parseConfigOptions(resp.configOptions);
        if (this.options.contextWindow > 0) this.contextWindow = this.options.contextWindow;
      } else {
        this.options.effortCurrent = effortSelection.value;
      }
    }

    this._lastRequestedEffort = requestedEffort;
    this._configInitialized = true;
  }

  _onRpcMessage(msg) {
    if (!msg || typeof msg !== "object") return; // a stray "null" on its output is not a message
    this._touchRequests();
    // Response to our client request
    if (msg.id !== undefined && !msg.method) {
      const waiter = this.pendingRpc.get(msg.id);
      if (!waiter) return;
      this.pendingRpc.delete(msg.id);
      if (msg.error) waiter.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else waiter.resolve(msg.result);
      return;
    }
    // Server -> Client request
    if (msg.id !== undefined && msg.method) {
      this._handleServerRequest(msg).then(
        (result) => this._send({ jsonrpc: "2.0", id: msg.id, result }),
        (err) => this._send({ jsonrpc: "2.0", id: msg.id, error: { code: err.code || -32601, message: err.message } }),
      ).catch(() => {}); // the process is gone: there is nobody to answer
      return;
    }
    // Notification
    if (msg.method === "session/update" && msg.params?.sessionId === this.sessionId) {
      const u = msg.params.update;
      if (!u) return;
      switch (u.sessionUpdate) {
        case "agent_message_chunk": {
          const text = extractText(u.content);
          if (text) this.events.push({ kind: "text", text });
          break;
        }
        case "agent_thought_chunk": {
          const text = extractText(u.content);
          if (text) this.events.push({ kind: "thinking", text });
          break;
        }
        case "usage_update": {
          const input = Math.max(0, Number(u.inputTokens ?? u.input_tokens ?? u.usage?.inputTokens ?? 0));
          const cacheRead = Math.max(0, Number(u.cachedReadTokens ?? u.cacheReadTokens ?? u.cache_read_tokens ?? u.cachedTokens ?? u.usage?.cachedTokens ?? 0));
          const cacheWrite = Math.max(0, Number(u.cacheWriteTokens ?? u.cache_write_tokens ?? 0));
          const output = Math.max(0, Number(u.outputTokens ?? u.output_tokens ?? u.usage?.outputTokens ?? 0));
          const used = Math.max(0, Number(u.used ?? u.totalTokens ?? u.total_tokens ?? 0));
          const size = Math.max(0, Number(u.size ?? u.contextWindow ?? u.maxTokens ?? 0));
          if (size > 0) this.contextWindow = size;
          if (used > 0) this.lastOccupancy = used;
          const usage = {
            input,
            cacheRead,
            cacheWrite,
            output,
            reasoning: Number(u.thoughtTokens ?? u.reasoningTokens ?? 0),
            contextTokens: used > 0 ? used : (input + cacheRead + cacheWrite),
            contextWindow: size || this.contextWindow || 0,
          };
          this.events.push({ kind: "usage", usage });
          break;
        }
        case "tool_call_update":
        case "tool_call": {
          const status = String(u.status || "").toLowerCase();
          if (status === "failed" || status === "error" || u.isError === true || u.error) {
            const detail = extractFailureText(u);
            if (detail && isMcpTransportErrorText(detail) && !this._wasDeliveredToolText(detail)) {
              this._onMcpTransportFailure(detail.slice(0, 300));
            }
          }
          break;
        }
        default:
          break;
      }
    }
  }

  async _handleServerRequest(msg) {
    if (msg.method === "session/request_permission") {
      const options = Array.isArray(msg.params?.options) ? msg.params.options : [];
      const kind = (o) => String(o?.kind || "");
      // One call at a time: never select a persistent "allow_always" option.
      const allow = options.find((o) => kind(o) === "allow_once")
        || options.find((o) => {
          const k = kind(o).toLowerCase();
          return k.startsWith("allow") && !k.includes("always") && !k.includes("persist");
        });
      const reject = options.find((o) => kind(o).startsWith("reject"));
      // Allow ONLY our own Gauss MCP server calls (any declared tool, plus idempotent retired load_tools); refuse any native or external tool attempt
      const allowedTools = this._retiredLoader ? new Set([...this.declaredTools, "load_tools"]) : this.declaredTools;
      const chosen = isDeclaredBridgeCall(msg.params?.toolCall, allowedTools) ? allow : reject;
      return chosen ? { outcome: { outcome: "selected", optionId: chosen.optionId } } : { outcome: { outcome: "cancelled" } };
    }
    const err = new Error(`Gauss does not grant ACP method ${msg.method}`);
    err.code = -32601;
    throw err;
  }

  _parkTool(call) {
    if (this.closed) return Promise.reject(new Error("ACP session closed"));
    this._touchRequests();
    this._lastDeliveredTexts = [];
    const id = `agy_tc_${this.toolPrefix}_${++this.toolSeq}`;
    const deadlineAt = this.maxToolTimeoutS > 0 ? Date.now() + Math.floor(this.maxToolTimeoutS * 1000) : 0;
    return new Promise((resolve, reject) => {
      this.parked.set(id, { ...call, deadlineAt, resolve, reject });
      this.events.push({ kind: "tool_use", id, name: call.name, input: call.arguments || {} });
    });
  }

  syncTools(tools) {
    if (!Array.isArray(tools)) return;
    const hadLoader = this.declaredTools.has("load_tools") || this._retiredLoader;
    this.declaredTools = new Set(tools.map((t) => t?.name).filter((n) => typeof n === "string" && n));
    if (hadLoader && !this.declaredTools.has("load_tools")) this._retiredLoader = true;
    this.bridge?.setTools?.(tools);
  }

  hasPendingToolListChange() {
    return Boolean(this.bridge?.hasPendingToolListChange?.());
  }

  getToolDeadline(toolUseId) {
    return this.parked.get(toolUseId)?.deadlineAt || 0;
  }

  _wasDeliveredToolText(detail, texts = this._lastDeliveredTexts) {
    if (!texts.length) return false;
    const match = MCP_FAILURE_RE.exec(String(detail || ""));
    if (!match) return false;
    const phrase = match[0].toLowerCase();
    return texts.some((t) => t.toLowerCase().includes(phrase));
  }

  _onMcpTransportFailure(reason) {
    if (this.closed || this.mcpFailed) return;
    this.mcpFailed = true;
    this.mcpFailureReason = String(reason || "MCP transport failure");
    this.poisoned = true;
    this._cancelParked(`MCP transport failure: ${this.mcpFailureReason}`);
    if (!this.closed && this.sessionId) {
      this._notify("session/cancel", { sessionId: this.sessionId });
    }
    const err = new Error(`agy MCP transport failure: ${this.mcpFailureReason}`);
    err.mcpTransportFailure = true;
    this.events.items.length = 0;
    this.events.push({ kind: "error", error: err });
  }

  _cancelParked(reason = "Tool call cancelled by user.") {
    for (const [id, entry] of this.parked.entries()) {
      this.parked.delete(id);
      entry.resolve({ text: reason, isError: true });
    }
  }

  collectUnseenImages(messages) {
    const out = [];
    for (const m of messages || []) {
      if (m?.role !== "user" || !Array.isArray(m.content)) continue;
      for (const b of m.content) {
        if (b?.type === "image" && typeof b.data === "string" && b.data) {
          const key = imageKey(b);
          if (this._sentImageKeys.has(key)) continue;
          this._sentImageKeys.add(key);
          out.push({
            data: b.data,
            mimeType: b.mimeType || b.mime || "image/png",
            ...(b.path ? { path: b.path } : {}),
          });
        }
      }
    }
    return out;
  }

  _collectUnseenImageNotices(messages) {
    const out = [];
    for (const m of messages || []) {
      if (m?.role !== "user" || !Array.isArray(m.content)) continue;
      for (const b of m.content) {
        if (b?.type === "text" && typeof b.text === "string" && IMAGE_NOTICE_RE.test(b.text)) {
          if (this._sentImageNoticeKeys.has(b.text)) continue;
          this._sentImageNoticeKeys.add(b.text);
          out.push(b.text);
        }
      }
    }
    return out;
  }

  deliverToolResults(messages) {
    if (this.mcpFailed || this.closed || this.failed) return 0;
    const list = messages || [];
    // Deduplicate by tool_use_id keeping the newest tool message so a recreated or resumed
    // session never delivers a stale result or crashes on a duplicate parked lookup.
    const latestById = new Map();
    for (const m of list) {
      if (m?.role === "tool" && m.tool_use_id && this.parked.has(m.tool_use_id)) {
        latestById.set(m.tool_use_id, m);
      }
    }
    const ready = [...latestById.values()];
    if (ready.some((m) => {
      const entry = this.parked.get(m.tool_use_id);
      return entry?.isAlive && !entry.isAlive();
    })) {
      this._onMcpTransportFailure("MCP client disconnected before tool result could be delivered");
      return 0;
    }
    // The prompt is still running, so a message or image added meanwhile (via steer() or an edit to transcript.json)
    // can only reach the model with a tool result.
    const steered = [];
    for (let i = list.length - 1; i >= 0 && list[i]?.role === "user"; i--) steered.unshift(messageText(list[i]));
    const note = steered.filter(Boolean).join("\n\n");
    const unseenUserImages = ready.length > 0 ? this.collectUnseenImages(list) : [];
    const unseenImageNotices = ready.length > 0 ? this._collectUnseenImageNotices(list) : [];
    let delivered = 0;
    const deliveredTexts = [];
    ready.forEach((m, i) => {
      const entry = this.parked.get(m.tool_use_id);
      if (!entry) return;
      this.parked.delete(m.tool_use_id);
      delivered += 1;
      const isLast = i === ready.length - 1;
      const rawText = String(m.content ?? "");
      const images = normalizeImages(m.images);
      const suffixParts = [];
      if (isLast && unseenUserImages.length > 0) {
        images.push(...unseenUserImages);
        const paths = unseenUserImages.map((img) => img.path).filter(Boolean);
        if (paths.length > 0) suffixParts.push(`[Attached image(s): ${paths.join(", ")}]`);
      }
      if (isLast && unseenImageNotices.length > 0) {
        suffixParts.push(...unseenImageNotices);
      }
      if (isLast && note) {
        suffixParts.push(`\n[New message from the user while you were working]\n${note}`);
      }
      const suffix = suffixParts.length > 0 ? `\n${suffixParts.join("\n")}` : "";
      const isError = Boolean(m.is_error);
      const text = !isError && this.maxToolOutputBytes > 0
        ? clampMcpOutputBytes(rawText, suffix, this.maxToolOutputBytes, m.out_path || "")
        : (suffix ? `${rawText}${suffix}` : rawText);
      // The whole delivered text: a failure phrase printed after 8,000 characters of bash output must still be seen.
      deliveredTexts.push(text);
      entry.resolve({
        text,
        ...(images.length > 0 ? { images } : {}),
        isError,
      });
    });
    if (delivered > 0) {
      this._lastDeliveredTexts = deliveredTexts;
      this._turnTexts.push(...deliveredTexts);
      this._touchRequests();
    }
    return delivered;
  }

  async waitUntilReady(signal) {
    if (!this.promptDonePromise) return;
    // Give an in-flight cancel a short grace period to finish cleanly on the server
    let timer;
    const timeout = new Promise((r) => {
      timer = setTimeout(r, 3000);
      timer.unref?.();
    });
    let onAbort = () => {};
    const stopped = new Promise((r) => { onAbort = r; });
    if (signal?.aborted) onAbort();
    try {
      signal?.addEventListener("abort", onAbort, { once: true });
      await Promise.race([this.promptDonePromise.catch(() => {}), timeout, stopped]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  beginPrompt(promptInput, { signal, timeoutMs = 600_000, images = [] } = {}) {
    if (this.promptInFlight || signal?.aborted) return;
    this.promptInFlight = true;
    // Drain any stale events left over from a cancelled turn
    this.events.items.length = 0;
    let cancelledBySignal = false;
    const onAbort = () => {
      cancelledBySignal = true;
      this._cancelParked();
      if (!this.closed) this._notify("session/cancel", { sessionId: this.sessionId });
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    this._sawTranscriptUsage = false;
    const promptBlocks = Array.isArray(promptInput)
      ? [...promptInput]
      : [{ type: "text", text: String(promptInput ?? "") }];
    for (const img of normalizeImages(images)) {
      promptBlocks.push({ type: "image", data: img.data, mimeType: img.mimeType });
    }

    // The model may quote what it was just given; that is no sign of a broken bridge.
    this._turnTexts = promptBlocks.map((block) => block.text).filter((t) => typeof t === "string");

    const runPrompt = async () => {
      const delays = [250, 500, 1000, 1500];
      for (let attempt = 0; ; attempt++) {
        // Keep the JSON-RPC request alive across local abort so we observe the server's cancel ack
        try {
          return await this._request("session/prompt", {
            sessionId: this.sessionId,
            prompt: promptBlocks,
          }, {
            timeoutMs,
            idle: true,
            isIdlePaused: () => this.parked.size > 0,
          });
        } catch (err) {
          const msg = String(err?.message || "");
          if (!cancelledBySignal && !signal?.aborted && attempt < delays.length && /being cancelled|wait for it to finish/i.test(msg)) {
            await new Promise((r) => setTimeout(r, delays[attempt]));
            continue;
          }
          throw err;
        }
      }
    };

    this.promptDonePromise = runPrompt().then(
      (res) => {
        this.promptInFlight = false;
        this.promptDonePromise = null;
        signal?.removeEventListener("abort", onAbort);
        if (cancelledBySignal) return;
        if (res?.usage) {
          const input = Number(res.usage.inputTokens ?? res.usage.input_tokens ?? 0);
          const cacheRead = Number(res.usage.cachedReadTokens ?? res.usage.cacheReadTokens ?? res.usage.cache_read_tokens ?? 0);
          const cacheWrite = Number(res.usage.cachedWriteTokens ?? res.usage.cacheWriteTokens ?? res.usage.cache_write_tokens ?? 0);
          const output = Number(res.usage.outputTokens ?? res.usage.output_tokens ?? 0);
          const used = Number(res.usage.used ?? res.usage.totalTokens ?? res.usage.total_tokens ?? 0);
          const size = Number(res.usage.size ?? res.usage.contextWindow ?? 0);
          if (size > 0) this.contextWindow = size;
          // ACP's prompt-end inputTokens sums across all tool steps; prefer single-call occupancy when known
          const rawCtx = used > 0 ? used : (input + cacheRead + cacheWrite);
          const singleCallCtx = this.lastOccupancy > 0 && rawCtx > this.lastOccupancy
            ? this.lastOccupancy
            : rawCtx;
          this.events.push({
            kind: "usage",
            usage: {
              input,
              cacheRead,
              cacheWrite,
              output,
              reasoning: Number(res.usage.thoughtTokens ?? res.usage.reasoningTokens ?? 0),
              contextTokens: singleCallCtx,
              contextWindow: size || this.contextWindow || 0,
            },
          });
        }
        this.events.push({ kind: "prompt_done", stopReason: res?.stopReason || "end_turn" });
      },
      (err) => {
        this.promptInFlight = false;
        this.promptDonePromise = null;
        signal?.removeEventListener("abort", onAbort);
        const msg = String(err?.message || "");
        if (!cancelledBySignal && isMcpTransportErrorText(msg)) {
          this._onMcpTransportFailure(msg.slice(0, 300));
          return;
        }
        const staleSession = !cancelledBySignal && isStaleSessionErrorText(msg);
        if (staleSession || /timed out|Can't add this prompt|being cancelled|code -32603/i.test(msg)) {
          this.poisoned = true;
          this._cancelParked();
          if (!this.closed) this._notify("session/cancel", { sessionId: this.sessionId });
        }
        if (staleSession && err && typeof err === "object") {
          err.acpSessionLost = true;
        }
        if (!cancelledBySignal) this.events.push({ kind: "error", error: err });
      },
    );
  }

  _applyTranscriptUsage(usage, isPromptEnd = false) {
    const delta = readAgyTranscriptUsageDelta(this.sessionId, this._transcriptCursor, this.env);
    if (delta) {
      this._sawTranscriptUsage = true;
      usage.input = delta.input;
      usage.cacheRead = delta.cacheRead;
      usage.cacheWrite = delta.cacheWrite;
      usage.output = delta.output;
      if (delta.contextTokens > 0) {
        usage.contextTokens = this.lastOccupancy > 0 && delta.contextTokens > this.lastOccupancy
          ? this.lastOccupancy
          : delta.contextTokens;
      }
      return usage;
    }
    if (isPromptEnd && this._sawTranscriptUsage) {
      // Avoid double-counting cumulative session/prompt usage when per-step transcript rows were already emitted.
      usage.input = 0;
      usage.cacheRead = 0;
      usage.cacheWrite = 0;
      usage.output = 0;
    }
    return usage;
  }

  async nextStep(opts) {
    // One consumer owns both the queue waiter and any pending parallel tool batch.
    if (this.readingStep) throw new Error("Antigravity ACP session is busy with another step");
    this.readingStep = true;
    try { return await this._nextStep(opts); }
    finally { this.readingStep = false; }
  }

  async _nextStep({ onDelta, signal, classifyErrorBanner } = {}) {
    let text = "";
    let thinking = "";
    const toolCalls = [];
    const usage = {
      input: 0,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
      reasoning: 0,
      contextTokens: 0,
      contextWindow: this.contextWindow || 0,
    };
    // Hold potential error-banner text (leading whitespace/⚠ or trailing ⚠) until classified so rejected
    // ACP error banners never stream unredacted to hosts like Carl (which would block fallback routing).
    let emittedTextLen = 0;
    let heldBanner = "";
    const flushHeld = () => {
      if (!heldBanner) return;
      const chunk = heldBanner;
      heldBanner = "";
      emittedTextLen += chunk.length;
      onDelta?.({ kind: "text", text: chunk });
    };
    const pushTextChunk = (chunk) => {
      if (!chunk) return;
      if (!classifyErrorBanner) {
        emittedTextLen += chunk.length;
        onDelta?.({ kind: "text", text: chunk });
        return;
      }
      if (heldBanner) {
        heldBanner += chunk;
        if (emittedTextLen === 0) {
          const t = heldBanner.trimStart();
          if (!t || t.startsWith("⚠")) return;
          // Non-warning prose started; still hold from any embedded ⚠ onward until final classification.
          const wIdx = heldBanner.indexOf("⚠");
          if (wIdx >= 0) {
            const splitAt = wIdx > 0 && heldBanner[wIdx - 1] === "\n" ? wIdx - 1 : wIdx;
            if (splitAt > 0) {
              const before = heldBanner.slice(0, splitAt);
              emittedTextLen += before.length;
              onDelta?.({ kind: "text", text: before });
            }
            heldBanner = heldBanner.slice(splitAt);
            return;
          }
          flushHeld();
        }
        return;
      }
      if (emittedTextLen === 0 && !chunk.trimStart()) {
        heldBanner = chunk;
        return;
      }
      const warnIdx = chunk.indexOf("⚠");
      if (warnIdx >= 0) {
        const splitAt = warnIdx > 0 && chunk[warnIdx - 1] === "\n" ? warnIdx - 1 : warnIdx;
        if (splitAt > 0) {
          const before = chunk.slice(0, splitAt);
          emittedTextLen += before.length;
          onDelta?.({ kind: "text", text: before });
        }
        heldBanner = chunk.slice(splitAt);
        return;
      }
      emittedTextLen += chunk.length;
      onDelta?.({ kind: "text", text: chunk });
    };

    for (;;) {
      const ev = await this.events.next(signal);
      if (ev.kind === "text") {
        text += ev.text;
        pushTextChunk(ev.text);
      } else if (ev.kind === "thinking") {
        thinking += ev.text;
        onDelta?.({ kind: "thinking", text: ev.text });
      } else if (ev.kind === "usage") {
        usage.input = ev.usage.input || usage.input;
        usage.cacheRead = ev.usage.cacheRead || usage.cacheRead;
        usage.cacheWrite = ev.usage.cacheWrite || usage.cacheWrite;
        usage.output = ev.usage.output || usage.output;
        usage.reasoning = ev.usage.reasoning || usage.reasoning;
        if (ev.usage.contextTokens > 0) usage.contextTokens = ev.usage.contextTokens;
        if (ev.usage.contextWindow > 0) usage.contextWindow = ev.usage.contextWindow;
      } else if (ev.kind === "tool_use") {
        toolCalls.push({ type: "tool_use", id: ev.id, name: ev.name, input: ev.input });
        // Drain any simultaneously-queued parallel tool calls before yielding back to Gauss,
        // preserving any interleaved non-tool events (such as usage updates) in order.
        await new Promise((r) => setTimeout(r, 15));
        if (signal?.aborted) throw new Error("Aborted");
        const rest = [];
        for (const queued of this.events.items.splice(0)) {
          if (queued.kind === "tool_use") {
            toolCalls.push({ type: "tool_use", id: queued.id, name: queued.name, input: queued.input });
          } else {
            rest.push(queued);
          }
        }
        this.events.items.unshift(...rest);
        flushHeld();
        const content = [];
        if (thinking) content.push({ type: "thinking", thinking });
        if (text) content.push({ type: "text", text });
        content.push(...toolCalls);
        this._applyTranscriptUsage(usage, false);
        return { content, stopReason: "tool_use", usage };
      } else if (ev.kind === "prompt_done" || ev.kind === "end") {
        if (!this.mcpFailed && MCP_DOWN_ANSWER_RE.test(text.trim()) && !this._wasDeliveredToolText(text, this._turnTexts)) {
          this.mcpFailed = true;
          this.mcpFailureReason = text.trim();
          this.poisoned = true;
        }
        if (this.mcpFailed) {
          const err = new Error(`agy MCP transport failure: ${this.mcpFailureReason}`);
          err.mcpTransportFailure = true;
          throw err;
        }
        this._applyTranscriptUsage(usage, true);
        const stepTokens = (usage.input || 0) + (usage.output || 0) + (usage.cacheRead || 0) + (usage.cacheWrite || 0);
        if (!classifyErrorBanner?.(text, { stepTokens, hasTools: false })) {
          flushHeld();
        }
        const content = [];
        if (thinking) content.push({ type: "thinking", thinking });
        if (text) content.push({ type: "text", text });
        return { content, stopReason: ev.stopReason || "end_turn", usage };
      } else if (ev.kind === "error") {
        throw ev.error;
      }
    }
  }

  _failAll(err) {
    this.failed = true;
    for (const w of this.pendingRpc.values()) w.reject(err);
    this.pendingRpc.clear();
    for (const p of this.parked.values()) p.reject(err);
    this.parked.clear();
    this.events.push({ kind: "error", error: err });
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    const closeErr = new Error("ACP session closed");
    for (const w of this.pendingRpc.values()) w.reject(closeErr);
    this.pendingRpc.clear();
    for (const p of this.parked.values()) p.reject(closeErr);
    this.parked.clear();
    this.events.end();
    if (this.child) {
      killGroup(this.child);
      this.child = null;
    }
    if (this.bridge) {
      await this.bridge.close();
      this.bridge = null;
    }
    if (this.agentDir?.dir) {
      try { rmSync(this.agentDir.dir, { recursive: true, force: true }); } catch { /* ignore */ }
      this.agentDir = null;
    }
  }
}
