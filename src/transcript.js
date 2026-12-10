import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * Canonical, provider-neutral editable transcript.
 *
 * Message schema:
 * - { role: "user", content: [{ type: "text", text } | { type: "image", path?, mime?, data? }] }
 * - { role: "assistant", content: [{ type: "text", text } | { type: "thinking", thinking, signature? } | { type: "tool_use", id, name, input }] }
 * - { role: "tool", tool_use_id, name, content: string, is_error?: boolean, out_path?: string }
 *
 * The model can directly read/edit `transcript.json` (or run `gauss ctx prune`).
 * Atomic writes + SHA-256 detection + `transcript.last_good.json` crash rollback
 * ensure malformed edits never brick a session.
 */

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function writeAtomic(file, bytes) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, bytes, { mode: 0o600 });
  renameSync(tmp, file);
  try { chmodSync(file, 0o600); } catch { /* ignore */ }
}

export function estimateMessageChars(msg) {
  if (!msg) return 0;
  const images = Array.isArray(msg.images) ? msg.images.length * 2000 : 0; // images returned by a tool
  if (typeof msg.content === "string") return msg.content.length + images;
  if (Array.isArray(msg.content)) {
    let n = 0;
    for (const part of msg.content) {
      if (!part || typeof part !== "object") continue;
      if (part.type === "text") n += String(part.text || "").length;
      else if (part.type === "thinking") n += String(part.thinking || "").length;
      else if (part.type === "tool_use") n += String(part.name || "").length + JSON.stringify(part.input || {}).length;
      else if (part.type === "image") n += 2000;
    }
    return n;
  }
  return JSON.stringify(msg).length;
}

export function estimateTokens(messages, systemPrompt = "") {
  let chars = String(systemPrompt || "").length;
  for (const m of messages || []) chars += estimateMessageChars(m);
  return Math.ceil(chars / 3.8);
}

export function validateMessages(items) {
  if (!Array.isArray(items)) return "items must be a JSON array";
  for (let i = 0; i < items.length; i++) {
    const m = items[i];
    if (!m || typeof m !== "object" || Array.isArray(m)) return `item[${i}] must be an object`;
    if (!["user", "assistant", "tool"].includes(m.role)) return `item[${i}].role must be user|assistant|tool`;
  }
  return null;
}

export class TranscriptStore {
  constructor(sessionDir) {
    this.sessionDir = sessionDir;
    this.file = join(sessionDir, "transcript.json");
    this.lastGoodFile = join(sessionDir, "transcript.last_good.json");
    this.messages = [];
    this.savedSha = "";
    this.savedLen = 0;
    this.editPending = false;
    this.editCount = 0;
  }

  save({ good = true } = {}) {
    const raw = Buffer.from(`${JSON.stringify({ version: 1, messages: this.messages }, null, 2)}\n`, "utf8");
    writeAtomic(this.file, raw);
    this.savedSha = sha256(raw);
    this.savedLen = this.messages.length;
    if (good && !this.editPending) {
      copyFileSync(this.file, this.lastGoodFile);
      try { chmodSync(this.lastGoodFile, 0o600); } catch { /* ignore */ }
    }
    return raw.length;
  }

  markAccepted() {
    if (this.editPending) {
      this.editPending = false;
      if (existsSync(this.file)) {
        copyFileSync(this.file, this.lastGoodFile);
      }
    }
  }

  loadExisting() {
    if (!existsSync(this.file)) return false;
    try {
      const raw = readFileSync(this.file);
      const parsed = JSON.parse(raw.toString("utf8"));
      const items = Array.isArray(parsed) ? parsed : parsed?.messages;
      const err = validateMessages(items);
      if (err) return false;
      this.messages = items;
      this.savedSha = sha256(raw);
      this.savedLen = items.length;
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Detect if the model (or user) edited `transcript.json` during a turn.
   * Preserves any messages appended after the last save (current turn's assistant + tool results).
   */
  loadIfEdited() {
    if (!existsSync(this.file)) return { edited: false };
    let raw;
    try {
      raw = readFileSync(this.file);
    } catch {
      return { edited: false };
    }
    const nextSha = sha256(raw);
    if (nextSha === this.savedSha) return { edited: false };

    const tail = this.messages.slice(this.savedLen);
    try {
      const parsed = JSON.parse(raw.toString("utf8"));
      const items = Array.isArray(parsed) ? parsed : parsed?.messages;
      const err = validateMessages(items);
      if (err) throw new Error(err);
      const before = this.savedLen;
      this.messages = [...items, ...tail];
      this.savedSha = nextSha;
      this.editPending = true;
      this.editCount += 1;
      const repaired = this.repairToolPairs();
      return {
        edited: true,
        before,
        after: items.length,
        tailKept: tail.length,
        repaired,
        note: `[harness] adopted edited transcript.json (${before} -> ${items.length} items${tail.length ? `, +${tail.length} current-turn items kept` : ""}).`,
      };
    } catch (err) {
      this.savedSha = nextSha;
      return {
        edited: false,
        error: err.message,
        note: `[harness] transcript.json edit ignored (${err.message}); previous transcript kept.`,
      };
    }
  }

  /** Roll back to `transcript.last_good.json` if an edited transcript is rejected by the API. */
  rollbackToLastGood() {
    if (!existsSync(this.lastGoodFile)) return false;
    try {
      const raw = readFileSync(this.lastGoodFile);
      const parsed = JSON.parse(raw.toString("utf8"));
      const items = Array.isArray(parsed) ? parsed : parsed?.messages;
      if (validateMessages(items)) return false;
      this.messages = items;
      this.editPending = false;
      this.save({ good: true });
      return true;
    } catch {
      return false;
    }
  }

  /** Ensure every assistant tool_use has a matching tool result immediately following. */
  repairToolPairs() {
    const out = [];
    let repaired = 0;
    let i = 0;
    while (i < this.messages.length) {
      const msg = this.messages[i];
      out.push(msg);
      i += 1;
      if (msg.role === "assistant" && Array.isArray(msg.content)) {
        const calls = msg.content.filter((b) => b && b.type === "tool_use" && b.id);
        if (calls.length > 0) {
          const seen = new Set();
          while (i < this.messages.length && this.messages[i].role === "tool") {
            const t = this.messages[i];
            if (calls.some((c) => c.id === t.tool_use_id)) {
              seen.add(t.tool_use_id);
              out.push(t);
            }
            i += 1;
          }
          for (const c of calls) {
            if (!seen.has(c.id)) {
              out.push({
                role: "tool",
                tool_use_id: c.id,
                name: c.name || "bash",
                content: "[interrupted: no tool result recorded]",
                is_error: true,
              });
              repaired += 1;
            }
          }
        }
      }
    }
    this.messages = out;
    return repaired;
  }
}
