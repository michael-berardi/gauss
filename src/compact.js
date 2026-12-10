import { estimateTokens } from "./transcript.js";

/**
 * Two-stage context compaction:
 * Stage 1 (Zero-LLM-cost deterministic pruning):
 *   Collapses older verbose tool outputs into compact pointers while keeping
 *   the newest `keepRecent` messages and all user instructions intact.
 *   Zero API calls, <5ms, preserves exact tool_use/tool_result pairing.
 *
 * Stage 2 (Optional drop-oldest fallback):
 *   Only if deterministic tool pruning still leaves context above budget,
 *   folds the oldest assistant/tool exchanges into a structured local digest.
 */

export function compactDeterministic(messages, { keepRecent = 6, minToolChars = 400 } = {}) {
  if (!Array.isArray(messages) || messages.length <= keepRecent) {
    return { messages, prunedCount: 0, savedChars: 0 };
  }
  const cutoff = messages.length - keepRecent;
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
      if (msg.content.startsWith("[compacted:")) return msg;
      const lines = msg.content.split("\n").length;
      const bytes = Buffer.byteLength(msg.content, "utf8");
      const firstLine = msg.content.split("\n").find((l) => l.trim())?.trim().slice(0, 90) || "";
      const ref = msg.out_path ? ` · file: ${msg.out_path}` : "";
      const status = msg.is_error ? " · error" : "";
      const replacement = `[compacted: ${lines} lines, ${bytes}B${status}${ref}${firstLine ? ` · head: ${firstLine}` : ""}]`;
      savedChars += Math.max(0, msg.content.length - replacement.length);
      prunedCount += 1;
      return { ...msg, content: replacement };
    }
    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      let changed = false;
      const filtered = msg.content.filter((b) => {
        if (b?.type === "thinking" && String(b.thinking || "").length > 200) {
          savedChars += String(b.thinking).length;
          changed = true;
          return false;
        }
        return true;
      });
      if (changed && filtered.length > 0) {
        prunedCount += 1;
        return { ...msg, content: filtered };
      }
    }
    return msg;
  });

  return { messages: next, prunedCount, savedChars };
}

/**
 * Overflow-only structural fold: summarizes oldest turns locally with zero API call
 * so even an extreme overflow never crashes the loop or burns an extra LLM call.
 */
export function compactOverflow(messages, { targetTokens, systemPrompt = "", keepRecent = 6 } = {}) {
  const step1 = compactDeterministic(messages, { keepRecent, minToolChars: 200 });
  let current = step1.messages;
  if (!targetTokens || estimateTokens(current, systemPrompt) <= targetTokens) {
    return { messages: current, stage: 1, prunedCount: step1.prunedCount, savedChars: step1.savedChars };
  }

  // Keep message 0 (initial task) and the newest `keepRecent` messages aligned on a user/assistant boundary
  if (current.length <= keepRecent + 2) {
    return { messages: current, stage: 1, prunedCount: step1.prunedCount, savedChars: step1.savedChars };
  }

  let cut = current.length - keepRecent;
  // Never split an assistant tool_use from its tool results
  while (cut > 1 && current[cut]?.role === "tool") cut -= 1;
  if (cut <= 1) {
    return { messages: current, stage: 1, prunedCount: step1.prunedCount, savedChars: step1.savedChars };
  }

  const dropped = current.slice(1, cut);
  const commands = [];
  for (const m of dropped) {
    if (m.role === "assistant" && Array.isArray(m.content)) {
      for (const b of m.content) {
        if (b?.type === "tool_use" && b.input?.command) {
          commands.push(String(b.input.command).split("\n")[0].slice(0, 80));
        }
      }
    }
  }
  const digest = {
    role: "user",
    content: [{
      type: "text",
      text: `[compacted: ${dropped.length} earlier messages folded to fit context window.${commands.length ? ` Commands run: ${commands.slice(-8).join(" ; ")}` : ""}]`,
    }],
  };

  const folded = [current[0], digest, ...current.slice(cut)];
  return {
    messages: folded,
    stage: 2,
    prunedCount: step1.prunedCount + dropped.length,
    savedChars: step1.savedChars,
  };
}
