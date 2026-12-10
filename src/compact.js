import { headChars } from "./text.js";
import { estimateTokens } from "./transcript.js";

/**
 * Two-stage context compaction:
 * Stage 1 (Zero-LLM-cost deterministic pruning):
 *   Collapses older verbose tool outputs into compact pointers while keeping
 *   the newest `keepRecent` messages and all user instructions intact.
 *   Zero API calls, preserves exact tool_use/tool_result pairing.
 *
 * Stage 2 (Optional drop-oldest fallback):
 *   Only if deterministic tool pruning still leaves context above budget,
 *   folds the oldest assistant/tool exchanges into a structured local digest.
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
      const status = msg.is_error ? " · error" : "";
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
  for (const m of dropped) {
    if (m?.role !== "user") continue;
    const parts = Array.isArray(m.content) ? m.content : [{ type: "text", text: m.content }];
    for (const p of parts) {
      if (p?.type !== "text") continue;
      const text = String(p.text ?? "").trim();
      if (!text || text.startsWith(FOLD_MARK) || text.startsWith("[harness]")) continue;
      texts.push(text.startsWith(REQUEST_MARK) ? text.slice(REQUEST_MARK.length) : text);
    }
  }
  const kept = [];
  let room = maxChars;
  while (texts.length && room > 0) {
    const text = texts.pop();
    const cut = headChars(text, room);
    kept.unshift({ type: "text", text: `${REQUEST_MARK}${cut}${cut.length < text.length ? " […]" : ""}` });
    room -= cut.length + REQUEST_MARK.length;
  }
  return kept;
}

/**
 * Overflow-only structural fold: summarizes oldest turns locally with zero API call
 * so even an extreme overflow never crashes the loop or burns an extra LLM call.
 */
export function compactOverflow(messages, { targetTokens, systemPrompt = "", keepRecent = 6 } = {}) {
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

  const dropped = current.slice(first, cut);
  const commands = [];
  for (const m of dropped) {
    if (m.role === "assistant" && Array.isArray(m.content)) {
      for (const b of m.content) {
        if (b?.type === "tool_use" && b.input?.command) {
          commands.push(headChars(String(b.input.command).split("\n", 1)[0], 80));
        }
      }
    }
  }
  const digest = {
    role: "user",
    content: [{
      type: "text",
      text: `${FOLD_MARK} ${dropped.length} earlier messages folded to fit context window.${commands.length ? ` Commands run: ${commands.slice(-8).join(" ; ")}` : ""}]`,
    }, ...carriedRequests(dropped, Math.min(40_000, Math.max(800, Math.floor(targetTokens * 3.8 * 0.2))))],
  };

  const folded = [...current.slice(0, first), digest, ...current.slice(cut)];
  return {
    messages: folded,
    stage: 2,
    prunedCount: step1.prunedCount + dropped.length,
    savedChars: step1.savedChars,
  };
}
