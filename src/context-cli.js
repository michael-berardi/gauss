import { readFileSync, writeFileSync, renameSync, chmodSync } from "node:fs";
import { compactDeterministic } from "./compact.js";
import { estimateMessageChars, estimateTokens, validateMessages } from "./transcript.js";

/**
 * `gauss ctx` — safe, zero-error context inspection & pruning CLI for models and users.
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

  return { exitCode: 2, output: "Usage: gauss ctx <stat|prune [--keep N] [--min-chars N]|drop <start-end>>" };
}
