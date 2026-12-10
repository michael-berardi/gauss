import { closeSync, constants, fstatSync, lstatSync, openSync, writeSync } from "node:fs";
import { isAbsolute } from "node:path";
import { randomBytes } from "node:crypto";

/**
 * Optional publisher for the harness-neutral UI transcript contract (`ultraterm.transcript/1`).
 * Active only when the launcher exports ULTRATERM_UI_TRANSCRIPT_FILE + ULTRATERM_UI_SESSION_ID.
 * Append-only JSONL, exclusive create, 0600, never through a symlink. Inert otherwise.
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

export function openUiTranscript({ env = process.env, cwd = process.cwd() } = {}) {
  const file = env.ULTRATERM_UI_TRANSCRIPT_FILE;
  const id = env.ULTRATERM_UI_SESSION_ID;
  if (!file || !id || !isAbsolute(file) || !file.endsWith(".jsonl") || !/^[0-9a-f-]{36}$/i.test(id)) return null;
  let fd;
  try {
    fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_APPEND | (constants.O_NOFOLLOW || 0), 0o600);
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || lstatSync(file).isSymbolicLink()) {
      closeSync(fd);
      return null;
    }
  } catch {
    if (fd !== undefined) try { closeSync(fd); } catch { /* ignore */ }
    return null;
  }

  let lastId = null;
  let broken = false;
  const write = (row) => {
    if (broken) return;
    try {
      writeSync(fd, `${JSON.stringify(row)}\n`);
    } catch {
      broken = true;
    }
  };
  write({ type: "session", version: 3, id, cwd });

  const message = (msg) => {
    const rowId = randomBytes(6).toString("hex");
    write({ type: "message", id: rowId, parentId: lastId, message: { ...msg, timestamp: Date.now() } });
    lastId = rowId;
  };

  return {
    file,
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
}
