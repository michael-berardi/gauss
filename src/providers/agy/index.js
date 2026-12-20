import { execFileSync } from "node:child_process";
import { toolText } from "../content.js";
import { headChars, tailChars } from "../../text.js";
import { redactSecrets } from "../../errors.js";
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
const ANCHOR_MAX_CHARS = 24_000;
const FIRST_GOAL_MAX_CHARS = 10_000;
const EXTRA_USER_MAX_CHARS = 4_000;
const SYNTHETIC_USER_RE = /^\[(?:harness|compacted|earlier conversation|earlier messages)\b/i;

const EXPLICIT_ACP_BANNER_START_RE = /^⚠️?\s*([A-Z][A-Z0-9_]+)\s*\(code\s+(\d+)\)(?=:|[ \t]|\r?\n|$)/;
const EXPLICIT_ACP_BANNER_LINE_RE = /(?:^|\n)⚠️?\s*([A-Z][A-Z0-9_]+)\s*\(code\s+(\d+)\)(?=:|[ \t]|\r?\n|$)/g;
const NON_ERROR_BANNER_NAME_RE = /^(?:OK|SUCCESS|INFO|NOTE|NOTICE|WARNING)$/i;

/** True when a status code + name represents a real API/gRPC failure (never HTTP 2xx or OK/SUCCESS). */
export function isFailureBannerCode(name, codeNum) {
  if (NON_ERROR_BANNER_NAME_RE.test(String(name || ""))) return false;
  if (codeNum >= 400 && codeNum < 600) return true;
  // gRPC canonical non-OK error codes (1..16)
  if (codeNum >= 1 && codeNum <= 16) return true;
  return false;
}

/**
 * Classify an ACP step text as a provider error banner, or return null for legitimate replies.
 * - Explicit non-error status banners (e.g. `⚠ SUCCESS (code 200): ...`, `⚠ OK (code 200): ...`) are NEVER rejected.
 * - Explicit API/gRPC error status banners (`⚠ INVALID_ARGUMENT (code 400): ...`) at the start or trailing
 *   (including blank-line-separated multiline details) are rejected regardless of token usage.
 * - Other zero-token `⚠ ...` banners are rejected.
 */
export function detectAgyErrorBanner(rawText, { stepTokens = 0, hasTools = false } = {}) {
  if (hasTools) return null;
  const trimmed = String(rawText ?? "").trim();
  if (!trimmed) return null;
  // Scan all explicit status banners first so a leading non-error banner (e.g. OK (code 200)) never masks a later 4xx/5xx failure.
  if (trimmed.includes("⚠")) {
    let lastFailure = null;
    EXPLICIT_ACP_BANNER_LINE_RE.lastIndex = 0;
    let m;
    while ((m = EXPLICIT_ACP_BANNER_LINE_RE.exec(trimmed)) !== null) {
      const code = Number(m[2]);
      if (isFailureBannerCode(m[1], code)) lastFailure = { match: m, code };
    }
    if (lastFailure) {
      const bannerText = trimmed.slice(lastFailure.match.index).replace(/^\n/, "").replace(/^⚠️?\s*/, "").trim();
      return {
        banner: redactSecrets(bannerText),
        status: lastFailure.code >= 400 && lastFailure.code < 600 ? lastFailure.code : 0,
      };
    }
    const startMatch = EXPLICIT_ACP_BANNER_START_RE.exec(trimmed);
    if (startMatch && !isFailureBannerCode(startMatch[1], Number(startMatch[2]))) {
      return null;
    }
  }
  if (stepTokens === 0 && /^⚠️?\s+\S/.test(trimmed)) {
    return {
      banner: redactSecrets(trimmed.replace(/^⚠️?\s*/, "")),
      status: 0,
    };
  }
  return null;
}

/** Format transcript messages into atomic replay groups (assistant tool_use + following tool results stay together). */
function buildHistoryGroups(messages) {
  const groups = [];
  for (let i = 0; i < messages.length; ) {
    const m = messages[i];
    const text = messageText(m).trim();
    if (m?.role === "user") {
      if (text) {
        const isSynthetic = SYNTHETIC_USER_RE.test(text);
        groups.push({ index: groups.length, isUser: !isSynthetic, msgCount: 1, text: `User: ${text}` });
      }
      i += 1;
      continue;
    }
    if (m?.role === "assistant") {
      const parts = [];
      const callParts = [];
      const resultParts = [];
      if (text) parts.push(`Assistant: ${text}`);
      let hasToolUse = false;
      for (const b of Array.isArray(m.content) ? m.content : []) {
        if (b?.type === "tool_use") {
          hasToolUse = true;
          const c = `Assistant called ${b.name}(${headChars(JSON.stringify(b.input || {}), 1_000)})`;
          parts.push(c);
          callParts.push(c);
        }
      }
      let msgCount = 1;
      i += 1;
      if (hasToolUse) {
        while (i < messages.length && messages[i]?.role === "tool") {
          const tm = messages[i];
          const label = `Result of ${tm.name || "tool"}${tm.is_error ? " (error)" : ""}`;
          const body = toolText(tm.content);
          parts.push(`${label}: ${headChars(body, 6_000)}`);
          resultParts.push({ label, body });
          msgCount += 1;
          i += 1;
        }
      }
      if (parts.length) {
        groups.push({
          index: groups.length,
          isUser: false,
          isToolGroup: hasToolUse,
          assistantText: text,
          callParts,
          resultParts,
          msgCount,
          text: parts.join("\n\n"),
        });
      }
      continue;
    }
    if (m?.role === "tool") {
      groups.push({
        index: groups.length,
        isUser: false,
        msgCount: 1,
        text: `Result of ${m.name || "tool"}${m.is_error ? " (error)" : ""}: ${headChars(toolText(m.content), 6_000)}`,
      });
      i += 1;
      continue;
    }
    i += 1;
  }
  return groups;
}

/** Compact an oversized atomic tool group by shrinking paired results rather than slicing off its tool calls. */
function compactToolGroup(group, maxChars) {
  if (!group.isToolGroup) return headChars(group.text, maxChars);
  const headParts = [];
  if (group.assistantText) headParts.push(`Assistant: ${headChars(group.assistantText, Math.min(2_000, Math.floor(maxChars * 0.2)))}`);
  const callBudget = Math.max(120, Math.floor((maxChars * 0.45) / Math.max(1, group.callParts.length)));
  for (const c of group.callParts) headParts.push(headChars(c, callBudget));
  const headStr = headParts.join("\n\n");
  if (headStr.length >= maxChars) return null; // cannot keep tool calls intact; caller omits the whole group cleanly
  const remaining = maxChars - headStr.length - 2;
  const nRes = group.resultParts.length;
  if (!nRes || remaining < 40) return headStr;
  const perRes = Math.max(24, Math.floor((remaining - (nRes - 1) * 2) / nRes));
  const resLines = group.resultParts.map(({ label, body }) => {
    const prefix = `${label}: `;
    if (prefix.length >= perRes) return headChars(prefix, perRes);
    return `${prefix}${headChars(body, perRes - prefix.length)}`;
  });
  const combined = `${headStr}\n\n${resLines.join("\n\n")}`;
  return combined.length <= maxChars ? combined : headStr;
}

/** Earlier messages as plain text, strictly <= maxHistoryChars, preserving goal, operator constraints, and atomic turns. */
function renderHistoryInfo(messages, maxHistoryChars = HISTORY_MAX_CHARS) {
  const budget = Math.max(0, Math.floor(maxHistoryChars));
  if (budget < 40) return { text: "", omittedCount: messages.length };
  const groups = buildHistoryGroups(messages);
  if (!groups.length) return { text: "", omittedCount: 0 };
  const full = groups.map((g) => g.text).join("\n\n");
  if (full.length <= budget) return { text: full, omittedCount: 0 };

  const totalMsgs = groups.reduce((s, g) => s + g.msgCount, 0);
  const userGroups = groups.filter((g) => g.isUser);
  const firstUser = userGroups[0] || null;
  const anchorCap = Math.min(ANCHOR_MAX_CHARS, Math.floor(budget * 0.25));
  const candidateAnchors = [];
  let anchorChars = 0;
  if (firstUser && anchorCap >= 200) {
    const goalCap = Math.min(FIRST_GOAL_MAX_CHARS, anchorCap);
    const clipped = firstUser.text.length > goalCap
      ? `${headChars(firstUser.text, Math.max(80, goalCap - 16))}\n[... truncated]`
      : firstUser.text;
    candidateAnchors.push({ index: firstUser.index, msgCount: firstUser.msgCount, text: clipped });
    anchorChars += clipped.length;
  }
  const extraAnchors = [];
  for (let i = userGroups.length - 1; i >= 1; i--) {
    const u = userGroups[i];
    const clipped = u.text.length > EXTRA_USER_MAX_CHARS
      ? `${headChars(u.text, EXTRA_USER_MAX_CHARS)}\n[... truncated]`
      : u.text;
    if (anchorChars + 2 + clipped.length > anchorCap) continue;
    extraAnchors.push({ index: u.index, msgCount: u.msgCount, text: clipped });
    anchorChars += 2 + clipped.length;
  }
  extraAnchors.reverse();
  const allAnchors = [...candidateAnchors, ...extraAnchors];

  // Budget final anchors + worst-case separator markers upfront so combined output NEVER exceeds budget.
  const markerReserve = 220;
  const maxAnchorBlock = allAnchors.length
    ? allAnchors.map((a) => a.text).join("\n\n").length + markerReserve
    : 80;
  const baseTailBudget = Math.max(400, budget - maxAnchorBlock);

  const tailGroups = [];
  let tailCharsUsed = 0;
  for (let i = groups.length - 1; i >= 0; i--) {
    const g = groups[i];
    const add = (tailGroups.length ? 2 : 0) + g.text.length;
    if (tailCharsUsed + add > baseTailBudget) {
      if (tailGroups.length === 0) {
        const compacted = g.isToolGroup ? compactToolGroup(g, baseTailBudget) : tailChars(g.text, baseTailBudget);
        if (compacted) {
          tailGroups.push({ ...g, text: compacted });
          tailCharsUsed = compacted.length;
        }
      }
      break;
    }
    tailGroups.push(g);
    tailCharsUsed += add;
  }
  tailGroups.reverse();
  const tailIndices = new Set(tailGroups.map((g) => g.index));

  const buildFrom = (tGroups, tIndices) => {
    const keptAnchors = allAnchors.filter((a) => !tIndices.has(a.index));
    const keptMsgs = tGroups.reduce((s, g) => s + g.msgCount, 0) + keptAnchors.reduce((s, a) => s + a.msgCount, 0);
    const omittedCount = Math.max(0, totalMsgs - keptMsgs);
    const parts = [];
    if (keptAnchors.length) {
      parts.push(`[Pinned operator instructions — ${omittedCount} earlier message(s) omitted]\n\n${keptAnchors.map((a) => a.text).join("\n\n")}`);
      parts.push(`[... ${omittedCount} earlier message(s) omitted; most recent turns follow ...]`);
    } else {
      parts.push(`[${omittedCount} earlier message(s) omitted]`);
    }
    if (tGroups.length) parts.push(tGroups.map((g) => g.text).join("\n\n"));
    return { text: parts.join("\n\n"), omittedCount };
  };

  let earliestIdx = tailGroups.length ? tailGroups[0].index : groups.length;
  while (earliestIdx > 0) {
    const prev = groups[earliestIdx - 1];
    const trialGroups = [prev, ...tailGroups];
    const trialIndices = new Set(tailIndices);
    trialIndices.add(prev.index);
    const trial = buildFrom(trialGroups, trialIndices);
    if (trial.text.length > budget) break;
    tailGroups.unshift(prev);
    tailIndices.add(prev.index);
    earliestIdx -= 1;
  }

  let result = buildFrom(tailGroups, tailIndices);
  while (result.text.length > budget && tailGroups.length > 1) {
    const removed = tailGroups.shift();
    tailIndices.delete(removed.index);
    result = buildFrom(tailGroups, tailIndices);
  }
  if (result.text.length > budget) {
    result = { ...result, text: headChars(result.text, budget) };
  }
  return result;
}

const REPLAY_PREFIX = "Conversation so far (for context; tool calls listed here have already run, do not repeat them):\n\n";
const REPLAY_SEP = "\n\n---\n\n";

function buildAgyPromptInfo(messages, seen = 0) {
  let tail = messages.length;
  while (tail > 0 && messages[tail - 1].role === "user") tail--;
  const now = messages.slice(tail).map(messageText).filter(Boolean).join("\n\n");
  const tailText = now || "Continue the task from where the conversation stopped.";
  const priorSlice = messages.slice(Math.min(seen, tail), tail);
  const historyBudget = HISTORY_MAX_CHARS - REPLAY_PREFIX.length - REPLAY_SEP.length - tailText.length;
  // A compaction may have shortened the transcript below what the session saw: then it has missed nothing.
  const { text: history, omittedCount } = historyBudget >= 40
    ? renderHistoryInfo(priorSlice, historyBudget)
    : { text: "", omittedCount: priorSlice.length };
  if (!history) return { prompt: now || lastUserText(messages), omittedCount: 0, replayed: false };
  return {
    prompt: `${REPLAY_PREFIX}${history}${REPLAY_SEP}${tailText}`,
    omittedCount,
    replayed: true,
  };
}

/**
 * The prompt for the next `session/prompt`. agy keeps its own history, so normally this is just the new user text. A session
 * that starts in the middle of a conversation (a fallback, a restart, after a stop) gets what it missed, or it would answer
 * the last line without any context and repeat tools that already ran.
 */
export function buildAgyPrompt(messages, seen = 0) {
  return buildAgyPromptInfo(messages, seen).prompt;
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
            const built = buildAgyPromptInfo(messages, seen);
            if (justOpened && built.replayed && built.omittedCount > 0) {
              onNotice?.(`Antigravity ACP session replayed history (${built.omittedCount} earlier message(s) omitted; original goal and recent turns preserved).`);
            }
            const promptText = built.prompt || (promptImages.length > 0 ? "See attached image(s)." : "");
            session.beginPrompt(promptText, { signal, images: promptImages });
          }
          const step = await session.nextStep({ onDelta, signal, classifyErrorBanner: detectAgyErrorBanner });
          const stepUsage = step?.usage || {};
          const stepTokens = (stepUsage.input || 0) + (stepUsage.output || 0) + (stepUsage.cacheRead || 0) + (stepUsage.cacheWrite || 0);
          const stepContent = Array.isArray(step?.content) ? step.content : [];
          const hasTools = stepContent.some((b) => b?.type === "tool_use");
          const stepText = stepContent.filter((b) => b?.type === "text").map((b) => b.text).join("");
          const detected = detectAgyErrorBanner(stepText, { stepTokens, hasTools });
          if (detected) {
            const err = new Error(`agy ACP error: ${detected.banner}`);
            err.providerReply = true;
            if (detected.status) err.status = detected.status;
            if (acpMod?.isMcpTransportErrorText?.(detected.banner)) err.mcpTransportFailure = true;
            if (acpMod?.isStaleSessionErrorText?.(detected.banner)) err.acpSessionLost = true;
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
