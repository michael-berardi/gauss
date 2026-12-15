import { headChars } from "./text.js";
import { estimateMessageChars, estimateTokens } from "./transcript.js";
import { buildVccBrief } from "./ultracompress.js";

/**
 * Two-stage zero-LLM context compaction (UltraCompress built in):
 * Stage 1 (Zero-LLM-cost deterministic pruning):
 *   Collapses older verbose tool outputs into compact pointers while keeping
 *   the newest `keepRecent` messages and all user instructions intact.
 *   Zero API calls, preserves exact tool_use/tool_result pairing.
 *
 * Stage 2 (UltraCompress deterministic VCC fold):
 *   Only if deterministic tool pruning still leaves context above budget,
 *   folds the oldest assistant/tool exchanges into a structured UltraCompress
 *   VCC brief (Session Goal, Files And Changes, Commits, User Preferences,
 *   Key Facts, Outstanding Context, and rolling Transcript) with bounded
 *   iterative merging across repeated compactions and lossless recall support.
 *   What the user asked for along the way is carried over in their own words.
 */

const FOLD_MARK = "[compacted:";
const REQUEST_MARK = "[earlier user message]\n";

function countLines(text) {
  let n = 1;
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) n += 1;
  return n;
}

/** The first line with anything on it, without splitting the whole text. */
function firstLine(text, max) {
  const m = /\S[^\n]*/.exec(text);
  return m ? headChars(m[0].trim(), max) : "";
}

