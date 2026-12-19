import { createHash } from "node:crypto";
import {
  chmodSync, constants, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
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
  try {
    writeFileSync(tmp, bytes, { mode: 0o600 });
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true }); // a full disk must not also collect half-written copies
    throw err;
  }
  try { chmodSync(file, 0o600); } catch { /* ignore */ }
}

/**
 * Identifies one state of a file without reading it; any write changes its change time. "" where the filesystem keeps whole
 * milliseconds or coarser: an edit right after a save could go unseen there, so the content is compared instead.
 */
function fileStamp(file) {
  try {
    const s = statSync(file, { bigint: true });
    return s.ctimeNs % 1_000_000n === 0n ? "" : `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
  } catch {
    return "";
  }
}

/** Copy a file; on filesystems that can share blocks (APFS, Btrfs, XFS) this takes no time whatever its size. */
function cloneFile(from, to) {
  copyFileSync(from, to, constants.COPYFILE_FICLONE);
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

// Harness notes can change the last message's content while the provider judges an edit.
function copyTailMessage(m) {
  return Array.isArray(m.content) ? { ...m, content: m.content.slice() } : { ...m };
}

export class TranscriptStore {
  constructor(sessionDir) {
    this.sessionDir = sessionDir;
    this.file = join(sessionDir, "transcript.json");
    this.lastGoodFile = join(sessionDir, "transcript.last_good.json");
    this.messages = [];
    this.savedSha = "";
    this.savedStamp = "";
    this.savedLen = 0;
    this._version = 0;
    this._savedVersion = -1;
    this.savedMessages = null;
    this.goodSha = "";
    this.rollbackTail = [];
    this.editPending = false;
    this.editCount = 0;
  }

  // Operator messages arriving while an edit awaits validation also belong to the unedited conversation.
  appendUser(message) {
    this.messages.push(message);
    this.markDirty();
    if (this.editPending) this.rollbackTail.push(copyTailMessage(message));
  }

  removeUser(message) {
    const remove = (messages) => {
      let index = messages.lastIndexOf(message);
      if (index < 0) index = messages.findLastIndex((m) => m.role === "user" && m.timestamp === message.timestamp);
      if (index >= 0) messages.splice(index, 1);
    };
    remove(this.messages);
    this.markDirty();
    if (this.editPending) remove(this.rollbackTail);
  }

  // The agent appends or replaces messages, marking the few in-place edits explicitly.
  // Public save() also checks the bytes: hosts can mutate arbitrary nested content.
  markDirty() {
    this._version += 1;
  }

  canSkipSave({ good = true } = {}) {
    return this._version === this._savedVersion
      && this.messages === this.savedMessages && this.messages.length === this.savedLen
      && (!good || this.editPending || (this.goodSha === this.savedSha && existsSync(this.lastGoodFile)))
      && existsSync(this.file);
  }

  save({ good = true } = {}) {
    const raw = Buffer.from(`${JSON.stringify({ version: 1, messages: this.messages }, null, 2)}\n`, "utf8");
    const sha = sha256(raw);
    const changed = sha !== this.savedSha || !existsSync(this.file);
    if (changed) {
      writeAtomic(this.file, raw);
      this.savedSha = sha;
      this.savedStamp = fileStamp(this.file);
    }
    // On a no-op leave the stamp alone: an external edit must still be seen by loadIfEdited().
    this.savedMessages = this.messages;
    this._savedVersion = this._version;
    this.savedLen = this.messages.length;
    if (good && !this.editPending && (this.goodSha !== sha || !existsSync(this.lastGoodFile))) {
      // When promoting an earlier save, the file could already contain another (unseen) external edit.
      if (changed) cloneFile(this.file, this.lastGoodFile);
      else writeAtomic(this.lastGoodFile, raw);
      this.goodSha = sha;
      try { chmodSync(this.lastGoodFile, 0o600); } catch { /* ignore */ }
    }
    return raw.length;
  }

  markAccepted({ deferBackup = false } = {}) {
    if (this.editPending) {
      this.editPending = false;
      this.rollbackTail = [];
      if (!deferBackup && existsSync(this.file)) {
        cloneFile(this.file, this.lastGoodFile);
        this.goodSha = this.savedSha;
      }
    }
  }

  loadExisting() {
    if (!existsSync(this.file)) return false;
    try {
      const stamp = fileStamp(this.file);
      const raw = readFileSync(this.file);
      const parsed = JSON.parse(raw.toString("utf8"));
      const items = Array.isArray(parsed) ? parsed : parsed?.messages;
      const err = validateMessages(items);
      if (err) return false;
      this.messages = items;
      this.savedSha = sha256(raw);
      this.savedStamp = stamp;
      this.savedLen = items.length;
      this.savedMessages = this.messages;
      this._savedVersion = this._version;
      this.markAccepted({ deferBackup: true });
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
    const stamp = fileStamp(this.file);
    if (stamp && stamp === this.savedStamp) return { edited: false };
    if (!existsSync(this.file)) return { edited: false };
    let raw;
    try {
      raw = readFileSync(this.file);
    } catch {
      return { edited: false };
    }
    const nextSha = sha256(raw);
    this.savedStamp = stamp;
    if (nextSha === this.savedSha) return { edited: false };

    const tail = this.messages.slice(this.savedLen);
    try {
      const parsed = JSON.parse(raw.toString("utf8"));
      const items = Array.isArray(parsed) ? parsed : parsed?.messages;
      const err = validateMessages(items);
      if (err) throw new Error(err);
      const before = this.savedLen;
      // The edit may remove the calls themselves. Pair repair then drops their results,
      // and saving the candidate advances savedLen. Keep the original tail until accepted.
      if (!this.editPending) this.rollbackTail = tail.map(copyTailMessage);
      this.messages = [...items, ...tail];
      this.markDirty();
      this.savedLen = items.length;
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
      this.markDirty();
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
      this.messages = items.concat(this.rollbackTail);
      this.repairToolPairs();
      this.markAccepted({ deferBackup: true });
      this.save({ good: true });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Ensure every assistant tool_use has its tool result right after it, and no result stands without its call: providers
   * refuse a conversation with either. A result that got separated (a message steered in between) is moved back.
   */
  repairToolPairs() {
    const src = this.messages;
    const out = [];
    let repaired = 0;
    let i = 0;
    while (i < src.length) {
      const msg = src[i];
      i += 1;
      if (msg.role === "tool") { repaired += 1; continue; } // its call is gone
      out.push(msg);
      if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
      const open = msg.content.filter((b) => b && b.type === "tool_use" && b.id);
      if (!open.length) continue;
      const later = []; // what the user said before the next reply
      for (; i < src.length && src[i].role !== "assistant"; i++) {
        const m = src[i];
        if (m.role !== "tool") { later.push(m); continue; }
        const call = open.findIndex((c) => c.id === m.tool_use_id);
        if (call < 0) { repaired += 1; continue; } // another call's result, or a second one for this call
        open.splice(call, 1);
        if (later.length) repaired += 1;
        out.push(m);
      }
      for (const c of open) {
        out.push({
          role: "tool",
          tool_use_id: c.id,
          name: c.name || "bash",
          content: "[interrupted: no tool result recorded]",
          is_error: true,
        });
        repaired += 1;
      }
      out.push(...later);
    }
    if (repaired) this.messages = out;
    return repaired;
  }
}
