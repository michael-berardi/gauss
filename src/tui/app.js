import { emitKeypressEvents } from "node:readline";
import { PassThrough } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { createMarkdown } from "./markdown.js";
import { classifyBashCall } from "./shell-summary.js";
import { hasTodoPlan, renderTodoPanelRows } from "./todo-panel.js";
import { hasActiveUsapRuns, renderUsapPanelRows, usapVisualSignature } from "./usap-panel.js";
import { normalizeHubAction, normalizeUsapDispatchInput } from "../usap.js";
import {
  cleanRow, createPalette, cut, fitSegs, fmtElapsed, fmtTokens, oneLine, paint, physRows, segWidth, strWidth, wrapSegs,
} from "./term.js";

/**
 * Gauss terminal UI (main screen, so terminal hosts can read and scroll it).
 *
 * Layout, top to bottom:
 *   scrollback   committed history: header, user messages on a raised band, Markdown replies, collapsed step rows
 *   live region  redrawn in place: streaming line, active tool burst ("◆ Running …" / "◆ Working · …" / "◆ Thinking · …")
 *   band         ◆ model · effort · status ━━━━──── ◫ 3%/200k · 1.2M tok · 95% cache · $0.12
 *   composer     ╰─  Message
 *
 * Rendering is coalesced (≤30 fps) and never awaited by the agent loop, so model streaming is never slowed.
 */

export const SLASH_COMMANDS = Object.freeze([
  ["/help", "show commands and keys"],
  ["/new", "start a new session"],
  ["/resume", "resume a saved session: /resume [id]"],
  ["/model", "list models for your sign-in, or switch: /model [<provider>] <model> [effort]"],
  ["/thinking", "set thinking effort: /thinking [off|minimal|low|medium|high|xhigh|max]"],
  ["/login", "sign in with ChatGPT (GPT models on your ChatGPT plan)"],
  ["/logout", "sign out of ChatGPT"],
  ["/session", "show session info, usage and transcript path"],
  ["/context", "context, cache, account and transcript path"],
  ["/compact", "deterministic compaction now (no model call)"],
  ["/copy", "copy the last assistant reply to the clipboard"],
  ["/undo", "restore the workspace to the previous turn"],
  ["/export", "export the conversation to Markdown"],
  ["/update", "check for or install a Gauss update"],
  ["/clear", "clear the current conversation"],
  ["/quit", "exit"],
]);

