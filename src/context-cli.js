import { readFileSync, writeFileSync, renameSync, chmodSync } from "node:fs";
import { dirname } from "node:path";
import { compactDeterministic, compactOverflow } from "./compact.js";
import { estimateMessageChars, estimateTokens, validateMessages } from "./transcript.js";
import { appendArchive, recallSession } from "./ultracompress.js";

/**
 * `gauss ctx` — safe, zero-error context inspection, UltraCompress compaction & recall CLI.
 * Operates on $GAUSS_TRANSCRIPT (or --file <path>) with atomic writes.
 */

function loadTranscriptFile(file) {
  if (!file) throw new Error("No transcript path set (pass --file <path> or run inside a Gauss session with $GAUSS_TRANSCRIPT).");
  const parsed = JSON.parse(readFileSync(file, "utf8"));
  const messages = Array.isArray(parsed) ? parsed : parsed?.messages;
  const err = validateMessages(messages);
  if (err) throw new Error(`Invalid transcript: ${err}`);
  return messages;
}

function saveTranscriptFile(file, messages) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ version: 1, messages }, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
  try { chmodSync(file, 0o600); } catch { /* ignore */ }
}

export function runContextCli(args, env = process.env) {
  const rest = [];
  let file = env.GAUSS_TRANSCRIPT || "";
  for (let i = 0; i < args.length; i++) {
    if ((args[i] === "--file" || args[i] === "-f") && args[i + 1]) {
      file = args[++i];
    } else {
      rest.push(args[i]);
    }
  }

  const sub = rest[0] || "stat";

  if (sub === "recall") {
    if (!file) throw new Error("No transcript path set (pass --file <path> or run inside a Gauss session with $GAUSS_TRANSCRIPT).");
    const queryParts = [];
    let regex = false;
    let role = "";
    let toolName = "";
    let page = 1;
    let perPage = 5;
    for (let i = 1; i < rest.length; i++) {
      const a = rest[i];
      if (a === "--regex") regex = true;
      else if (a === "--role" && rest[i + 1]) role = rest[++i];
      else if (a === "--tool" && rest[i + 1]) toolName = rest[++i];
      else if (a === "--page" && rest[i + 1]) page = Number(rest[++i]) || 1;
      else if (a === "--per-page" && rest[i + 1]) perPage = Number(rest[++i]) || 5;
      else if (a === "--query" && rest[i + 1]) queryParts.push(rest[++i]);
      else queryParts.push(a);
    }
    const query = queryParts.join(" ").trim();
    if (!query) {
      return { exitCode: 2, output: "Usage: gauss ctx recall <query> [--regex] [--role user|assistant|tool] [--tool name] [--page N] [--per-page N]" };
    }
    const res = recallSession(file, query, { regex, role, toolName, page, perPage });
    if (res.hits.length === 0) {
      return { exitCode: 0, output: `recall: 0 hits for "${query}" across ${res.searched} message(s) (${res.archiveCount} archived)` };
    }
    const lines = [
      `recall: ${res.total} hit(s) for "${query}" (page ${res.page}/${res.pageCount}, searched ${res.searched} msgs, ${res.archiveCount} archived)`,
    ];
    for (const h of res.hits) {
      const tag = h.name ? `${h.role}(${h.name})` : h.role;
      lines.push(`--- [${h.source}#${h.index}] ${tag} (score ${h.score}) ---
${h.snippet}`);
    }
    return { exitCode: 0, output: lines.join("\n") };
  }

  const messages = loadTranscriptFile(file);

  if (sub === "stat") {
    const est = estimateTokens(messages);
    const lines = [`transcript: ${file} (${messages.length} messages, ~${est} tokens)`];
    messages.forEach((m, idx) => {
      const chars = estimateMessageChars(m);
      const tag = m.role === "tool" ? `tool(${m.name || "bash"}${m.is_error ? "!" : ""})` : m.role;
      let preview = "";
      if (typeof m.content === "string") preview = m.content.split("\n")[0].slice(0, 60);
      else if (Array.isArray(m.content)) {
        const t = m.content.find((b) => b?.type === "text")?.text
          || m.content.find((b) => b?.type === "tool_use")?.input?.command
          || "";
        preview = String(t).split("\n")[0].slice(0, 60);
      }
      lines.push(`  [${idx}] ${tag.padEnd(12)} ${String(chars).padStart(7)}c  ${preview}`);
    });
    return { exitCode: 0, output: lines.join("\n") };
  }

  if (sub === "prune") {
    const keepIdx = rest.indexOf("--keep");
    const keepRecent = keepIdx >= 0 && rest[keepIdx + 1] ? Math.max(2, Number(rest[keepIdx + 1])) : 4;
    const minIdx = rest.indexOf("--min-chars");
    const minToolChars = minIdx >= 0 && rest[minIdx + 1] ? Number(rest[minIdx + 1]) : 300;
    const res = compactDeterministic(messages, { keepRecent, minToolChars });
    if (res.prunedCount > 0) {
      saveTranscriptFile(file, res.messages);
    }
    return {
      exitCode: 0,
      output: `pruned ${res.prunedCount} item(s), saved ~${res.savedChars} chars (new est ~${estimateTokens(res.messages)} tokens)`,
    };
  }

  if (sub === "compact") {
    const keepIdx = rest.indexOf("--keep");
    const keepRecent = keepIdx >= 0 && rest[keepIdx + 1] ? Math.max(2, Number(rest[keepIdx + 1])) : 6;
    const targetIdx = rest.indexOf("--target");
    const before = estimateTokens(messages);
    const targetTokens = targetIdx >= 0 && rest[targetIdx + 1]
      ? Math.max(200, Number(rest[targetIdx + 1]))
      : Math.max(400, Math.floor(before * 0.5));
    const res = compactOverflow(messages, { targetTokens, keepRecent, recallHint: true });
    if (res.prunedCount > 0) {
      if (res.foldedMessages?.length) appendArchive(dirname(file), res.foldedMessages);
      saveTranscriptFile(file, res.messages);
    }
    return {
      exitCode: 0,
      output: `compacted ${res.prunedCount} item(s) via UltraCompress (stage ${res.stage}), saved ~${res.savedChars} chars (~${before} -> ~${estimateTokens(res.messages)} tokens)`,
    };
  }

  if (sub === "drop") {
    const range = rest[1] || "";
    const match = /^(\d+)(?:-(\d+))?$/.exec(range);
    if (!match) {
      return { exitCode: 2, output: "Usage: gauss ctx drop <index|start-end>" };
    }
    const start = Number(match[1]);
    const end = match[2] !== undefined ? Number(match[2]) : start;
    if (start < 1 || end >= messages.length || start > end) {
      return { exitCode: 2, output: `Invalid range ${range} (index 0 is initial task; valid 1..${Math.max(1, messages.length - 1)})` };
    }
    const next = messages.filter((_, idx) => idx < start || idx > end);
    saveTranscriptFile(file, next);
    return {
      exitCode: 0,
      output: `dropped messages ${start}..${end} (${messages.length} -> ${next.length} items)`,
    };
  }

  return { exitCode: 2, output: "Usage: gauss ctx <stat|prune [--keep N] [--min-chars N]|compact [--target N] [--keep N]|recall <query>|drop <start-end>>" };
}