export function compactDeterministic(messages, { keepRecent = 6, minToolChars = 400 } = {}) {
  if (!Array.isArray(messages) || messages.length <= keepRecent) {
    return { messages, prunedCount: 0, savedChars: 0 };
  }
  // Results of the newest step may outnumber `keepRecent` (parallel calls), and the model has not seen them yet.
  let cutoff = messages.length - keepRecent;
  let newest = messages.length;
  while (newest > cutoff && messages[newest - 1]?.role === "user") newest -= 1; // messages steered in after them
  if (newest > cutoff) while (newest > 0 && messages[newest - 1]?.role === "tool") newest -= 1;
  cutoff = Math.min(cutoff, newest);
  let prunedCount = 0;
  let savedChars = 0;

  const next = messages.map((msg, idx) => {
    if (idx >= cutoff) return msg;
    if (msg.role === "tool" && Array.isArray(msg.images) && msg.images.length > 0) {
      const { images, ...rest } = msg;
      msg = { ...rest, content: `${String(msg.content ?? "")}\n[compacted: ${images.length} image(s) removed]` };
      prunedCount += 1;
      savedChars += images.length * 2000;
    }
    if (msg.role === "tool" && typeof msg.content === "string" && msg.content.length >= minToolChars) {
      if (msg.content.startsWith(FOLD_MARK)) return msg;
      const lines = countLines(msg.content);
      const bytes = Buffer.byteLength(msg.content, "utf8");
      const head = firstLine(msg.content, 90);
      const ref = msg.out_path ? ` · file: ${msg.out_path}` : "";
      let outcomeTag = "";
      if (msg.is_error) {
        const o = msg.outcome && typeof msg.outcome === "object" ? msg.outcome : null;
        if (o) {
          if (o.aborted) outcomeTag = " (cancelled)";
          else if (o.timedOut) outcomeTag = o.timeoutS ? ` (timeout ${o.timeoutS}s)` : " (timeout)";
          else if (o.signal) outcomeTag = ` (signal ${String(o.signal).toLowerCase()})`;
          else if (typeof o.exitCode === "number" && o.exitCode !== 0) outcomeTag = ` (exit ${o.exitCode})`;
        } else {
          // Legacy transcripts without structured outcome: inspect only the trailing Gauss footer line (ignoring optional [meter ...]).
          const linesArr = msg.content.trimEnd().split("\n");
          let footer = linesArr.at(-1) || "";
          if (/^\[meter\b/.test(footer) && linesArr.length >= 2) footer = linesArr.at(-2) || "";
          const m = /^\[(timeout\s+[0-9.]+s|exit\s+\d+|signal\s+[A-Z0-9]+|cancelled)\b/i.exec(footer.trim());
          if (m) outcomeTag = ` (${m[1].toLowerCase()})`;
        }
      }
      const status = msg.is_error ? ` · error${outcomeTag}` : "";
      const replacement = `${FOLD_MARK} ${lines} lines, ${bytes}B${status}${ref}${head ? ` · head: ${head}` : ""}]`;
      if (replacement.length >= msg.content.length) return msg; // a short output with a long path: nothing to gain
      savedChars += msg.content.length - replacement.length;
      prunedCount += 1;
      return { ...msg, content: replacement };
    }
    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      let dropped = 0;
      const filtered = msg.content.filter((b) => {
        if (b?.type === "thinking" && String(b.thinking || "").length > 200) {
          dropped += String(b.thinking).length;
          return false;
        }
        return true;
      });
      if (dropped > 0 && filtered.length > 0) {
        prunedCount += 1;
        savedChars += dropped;
        return { ...msg, content: filtered };
      }
    }
    return msg;
  });

  return { messages: next, prunedCount, savedChars };
}

/** What the user said in messages about to be folded away (also what an earlier fold carried over), newest kept, oldest first. */
function carriedRequests(dropped, maxChars) {
  const texts = [];
  const seen = new Set();
  for (const m of dropped) {
    if (m?.role !== "user") continue;
    const parts = Array.isArray(m.content) ? m.content : [{ type: "text", text: m.content }];
    for (const p of parts) {
      if (p?.type !== "text") continue;
      const text = String(p.text ?? "").trim();
      if (!text || text.startsWith(FOLD_MARK) || text.startsWith("[harness]")) continue;
      const own = text.startsWith(REQUEST_MARK) ? text.slice(REQUEST_MARK.length).trim() : text;
      if (!own || seen.has(own)) continue;
      seen.add(own);
      texts.push(own);
    }
  }
  const kept = [];
  const keptTexts = new Set();
  let room = maxChars;
  while (texts.length && room > 0) {
    const text = texts.pop();
    const cut = headChars(text, room);
    kept.unshift({ type: "text", text: `${REQUEST_MARK}${cut}${cut.length < text.length ? " […]" : ""}` });
    keptTexts.add(text);
    keptTexts.add(cut);
    room -= cut.length + REQUEST_MARK.length;
  }
  return { parts: kept, texts: keptTexts };
}

/**
 * Overflow-only UltraCompress VCC fold: summarizes oldest turns locally with zero API call
 * so even an extreme overflow never crashes the loop, never loses sticky file/commit/error
 * facts, and never burns an extra LLM call.
 */
export function compactOverflow(messages, {
  targetTokens,
  systemPrompt = "",
  keepRecent = 6,
  recallHint = false,
} = {}) {
  const step1 = compactDeterministic(messages, { keepRecent, minToolChars: 200 });
  const current = step1.messages;
  const stage1 = { messages: current, stage: 1, prunedCount: step1.prunedCount, savedChars: step1.savedChars };
  if (!targetTokens || estimateTokens(current, systemPrompt) <= targetTokens) return stage1;

  // Keep message 0 (initial task) and the newest `keepRecent` messages aligned on a user/assistant boundary
  if (current.length <= keepRecent + 2) return stage1;

  let cut = current.length - keepRecent;
  // Never split an assistant tool_use from its tool results
  while (cut > 1 && current[cut]?.role === "tool") cut -= 1;
  // Message 0 is normally the task; a hand-edited transcript may start with a reply, whose results stay with it
  let first = 1;
  while (first < cut && current[first]?.role === "tool") first += 1;
  if (cut <= first) return stage1;

  // Preserve raw messages (pre-Stage-1) for lossless UltraCompress archiving and diagnostic extraction.
  const rawDropped = messages.slice(first, cut);
  const dropped = current.slice(first, cut);

  const carriedBudget = Math.min(24_000, Math.max(400, Math.floor(targetTokens * 3.8 * 0.2)));
  const briefBudget = Math.min(12_000, Math.max(300, Math.floor(targetTokens * 3.8 * 0.25)));
  const carried = carriedRequests(dropped, carriedBudget);
  const brief = buildVccBrief(rawDropped, {
    maxChars: briefBudget,
    recallHint,
    skipUserTexts: carried.texts,
  });

  const digest = {
    role: "user",
    content: [{ type: "text", text: brief.text }, ...carried.parts],
  };

  const droppedChars = dropped.reduce((n, m) => n + estimateMessageChars(m), 0);
  const digestChars = estimateMessageChars(digest);
  const folded = [...current.slice(0, first), digest, ...current.slice(cut)];
  return {
    messages: folded,
    stage: 2,
    engine: "ultracompress",
    prunedCount: step1.prunedCount + dropped.length,
    savedChars: step1.savedChars + Math.max(0, droppedChars - digestChars),
    foldedMessages: rawDropped,
  };
}


/**
 * Topic-shift UltraCompress fold: folds all prior unrelated turns (`keepRecent = 0`)
 * into a single compact VCC brief so a brand new task does not pay to carry stale
 * context. Returns unchanged when compaction would not clear `minSavingsPct`.
 */
export function compactTopicShift(messages, {
  recallHint = false,
  maxChars = 8192,
  minSavingsPct = 25,
} = {}) {
  if (!Array.isArray(messages) || messages.length < 2) {
    return { messages, stage: 0, engine: "ultracompress", prunedCount: 0, savedChars: 0, foldedMessages: [] };
  }
  const beforeChars = messages.reduce((n, m) => n + estimateMessageChars(m), 0);
  const brief = buildVccBrief(messages, { maxChars, recallHint });
  const digest = {
    role: "user",
    content: [{ type: "text", text: brief.text }],
  };
  const afterChars = estimateMessageChars(digest);
  const savedChars = Math.max(0, beforeChars - afterChars);
  const savingsPct = beforeChars > 0 ? (savedChars / beforeChars) * 100 : 0;
  if (afterChars >= beforeChars || savingsPct < minSavingsPct) {
    return { messages, stage: 0, engine: "ultracompress", prunedCount: 0, savedChars: 0, foldedMessages: [] };
  }
  return {
    messages: [digest],
    stage: 2,
    engine: "ultracompress",
    prunedCount: messages.length,
    savedChars,
    savingsPct,
    foldedMessages: messages.slice(),
  };
}
