import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { isAbsolute } from "node:path";
import { randomBytes } from "node:crypto";

/**
 * Optional publisher for the harness-neutral UI transcript contract (`ultraterm.transcript/1`).
 * Active only when the launcher exports ULTRATERM_UI_TRANSCRIPT_FILE + ULTRATERM_UI_SESSION_ID.
 * Append-only JSONL, 0600, never through a symlink. Inert otherwise. The header names the saved conversation: a terminal that
 * is opened again with it goes on in the same file; another conversation replaces the file as a whole.
 */

const MAX_TEXT = 262144;
export const UI_ENV_KEYS = Object.freeze(["ULTRATERM_UI_TRANSCRIPT_FILE", "ULTRATERM_UI_SESSION_ID", "ULTRATERM_MAIN_SCREEN"]);

function cut(text) {
  const s = String(text ?? "");
  return s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT)}\n[truncated]` : s;
}

function cutArgs(obj) {
  if (!obj || typeof obj !== "object") return {};
  const out = {};
  for (const [k, v] of Object.entries(obj)) out[k] = typeof v === "string" ? cut(v) : v;
  return out;
}

/** What an existing file holds when it can go on: the same terminal, the same conversation, no line cut in half. */
function sameChat(file, id, conversationId) {
  if (!conversationId) return null;
  try {
    const st = lstatSync(file);
    if (!st.isFile() || st.nlink !== 1) return null;
    const body = readFileSync(file, "utf8");
    const rows = body.trimEnd().split("\n");
    const head = JSON.parse(rows[0]);
    if (head.id !== id || head.conversationId !== conversationId || !body.endsWith("\n")) return null;
    const last = rows.length > 1 ? JSON.parse(rows[rows.length - 1]) : null;
    return { lastId: last?.id ?? null, cut: Boolean(last && !last.message?.stopReason) };
  } catch {
    return null;
  }
}

export function openUiTranscript({ env = process.env, cwd = process.cwd(), conversationId = "", messages = [] } = {}) {
  const file = env.ULTRATERM_UI_TRANSCRIPT_FILE;
  const id = env.ULTRATERM_UI_SESSION_ID;
  if (!file || !id || !isAbsolute(file) || !file.endsWith(".jsonl") || !/^[0-9a-f-]{36}$/i.test(id)) return null;
  let fd;
  let lastId = null;
  let broken = false;
  let ended = true;
  const open = (path, flags) => {
    const opened = openSync(path, constants.O_WRONLY | constants.O_APPEND | (constants.O_NOFOLLOW || 0) | flags, 0o600);
    const st = fstatSync(opened);
    if (st.isFile() && st.nlink === 1) return opened;
    closeSync(opened);
    throw new Error("not a file of its own");
  };
  const write = (row) => {
    if (broken) return;
    try {
      writeSync(fd, `${JSON.stringify(row)}\n`);
    } catch {
      broken = true;
    }
  };
  /** Writes the file from the start beside the old one, then puts it in its place. */
  const restart = ({ conversationId: chat = "", messages: past = [] } = {}) => {
    const fresh = `${file}.${process.pid}.new`;
    const before = fd;
    fd = undefined;
    try {
      rmSync(fresh, { force: true });
      fd = open(fresh, constants.O_CREAT | constants.O_EXCL);
      broken = false;
      ended = true;
      lastId = null;
      write({ type: "session", version: 3, id, cwd, ...(chat ? { conversationId: chat } : {}) });
      for (const m of past) replay(m);
      // A turn that was cut off is not running any more.
      if (!ended) ui.end("aborted");
      if (broken) throw new Error("not written");
      renameSync(fresh, file);
    } catch {
      broken = true;
      if (fd !== undefined) try { closeSync(fd); } catch { /* ignore */ }
      fd = undefined;
      rmSync(fresh, { force: true });
    }
    if (before !== undefined) try { closeSync(before); } catch { /* ignore */ }
    return !broken;
  };

  const message = (msg) => {
    const rowId = randomBytes(6).toString("hex");
    write({ type: "message", id: rowId, parentId: lastId, message: { ...msg, timestamp: Date.now() } });
    lastId = rowId;
    ended = Boolean(msg.stopReason);
  };

  const ui = {
    file,
    restart,
    user(text) {
      message({ role: "user", content: cut(text) });
    },
    /** Publish one assistant response (text + tool calls); `final` marks the turn end. */
    assistant(content, { stopReason } = {}) {
      const parts = [];
      for (const b of Array.isArray(content) ? content : []) {
        if (b?.type === "text" && b.text) parts.push({ type: "text", text: cut(b.text) });
        else if (b?.type === "tool_use") parts.push({ type: "toolCall", id: b.id, name: b.name, arguments: cutArgs(b.input) });
      }
      if (parts.length === 0 && !stopReason) return;
      message({ role: "assistant", content: parts, ...(stopReason ? { stopReason } : {}) });
    },
    toolResult({ id: callId, name, text, isError }) {
      message({ role: "toolResult", toolCallId: callId, toolName: name, isError: Boolean(isError), content: [{ type: "text", text: cut(text) }] });
    },
    end(stopReason, errorMessage) {
      message({ role: "assistant", content: [], stopReason, ...(errorMessage ? { errorMessage: cut(errorMessage) } : {}) });
    },
    close() {
      try { closeSync(fd); } catch { /* ignore */ }
    },
  };

  /** One saved message as rows. A tool result is a message of its own, or a part of a user message. */
  const replay = (m) => {
    const blocks = Array.isArray(m?.content) ? m.content : m?.content ? [{ type: "text", text: String(m.content) }] : [];
    const text = blocks.filter((b) => b?.type === "text").map((b) => b.text).join("\n");
    if (m?.role === "assistant") {
      ui.assistant(blocks);
      if (!blocks.some((b) => b?.type === "tool_use")) ui.end("stop");
      return;
    }
    if (m?.role === "tool") {
      ui.toolResult({ id: m.tool_use_id, name: m.name || "bash", text, isError: m.is_error });
      return;
    }
    // Gauss wrote these, not the user.
    if (m?.role !== "user" || m.interrupted || /^\[(finish guard|output limit)\]/.test(text)) return;
    for (const b of blocks) {
      if (b?.type !== "tool_result") continue;
      const out = Array.isArray(b.content) ? b.content.map((c) => c?.text ?? "").join("") : String(b.content ?? "");
      ui.toolResult({ id: b.tool_use_id, name: b.name || "bash", text: out, isError: b.is_error });
    }
    if (text) ui.user(text);
  };

  const known = sameChat(file, id, conversationId);
  if (known) {
    try {
      fd = open(file, 0);
      lastId = known.lastId;
      // Nothing ended the last turn, so it was cut off and is not running any more.
      if (known.cut) ui.end("aborted");
      return ui;
    } catch { /* write it again */ }
  }
  return restart({ conversationId, messages }) ? ui : null;
}
