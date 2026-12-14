import { execFileSync } from "node:child_process";
import { toolText } from "../content.js";
import { headChars, tailChars } from "../../text.js";
import { messageText } from "./text.js";

/**
 * Antigravity Compatibility Shim (Model Provider).
 *
 * Primary transport: `agy acp` with a minimal zero-native-tool bridge agent + loopback HTTP MCP
 * server exposing Gauss's single `bash` tool.
 * Fallback transport: `agy --input-format stream-json --output-format stream-json`
 * (selected via GAUSS_AGY_TRANSPORT=headless or if ACP fails to initialize).
 */

/** Default single-call bash timeout ceiling on ACP, safely below agy's ~3m HTTP MCP client deadline. */
export const DEFAULT_AGY_MCP_TOOL_TIMEOUT_S = 170;
/** Default max UTF-8 bytes per non-error MCP tool result, safely below agy's 10 KiB (10,240B) spill-to-disk threshold. */
export const DEFAULT_AGY_MCP_MAX_OUTPUT_BYTES = 9_800;

function parsePositiveCap(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return n > 0 ? n : 0;
}

export function listAgyModels({ command = "agy", env = process.env } = {}) {
  const out = execFileSync(command, ["models"], {
    env,
    encoding: "utf8",
    timeout: 20_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return out
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#") && !/^available/i.test(l));
}

// Structured catalog (base model + effort, Claude-via-Gemini display names) and the Gemini usage meter.
export { AGY_EFFORT_LEVELS, parseAgyModels, listAgyModelCatalog, listAgyModelCatalogAsync, groupAgyModels } from "./models.js";
export { AGY_METER_ID, AGY_METER_LABEL, parseAgyUsage, readAgyUsage, readAgyUsageAsync, formatAgyUsageMeters } from "./usage.js";

function lastUserText(messages) {
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === "user") return messageText(messages[i]);
  return "";
}

const HISTORY_MAX_CHARS = 120_000;

/** Earlier messages as plain text, newest kept, for an agy session that did not see them. */
function renderHistory(messages) {
  const lines = [];
  for (const m of messages) {
    const text = messageText(m).trim();
    if (m.role === "user" && text) lines.push(`User: ${text}`);
    else if (m.role === "assistant") {
      if (text) lines.push(`Assistant: ${text}`);
      for (const b of Array.isArray(m.content) ? m.content : []) {
        if (b?.type === "tool_use") lines.push(`Assistant called ${b.name}(${headChars(JSON.stringify(b.input || {}), 1_000)})`);
      }
    } else if (m.role === "tool") lines.push(`Result of ${m.name || "tool"}${m.is_error ? " (error)" : ""}: ${headChars(toolText(m.content), 6_000)}`);
  }
  const out = lines.join("\n\n");
  return out.length > HISTORY_MAX_CHARS ? `[earlier messages omitted]\n\n${tailChars(out, HISTORY_MAX_CHARS)}` : out;
}

/**
 * The prompt for the next `session/prompt`. agy keeps its own history, so normally this is just the new user text. A session
 * that starts in the middle of a conversation (a fallback, a restart, after a stop) gets what it missed, or it would answer
 * the last line without any context and repeat tools that already ran.
 */
export function buildAgyPrompt(messages, seen = 0) {
  let tail = messages.length;
  while (tail > 0 && messages[tail - 1].role === "user") tail--;
  const now = messages.slice(tail).map(messageText).filter(Boolean).join("\n\n");
  // A compaction may have shortened the transcript below what the session saw: then it has missed nothing.
  const history = renderHistory(messages.slice(Math.min(seen, tail), tail));
  if (!history) return now || lastUserText(messages);
  return `Conversation so far (for context; tool calls listed here have already run, do not repeat them):\n\n${history}\n\n---\n\n${now || "Continue the task from where the conversation stopped."}`;
}

export function createAgyProvider({
  command,
  transport,
  maxToolTimeoutS,
  mcpToolTimeoutS,
  maxToolOutputBytes,
  env = process.env,
} = {}) {
  const agyBin = command || env.GAUSS_AGY_BIN || "agy";
  const mode = (transport || env.GAUSS_AGY_TRANSPORT || "acp").toLowerCase();
  const rawTimeout = maxToolTimeoutS ?? mcpToolTimeoutS ?? env.GAUSS_AGY_TOOL_TIMEOUT_S ?? env.GAUSS_AGY_MCP_TIMEOUT_S;
  const effectiveMaxToolTimeoutS = mode === "headless" ? 0 : parsePositiveCap(rawTimeout, DEFAULT_AGY_MCP_TOOL_TIMEOUT_S);
  const rawMaxOutputBytes = maxToolOutputBytes ?? env.GAUSS_AGY_MAX_OUTPUT_BYTES;
  const effectiveMaxToolOutputBytes = mode === "headless"
    ? 0
    : Math.floor(parsePositiveCap(rawMaxOutputBytes, DEFAULT_AGY_MCP_MAX_OUTPUT_BYTES));

  let session = null;
  let acpMod = null;
  let seen = 0; // transcript messages the current session has seen
  let headlessConvId = "";

  async function drop() {
    const old = session;
    session = null;
    await old?.close().catch(() => {});
  }

  async function open({ model, effort, cwd, tools, systemPrompt, signal }) {
    seen = 0;
    if (!acpMod) acpMod = await import("./acp-session.js"); // on first use: it brings node's HTTP server along
    session = new acpMod.AgyAcpSession({
      command: agyBin,
      env,
      maxToolTimeoutS: effectiveMaxToolTimeoutS,
      maxToolOutputBytes: effectiveMaxToolOutputBytes,
    });
    try {
      await session.start({ model, effort, cwd, tools, systemPrompt, signal });
    } catch (err) {
      await drop(); // a half-started session would fail every later turn
      throw err;
    }
  }

  return {
    name: "agy",
    stateful: true,
    maxToolTimeoutS: effectiveMaxToolTimeoutS,
    maxToolOutputBytes: effectiveMaxToolOutputBytes,
    get contextWindow() { return session?.contextWindow || 0; },
    get offeredEfforts() {
      const list = session?.options?.efforts;
      if (!Array.isArray(list) || !list.length) return null;
      const values = list.map((e) => String(e?.value ?? e?.id ?? "")).filter(Boolean);
      return values.length ? values : null;
    },
    getToolDeadline(toolUseId) { return session?.getToolDeadline?.(toolUseId) || 0; },

    async complete({ systemPrompt, messages, tools, model, effort, cwd, signal, onDelta, onNotice }) {
      if (mode === "headless") {
        const { runAgyHeadless } = await import("./headless.js");
        const prompt = headlessConvId ? lastUserText(messages) : buildAgyPrompt(messages, 0);
        const res = await runAgyHeadless({
          command: agyBin,
          model,
          effort,
          prompt,
          conversationId: headlessConvId,
          cwd,
          env,
          signal,
          onDelta,
        });
        if (res.conversationId) headlessConvId = res.conversationId;
        return { content: res.content, stopReason: res.stopReason, usage: res.usage };
      }

      const maxMcpRecoveries = 1;
      for (let recovery = 0; ; recovery++) {
        // ACP mode: keep one session alive across turns; recreate cleanly if closed, failed, poisoned, or MCP-broken
        if (session && (session.closed || session.failed || session.poisoned || session.mcpFailed)) {
          const mcpReason = session.mcpFailed ? session.mcpFailureReason : "";
          await drop();
          if (mcpReason) {
            onNotice?.(`Antigravity MCP transport failed (${mcpReason}); reopened ACP session to continue.`);
          }
        }
        let justOpened = false;
        if (!session) {
          await open({ model, effort, cwd, tools, systemPrompt, signal });
          justOpened = true;
        }

        try {
          session.syncTools(tools);
          let delivered = session.deliverToolResults(messages);
          if (session.mcpFailed || session.poisoned || session.closed || session.failed) {
            const mcpReason = session.mcpFailureReason || "MCP bridge closed before delivering tool results";
            await drop();
            await open({ model, effort, cwd, tools, systemPrompt, signal });
            justOpened = true;
            onNotice?.(`Antigravity MCP transport failed (${mcpReason}); reopened ACP session to continue.`);
            delivered = 0;
          }
          if (delivered === 0) {
            if (session.promptDonePromise) await session.waitUntilReady(signal);
            // Still running after the wait: a cancel the CLI never confirmed. Its end is not announced to anyone, so waiting
            // on that prompt would wait forever. Also reopen when tools changed between turns (no active tools/call SSE stream
            // exists to push notifications/tools/list_changed, so agy would otherwise keep its stale initial tool catalog).
            if (
              session.poisoned
              || session.closed
              || session.failed
              || session.mcpFailed
              || session.promptInFlight
              || (!justOpened && session.hasPendingToolListChange?.())
            ) {
              await drop();
              await open({ model, effort, cwd, tools, systemPrompt, signal });
              justOpened = true;
            }
            if (!justOpened) {
              await session.applyConfig({ model, effort, signal });
            }
            const promptImages = session.collectUnseenImages(messages);
            const promptText = buildAgyPrompt(messages, seen) || (promptImages.length > 0 ? "See attached image(s)." : "");
            session.beginPrompt(promptText, { signal, images: promptImages });
          }
          const step = await session.nextStep({ onDelta, signal });
          const stepUsage = step?.usage || {};
          const stepTokens = (stepUsage.input || 0) + (stepUsage.output || 0) + (stepUsage.cacheRead || 0) + (stepUsage.cacheWrite || 0);
          const stepContent = Array.isArray(step?.content) ? step.content : [];
          const hasTools = stepContent.some((b) => b?.type === "tool_use");
          const stepText = stepContent.filter((b) => b?.type === "text").map((b) => b.text).join("").trim();
          if (stepTokens === 0 && !hasTools && /^⚠\s+\S/.test(stepText)) {
            const banner = stepText.replace(/^⚠\s*/, "");
            const err = new Error(`agy ACP error: ${banner}`);
            if (acpMod?.isMcpTransportErrorText?.(banner)) err.mcpTransportFailure = true;
            if (acpMod?.isStaleSessionErrorText?.(banner)) err.acpSessionLost = true;
            throw err;
          }
          seen = messages.length + 1; // everything sent plus this reply
          return step;
        } catch (err) {
          // A pre-prompt selection rejection (e.g. invalid `/thinking` level) leaves the live ACP session healthy.
          if (
            err?.name === "AgySelectionError"
            && session
            && !session.promptInFlight
            && !session.poisoned
            && !session.closed
            && !session.failed
            && !session.mcpFailed
          ) {
            throw err;
          }
          const recoverableMcp = Boolean(err?.mcpTransportFailure || session?.mcpFailed) && !signal?.aborted;
          const recoverableSessionLost = Boolean(err?.acpSessionLost || acpMod?.isStaleSessionErrorText?.(err?.message)) && !signal?.aborted;
          // Stopped or broken mid-prompt: parked calls and queued events of that prompt must not leak into the next turn.
          await drop();
          if ((recoverableMcp || recoverableSessionLost) && recovery < maxMcpRecoveries) {
            const prefix = recoverableMcp ? "Antigravity MCP transport failed" : "Antigravity ACP session lost";
            onNotice?.(`${prefix} (${err?.message || "session error"}); reopening ACP session to continue.`);
            continue;
          }
          throw err;
        }
      }
    },

    async close() {
      headlessConvId = "";
      seen = 0;
      await drop();
    },
    async reset() {
      headlessConvId = "";
      seen = 0;
      await drop();
    },
  };
}