export const THINKING_LEVELS = Object.freeze(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

/** How long Backspace/Delete must be held before the whole input clears (1.3 s). */
export const HOLD_DELETE_CLEAR_MS = 1300;
const HOLD_DELETE_GAP_MS = 200;

const FRAME_MS = 33;
/** History entries kept for replay after a resize; the oldest are dropped LOG_TRIM_BATCH at a time past the limit. */
const LOG_MAX = 4000;
const LOG_TRIM_BATCH = 500;
/** While a window edge is dragged, redraw when it rests: every step would replay the whole conversation. */
const RESIZE_REST_MS = 80;
/** How long a lone Esc waits to be told apart from an escape sequence (node's default is half a second). */
const ESC_TIMEOUT_MS = 50;
/** Short hold for a trailing partial escape prefix across raw input chunks before flushing to readline. */
const ESC_FILTER_TIMEOUT_MS = 20;
const SGR_MOUSE_RE = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/;
const PRIVATE_CSI_COMPLETE_RE = /^\x1b\[[<=>?][0-9;:]*[\x20-\x2f]*[\x40-\x7e]/;
const PRIVATE_CSI_PREFIX_RE = /^\x1b\[[<=>?][0-9;:]*[\x20-\x2f]*$/;
const PRIVATE_CSI_MALFORMED_RE = /^\x1b\[[<=>?][0-9;:]*[\x20-\x2f]*/;
const URXVT_MOUSE_COMPLETE_RE = /^\x1b\[(\d+);(\d+);(\d+)M/;
const URXVT_MOUSE_PREFIX_RE = /^\x1b\[\d+(?:;\d*(?:;\d*)?)?$/;
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;
const PASTE_CHIP_RE = /\[paste #(\d+) (?:\+\d+ lines|\d+ chars)\]/g;
const PASTE_LARGE_CHARS = 400;

function plural(n, singular, suffix = "s") {
  return n === 1 ? `1 ${singular}` : `${n} ${singular}${suffix}`;
}

function cmdDisplay(cmd) {
  const info = classifyBashCall({ command: cmd });
  return { head: info.displayHead || oneLine(cmd), more: info.extraLines || 0 };
}

export function errorLine(output, meta = null) {
  if (meta?.timedOut === true) {
    const s = Number(meta.timeoutS);
    return Number.isFinite(s) && s > 0 ? `timed out after ${s}s` : "timed out";
  }
  const rawLines = String(output || "").split(/[\r\n]+/).map((l) => l.trim()).filter(Boolean);
  // Only inspect trailing harness footer lines when timedOut wasn't explicitly false, so earlier stdout text never masquerades as a timeout.
  if (meta?.timedOut !== false) {
    for (let i = rawLines.length - 1; i >= 0; i--) {
      const ln = rawLines[i];
      if (/^\[(?:meter\b|timeout_s\b|a background process\b|tool deadline\b)/.test(ln)) continue;
      const tm = /^\[timeout\s+(\d+(?:\.\d+)?)s\s+·\s+killed\b/.exec(ln);
      if (tm) return `timed out after ${tm[1]}s`;
      break;
    }
  }
  const lines = rawLines.filter((l) => !/^\[(exit \d+|timeout|timeout_s\b|tool deadline\b|cancelled|meter\b|a background process\b)/.test(l));
  return oneLine(lines.at(-1) || "");
}

function usapRecoveryKey(args, fallbackId, fallbackCmd) {
  const obj = args && typeof args === "object" && !Array.isArray(args) ? args : null;
  if (obj) {
    const rawAct = String(obj.action ?? obj.op ?? "").trim().toLowerCase();
    if (rawAct) {
      const act = normalizeHubAction(rawAct) || rawAct;
      const rid = obj.runId ? ` ${String(obj.runId).trim()}` : "";
      return `usap_subagents:${act}${rid}`;
    }
    const goal = oneLine(String(obj.goal || "")).toLowerCase();
    if (goal) {
      return `usap_subagents:goal:${goal.slice(0, 240)}`;
    }
  }
  return `usap_subagents:${fallbackId || fallbackCmd || "call"}`;
}

/** Pure semantic description of a tool burst, shared by live and committed rendering. */
function classifyBurstCall(c) {
  const info = classifyBashCall(c);
  if (c?.name === "todo") {
    const m = /^todo\s+([a-z_-]+)/i.exec(String(c.command || "").trim());
    return { ...info, commandKey: m ? `todo ${m[1].toLowerCase()}` : "todo" };
  }
  if (c?.name === "usap_subagents") {
    return { ...info, commandKey: c.recoveryKey || `usap_subagents:${c.id || c.command || "call"}` };
  }
  if (c?.name === "usap_hub") {
    const cmd = String(c.command || "").trim();
    const m = /^usap_hub\s+([a-z_?-]+)(?:\s+(\S+))?/i.exec(cmd);
    if (m) {
      const rawAct = m[1].toLowerCase();
      const act = normalizeHubAction(rawAct) || rawAct;
      const runPart = m[2] ? ` ${m[2]}` : "";
      return { ...info, commandKey: `usap_hub ${act}${runPart}` };
    }
    return { ...info, commandKey: "usap_hub" };
  }
  return info;
}

export function burstSummary(burst) {
  const calls = burst.calls || [];
  const infos = calls.map((c) => classifyBurstCall(c));
  const latestPassByKey = new Map();
  calls.forEach((c, idx) => {
    const info = infos[idx];
    const effectiveError = Boolean(c.isError && !info.isGrepNoMatch);
    if (c.done && !effectiveError && !c.cancelled && info.commandKey) {
      latestPassByKey.set(info.commandKey, idx);
    }
  });

  const failed = [];
  const recovered = [];
  const cancelled = [];
  const running = [];
  const filesSet = new Set();
  let fileCalls = 0;
  let commands = 0;
  let explored = 0;

  calls.forEach((c, idx) => {
    const info = infos[idx];
    if (info.category === "file") {
      fileCalls += 1;
      if (info.mutatedPath) filesSet.add(info.mutatedPath);
    } else if (info.category === "explore") {
      explored += 1;
    } else {
      commands += 1;
    }
    if (!c.done) {
      running.push(c);
    } else if (c.cancelled) {
      cancelled.push(c);
    } else if (c.isError && !info.isGrepNoMatch) {
      const passIdx = info.commandKey ? latestPassByKey.get(info.commandKey) : undefined;
      if (passIdx !== undefined && passIdx > idx) recovered.push(c);
      else failed.push(c);
    }
  });

  const total = calls.length;
  const items = [];
  const allCommands = total > 0 && commands === total && explored === 0 && fileCalls === 0;
  const allExplored = total > 0 && explored === total && commands === 0 && fileCalls === 0;
  const allFiles = total > 0 && fileCalls === total && commands === 0 && explored === 0;

  if (allCommands) {
    items.push({ text: plural(total, "step"), prio: 4, kind: "steps" });
  } else if (allExplored) {
    items.push({ text: `${explored} explored`, prio: 4, kind: "explored" });
  } else if (allFiles) {
    items.push({ text: plural(Math.max(1, filesSet.size || fileCalls), "file"), prio: 2, kind: "files" });
  } else if (total > 0) {
    items.push({ text: plural(total, "step"), prio: 4, kind: "steps" });
    if (filesSet.size > 0 || fileCalls > 0) {
      items.push({ text: plural(Math.max(1, filesSet.size || fileCalls), "file"), prio: 2, kind: "files" });
    }
  }

  if (failed.length > 0) {
    items.push({ text: `${failed.length} failed`, prio: 1, kind: "failed" });
  } else if (recovered.length > 0) {
    items.push({ text: `${recovered.length} recovered`, prio: 6, kind: "recovered" });
  }

  if (!allCommands && !allExplored && !allFiles) {
    if (commands > 0) items.push({ text: plural(commands, "command"), prio: 3, kind: "commands" });
    if (explored > 0) items.push({ text: `${explored} explored`, prio: 5, kind: "explored" });
  }

  return {
    parts: items.map((x) => x.text),
    items,
    failed,
    recovered,
    cancelled,
    running,
    files: filesSet.size || fileCalls,
    commands,
    explored,
    infos,
  };
}

function joinSegGroups(groups, sepText, sepStyle) {
  const out = [];
  for (let i = 0; i < groups.length; i++) {
    if (i > 0) out.push([sepText, sepStyle]);
    out.push(...groups[i]);
  }
  return out;
}

let segmenter = null;

/** The characters on both sides of `pos` as the user sees them: an emoji or an accented letter is one, however long it is. */
function graphemeBounds(text, pos) {
  segmenter ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
  const segs = segmenter.segment(text);
  const before = pos > 0 ? segs.containing(pos - 1) : null;
  const after = pos < text.length ? segs.containing(pos) : null;
  return { prev: before ? before.index : 0, next: after ? after.index + after.segment.length : text.length };
}

export class GaussTui {
  constructor({ input, output, env = process.env, model = {}, now = () => Date.now(), onSubmit, onInterrupt, onExit }) {
    this.input = input;
    this.output = output;
    this.env = env;
    this.P = createPalette(env, { color: Boolean(output.isTTY) });
    this.md = createMarkdown(this.P);
    this.live = Boolean(output.isTTY && input.isTTY);
    this.model = model; // { name, effort, usage(), status }
    this.onSubmit = onSubmit;
    this.onInterrupt = onInterrupt;
    this.onExit = onExit;

    this.pending = []; // committed rows waiting to be written (strings)
    this.log = []; // re-renderable history: {fn(width) => rows} | {md: line}; replayed when the width changes
    this.lastBlock = "none";
    this.lastCommittedBlank = false;

    // exact physical live-region geometry at the width last drawn
    this.drawnCols = 0;
    this.lastHeight = 0;
    this.liveRows = 0;
    this.livePhysRows = 0;
    this.liveWidths = [];
    this.cursorRow = 0;
    this.cursorPhysRow = 0;
    this._lastLiveFrameKey = "";

    this.renderTimer = null;
    this.resizeTimer = null;
    this.lastResize = 0;
    this.tickTimer = null;
    this.usapTickTimer = null;
    this.closed = false;

    // turn state
    this.busy = false;
    this.phase = "ready"; // ready | thinking | writing | tools | complete | error | stopped
    this.turnStarted = 0;
    this.lastElapsed = 0;
    this.stepNo = 0;
    this.textBuf = "";
    this.burst = null;
    this.queue = [];

    // editor state
    this.buf = "";
    this.cur = 0;
    this.history = [];
    this.histIdx = -1;
    this.draft = null; // what was being typed when history was opened
    this.pasting = false;
    this.pasteBuf = "";
    this.pastes = new Map();
    this.pasteSeq = 0;
    this.now = now;
    this.lastCtrlC = 0;
    this.holdDeleteKey = null;
    this.holdDeleteStart = undefined;
    this.lastDeleteAt = undefined;
    this.holdDeleteCleared = false;
    this.hint = "";
    this.modelChoices = null; // [{ id, name, efforts }] for /model completion, filled by the session
    this.updateNotice = null; // { current, latest, action } shown above the band when a newer release exists
    this.todoState = null; // { phases: [{ title, items: [{ text, status, reason? }] }] }
    this.todoExpanded = false;
    this.usapRuns = [];
    this.usapExpanded = false;
    this._usapSig = "";
    this.mouseEnabled = env?.GAUSS_NO_MOUSE !== "1";
    this.unfocused = false;
    this.lastUsapRowSpan = null; // { startRow, endRow } in 1-based terminal rows
    this.lastTodoRowSpan = null; // { startRow, endRow } in 1-based terminal rows
    this.lastBurstSpans = []; // [{ logIndex, startRow, endRow }] in 1-based terminal rows
    this.viewportScrollTop = 0; // monotonic physical scrollback offset since last full-screen clear
    this._burstLayoutCache = null; // { width, burstRev, committedPhys, entries: [{ entry, startOffset, lineCount }] }
    this._logRevision = 0;
    this._burstRev = 0; // bumped whenever a committed burst expands or collapses
    this._logSeq = 0; // sequence number of the next history entry: logIndex = entry._seq - log[0]._seq
    this._keyStream = null;
    this._decoder = null;
    this._escBuf = "";
    this._escTimer = null;
    this._sgrFallback = "";
    // Selection list (Pi's selector pattern): a titled, filterable list shown under the composer.
    // Typing filters, Up/Down move, Enter picks, Esc cancels. The composer is untouched while it is open.
    this.picker = null; // { title, items: [{ label, detail, value }], query, index, resolve }
  }

  // ---- geometry ------------------------------------------------------------------------------
  get cols() { return Math.max(1, Math.floor(this.output.columns || 100)); }
  /** Leave 1 spare column on panes >= 20 cols so rows never trigger right-margin autowrap. */
  get width() { const c = this.cols; return c >= 20 ? c - 1 : c; }
  get height() { return Math.max(4, Math.floor(this.output.rows || 40)); }

  // ---- lifecycle -----------------------------------------------------------------------------
  start(headerInfo) {
    if (this.live) {
      // Intercept mouse and private CSI reports before Node's readline keypress parser sees them:
      // readline splits `\x1b[<0;col;rowM` after `\x1b[<` and leaks `0;col;rowM` as literal text.
      this._decoder = new StringDecoder("utf8");
      this._escBuf = "";
      this._keyStream = new PassThrough();
      emitKeypressEvents(this._keyStream, { escapeCodeTimeout: ESC_TIMEOUT_MS });
      this.input.setRawMode?.(true);
      this.input.resume();
      this.output.write(this.mouseEnabled ? "\x1b[?2004h\x1b[?1004h\x1b[?1000h\x1b[?1006h" : "\x1b[?2004h\x1b[?1004h");
      this._onKey = (s, k) => this.key(s, k);
      this._keyStream.on("keypress", this._onKey);
      this._onData = (chunk) => this._feedInput(chunk);
      this.input.on("data", this._onData);
      this._onResize = () => this.resize();
      this.output.on("resize", this._onResize);
      // However the process ends, the terminal is not left pasting in brackets or without a cursor.
      this._onProcessExit = () => { if (!this.closed) this.output.write(this.mouseEnabled ? "\x1b[?1006l\x1b[?1000l\x1b[?1004l\x1b[?2004l\x1b[?25h" : "\x1b[?1004l\x1b[?2004l\x1b[?25h"); };
      process.once("exit", this._onProcessExit);
    }
    this.header(headerInfo);
    this.render(true);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.renderTimer);
    clearTimeout(this.resizeTimer);
    this.resizeTimer = null;
    clearTimeout(this._escTimer);
    this._escTimer = null;
    this._escBuf = "";
    this._sgrFallback = "";
    clearInterval(this.tickTimer);
    clearInterval(this.usapTickTimer);
    this.usapTickTimer = null;
    if (this.live) {
      process.off("exit", this._onProcessExit);
      this.flush({ final: true });
      this.input.off("data", this._onData);
      this._keyStream?.off("keypress", this._onKey);
      this._keyStream?.end();
      this._keyStream = null;
      this.output.off("resize", this._onResize);
      this.output.write(this.mouseEnabled ? "\x1b[?1006l\x1b[?1000l\x1b[?1004l\x1b[?2004l\x1b[?25h" : "\x1b[?1004l\x1b[?2004l\x1b[?25h");
      try { this.input.setRawMode?.(false); } catch { /* ignore */ }
      this.input.pause();
    } else {
      this.flush({ final: true });
    }
  }

  // ---- committed output ----------------------------------------------------------------------
  _paintRow(r, w) {
    if (Array.isArray(r)) {
      const clamped = fitSegs(r, w, this.P.dim);
      return { text: paint(clamped), blank: segWidth(clamped) === 0 };
    }
    const text = String(r);
    return { text, blank: text.replace(ANSI_RE, "").trim() === "" };
  }

  /** Commit a block rendered by `fn(width)`; it is replayed at the new width after a resize. */
  commit(fn) {
    const w = this.width;
    const rows = fn(w);
    for (const r of rows) {
      const p = this._paintRow(r, w);
      this.pending.push(p.text);
      this.lastCommittedBlank = p.blank;
    }
    this._pushLog({ fn }, rows.length, w);
    this.schedule();
  }

  commitMd(line) {
    if (!this.md.inFence && !String(line).trim() && this.lastCommittedBlank) return;
    const w = this.width;
    const rows = this.md.line(line, w);
    for (const r of rows) {
      const p = this._paintRow(r, w);
      this.pending.push(p.text);
      this.lastCommittedBlank = p.blank;
    }
    this._pushLog({ md: line }, rows.length, w);
    this.schedule();
  }

  /**
   * Adds a history entry whose `rows` were just painted at `width`. The click-target layout is extended in place (no pass
   * over the whole history per line); past LOG_MAX + LOG_TRIM_BATCH entries the oldest are dropped in one batch.
   */
  _pushLog(entry, rows = 0, width = this.width) {
    entry._seq = this._logSeq++;
    entry._rows = rows;
    this.log.push(entry);
    this._logRevision += 1;
    const c = this._burstLayoutCache;
    if (c) {
      if (c.width !== width || c.burstRev !== this._burstRev) this._burstLayoutCache = null;
      else {
        if (entry.burst && rows > 0) c.entries.push({ entry, startOffset: c.committedPhys, lineCount: rows });
        c.committedPhys += rows;
      }
    }
    if (this.log.length > LOG_MAX + LOG_TRIM_BATCH) this._trimLog();
  }

  /** Drops the oldest entries down to LOG_MAX, shifting the layout so click targets stay on the rows they were drawn on. */
  _trimLog() {
    const drop = this.log.length - LOG_MAX;
    if (drop <= 0) return;
    const removed = this.log.splice(0, drop);
    let rows = 0;
    for (const e of removed) rows += e._rows || 0;
    // Those rows are still in the terminal's scrollback: move the scroll origin with them.
    this.viewportScrollTop = Math.max(0, this.viewportScrollTop - rows);
    const c = this._burstLayoutCache;
    if (c) {
      const dropped = new Set(removed);
      c.committedPhys = Math.max(0, c.committedPhys - rows);
      c.entries = c.entries
        .filter((x) => !dropped.has(x.entry))
        .map((x) => ({ ...x, startOffset: x.startOffset - rows }));
      if (c.entries.some((x) => x.startOffset < 0)) this._burstLayoutCache = null;
    }
    // Targets from the last frame keep their screen rows; their indexes move with the history.
    this.lastBurstSpans = this.lastBurstSpans
      .map((sp) => ({ ...sp, logIndex: sp.entry ? this._logIndexOf(sp.entry) : sp.logIndex - drop }))
      .filter((sp) => sp.logIndex >= 0);
  }

  /** Current index of a history entry, or -1 once it has been dropped. */
  _logIndexOf(entry) {
    if (!entry || !this.log.length) return -1;
    const i = entry._seq - this.log[0]._seq;
    return i >= 0 && i < this.log.length && this.log[i] === entry ? i : this.log.indexOf(entry);
  }

  replay(width) {
    const md = createMarkdown(this.P);
    const out = [];
    let lastBlank = false;
    for (const e of this.log) {
      if (e.mdReset) { md.reset(); continue; }
      const rows = e.md !== undefined ? md.line(e.md, width) : e.fn(width);
      for (const r of rows) {
        const p = this._paintRow(r, width);
        out.push(p.text);
        lastBlank = p.blank;
      }
    }
    this.lastCommittedBlank = lastBlank;
    return out;
  }

  gap(kind) {
    if (this.lastBlock !== "none" && !this.lastCommittedBlank && (this.lastBlock !== kind || kind !== "text")) {
      this.commit(() => [""]);
    }
    this.lastBlock = kind;
  }

  header(info) {
    this.commit((w) => this.headerRows(info, w));
    this.lastBlock = "header";
  }

  /** Clear transcript history, scrollback and visible screen, then redraw a fresh session header. */
  reset(info) {
    this.log = [];
    this.pending = [];
    this.todoState = null;
    this.todoExpanded = false;
    this.usapRuns = [];
    this.usapExpanded = false;
    this._usapSig = "";
    clearInterval(this.usapTickTimer);
    this.usapTickTimer = null;
    this.lastUsapRowSpan = null;
    this.lastTodoRowSpan = null;
    this.lastBurstSpans = [];
    this.viewportScrollTop = 0;
    this._burstLayoutCache = null;
    this.lastBlock = "none";
    this.lastCommittedBlank = false;
    this.md.reset();
    this.textBuf = "";
    this.burst = null;
    this.busy = false;
    this.phase = "ready";
    this.turnStarted = 0;
    this.lastElapsed = 0;
    this.stepNo = 0;
    this.hint = "";
    this.header(info);
    if (this.live) {
      this._clear = true;
      this.render(true);
    }
  }

  headerRows(_info, w) {
    const P = this.P;
    const left = [["◆ ", P.accent], ["GAUSS", `${P.bold}${P.bright}`]];
    const hints = w >= 64
      ? "/ commands · /model · /context"
      : w >= 40
        ? "/ · /model · /context"
        : w >= 24
          ? "/ · /model"
          : "";
    const spare = hints ? w - segWidth(left) - strWidth(hints) : -1;
    const row = spare >= 2 ? [...left, [" ".repeat(spare), ""], [hints, P.dim]] : left;
    return [fitSegs(row, w, P.dim)];
  }

  user(text) {
    this.finishText();
    if (this.burst && this.burst.calls.every((c) => c.done)) this.finishBurst();
    this.gap("user");
    this.commit((w) => this.userRows(text, w));
  }

  userRows(text, w) {
    const P = this.P;
    const inner = w >= 4 ? w - 1 : w;
    const padPrefix = w >= 3 ? [[" ", ""]] : [];
    const rows = [];
    for (const ln of String(text).split("\n")) {
      rows.push(...wrapSegs([[cleanRow(ln), P.bright]], inner, { first: padPrefix, rest: padPrefix, indent: true }));
    }
    const bg = P.raisedBg;
    if (!bg) return rows.map((r) => fitSegs(r, w, P.dim));
    return rows.map((r) => {
      const clamped = fitSegs(r, w, P.dim);
      const fill = Math.max(0, w - segWidth(clamped));
      return paint([...clamped, ...(fill > 0 ? [[" ".repeat(fill), ""]] : [])], { bg });
    });
  }

  note(text, tone = "muted", mark = "◇") {
    const P = this.P;
    this.finishText();
    this.finishBurst();
    this.gap("note");
    const lines = String(text ?? "").split(/[\r\n]+/).map(cleanRow).filter((ln) => ln.trim());
    const lead = [[" ", ""], [`${mark} `, P[tone]]];
    const rest = [["   ", ""]];
    this.commit((w) => (lines.length ? lines : [""]).flatMap((ln, i) => wrapSegs([[ln, P[tone]]], w, { first: i === 0 ? lead : rest, rest })));
  }

  plain(text) {
    this.finishText();
    this.finishBurst();
    this.gap("note");
    for (const ln of String(text).replace(/\n$/, "").split("\n")) {
      const clean = cleanRow(ln);
      this.commit((w) => wrapSegs([[clean, this.P.text]], w, { first: [[" ", ""]], rest: [["   ", ""]], indent: true }));
    }
  }

  // ---- turn events ---------------------------------------------------------------------------
  turnStart() {
    this.busy = true;
    this.phase = "thinking";
    this.turnStarted = Date.now();
    this.textBuf = "";
    this.burst = null;
    this.md.reset();
    this._pushLog({ mdReset: true }, 0); // a reply stopped inside a code block ends there, also when replayed
    if (this.live && !this.tickTimer) {
      this.tickTimer = setInterval(() => this.schedule(), 1000);
      this.tickTimer.unref?.();
    }
    this.schedule();
  }

  step(n) {
    this.stepNo = n;
    if (!this.burst || !this.burst.calls.some((c) => !c.done)) this.phase = "thinking";
    this.schedule();
  }

  thinking() {
    if (this.phase !== "thinking") { this.phase = "thinking"; this.schedule(); }
  }

  text(delta) {
    if (!delta) return;
    if (this.burst && delta.trim()) this.finishBurst();
    if (!this.textBuf && !delta.trim() && this.lastBlock !== "text") return;
    if (this.lastBlock !== "text") this.gap("text");
    this.phase = "writing";
    this.textBuf += delta;
    let nl;
    while ((nl = this.textBuf.indexOf("\n")) >= 0) {
      const ln = this.textBuf.slice(0, nl);
      this.textBuf = this.textBuf.slice(nl + 1);
      this.commitMd(ln);
    }
    this.schedule();
  }

  finishText() {
    if (this.textBuf) {
      this.commitMd(this.textBuf);
      this.textBuf = "";
    }
  }

  _formatToolLabel({ name, command, args }) {
    if (command) return String(command);
    if (name === "todo") {
      const todoOp = args?.op || args?.action || (args?.list || args?.listJson || args?.phases ? "init" : "view");
      const rawTarget = args?.task ?? args?.item ?? args?.text ?? args?.title ?? args?.id ?? args?.task_id ?? args?.taskId
        ?? (args?.step != null ? `#${args.step}` : args?.index != null ? `#${args.index}` : args?.number != null ? `#${args.number}` : args?.phase ?? "");
      const todoTask = rawTarget !== "" && rawTarget !== null && rawTarget !== undefined ? String(rawTarget) : "";
      return `todo ${todoOp}${todoTask ? ` "${oneLine(todoTask).slice(0, 40)}"` : ""}`;
    }
    if (name === "usap_subagents") {
      try {
        const normalized = normalizeUsapDispatchInput(args);
        if (normalized.kind === "hub") {
          return `usap_subagents ${normalized.action}${normalized.runId ? ` ${normalized.runId}` : ""}`;
        }
        const count = normalized.tasks.length;
        const unit = count === 1 ? "task" : "tasks";
        const bg = normalized.background ? ", bg" : "";
        return `usap_subagents (${count} ${unit}${bg})`;
      } catch {
        const rawAct = String(args?.action ?? args?.op ?? "").trim();
        if (rawAct) {
          const act = normalizeHubAction(rawAct) || oneLine(rawAct).slice(0, 32);
          const rid = args?.runId ? ` ${oneLine(String(args.runId)).slice(0, 24)}` : "";
          return `usap_subagents ${act}${rid}`;
        }
        let count = 0;
        for (const key of ["tasks", "workers"]) {
          if (Array.isArray(args?.[key])) {
            const valid = args[key].filter((x) => x !== null && x !== undefined).length;
            if (valid > 0) { count = valid; break; }
          }
        }
        let invalidJsonKey = "";
        if (!count) {
          for (const key of ["tasksJson", "workersJson", "tasks", "workers"]) {
            if (typeof args?.[key] === "string" && args[key].trim()) {
              try {
                const parsed = JSON.parse(args[key]);
                if (Array.isArray(parsed)) { count = parsed.length; break; }
              } catch {
                if (!invalidJsonKey && (key === "tasksJson" || key === "workersJson")) invalidJsonKey = key;
              }
            }
          }
        }
        const bg = args?.background === true ? ", bg" : "";
        if (!count && invalidJsonKey) {
          return `usap_subagents (invalid ${invalidJsonKey}${bg})`;
        }
        const unit = count === 1 ? "task" : "tasks";
        return `usap_subagents (${count} ${unit}${bg})`;
      }
    }
    if (name === "usap_hub") {
      const rawAct = String(args?.action ?? args?.op ?? "status").trim();
      const act = normalizeHubAction(rawAct) || oneLine(rawAct).slice(0, 32) || "status";
      return `usap_hub ${act}${args?.runId ? ` ${oneLine(String(args.runId)).slice(0, 24)}` : ""}`;
    }
    if (name === "load_tools") return "load_tools";
    return String(name || "tool");
  }

  toolStart(ev) {
    const { id, name, command, args } = ev || {};
    this.finishText();
    if (!this.burst) {
      this.gap("tools");
      this.burst = { steps: new Set(), calls: [], expanded: false };
    }
    this.burst.steps.add(this.stepNo || 1);
    const formattedCmd = this._formatToolLabel({ name, command, args });
    const recoveryKey = name === "usap_subagents" ? usapRecoveryKey(args, id, formattedCmd) : undefined;
    this.burst.calls.push({
      id,
      name: name || "bash",
      command: formattedCmd,
      ...(recoveryKey ? { recoveryKey } : {}),
      started: Date.now(),
      done: false,
      outputPreview: [],
    });
    this.phase = "tools";
    this.schedule();
  }

  toolEnd({ id, exitCode, durationMs, isError, output, timedOut, timeoutS, aborted }) {
    const call = this.burst?.calls.find((c) => c.id === id && !c.done) || this.burst?.calls.find((c) => !c.done);
    if (call) {
      call.done = true;
      call.exit = exitCode;
      call.ms = durationMs;
      call.isError = isError;
      call.timedOut = Boolean(timedOut);
      call.cancelled = Boolean(aborted) || (exitCode === 130 && /\[cancelled\]/.test(String(output || "")));
      call.err = isError ? errorLine(output, { timedOut, timeoutS, aborted }) : "";
      const rawLines = String(output || "").split(/\r?\n/).map((l) => cleanRow(l)).filter((l) => l.trim() && !/^\[meter /.test(l.trim()));
      call.outputPreview = rawLines.slice(0, 6).map((l) => l.slice(0, 200));
    }
    if (this.burst && this.burst.calls.every((c) => c.done)) this.phase = "thinking";
    this.schedule();
  }

  finishBurst() {
    const b = this.burst;
    if (!b) return;
    this.burst = null;
    const entry = { burst: b, fn: (w) => this.burstRows(b, false, w) };
    const w = this.width;
    const rows = entry.fn(w);
    for (const r of rows) {
      const p = this._paintRow(r, w);
      this.pending.push(p.text);
      this.lastCommittedBlank = p.blank;
    }
    this._pushLog(entry, rows.length, w);
    this.schedule();
  }

  toggleBurst(logIndex = -1) {
    let target = null;
    if (logIndex >= 0 && logIndex < this.log.length && this.log[logIndex]?.burst) {
      target = this.log[logIndex].burst;
    } else {
      for (let i = this.log.length - 1; i >= 0; i--) {
        if (this.log[i]?.burst) { target = this.log[i].burst; break; }
      }
    }
    if (!target) return false;
    target.expanded = !target.expanded;
    this._burstRev += 1;
    if (this.live) {
      this.pending = [];
      this._clear = true;
      this.render(true);
    }
    return true;
  }

  setTodoState(state) {
    const hasItems = hasTodoPlan(state);
    const prevKey = this.todoState
      ? JSON.stringify((this.todoState.phases || []).map((p) => [p?.title ?? p?.name ?? "", (p?.items || []).map((it) => it?.text ?? it?.content ?? "")]))
      : "";
    const nextKey = hasItems
      ? JSON.stringify((state.phases || []).map((p) => [p?.title ?? p?.name ?? "", (p?.items || []).map((it) => it?.text ?? it?.content ?? "")]))
      : "";
    this.todoState = hasItems ? state : null;
    if (!hasItems || (prevKey && nextKey !== prevKey)) this.todoExpanded = false;
    this.schedule();
  }

  toggleTodo() {
    if (!this.todoState) return false;
    this.todoExpanded = !this.todoExpanded;
    this.schedule();
    return true;
  }

  setUsapRuns(runs) {
    const next = Array.isArray(runs) ? runs : [];
    const active = hasActiveUsapRuns(next);
    const sig = usapVisualSignature(next);
    this.usapRuns = next;
    if (!active) {
      this.usapExpanded = false;
      if (this.usapTickTimer) {
        clearInterval(this.usapTickTimer);
        this.usapTickTimer = null;
      }
    } else if (this.live && !this.closed && !this.usapTickTimer) {
      this.usapTickTimer = setInterval(() => {
        if (!this.tickTimer) this.schedule();
      }, 1000);
      this.usapTickTimer.unref?.();
    }
    if (sig === this._usapSig) return;
    this._usapSig = sig;
    this.schedule();
  }

  toggleUsap() {
    if (!hasActiveUsapRuns(this.usapRuns)) return false;
    this.usapExpanded = !this.usapExpanded;
    this.schedule();
    return true;
  }

  turnEnd({ ok, aborted, error }) {
    this.finishText();
    this.finishBurst();
    this.busy = false;
    clearInterval(this.tickTimer);
    this.tickTimer = null;
    this.lastElapsed = Date.now() - this.turnStarted;
    if (aborted) {
      this.phase = "stopped";
    } else if (!ok) {
      this.phase = "error";
      this.note(error, "error", "!");
    } else {
      this.phase = "complete";
    }
    this.schedule();
  }

  // ---- row builders --------------------------------------------------------------------------
  burstRows(b, live, w = this.width) {
    const P = this.P;
    const { items, failed, cancelled, running, infos } = burstSummary(b);
    const rows = [];
    if (!live && b.expanded) {
      const icon = failed.length ? ["! ", P.error] : cancelled.length ? ["⊘ ", P.warning] : ["✓ ", P.success];
      const summaryText = items.map((x) => x.text).join(" · ") || `${b.calls.length} ${b.calls.length === 1 ? "step" : "steps"}`;
      rows.push(fitSegs([[" ", ""], ["▾ ", P.accent], icon, [summaryText, P.text], [" · click or Ctrl+O to collapse", P.dim]], w, P.dim));
      b.calls.forEach((c, idx) => {
        const branch = idx === b.calls.length - 1 ? "└ " : "├ ";
        const stIcon = c.cancelled ? ["⊘ ", P.warning] : c.isError ? ["! ", P.error] : ["✓ ", P.success];
        const head = cmdDisplay(c.command).head;
        const dur = c.ms >= 1000 ? ` (${(c.ms / 1000).toFixed(1)}s)` : "";
        rows.push(fitSegs([["   ", ""], [branch, P.dim], stIcon, [head, P.muted], [dur, P.dim]], w, P.dim));
        const preview = Array.isArray(c.outputPreview) ? c.outputPreview.slice(0, 4) : [];
        const pad = idx === b.calls.length - 1 ? "     " : "   │ ";
        for (const line of preview) {
          rows.push(fitSegs([[pad, P.dim], [line, P.dim]], w, P.dim));
        }
      });
      return rows;
    }

    const single = b.calls.length === 1;

    if (single) {
      const c = b.calls[0];
      const info = infos[0] || classifyBashCall(c);
      const head = info.displayHead || oneLine(c.command);
      const more = info.extraLines || 0;
      const morePart = more ? [[` (${more} more lines)`, P.dim]] : [];
      if (live && !c.done) {
        const el = Date.now() - c.started;
        const timerStr = el >= 1000 ? ` ${fmtElapsed(el)}` : "";
        const moreStr = more ? ` (${more} more lines)` : "";
        // Reserve space for " ◆ Running " (11 cols) + trailing elapsed timer so even very narrow panes keep the timer.
        const availForCmd = Math.max(0, w - 11 - strWidth(timerStr));
        const headW = strWidth(head);
        const moreW = strWidth(moreStr);
        let cmdSegs;
        if (availForCmd === 0) {
          cmdSegs = [];
        } else if (headW + moreW <= availForCmd) {
          cmdSegs = [[head, P.muted], ...(moreStr ? [[moreStr, P.dim]] : [])];
        } else if (moreStr && availForCmd > moreW + 8) {
          cmdSegs = [[cut(head, availForCmd - moreW), P.muted], [moreStr, P.dim]];
        } else {
          cmdSegs = [[cut(head, availForCmd), P.muted]];
        }
        rows.push(fitSegs([[" ", ""], ["◆ ", P.accent], ["Running ", P.text], ...cmdSegs, ...(timerStr ? [[timerStr, P.dim]] : [])], w, P.dim));
        return rows;
      }
      const durPart = c.ms >= 2000 ? [[" · ", P.dim], [`${(c.ms / 1000).toFixed(1)}s`, P.dim]] : [];
      if (c.cancelled) {
        const prefix = live ? [[" ", ""], ["◆ ", P.accent], ["Thinking", `${P.bold}${P.text}`], [" · ", P.dim], ["⊘ ", P.warning]] : [[" ", ""], ["⊘ ", P.warning]];
        rows.push(fitSegs([...prefix, ["Interrupted ", P.muted], [head, P.muted], ...morePart], w, P.dim));
        return rows;
      }
      if (c.isError && !info.isGrepNoMatch) {
        const prefix = live ? [[" ", ""], ["◆ ", P.accent], ["Thinking", `${P.bold}${P.text}`], [" · ", P.dim], ["! ", P.error]] : [[" ", ""], ["! ", P.error]];
        rows.push(fitSegs([...prefix, [head, P.muted], ...morePart, [" failed", P.muted], ...durPart], w, P.dim));
        const detail = c.err || (c.exit != null ? `exit ${c.exit}` : "");
        if (detail) rows.push(fitSegs([["   ", ""], ["└ ", P.dim], [detail, P.muted]], w, P.dim));
        return rows;
      }
      if (live) {
        rows.push(fitSegs([[" ", ""], ["◆ ", P.accent], ["Thinking", `${P.bold}${P.text}`], [" · ", P.dim], ["Ran ", P.muted], [head, P.muted], ...morePart, ...durPart], w, P.dim));
      } else {
        rows.push(fitSegs([[" ", ""], ["✓ ", P.success], ["Ran ", P.muted], [head, P.muted], ...morePart, ...durPart], w, P.dim));
      }
      return rows;
    }

    // Priority-trim burst header on narrow panes (keep failed > files > commands > steps > explored > recovered).
    const buildBurstHeader = (prefixSegs, active) => {
      const assemble = (list) => {
        const tail = joinSegGroups(
          list.map(({ text, kind }) => [[
            text,
            active && kind === "failed" ? P.error : kind === "recovered" ? P.dim : P.muted,
          ]]),
          " · ",
          P.dim,
        );
        return list.length ? [...prefixSegs, ...(active ? [[" · ", P.dim]] : []), ...tail] : prefixSegs;
      };
      let cur = items;
      let segs = assemble(cur);
      while (cur.length > 1 && segWidth(segs) > w) {
        let drop = 0;
        for (let i = 1; i < cur.length; i++) if (cur[i].prio >= cur[drop].prio) drop = i;
        cur = cur.filter((_, i) => i !== drop);
        segs = assemble(cur);
      }
      return fitSegs(segs, w, P.dim);
    };

    const formatFailMsg = (c) => {
      const head = cmdDisplay(c.command).head;
      if (!c.err) return `${head} failed`;
      let errText = String(c.err);
      if (c.name && head.startsWith(c.name) && errText.startsWith(`${c.name}: `)) {
        errText = errText.slice(c.name.length + 2).trim() || errText;
      }
      const full = `${head}: ${errText}`;
      const avail = Math.max(8, w - 7); // "   └ ! " = 7 cells
      if (strWidth(full) <= avail) return full;
      // Preserve the actual error reason on narrow panes instead of letting a long command swallow it.
      const cmdBudget = Math.max(10, Math.min(strWidth(head), Math.floor(avail * 0.45)));
      return `${cut(head, cmdBudget)}: ${errText}`;
    };

    if (live) {
      const lead = running.length > 0 ? "Working" : "Thinking";
      rows.push(buildBurstHeader([[" ", ""], ["◆ ", P.accent], [lead, `${P.bold}${P.text}`]], true));
      const detailItems = [];
      const show = running.slice(-3);
      for (const c of show) {
        const { head, more } = cmdDisplay(c.command);
        const el = Date.now() - c.started;
        const timerStr = el >= 1000 ? ` ${fmtElapsed(el)}` : "";
        const moreStr = more ? ` (${more} more lines)` : "";
        // Reserve space for "   └ " (5 cols) + running label + trailing elapsed timer so even width 19 keeps the full timer.
        const timerW = strWidth(timerStr);
        const runLabel = w - 5 - timerW >= 10 ? "Running " : w - 5 - timerW >= 5 ? "Run " : "";
        const availForCmd = Math.max(0, w - 5 - strWidth(runLabel) - timerW);
        const headW = strWidth(head);
        const moreW = strWidth(moreStr);
        let cmdSegs;
        if (availForCmd === 0) {
          cmdSegs = [];
        } else if (headW + moreW <= availForCmd) {
          cmdSegs = [[head, P.muted], ...(moreStr ? [[moreStr, P.dim]] : [])];
        } else if (moreStr && headW + moreW > availForCmd && availForCmd > moreW + 8) {
          cmdSegs = [[cut(head, availForCmd - moreW), P.muted], [moreStr, P.dim]];
        } else {
          cmdSegs = [[cut(head, availForCmd), P.muted]];
        }
        detailItems.push([
          ...(runLabel ? [[runLabel, P.text]] : []),
          ...cmdSegs,
          ...(timerStr ? [[timerStr, P.dim]] : []),
        ]);
      }
      if (running.length > 3) {
        detailItems.push([[`… ${running.length - 3} more running`, P.dim]]);
      } else if (failed.length > 0) {
        const c = failed[failed.length - 1];
        detailItems.push([["! ", P.error], [formatFailMsg(c), P.muted]]);
      }
      detailItems.forEach((segs, i) => {
        const branch = i === detailItems.length - 1 ? "└ " : "├ ";
        rows.push(fitSegs([["   ", ""], [branch, P.dim], ...segs], w, P.dim));
      });
      return rows;
    }

    const icon = failed.length ? ["! ", P.error] : cancelled.length ? ["⊘ ", P.warning] : ["✓ ", P.success];
    rows.push(buildBurstHeader([[" ", ""], icon], false));
    const notable = [...failed.slice(-2), ...cancelled.slice(-1)];
    notable.forEach((c, i) => {
      const branch = i === notable.length - 1 ? "└ " : "├ ";
      const head = cmdDisplay(c.command).head;
      if (c.cancelled) {
        rows.push(fitSegs([["   ", ""], [branch, P.dim], ["⊘ ", P.warning], [`Interrupted ${head}`, P.muted]], w, P.dim));
      } else {
        rows.push(fitSegs([["   ", ""], [branch, P.dim], ["! ", P.error], [formatFailMsg(c), P.muted]], w, P.dim));
      }
    });
    return rows;
  }

  statusText() {
    // Suppress duplicate active status in the band while an active burst already renders it above.
    const burstActive = Boolean(this.burst && this.busy);
    const el = this.busy && (Date.now() - this.turnStarted) >= 1000 ? fmtElapsed(Date.now() - this.turnStarted) : "";
    switch (this.phase) {
      case "ready": return ["● ready", "success", ""];
      case "thinking": return burstActive ? ["", "muted", ""] : ["◆ thinking", "accent", el];
      case "writing": return ["◆ responding", "accent", el];
      case "tools": return burstActive ? ["", "muted", ""] : ["◆ running", "accent", el];
      case "complete": return ["✓ complete", "success", this.lastElapsed >= 1000 ? fmtElapsed(this.lastElapsed) : ""];
      case "error": return ["! error", "error", ""];
      case "stopped": return ["! stopped", "warning", ""];
      default: return ["", "muted", ""];
    }
  }

  _identitySegs(w) {
    const P = this.P;
    const m = this.model;
    const name = oneLine(m.name || "");
    const effort = oneLine(m.effort || "");
    const [status, tone, el] = this.statusText();
    const statusFull = status ? (el ? `${status} ${el}` : status) : "";
    const statusStyle = `${P.bold}${P[tone]}`;

    if (w < 14) {
      const text = statusFull || name;
      return [[cut(text, w), statusFull ? statusStyle : `${P.bold}${P.text}`]];
    }

    const full = [["◆ ", `${P.bold}${P.accent}`], [name, `${P.bold}${P.text}`]];
    if (effort) full.push([" · ", `${P.bold}${P.dim}`], [effort, `${P.bold}${P.text}`]);
    if (status) {
      full.push([" · ", `${P.bold}${P.dim}`], [status, statusStyle]);
      if (el) full.push([` ${el}`, P.dim]);
    }
    if (segWidth(full) <= w) return full;

    // Narrow pane: protect effort and status so a long model name never swallows them.
    const statusBudget = statusFull ? Math.min(strWidth(statusFull), Math.max(4, Math.floor(w * 0.45))) : 0;
    const effortText = effort ? cut(effort, Math.max(1, Math.floor(w / 5))) : "";
    const sep = statusFull ? (w >= 38 ? " · " : " ") : "";
    const prefixW = 2; // "◆ "
    const modelBudget = Math.max(0, w - prefixW - statusBudget - strWidth(sep) - (effortText ? strWidth(effortText) + 1 : 0));
    const out = [["◆ ", `${P.bold}${P.accent}`]];
    if (modelBudget > 0 && name) out.push([cut(name, modelBudget), `${P.bold}${P.text}`]);
    if (effortText) out.push([` ${effortText}`, `${P.bold}${P.text}`]);
    if (statusFull) out.push([sep, `${P.bold}${P.dim}`], [cut(statusFull, statusBudget), statusStyle]);
    return fitSegs(out, w, P.dim);
  }

  _metricAtoms(u, density) {
    const P = this.P;
    const compact = density !== "full";
    const tight = density === "tight";
    const pct = u.contextWindow > 0 ? Math.min(100, (u.contextTokens / u.contextWindow) * 100) : null;
    const ctxTone = pct !== null && pct >= 90 ? P.error : pct !== null && pct >= 70 ? P.warning : P.muted;
    const ctxLabel = u.contextWindow > 0
      ? `${pct === null ? "—" : `${Math.round(pct)}%`}/${fmtTokens(u.contextWindow)}`
      : "—";
    const atoms = [[[`◫${compact ? "" : " "}${ctxLabel}`, ctxTone]]];
    const granular = (u.input || 0) + (u.output || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0);
    const total = granular > 0 ? granular : (u.occupancyFallback || 0);
    if (total > 0) atoms.push([[`${fmtTokens(total)}${tight ? "t" : " tok"}`, P.muted]]);
    const hasExplicitCachedPct = typeof u.cachedPct === "number" && Number.isFinite(u.cachedPct) && u.cachedPct > 0;
    const cacheIn = Number(u.input || 0);
    const cacheRd = Number(u.cacheRead || 0);
    const cacheWr = Number(u.cacheWrite || 0);
    const cacheScale = Math.max(cacheIn, cacheRd, cacheWr);
    if (hasExplicitCachedPct) {
      const pctLabel = Math.round(u.cachedPct);
      atoms.push([[tight ? `c${pctLabel}%` : `${pctLabel}% cache`, P.muted]]);
    } else if (cacheScale > 0 && (cacheRd > 0 || cacheWr > 0)) {
      const ratio = Math.round(100 * (cacheRd / cacheScale) / (cacheIn / cacheScale + cacheRd / cacheScale + cacheWr / cacheScale));
      atoms.push([[tight ? `c${ratio}%` : `${ratio}% cache`, P.muted]]);
    }
    if (u.costUsd > 0) atoms.push([[`$${u.costUsd.toFixed(3)}`, P.muted]]);
    return { atoms, pct };
  }

  _meterGap(spare, pct) {
    const P = this.P;
    if (spare >= 4) {
      const mw = spare - 2;
      const used = pct === null || pct <= 0 ? 0 : pct >= 100 ? mw : Math.max(1, Math.min(mw, Math.ceil((mw * pct) / 100)));
      const meterTone = pct !== null && pct >= 90 ? P.error : pct !== null && pct >= 70 ? P.warning : P.accent;
      return [[" ", ""], ...(used > 0 ? [["━".repeat(used), meterTone]] : []), ...(mw - used > 0 ? [["─".repeat(mw - used), P.rule]] : []), [" ", ""]];
    }
    if (spare === 3) return [[" · ", P.dim]];
    return spare > 0 ? [[" ".repeat(spare), ""]] : [];
  }

  bandRows(w = this.width) {
    const P = this.P;
    const u = this.model.usage?.() || {};
    const identity = this._identitySegs(w);
    const full = this._metricAtoms(u, "full");
    const fullMetrics = joinSegGroups(full.atoms, " · ", P.dim);
    const spare = w - segWidth(identity) - segWidth(fullMetrics);
    if (spare >= 1) {
      return [fitSegs([...identity, ...this._meterGap(spare, full.pct), ...fullMetrics], w, P.dim)];
    }

    for (const density of ["full", "compact", "tight"]) {
      const { atoms, pct } = this._metricAtoms(u, density);
      const metrics = joinSegGroups(atoms, density === "full" ? " · " : " ", P.dim);
      const room = w - segWidth(metrics);
      if (room >= 0) {
        const lead = room >= 4 ? this._meterGap(room, pct) : [];
        return [identity, fitSegs([...lead, ...metrics], w, P.dim)];
      }
    }

    // Tiny panes: pack indivisible tight atoms without slicing numbers.
    const { atoms } = this._metricAtoms(u, "tight");
    const packed = [];
    let used = 0;
    for (const atom of atoms) {
      const aw = segWidth(atom);
      if (aw > w) continue;
      const need = packed.length ? 1 + aw : aw;
      if (used + need > w) break;
      if (packed.length) { packed.push([" ", P.dim]); used += 1; }
      packed.push(...atom);
      used += aw;
    }
    return packed.length ? [identity, fitSegs(packed, w, P.dim)] : [identity];
  }

  /** Composer rows plus cursor position {row, col} relative to the first composer row. */
  composerRows(w = this.width) {
    const P = this.P;
    const gutterW = w >= 6 ? 3 : 0;
    const avail = Math.max(1, w - gutterW);
    const rows = [];
    let cursor = { row: 0, col: Math.min(gutterW, Math.max(0, w - 1)) };
    const gutter = (first) => (gutterW === 0 ? [] : first ? [["╰─ ", P.accent]] : [["   ", ""]]);

    if (!this.buf) {
      const placeholder = "Message";
      // Hardware cursor rests on col 3 right after "╰─ ", with a blank cell before "Message" (zero overlap).
      const row = w >= gutterW + 3
        ? fitSegs([...gutter(true), ["  ", ""], [placeholder, P.dim]], w, P.dim)
        : fitSegs([...gutter(true)], w, P.dim);
      rows.push(row);
      return { rows, cursor };
    }

    const spans = this.activePasteSpans();
    const styleAt = (idx) => {
      for (const sp of spans) if (idx >= sp.start && idx < sp.end) return P.accent;
      return P.bright;
    };

    let col = 0;
    let rowSegs = [];
    const pushChar = (ch, style) => {
      const last = rowSegs.at(-1);
      if (last && last[1] === style) last[0] += ch;
      else rowSegs.push([ch, style]);
    };
    const flush = () => {
      rows.push(fitSegs([...gutter(rows.length === 0), ...rowSegs], w, P.dim));
      rowSegs = [];
      col = 0;
    };
    let i = 0;
    for (const raw of this.buf) {
      const ch = raw === "\t" ? " " : raw; // one cell, so the cursor stays where the text is
      if (ch === "\n") {
        if (i === this.cur) cursor = { row: rows.length, col: Math.min(gutterW + col, Math.max(0, w - 1)) };
        flush();
        i += ch.length;
        continue;
      }
      const cw = strWidth(ch);
      if (col > 0 && col + cw > avail) flush();
      if (i === this.cur) cursor = { row: rows.length, col: Math.min(gutterW + col, Math.max(0, w - 1)) };
      if (cw <= avail) { pushChar(ch, styleAt(i)); col += cw; }
      i += ch.length;
    }
    if (this.cur >= this.buf.length) {
      if (col >= avail) flush();
      cursor = { row: rows.length, col: Math.min(gutterW + col, Math.max(0, w - 1)) };
    }
    flush();
    return { rows, cursor };
  }

  suggestionRows(w = this.width, maxRows = Infinity) {
    const P = this.P;
    const pad = w >= 6 ? "   " : " ";
    if (this.picker) return this.pickerRows(w, maxRows);
    const args = this.argumentSuggestions();
    if (args) {
      return args.slice(0, 8).map(([c, d], i) => fitSegs([[pad, ""], [c.padEnd(24), i === 0 ? P.bright : P.muted], [d, P.dim]], w, P.dim));
    }
    if (!this.buf.startsWith("/") || this.buf.includes(" ") || this.buf.includes("\n")) {
      return this.hint ? [fitSegs([[pad, ""], [this.hint, P.dim]], w, P.dim)] : [];
    }
    const want = this.buf.toLowerCase();
    const all = SLASH_COMMANDS.filter(([c]) => c.startsWith(want));
    const shown = all.slice(0, 6);
    const rows = shown.map(([c, d], i) => fitSegs([[pad, ""], [c.padEnd(10), i === 0 ? P.bright : P.muted], [d, P.dim]], w, P.dim));
    if (all.length > shown.length) {
      rows.push(fitSegs([[pad, ""], [`… ${all.length - shown.length} more (type to filter or /help)`, P.dim]], w, P.dim));
    }
    return rows;
  }

  /** Show a selection list; resolves with the picked item's `value`, or null when cancelled. */
  pick({ title, items, initial = 0, empty = "nothing to choose from" }) {
    if (this.picker) this.picker.resolve(null);
    return new Promise((resolve) => {
      this.picker = { title, items, query: "", index: Math.max(0, Math.min(initial, items.length - 1)), resolve, empty };
      this.schedule();
    });
  }

  pickerMatches() {
    const p = this.picker;
    if (!p) return [];
    const q = p.query.trim().toLowerCase();
    if (!q) return p.items;
    // Every query word must appear in the label or detail (Pi-style fuzzy-ish filter).
    const words = q.split(/\s+/);
    return p.items.filter((it) => {
      const hay = `${it.label} ${it.detail || ""}`.toLowerCase();
      return words.every((w) => hay.includes(w));
    });
  }

  closePicker(value) {
    const p = this.picker;
    if (!p) return;
    this.picker = null;
    this.schedule();
    p.resolve(value);
  }

  pickerKey(s, k) {
    const p = this.picker;
    const name = k.name;
    const matches = this.pickerMatches();
    if (name === "escape" || (k.ctrl && name === "c")) { this.closePicker(null); return; }
    if (name === "return" || name === "enter") {
      const it = matches[Math.min(p.index, matches.length - 1)];
      if (it) this.closePicker(it.value);
      return;
    }
    if (name === "up" || (k.ctrl && name === "p")) { p.index = matches.length ? (p.index - 1 + matches.length) % matches.length : 0; this.schedule(); return; }
    if (name === "down" || (k.ctrl && name === "n") || name === "tab") { p.index = matches.length ? (p.index + 1) % matches.length : 0; this.schedule(); return; }
    if (name === "backspace") { p.query = p.query.slice(0, -1); p.index = 0; this.schedule(); return; }
    if (s && !k.ctrl && !k.meta && s.length === 1 && s >= " ") { p.query += s; p.index = 0; this.schedule(); }
  }

  pickerRows(w = this.width, maxRows = Infinity) {
    const P = this.P;
    const p = this.picker;
    const pad = w >= 6 ? "   " : " ";
    const matches = this.pickerMatches();
    const rows = [fitSegs([[pad, ""], [p.title, P.bright], [p.query ? `  ${p.query}` : "  type to filter", p.query ? P.muted : P.dim]], w, P.dim)];
    const footerBudget = Number.isFinite(maxRows) && maxRows <= 2 ? 0 : 1;
    const maxItems = Number.isFinite(maxRows) ? Math.max(1, Math.min(8, Math.floor(maxRows) - 1 - footerBudget)) : 8;
    if (!matches.length) {
      rows.push(fitSegs([[pad, ""], [p.items.length ? "no match" : p.empty, P.dim]], w, P.dim));
    } else {
      const max = Math.min(maxItems, matches.length);
      const idx = Math.min(p.index, matches.length - 1);
      const start = Math.max(0, Math.min(idx - Math.floor(max / 2), matches.length - max));
      const slice = matches.slice(start, start + max);
      const maxLabelW = Math.max(12, Math.min(34, Math.floor((w - pad.length - 4) * 0.45)));
      const labelW = Math.min(maxLabelW, Math.max(22, ...slice.map((it) => strWidth(it.label))));
      slice.forEach((it, i) => {
        const on = start + i === idx;
        const lbl = cut(it.label, labelW);
        const gap = Math.max(2, labelW - strWidth(lbl) + 2);
        rows.push(fitSegs([
          [pad, ""],
          [on ? "› " : "  ", on ? P.bright : P.dim],
          [lbl, on ? P.bright : P.muted],
          [it.detail ? " ".repeat(gap) : "", ""],
          [it.detail || "", P.dim],
        ], w, P.dim));
      });
    }
    if (footerBudget > 0) {
      rows.push(fitSegs([[pad, ""], ["↑↓ move · Enter select · Esc cancel", P.dim]], w, P.dim));
    }
    return rows;
  }

  /** `/model <partial>` and `/thinking <partial>` completion. */
  argumentSuggestions() {
    const t = /^\/(thinking|effort) (\S*)$/.exec(this.buf);
    if (t) {
      const want = t[2].toLowerCase();
      const hits = THINKING_LEVELS.filter((l) => l.startsWith(want));
      return hits.length ? hits.map((l) => [l, l === (this.model?.effort || "off") ? "current" : ""]) : null;
    }
    const m = /^\/model (\S*)$/.exec(this.buf);
    if (!m || !Array.isArray(this.modelChoices) || !this.modelChoices.length) return null;
    const want = m[1].toLowerCase();
    const hits = this.modelChoices.filter((c) => c.id.toLowerCase().startsWith(want) || c.name.toLowerCase().includes(want));
    return hits.length ? hits.map((c) => [c.id, `${c.name}${c.efforts?.length ? ` · ${c.efforts.join(", ")}` : ""}`]) : null;
  }

  /** The single command (or argument) the buffer would complete to, or null when it is ambiguous or already exact. */
  completion() {
    if (this.buf.includes("\n")) return null;
    const t = /^\/(thinking|effort) (\S+)$/i.exec(this.buf);
    if (t) {
      const want = t[2].toLowerCase();
      if (THINKING_LEVELS.includes(want)) return null;
      const hits = THINKING_LEVELS.filter((l) => l.startsWith(want));
      return hits.length === 1 ? `/${t[1].toLowerCase()} ${hits[0]}` : null;
    }
    const arg = /^\/model (\S+)$/i.exec(this.buf);
    if (arg && Array.isArray(this.modelChoices)) {
      const want = arg[1].toLowerCase();
      if (this.modelChoices.some((c) => c.id.toLowerCase() === want)) return null;
      const hits = this.modelChoices.filter((c) => c.id.toLowerCase().startsWith(want));
      return hits.length === 1 ? `/model ${hits[0].id}` : null;
    }
    if (!this.buf.startsWith("/") || this.buf.includes(" ")) return null;
    const want = this.buf.toLowerCase();
    if (SLASH_COMMANDS.some(([c]) => c === want)) return null;
    const hits = SLASH_COMMANDS.filter(([c]) => c.startsWith(want));
    return hits.length === 1 ? hits[0][0] : null;
  }

  setUpdateNotice(notice) {
    this.updateNotice = notice && notice.latest ? notice : null;
    this.schedule();
  }

  updateBannerRows(w = this.width) {
    const u = this.updateNotice;
    if (!u?.latest) return [];
    const P = this.P;
    const action = u.action || "run /update";
    return [fitSegs([
      ["↑ ", P.accent],
      [`Update available: Gauss ${u.latest}`, P.bright],
      [u.current ? ` (you have ${u.current})` : "", P.muted],
      [` · ${action}`, P.dim],
    ], w, P.dim)];
  }

  todoPanelRows(w = this.width, opts = {}) {
    return renderTodoPanelRows(this.todoState, w, this.P, {
      expanded: this.todoExpanded,
      clickToToggle: this.mouseEnabled,
      ...opts,
    });
  }

  usapPanelRows(w = this.width, opts = {}) {
    return renderUsapPanelRows(this.usapRuns, w, this.P, {
      expanded: this.usapExpanded,
      clickToToggle: this.mouseEnabled,
      ...opts,
    });
  }

  liveActivityRows(w = this.width) {
    const P = this.P;
    const rows = [];
    if (this.textBuf) {
      rows.push(...this.md.line(this.textBuf, w, { peek: true }).map((r) => fitSegs(r, w, P.dim)));
    }
    if (this.burst) {
      if (rows.length) rows.push([]);
      rows.push(...this.burstRows(this.burst, true, w));
    }
    for (const q of this.queue) {
      rows.push(fitSegs([[" ", ""], ["⋯ ", P.dim], ["queued: ", P.dim], [oneLine(q), P.muted]], w, P.dim));
    }
    return rows;
  }

  // ---- drawing -------------------------------------------------------------------------------
  schedule() {
    if (this.closed || this.renderTimer) return;
    if (!this.live) { this.flush(); return; }
    this.renderTimer = setTimeout(() => { this.renderTimer = null; this.render(); }, FRAME_MS);
    this.renderTimer.unref?.();
  }

  flush({ final = false } = {}) {
    if (this.live) { this.render(false, final); return; }
    if (this.pending.length) {
      this.output.write(`${this.pending.join("\n")}\n`);
      this.pending = [];
    }
  }

  resize() {
    if (this.closed) return;
    const now = Date.now();
    const dragging = now - this.lastResize < RESIZE_REST_MS;
    this.lastResize = now;
    clearTimeout(this.resizeTimer);
    this.resizeTimer = null;
    if (!dragging) { this._resized(); return; }
    this.resizeTimer = setTimeout(() => { this.resizeTimer = null; this._resized(); }, RESIZE_REST_MS);
    this.resizeTimer.unref?.();
  }

  _resized() {
    const cols = this.cols;
    const height = this.height;
    if (cols !== this.drawnCols || height < this.livePhysRows) {
      // Width changed (reflow invalidates prior wraps) or height shrank into the live region:
      // clear cleanly without ESC[2J and replay history at the new width.
      this.pending = [];
      this._clear = true;
    }
    this.render(true);
  }

  /** Clear scrollback + every visible row in place without ESC[2J or ESC[J (so tmux never pushes screen to history). */
  _clearScreenInPlace(height) {
    const out = ["\x1b[3J"];
    for (let r = 1; r <= height; r++) out.push(`\x1b[${r};1H\x1b[2K`);
    out.push("\x1b[1;1H");
    return out.join("");
  }

  render(force = false, final = false) {
    if (!this.live) return;
    if (this.resizeTimer) {
      if (!force && !final) return; // the size is still changing; the redraw that follows shows everything
      clearTimeout(this.resizeTimer);
      this.resizeTimer = null;
    }
    const cols = this.cols;
    const width = this.width;
    const height = this.height;
    const out = ["\x1b[?2026h\x1b[?25l"];

    if (this.drawnCols && (cols !== this.drawnCols || height < this.livePhysRows)) {
      this._clear = true;
    }

    let prevLivePhys = this.livePhysRows;
    if (this._clear) {
      this._clear = false;
      this.pending = this.replay(width);
      out.push(this._clearScreenInPlace(height));
      prevLivePhys = 0;
      this.viewportScrollTop = 0;
      this._burstLayoutCache = null;
    } else {
      if (this.cursorPhysRow > 0) out.push(`\x1b[${this.cursorPhysRow}A`);
      out.push("\r");
    }

    let pendingCount = 0;
    if (this.pending.length) {
      pendingCount = this.pending.length;
      // Erased before, not after: past a full row, erasing to the end of the line would take its last character.
      for (const r of this.pending) out.push(`\x1b[2K${r}\r\n`);
      this.pending = [];
    }

    const remOld = Math.max(0, prevLivePhys - pendingCount);

    if (final) {
      if (remOld > 0) {
        out.push("\r\x1b[2K");
        for (let i = 1; i < remOld; i++) out.push("\x1b[1B\r\x1b[2K");
        if (remOld > 1) out.push(`\x1b[${remOld - 1}A`);
        out.push("\r");
      }
      out.push("\x1b[?25h\x1b[?2026l");
      this.output.write(out.join(""));
      this.liveRows = 0;
      this.livePhysRows = 0;
      this.liveWidths = [];
      this.cursorRow = 0;
      this.cursorPhysRow = 0;
      this._lastLiveFrameKey = "";
      this.drawnCols = cols;
      this.lastHeight = height;
      return;
    }

    let act = this.liveActivityRows(width);
    let usapRows = this.usapPanelRows(width);
    let todoRows = this.todoPanelRows(width);
    let upd = this.updateBannerRows(width);
    const band = this.bandRows(width);
    let { rows: comp, cursor } = this.composerRows(width);
    let sugg = this.suggestionRows(width);
    let leadGap = this.log.length > 0 && !this.lastCommittedBlank ? 1 : 0;
    let panelGap = todoRows.length > 0 || usapRows.length > 0 ? 1 : 0;

    // Fit the live region strictly within `height` rows so writing it can never scroll live rows into history.
    const totalNeeded = () =>
      leadGap + act.length + (act.length ? 1 : 0) + usapRows.length + todoRows.length + panelGap + upd.length + band.length + comp.length + sugg.length;
    if (totalNeeded() > height && act.length > 0) {
      const fixed = leadGap + usapRows.length + todoRows.length + panelGap + upd.length + band.length + comp.length + sugg.length + 1;
      const keep = Math.max(0, height - fixed);
      act = keep > 0 ? act.slice(act.length - keep) : [];
    }
    // Re-bound pinned USAP & Plan boxes within available rows so rounded borders are never sliced off.
    if (totalNeeded() > height && todoRows.length > 0) {
      const framed = width >= 24;
      const avail = todoRows.length - (totalNeeded() - height);
      const bodyLimit = framed ? Math.max(1, avail - 2) : Math.max(1, avail);
      todoRows = this.todoPanelRows(width, { heightLimit: bodyLimit });
    }
    if (totalNeeded() > height && usapRows.length > 0) {
      const framed = width >= 24;
      const avail = usapRows.length - (totalNeeded() - height);
      const bodyLimit = framed ? Math.max(1, avail - 2) : Math.max(1, avail);
      usapRows = this.usapPanelRows(width, { heightLimit: bodyLimit });
    }
    if (totalNeeded() > height && sugg.length > 0) {
      // When a picker is open, yield pinned panels first if needed so the selected picker item stays visible.
      if (this.picker) {
        if (totalNeeded() > height && usapRows.length > 0) usapRows = [];
        if (totalNeeded() > height && todoRows.length > 0) todoRows = [];
        if (todoRows.length === 0 && usapRows.length === 0) panelGap = 0;
      }
      if (totalNeeded() > height) {
        const keep = Math.max(0, sugg.length - (totalNeeded() - height));
        sugg = this.picker && keep >= 2 ? this.suggestionRows(width, keep) : sugg.slice(0, keep);
      }
    }
    if (totalNeeded() > height && comp.length > 1) {
      const maxComp = Math.max(1, comp.length - (totalNeeded() - height));
      const start = Math.max(0, Math.min(cursor.row - maxComp + 1, comp.length - maxComp));
      comp = comp.slice(start, start + maxComp);
      cursor = { row: cursor.row - start, col: cursor.col };
    }
    if (totalNeeded() > height && upd.length > 0) upd = [];
    if (totalNeeded() > height && usapRows.length > 0) usapRows = [];
    if (totalNeeded() > height && panelGap > 0) panelGap = 0;
    if (totalNeeded() > height && todoRows.length > 0) todoRows = [];
    if (totalNeeded() > height && leadGap > 0) leadGap = 0;
    if (todoRows.length === 0 && usapRows.length === 0) panelGap = 0;

    const usapStartIdx = leadGap + act.length + (act.length ? 1 : 0);
    const todoStartIdx = usapStartIdx + usapRows.length;
    const rawRows = [
      ...(leadGap ? [[]] : []),
      ...act,
      ...(act.length ? [[]] : []),
      ...usapRows,
      ...todoRows,
      ...(panelGap ? [[]] : []),
      ...upd,
      ...band,
      ...comp,
      ...sugg,
    ];
    // Belt-and-suspenders clamp: no emitted row may ever exceed `width` (<= cols).
    const rows = rawRows.map((r) => fitSegs(r, width, this.P.dim));
    const rowWidths = rows.map((r) => segWidth(r));
    const rowPhys = rowWidths.map((rw) => physRows(rw, cols));
    const newLivePhys = rowPhys.reduce((a, b) => a + b, 0);

    // Track 1-based screen row spans for click-to-expand on pinned USAP/Todo panels & committed bursts
    const liveTopScreenRow = this._updateBurstSpans(width, height, newLivePhys);
    if (usapRows.length > 0) {
      let usapOffset = 0;
      for (let i = 0; i < usapStartIdx && i < rowPhys.length; i++) usapOffset += rowPhys[i];
      let usapHeight = 0;
      for (let i = usapStartIdx; i < usapStartIdx + usapRows.length && i < rowPhys.length; i++) usapHeight += rowPhys[i];
      this.lastUsapRowSpan = { startRow: liveTopScreenRow + usapOffset, endRow: liveTopScreenRow + usapOffset + usapHeight - 1 };
    } else {
      this.lastUsapRowSpan = null;
    }
    if (todoRows.length > 0) {
      let todoOffset = 0;
      for (let i = 0; i < todoStartIdx && i < rowPhys.length; i++) todoOffset += rowPhys[i];
      let todoHeight = 0;
      for (let i = todoStartIdx; i < todoStartIdx + todoRows.length && i < rowPhys.length; i++) todoHeight += rowPhys[i];
      this.lastTodoRowSpan = { startRow: liveTopScreenRow + todoOffset, endRow: liveTopScreenRow + todoOffset + todoHeight - 1 };
    } else {
      this.lastTodoRowSpan = null;
    }

    const cursorRow = leadGap + act.length + (act.length ? 1 : 0) + usapRows.length + todoRows.length + panelGap + upd.length + band.length + cursor.row;
    let cursorPhys = 0;
    for (let i = 0; i < cursorRow && i < rowPhys.length; i++) cursorPhys += rowPhys[i];

    const paintedLive = rows.map((r, i) => (rowWidths[i] < cols ? `${paint(r)}\x1b[K` : `\x1b[2K${paint(r)}`)).join("\r\n");
    const curCol = Math.min(cursor.col, Math.max(0, cols - 1));
    const frameKey = `${cols}\0${height}\0${newLivePhys}\0${cursorPhys}\0${curCol}\0${this.unfocused ? 1 : 0}\0${paintedLive}`;
    // Skip no-op tick repaints when nothing committed, screen wasn't cleared, and the live frame is byte-identical.
    if (!force && pendingCount === 0 && prevLivePhys > 0 && prevLivePhys === newLivePhys && frameKey === this._lastLiveFrameKey) {
      return;
    }

    out.push(paintedLive);

    const extra = Math.max(0, remOld - newLivePhys);
    for (let i = 0; i < extra; i++) out.push("\x1b[1B\r\x1b[2K");

    const fromBottom = extra + (newLivePhys - 1 - cursorPhys);
    if (fromBottom > 0) out.push(`\x1b[${fromBottom}A`);
    out.push(`\r${curCol > 0 ? `\x1b[${curCol}C` : ""}${this.unfocused ? "\x1b[?25l" : "\x1b[?25h"}\x1b[?2026l`);

    this.output.write(out.join(""));
    this._lastLiveFrameKey = frameKey;
    this.drawnCols = cols;
    this.lastHeight = height;
    this.liveRows = rows.length;
    this.livePhysRows = newLivePhys;
    this.liveWidths = rowWidths;
    this.cursorRow = cursorRow;
    this.cursorPhysRow = cursorPhys;
  }

  // ---- input & compressed pastes -------------------------------------------------------------
  activePasteSpans(buf = this.buf) {
    if (!this.pastes.size || !buf.includes("[paste #")) return [];
    const spans = [];
    PASTE_CHIP_RE.lastIndex = 0;
    let m;
    while ((m = PASTE_CHIP_RE.exec(buf))) {
      const id = Number(m[1]);
      if (this.pastes.has(id)) {
        spans.push({ start: m.index, end: m.index + m[0].length, id, marker: m[0] });
      }
    }
    return spans;
  }

  _pasteSpanTouching(pos, mode) {
    for (const sp of this.activePasteSpans()) {
      if (mode === "end" && pos > sp.start && pos <= sp.end) return sp;
      if (mode === "start" && pos >= sp.start && pos < sp.end) return sp;
      if (mode === "inside" && pos > sp.start && pos < sp.end) return sp;
    }
    return null;
  }

  _pruneUnusedPastes() {
    if (!this.buf) {
      this.pastes.clear();
      this.pasteSeq = 0;
      return;
    }
    if (!this.pastes.size) return;
    const used = new Set(this.activePasteSpans().map((sp) => sp.id));
    for (const id of [...this.pastes.keys()]) {
      if (!used.has(id)) this.pastes.delete(id);
    }
  }

  expandPastes(text = this.buf, pastes = this.pastes) {
    if (!pastes.size || !text.includes("[paste #")) return text;
    return text.replace(PASTE_CHIP_RE, (full, idStr) => {
      const id = Number(idStr);
      return pastes.has(id) ? pastes.get(id) : full;
    });
  }

  insertPaste(raw) {
    const clean = String(raw || "")
      .replace(/\r\n?/g, "\n")
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "");
    if (!clean) return;
    const trimmed = clean.endsWith("\n") ? clean.slice(0, -1) : clean;
    if (!trimmed) return;
    const lines = trimmed.split("\n");
    if (lines.length >= 2 || trimmed.length > PASTE_LARGE_CHARS) {
      const id = ++this.pasteSeq;
      this.pastes.set(id, clean);
      const chip = lines.length >= 2
        ? `[paste #${id} +${lines.length} lines]`
        : `[paste #${id} ${trimmed.length} chars]`;
      this.insert(chip);
      return;
    }
    this.insert(trimmed);
  }

  setBuf(text, cur = text.length, { keepPastes = false } = {}) {
    this.buf = text;
    this.cur = Math.max(0, Math.min(cur, text.length));
    this.hint = "";
    if (!keepPastes) this._pruneUnusedPastes();
    this.schedule();
  }

  insert(text) {
    // Never splice typed characters into the middle of an active paste chip.
    const inside = this._pasteSpanTouching(this.cur, "inside");
    const pos = inside ? inside.end : this.cur;
    this.setBuf(this.buf.slice(0, pos) + text + this.buf.slice(pos), pos + text.length, { keepPastes: true });
  }

  submit() {
    const expanded = this.expandPastes(this.buf, this.pastes);
    if (!expanded.trim()) return;
    this.history.push({ buf: this.buf, pastes: new Map(this.pastes), text: expanded });
    this.histIdx = -1;
    this.pastes.clear();
    this.pasteSeq = 0;
    this.setBuf("");
    this.queue.push(expanded.trim());
    this.onSubmit();
  }

  wordLeft(pos) {
    let i = pos;
    while (i > 0 && /\s/.test(this.buf[i - 1])) i--;
    const sp = this._pasteSpanTouching(i, "end");
    if (sp) return sp.start;
    while (i > 0 && !/\s/.test(this.buf[i - 1])) i--;
    return i;
  }

  wordRight(pos) {
    let i = pos;
    while (i < this.buf.length && /\s/.test(this.buf[i])) i++;
    const sp = this._pasteSpanTouching(i, "start");
    if (sp) return sp.end;
    while (i < this.buf.length && !/\s/.test(this.buf[i])) i++;
    return i;
  }

  _resetHoldDelete() {
    this.holdDeleteKey = null;
    this.holdDeleteStart = undefined;
    this.lastDeleteAt = undefined;
    this.holdDeleteCleared = false;
  }

  /** Hold-to-clear: repeated Backspace/Delete within 200 ms for >1.3 s clears the entire input. */
  _trackHoldDelete(which) {
    const t = this.now();
    if (
      this.holdDeleteKey !== which
      || this.holdDeleteStart === undefined
      || this.lastDeleteAt === undefined
      || t - this.lastDeleteAt > HOLD_DELETE_GAP_MS
    ) {
      this.holdDeleteKey = which;
      this.holdDeleteStart = t;
      this.holdDeleteCleared = false;
    }
    this.lastDeleteAt = t;
    if (this.holdDeleteCleared) return true;
    if (t - this.holdDeleteStart > HOLD_DELETE_CLEAR_MS) {
      this.holdDeleteCleared = true;
      this.pastes.clear();
      this.pasteSeq = 0;
      this.setBuf("");
      return true;
    }
    return false;
  }

  _updateBurstSpans(width, height, livePhys) {
    let committedPhys = 0;
    let entries = [];
    const cached = this._burstLayoutCache;
    if (cached && cached.width === width && cached.burstRev === this._burstRev) {
      // Kept current by _pushLog/_trimLog: no pass over the history.
      committedPhys = cached.committedPhys;
      entries = cached.entries;
    } else {
      // Width changed or a burst expanded/collapsed: measure the whole history once.
      const md = createMarkdown(this.P);
      for (let i = 0; i < this.log.length; i++) {
        const e = this.log[i];
        if (e.mdReset) { e._rows = 0; md.reset(); continue; }
        const rendered = e.md !== undefined ? md.line(e.md, width) : e.fn(width);
        const lineCount = rendered.length;
        e._rows = lineCount;
        if (e.burst && lineCount > 0) entries.push({ entry: e, startOffset: committedPhys, lineCount });
        committedPhys += lineCount;
      }
      this._burstLayoutCache = { width, burstRev: this._burstRev, committedPhys, entries };
    }
    // Terminal scrollback is irreversible until a full clear/replay: shrinking livePhys never pulls scrolled rows back.
    this.viewportScrollTop = Math.max(this.viewportScrollTop, committedPhys + livePhys - height);
    const scrollOffset = this.viewportScrollTop;
    const liveTopScreenRow = Math.max(1, committedPhys - scrollOffset + 1);
    const spans = [];
    for (let i = entries.length - 1; i >= 0; i--) {
      const { entry, startOffset, lineCount } = entries[i];
      const sRow = startOffset - scrollOffset + 1;
      const eRow = startOffset + lineCount - scrollOffset;
      if (eRow < 1) break; // entries run top to bottom: everything earlier is above the screen too
      if (sRow >= liveTopScreenRow) continue;
      const logIndex = this._logIndexOf(entry);
      if (logIndex < 0) continue;
      spans.push({ logIndex, entry, startRow: Math.max(1, sRow), endRow: Math.min(liveTopScreenRow - 1, eRow) });
    }
    this.lastBurstSpans = spans;
    return liveTopScreenRow;
  }

  _flushEscBuf() {
    this._escTimer = null;
    const buf = this._escBuf;
    this._escBuf = "";
    if (!buf || this.closed || !this._keyStream) return;
    // Never leak truncated mouse or private CSI reports into readline as literal text.
    if (/^\x1b\[[<=>?M]/.test(buf)) return;
    this._keyStream.write(buf);
  }

  _armEscTimer(ms = ESC_FILTER_TIMEOUT_MS) {
    clearTimeout(this._escTimer);
    this._escTimer = setTimeout(() => this._flushEscBuf(), ms);
    this._escTimer.unref?.();
  }

  _feedInput(chunk) {
    if (this.closed || !this._keyStream) return;
    clearTimeout(this._escTimer);
    this._escTimer = null;
    const str = Buffer.isBuffer(chunk) ? this._decoder.write(chunk) : String(chunk ?? "");
    const data = this._escBuf + str;
    this._escBuf = "";
    let out = "";
    const flushOut = () => {
      if (!out || this.closed || !this._keyStream) { out = ""; return; }
      if (this.unfocused) this.unfocused = false;
      this._keyStream.write(out);
      out = "";
    };
    let i = 0;
    while (i < data.length && !this.closed) {
      const esc = data.indexOf("\x1b", i);
      if (esc < 0) { out += data.slice(i); break; }
      if (esc > i) { out += data.slice(i, esc); i = esc; }
      const rest = data.slice(i);
      if (rest.length === 1) {
        this._escBuf = rest;
        this._armEscTimer();
        break;
      }
      if (rest[1] !== "[") {
        out += "\x1b";
        i += 1;
        continue;
      }
      if (rest.length === 2) {
        this._escBuf = rest;
        this._armEscTimer();
        break;
      }
      const pfx = rest[2];
      // FocusIn (`\x1b[I`) / FocusOut (`\x1b[O`): hide hardware cursor while unfocused to avoid hollow box
      if (pfx === "I" || pfx === "O") {
        flushOut();
        const nextUnfocused = pfx === "O";
        if (this.unfocused !== nextUnfocused) {
          this.unfocused = nextUnfocused;
          if (nextUnfocused) this.output.write("\x1b[?25l");
          else this.render(true);
        }
        i += 3;
        continue;
      }
      // Private-parameter CSI (SGR mouse `\x1b[<...M/m`, DA1/DA2 `\x1b[?...`, `\x1b[>...`, `\x1b[=...`)
      if (pfx === "<" || pfx === "=" || pfx === ">" || pfx === "?") {
        const m = PRIVATE_CSI_COMPLETE_RE.exec(rest);
        if (m) {
          flushOut();
          if (pfx === "<") this._handleSgrMouse(m[0]);
          i += m[0].length;
          continue;
        }
        if (rest.length < 64 && PRIVATE_CSI_PREFIX_RE.test(rest)) {
          this._escBuf = rest;
          this._armEscTimer(ESC_TIMEOUT_MS);
          break;
        }
        // Malformed private CSI (e.g. interrupted by a new ESC): drop prefix + params cleanly.
        const bad = PRIVATE_CSI_MALFORMED_RE.exec(rest);
        i += bad ? bad[0].length : 3;
        continue;
      }
      // Legacy X10/VT200 mouse (`\x1b[M` + 3 raw coordinate chars)
      if (pfx === "M") {
        if (rest.length < 6) {
          this._escBuf = rest;
          this._armEscTimer(ESC_TIMEOUT_MS);
          break;
        }
        flushOut();
        const cb = rest.charCodeAt(3) - 32;
        const cx = rest.charCodeAt(4) - 32;
        const cy = rest.charCodeAt(5) - 32;
        if (cb === 0 && cx >= 1 && cy >= 1) this._handleSgrMouse(`\x1b[<0;${cx};${cy}M`);
        i += 6;
        continue;
      }
      // URXVT mouse (`\x1b[Cb;Cx;CyM`)
      const urxvt = URXVT_MOUSE_COMPLETE_RE.exec(rest);
      if (urxvt) {
        flushOut();
        const cb = Number(urxvt[1]) - 32;
        const cx = Number(urxvt[2]);
        const cy = Number(urxvt[3]);
        if (cb === 0 && cx >= 1 && cy >= 1) this._handleSgrMouse(`\x1b[<0;${cx};${cy}M`);
        i += urxvt[0].length;
        continue;
      }
      if (rest.length < 32 && URXVT_MOUSE_PREFIX_RE.test(rest)) {
        this._escBuf = rest;
        this._armEscTimer();
        break;
      }
      out += "\x1b[";
      i += 2;
    }
    flushOut();
  }

  _handleSgrMouse(seq) {
    const m = SGR_MOUSE_RE.exec(String(seq || ""));
    if (!m) return false;
    if (this.closed || this.picker || this.pasting) return true;
    const btn = Number(m[1]);
    const row = Number(m[3]);
    const kind = m[4];
    if (btn !== 0 || kind !== "M") return true;
    if (this.lastUsapRowSpan && row >= this.lastUsapRowSpan.startRow && row <= this.lastUsapRowSpan.endRow) {
      this.toggleUsap();
      return true;
    }
    if (this.lastTodoRowSpan && row >= this.lastTodoRowSpan.startRow && row <= this.lastTodoRowSpan.endRow) {
      this.toggleTodo();
      return true;
    }
    const hit = this.lastBurstSpans.find((sp) => row >= sp.startRow && row <= sp.endRow);
    if (hit) {
      // By entry, not by index: history trimmed since the last frame must not open a different block.
      const idx = hit.entry ? this._logIndexOf(hit.entry) : hit.logIndex;
      if (idx < 0) return true;
      this.toggleBurst(idx);
      return true;
    }
    return true;
  }

  key(s, k = {}) {
    if (this.closed) return;
    if (k.sequence && SGR_MOUSE_RE.test(k.sequence)) {
      this._sgrFallback = "";
      this._handleSgrMouse(k.sequence);
      return;
    }
    // Defense-in-depth if an external caller forwards raw readline keypress events into key().
    if (k.sequence === "\x1b[<") {
      this._sgrFallback = "\x1b[<";
      return;
    }
    if (this._sgrFallback) {
      if (s && /^[0-9;]$/.test(s) && this._sgrFallback.length < 32) {
        this._sgrFallback += s;
        return;
      }
      if (s === "M" || s === "m") {
        const seq = this._sgrFallback + s;
        this._sgrFallback = "";
        this._handleSgrMouse(seq);
        return;
      }
      this._sgrFallback = "";
    }
    const name = k.name;
    if (!this.pasting && !this.picker && k.ctrl && name === "o") {
      this.toggleBurst();
      return;
    }
    if (!this.pasting && !this.picker && k.ctrl && name === "t") {
      this.toggleTodo();
      return;
    }
    if (!this.pasting && !this.picker && k.ctrl && name === "g") {
      this.toggleUsap();
      return;
    }
    const isPlainHoldDelete = !this.pasting && !this.picker && !k.meta && !k.ctrl && (name === "backspace" || name === "delete");
    if (!isPlainHoldDelete) this._resetHoldDelete();
    if (name === "paste-start") { this.pasting = true; this.pasteBuf = ""; return; }
    if (name === "paste-end") {
      this.pasting = false;
      const raw = this.pasteBuf;
      this.pasteBuf = "";
      this.insertPaste(raw);
      return;
    }
    if (this.pasting) {
      if (name === "return" || name === "enter") this.pasteBuf += s === "\r" ? "\r" : "\n"; // "\r\n" is one line break
      else if (s) this.pasteBuf += s;
      return;
    }
    if (this.picker) { this.pickerKey(s, k); return; }
    if (k.ctrl && name === "c") {
      if (this.busy) { this.onInterrupt(); return; }
      if (this.buf) { this.setBuf(""); this.lastCtrlC = 0; return; }
      const now = Date.now();
      if (now - this.lastCtrlC < 1500) { this.onExit(); return; }
      this.lastCtrlC = now;
      this.hint = "Press Ctrl-C again to exit";
      this.schedule();
      return;
    }
    if (k.ctrl && name === "d") {
      if (!this.buf && !this.busy) this.onExit();
      else if (this.cur < this.buf.length) {
        const sp = this._pasteSpanTouching(this.cur, "start");
        if (sp) this.setBuf(this.buf.slice(0, sp.start) + this.buf.slice(sp.end), sp.start);
        else this.setBuf(this.buf.slice(0, this.cur) + this.buf.slice(graphemeBounds(this.buf, this.cur).next), this.cur);
      }
      return;
    }
    if (name === "escape") { if (this.busy) this.onInterrupt(); return; }
    if (name === "return" || name === "enter") {
      if (k.meta || k.shift) { this.insert("\n"); return; }
      if (this.buf.endsWith("\\") && this.cur === this.buf.length) { this.setBuf(`${this.buf.slice(0, -1)}\n`); return; }
      // A partial command with exactly one match runs that command (`/mod` -> `/model`).
      const completed = this.completion();
      if (completed) this.setBuf(completed);
      this.submit();
      return;
    }
    if (name === "tab") {
      const t = /^\/(thinking|effort) (\S*)$/.exec(this.buf);
      if (t) {
        const want = t[2].toLowerCase();
        const l = THINKING_LEVELS.find((x) => x.startsWith(want));
        if (l) this.setBuf(`/${t[1]} ${l}`);
        return;
      }
      const arg = /^\/model (\S*)$/.exec(this.buf);
      if (arg && Array.isArray(this.modelChoices)) {
        const want = arg[1].toLowerCase();
        const m = this.modelChoices.find((c) => c.id.toLowerCase().startsWith(want));
        if (m) this.setBuf(`/model ${m.id} `);
        return;
      }
      if (this.buf.startsWith("/") && !this.buf.includes(" ")) {
        const want = this.buf.toLowerCase();
        const m = SLASH_COMMANDS.find(([c]) => c.startsWith(want));
        if (m) this.setBuf(`${m[0]} `);
      }
      return;
    }
    if (name === "backspace") {
      if (k.meta || (k.ctrl && name === "w")) { const to = this.wordLeft(this.cur); this.setBuf(this.buf.slice(0, to) + this.buf.slice(this.cur), to); return; }
      if (this._trackHoldDelete("backspace")) return;
      if (this.cur > 0) {
        const sp = this._pasteSpanTouching(this.cur, "end");
        if (sp) {
          this.setBuf(this.buf.slice(0, sp.start) + this.buf.slice(sp.end), sp.start);
          return;
        }
        const { prev } = graphemeBounds(this.buf, this.cur);
        this.setBuf(this.buf.slice(0, prev) + this.buf.slice(this.cur), prev);
      }
      return;
    }
    if (name === "delete") {
      if (this._trackHoldDelete("delete")) return;
      if (this.cur < this.buf.length) {
        const sp = this._pasteSpanTouching(this.cur, "start");
        if (sp) this.setBuf(this.buf.slice(0, sp.start) + this.buf.slice(sp.end), sp.start);
        else this.setBuf(this.buf.slice(0, this.cur) + this.buf.slice(graphemeBounds(this.buf, this.cur).next), this.cur);
      }
      return;
    }
    if (k.ctrl && name === "w") { const to = this.wordLeft(this.cur); this.setBuf(this.buf.slice(0, to) + this.buf.slice(this.cur), to); return; }
    if (k.ctrl && name === "u") { const ls = this.buf.lastIndexOf("\n", this.cur - 1) + 1; this.setBuf(this.buf.slice(0, ls) + this.buf.slice(this.cur), ls); return; }
    if (k.ctrl && name === "k") { let le = this.buf.indexOf("\n", this.cur); if (le < 0) le = this.buf.length; this.setBuf(this.buf.slice(0, this.cur) + this.buf.slice(le), this.cur); return; }
    if ((k.ctrl && name === "a") || name === "home") { this.cur = this.buf.lastIndexOf("\n", this.cur - 1) + 1; this.schedule(); return; }
    if ((k.ctrl && name === "e") || name === "end") { const le = this.buf.indexOf("\n", this.cur); this.cur = le < 0 ? this.buf.length : le; this.schedule(); return; }
    if (name === "left" || (k.ctrl && name === "b")) {
      if (k.meta || (k.ctrl && name === "left")) {
        this.cur = this.wordLeft(this.cur);
      } else {
        const sp = this._pasteSpanTouching(this.cur, "end");
        this.cur = sp ? sp.start : graphemeBounds(this.buf, this.cur).prev;
      }
      this.schedule();
      return;
    }
    if (name === "right" || (k.ctrl && name === "f")) {
      if (k.meta || (k.ctrl && name === "right")) {
        this.cur = this.wordRight(this.cur);
      } else {
        const sp = this._pasteSpanTouching(this.cur, "start");
        this.cur = sp ? sp.end : graphemeBounds(this.buf, this.cur).next;
      }
      this.schedule();
      return;
    }
    if (k.meta && name === "b") { this.cur = this.wordLeft(this.cur); this.schedule(); return; }
    if (k.meta && name === "f") { this.cur = this.wordRight(this.cur); this.schedule(); return; }
    if (name === "up" || name === "down") {
      if (this.buf.includes("\n")) {
        const ls = this.buf.lastIndexOf("\n", this.cur - 1) + 1;
        const col = this.cur - ls;
        const from = this.cur;
        if (name === "up" && ls > 0) {
          const pls = this.buf.lastIndexOf("\n", ls - 2) + 1;
          this.cur = Math.min(pls + col, ls - 1);
        } else if (name === "down") {
          const le = this.buf.indexOf("\n", this.cur);
          if (le >= 0) {
            const nle = this.buf.indexOf("\n", le + 1);
            this.cur = Math.min(le + 1 + col, nle < 0 ? this.buf.length : nle);
          }
        }
        // Never inside a character of the line arrived at: the one before ends here, or the cursor goes to its start.
        if (this.cur !== from && this.cur > 0) {
          const start = graphemeBounds(this.buf, this.cur).prev;
          if (graphemeBounds(this.buf, start).next !== this.cur) this.cur = start;
        }
        this.schedule();
        return;
      }
      if (!this.history.length) return;
      if (name === "up" && this.histIdx < 0) this.draft = { buf: this.buf, pastes: new Map(this.pastes) };
      if (name === "up") this.histIdx = this.histIdx < 0 ? this.history.length - 1 : Math.max(0, this.histIdx - 1);
      else if (this.histIdx >= 0) this.histIdx = this.histIdx + 1 >= this.history.length ? -1 : this.histIdx + 1;
      if (this.histIdx < 0) {
        const draft = this.draft || { buf: "", pastes: new Map() };
        this.draft = null;
        this.pastes = new Map(draft.pastes);
        this.pasteSeq = this.pastes.size ? Math.max(...this.pastes.keys()) : 0;
        this.setBuf(draft.buf, draft.buf.length, { keepPastes: true });
      } else {
        const entry = this.history[this.histIdx];
        this.pastes = new Map(entry.pastes);
        this.pasteSeq = this.pastes.size ? Math.max(...this.pastes.keys()) : 0;
        this.setBuf(entry.buf, entry.buf.length, { keepPastes: true });
      }
      return;
    }
    if (k.ctrl || k.meta) return;
    if (s && s.length > 1 && (s.includes("\n") || s.includes("\r") || s.length > PASTE_LARGE_CHARS)) {
      this.insertPaste(s);
      return;
    }
    if (s && !/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(s)) this.insert(s);
  }
}
