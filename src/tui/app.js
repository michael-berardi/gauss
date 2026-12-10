import { emitKeypressEvents } from "node:readline";
import { createMarkdown } from "./markdown.js";
import {
  createPalette, cut, fitSegs, fmtElapsed, fmtTokens, oneLine, paint, segWidth, strWidth, wrapSegs,
} from "./term.js";

/**
 * Gauss terminal UI (main screen, so terminal hosts can read and scroll it).
 *
 * Layout, top to bottom:
 *   scrollback   committed history: user messages on a raised band, Markdown replies, collapsed step rows
 *   live region  redrawn in place: streaming line, "◆ Working · 2 steps · 3 commands", running commands
 *   band         ◆ model · effort · status ━━━━──── ◫ 3%/200k · 1.2M tok · 95% cache · $0.12
 *   composer     └ Message
 *
 * Rendering is coalesced (≤30 fps) and never awaited by the agent loop, so model streaming is never slowed.
 */

export const SLASH_COMMANDS = Object.freeze([
  ["/help", "show commands and keys"],
  ["/model", "switch provider/model: /model <provider> <model> [effort]"],
  ["/context", "context, cache, account and transcript path"],
  ["/compact", "deterministic compaction now (no model call)"],
  ["/undo", "restore the workspace to the previous turn"],
  ["/export", "export the conversation to Markdown"],
  ["/clear", "clear the conversation"],
  ["/quit", "exit"],
]);

const FRAME_MS = 33;

function firstLine(cmd) {
  const lines = String(cmd || "").split("\n");
  const head = oneLine(lines[0]);
  const more = lines.length - 1;
  return { head, more };
}

export function errorLine(output) {
  const lines = String(output || "").split("\n").map((l) => l.trim()).filter(Boolean)
    .filter((l) => !/^\[(exit \d+|timeout|cancelled)/.test(l));
  return oneLine(lines.at(-1) || "");
}

/** Pure description of a tool burst, shared by live and committed rendering. */
export function burstSummary(burst) {
  const calls = burst.calls;
  const failed = calls.filter((c) => c.done && c.isError && !c.cancelled);
  const cancelled = calls.filter((c) => c.cancelled);
  const running = calls.filter((c) => !c.done);
  const parts = [];
  if (burst.steps.size > 1) parts.push(`${burst.steps.size} steps`);
  parts.push(calls.length === 1 ? "1 command" : `${calls.length} commands`);
  if (failed.length) parts.push(`${failed.length} failed`);
  return { parts, failed, cancelled, running };
}

export class GaussTui {
  constructor({ input, output, env = process.env, model = {}, onSubmit, onInterrupt, onExit }) {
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
    this.lastWidth = 0;
    this.lastBlock = "none";
    this.liveRows = 0;
    this.liveWidths = [];
    this.cursorRow = 0;
    this.renderTimer = null;
    this.tickTimer = null;
    this.closed = false;

    // turn state
    this.busy = false;
    this.phase = "ready"; // ready | waiting | thinking | writing | tools | complete | error | stopped
    this.phaseDetail = "";
    this.turnStarted = 0;
    this.textBuf = "";
    this.burst = null;
    this.queue = [];

    // editor state
    this.buf = "";
    this.cur = 0;
    this.history = [];
    this.histIdx = -1;
    this.pasting = false;
    this.lastCtrlC = 0;
    this.hint = "";
  }

  // ---- geometry ------------------------------------------------------------------------------
  get width() { return Math.max(20, (this.output.columns || 100) - 1); }
  get height() { return Math.max(8, this.output.rows || 40); }

  // ---- lifecycle -----------------------------------------------------------------------------
  start(headerInfo) {
    if (this.live) {
      emitKeypressEvents(this.input);
      this.input.setRawMode?.(true);
      this.input.resume();
      this.output.write("\x1b[?2004h");
      this._onKey = (s, k) => this.key(s, k);
      this.input.on("keypress", this._onKey);
      this._onResize = () => this.resize();
      this.output.on("resize", this._onResize);
    }
    this.header(headerInfo);
    this.render(true);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.renderTimer);
    clearInterval(this.tickTimer);
    if (this.live) {
      this.flush({ final: true });
      this.input.off("keypress", this._onKey);
      this.output.off("resize", this._onResize);
      this.output.write("\x1b[?2004l\x1b[?25h");
      try { this.input.setRawMode?.(false); } catch { /* ignore */ }
      this.input.pause();
    } else {
      this.flush({ final: true });
    }
  }

  // ---- committed output ----------------------------------------------------------------------
  /** Commit a block rendered by `fn(width)`; it is replayed at the new width after a resize. */
  commit(fn) {
    this.log.push({ fn });
    if (this.log.length > 4000) this.log.splice(0, this.log.length - 4000);
    for (const r of fn(this.width)) this.pending.push(Array.isArray(r) ? paint(r) : r);
    this.schedule();
  }

  commitMd(line) {
    this.log.push({ md: line });
    for (const r of this.md.line(line, this.width)) this.pending.push(paint(r));
    this.schedule();
  }

  replay(width) {
    const md = createMarkdown(this.P);
    const out = [];
    for (const e of this.log) {
      const rows = e.md !== undefined ? md.line(e.md, width) : e.fn(width);
      for (const r of rows) out.push(Array.isArray(r) ? paint(r) : r);
    }
    return out;
  }

  gap(kind) {
    // The user band carries its own padding rows, so nothing needs a spacer after it.
    if (this.lastBlock !== "none" && this.lastBlock !== "user" && (this.lastBlock !== kind || kind !== "text")) this.commit(() => [""]);
    this.lastBlock = kind;
  }

  header(info) {
    this.commit((w) => this.headerRows(info, w));
    this.lastBlock = "header";
  }

  headerRows({ provider, cwd, account }, w) {
    const P = this.P;
    const left = [["◆ ", P.accent], ["GAUSS", `${P.bold}${P.bright}`]];
    const hints = w >= 64 ? "/ commands · /model · /context" : w >= 40 ? "/ · /model" : "";
    const spare = w - segWidth(left) - strWidth(hints);
    const row = spare >= 2 ? [...left, [" ".repeat(spare), ""], [hints, P.dim]] : left;
    const home = this.env.HOME && cwd.startsWith(this.env.HOME) ? `~${cwd.slice(this.env.HOME.length)}` : cwd;
    const sub = [["  ", ""], [cut(`${provider}${account ? ` · ${account}` : ""} · ${home}`, w - 2), P.dim]];
    return [row, sub];
  }

  user(text) {
    const P = this.P;
    this.gap("user");
    this.commit((w) => this.userRows(text, w));
  }

  userRows(text, w) {
    const P = this.P;
    const rows = [];
    for (const ln of String(text).split("\n")) {
      rows.push(...wrapSegs([[ln, P.bright]], w - 2, { first: [[" ", ""]], rest: [[" ", ""]] }));
    }
    const bg = P.raisedBg;
    const pad = (r) => {
      const fill = Math.max(0, w - segWidth(r));
      return paint([...r, [" ".repeat(fill), ""]], { bg });
    };
    return [pad([]), ...rows.map(pad), pad([])];
  }

  note(text, tone = "muted", mark = "◇") {
    const P = this.P;
    this.finishText();
    this.finishBurst();
    this.gap("note");
    this.commit((w) => wrapSegs([[text, P[tone]]], w, { first: [[" ", ""], [`${mark} `, P[tone]]], rest: [["   ", ""]] }));
  }

  plain(text) {
    this.finishText();
    this.finishBurst();
    this.gap("note");
    for (const ln of String(text).replace(/\n$/, "").split("\n")) {
      this.commit((w) => wrapSegs([[ln, this.P.text]], w, { first: [[" ", ""]], rest: [["   ", ""]] }));
    }
  }

  // ---- turn events ---------------------------------------------------------------------------
  turnStart() {
    this.busy = true;
    this.phase = "waiting";
    this.turnStarted = Date.now();
    this.textBuf = "";
    this.burst = null;
    this.md.reset();
    if (this.live && !this.tickTimer) {
      this.tickTimer = setInterval(() => this.schedule(), 1000);
      this.tickTimer.unref?.();
    }
    this.schedule();
  }

  step(n) {
    this.stepNo = n;
    if (!this.burst || !this.burst.calls.some((c) => !c.done)) this.phase = "waiting";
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

  toolStart({ id, command }) {
    this.finishText();
    if (!this.burst) {
      this.gap("tools");
      this.burst = { steps: new Set(), calls: [] };
    }
    this.burst.steps.add(this.stepNo || 1);
    this.burst.calls.push({ id, command, started: Date.now(), done: false });
    this.phase = "tools";
    this.schedule();
  }

  toolEnd({ id, exitCode, durationMs, isError, output }) {
    const call = this.burst?.calls.find((c) => c.id === id && !c.done) || this.burst?.calls.find((c) => !c.done);
    if (call) {
      call.done = true;
      call.exit = exitCode;
      call.ms = durationMs;
      call.isError = isError;
      call.cancelled = exitCode === 130 && /\[cancelled\]/.test(String(output || ""));
      call.err = isError ? errorLine(output) : "";
    }
    if (this.burst && this.burst.calls.every((c) => c.done)) this.phase = "waiting";
    this.schedule();
  }

  finishBurst() {
    const b = this.burst;
    if (!b) return;
    this.burst = null;
    this.commit((w) => this.burstRows(b, false, w));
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
    const { parts, failed, cancelled, running } = burstSummary(b);
    const rows = [];
    const single = b.calls.length === 1 && b.steps.size <= 1;
    if (live) {
      const lead = this.phase === "thinking" ? "Thinking" : "Working";
      rows.push(fitSegs([[" ", ""], ["◆ ", P.accent], [lead, `${P.bold}${P.text}`], [` · ${parts.join(" · ")}`, P.muted]], w));
      const show = running.slice(-3);
      show.forEach((c, i) => {
        const { head, more } = firstLine(c.command);
        const branch = i === show.length - 1 ? "└" : "├";
        rows.push(fitSegs([
          ["   ", ""], [`${branch} `, P.dim], ["Running ", P.text], [head, P.muted],
          ...(more ? [[` (${more} more lines)`, P.dim]] : []), [` ${fmtElapsed(Date.now() - c.started)}`, P.dim],
        ], w));
      });
      if (running.length > 3) rows.push([["   ", ""], [`… ${running.length - 3} more running`, P.dim]]);
      for (const c of failed.slice(-1)) {
        rows.push(fitSegs([["   ", ""], ["! ", P.error], [`${firstLine(c.command).head}${c.err ? `: ${c.err}` : ""}`, P.muted]], w));
      }
      return rows;
    }
    if (single) {
      const c = b.calls[0];
      const { head, more } = firstLine(c.command);
      const icon = c.cancelled ? ["⊘ ", P.warning] : c.isError ? ["! ", P.error] : ["✓ ", P.success];
      const verb = c.cancelled ? "Interrupted " : "Ran ";
      rows.push(fitSegs([
        [" ", ""], icon, [verb, P.muted], [head, P.muted],
        ...(more ? [[` (${more} more lines)`, P.dim]] : []),
        ...(c.ms >= 2000 ? [[` · ${(c.ms / 1000).toFixed(1)}s`, P.dim]] : []),
      ], w, P.dim));
      if (c.isError && !c.cancelled && c.err) rows.push(fitSegs([["   ", ""], ["└ ", P.dim], [c.err, P.muted]], w, P.dim));
      return rows;
    }
    const icon = cancelled.length ? ["⊘ ", P.warning] : failed.length ? ["! ", P.error] : ["✓ ", P.success];
    rows.push(fitSegs([[" ", ""], icon, [parts.join(" · "), P.muted]], w, P.dim));
    const notable = [...failed.slice(-2), ...cancelled.slice(-1)];
    notable.forEach((c, i) => {
      const branch = i === notable.length - 1 ? "└" : "├";
      const mark = c.cancelled ? ["⊘ ", P.warning] : ["! ", P.error];
      rows.push(fitSegs([["   ", ""], [`${branch} `, P.dim], mark, [`${firstLine(c.command).head}${c.err ? `: ${c.err}` : ""}`, P.muted]], w, P.dim));
    });
    return rows;
  }

  statusText() {
    const el = this.busy ? fmtElapsed(Date.now() - this.turnStarted) : "";
    switch (this.phase) {
      case "waiting": return ["◆ working", "accent", el];
      case "thinking": return ["◆ thinking", "accent", el];
      case "writing": return ["◆ responding", "accent", el];
      case "tools": return ["◆ running", "accent", el];
      case "complete": return ["✓ complete", "success", this.lastElapsed ? fmtElapsed(this.lastElapsed) : ""];
      case "error": return ["! error", "error", ""];
      case "stopped": return ["! stopped", "warning", ""];
      default: return ["", "muted", ""];
    }
  }

  bandRows() {
    const P = this.P;
    const w = this.width;
    const m = this.model;
    const u = m.usage?.() || {};
    const [status, tone, el] = this.statusText();
    const identity = [["◆ ", P.accent], [m.name || "", `${P.bold}${P.text}`]];
    if (m.effort) identity.push([" · ", P.dim], [m.effort, P.text]);
    if (status) identity.push([" · ", P.dim], [status, P[tone]]);
    if (el) identity.push([` ${el}`, P.dim]);

    const pct = u.contextWindow > 0 ? Math.min(100, (u.contextTokens / u.contextWindow) * 100) : null;
    const ctxTone = pct >= 90 ? P.error : pct >= 70 ? P.warning : P.muted;
    const metrics = [[`◫ ${pct === null ? "—" : `${Math.round(pct)}%`}/${fmtTokens(u.contextWindow || 0)}`, ctxTone]];
    const total = (u.input || 0) + (u.output || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0);
    if (total > 0) metrics.push([" · ", P.dim], [`${fmtTokens(total)} tok`, P.muted]);
    if (u.cachedPct > 0) metrics.push([" · ", P.dim], [`${u.cachedPct}% cache`, P.muted]);
    if (u.costUsd > 0) metrics.push([" · ", P.dim], [`$${u.costUsd.toFixed(3)}`, P.muted]);

    const spare = w - 1 - segWidth(identity) - segWidth(metrics);
    if (spare >= 1) {
      let gap = [[" ".repeat(spare), ""]];
      if (spare >= 8) {
        const mw = spare - 2;
        const used = pct === null || pct <= 0 ? 0 : Math.max(1, Math.min(mw, Math.ceil((mw * pct) / 100)));
        const meterTone = pct >= 90 ? P.error : pct >= 70 ? P.warning : P.accent;
        gap = [[" ", ""], ["━".repeat(used), meterTone], ["─".repeat(mw - used), P.rule], [" ", ""]];
      }
      return [[[" ", ""], ...identity, ...gap, ...metrics]];
    }
    const room = w - 3 - segWidth(metrics);
    let lead = [];
    if (room >= 6) {
      const mw = room - 1;
      const used = pct === null || pct <= 0 ? 0 : Math.max(1, Math.min(mw, Math.ceil((mw * pct) / 100)));
      const meterTone = pct >= 90 ? P.error : pct >= 70 ? P.warning : P.accent;
      lead = [["━".repeat(used), meterTone], ["─".repeat(mw - used), P.rule], [" ", ""]];
    }
    return [fitSegs([[" ", ""], ...identity], w, P.dim), fitSegs([["   ", ""], ...lead, ...metrics], w, P.dim)];
  }

  /** Composer rows plus cursor position {row, col} relative to the first composer row. */
  composerRows() {
    const P = this.P;
    const w = this.width;
    const avail = Math.max(4, w - 3);
    const rows = [];
    let cursor = { row: 0, col: 3 };
    if (!this.buf) {
      rows.push([[" ", ""], ["└ ", P.dim], [" ", ""], [this.busy ? "Message (queued until this turn ends)" : "Message", P.dim]]);
      return { rows, cursor };
    }
    // Lay out by characters, honoring explicit newlines.
    let row = [];
    let col = 0;
    let rowText = "";
    const flush = () => {
      rows.push([[" ", ""], [rows.length === 0 ? "└ " : "  ", P.dim], [rowText, P.bright]]);
      rowText = ""; col = 0; row = [];
    };
    let i = 0;
    for (const ch of this.buf) {
      if (i === this.cur) cursor = { row: rows.length, col: 3 + col };
      if (ch === "\n") { flush(); i += ch.length; continue; }
      const cw = strWidth(ch);
      if (col + cw > avail) flush();
      rowText += ch; col += cw;
      i += ch.length;
    }
    if (this.cur >= this.buf.length) {
      if (col >= avail) { flush(); }
      cursor = { row: rows.length, col: 3 + col };
    }
    flush();
    void row;
    return { rows, cursor };
  }

  suggestionRows() {
    const P = this.P;
    if (!this.buf.startsWith("/") || this.buf.includes(" ") || this.buf.includes("\n")) return this.hint ? [[[" ", ""], [this.hint, P.dim]]] : [];
    const matches = SLASH_COMMANDS.filter(([c]) => c.startsWith(this.buf)).slice(0, 6);
    return matches.map(([c, d], i) => fitSegs([["   ", ""], [c.padEnd(10), i === 0 ? P.bright : P.muted], [d, P.dim]], this.width, P.dim));
  }

  liveActivityRows() {
    const P = this.P;
    const w = this.width;
    const rows = [];
    if (this.textBuf) rows.push(...this.md.line(this.textBuf, w, { peek: true }).map((r) => fitSegs(r, w)));
    if (this.burst) {
      if (rows.length) rows.push([]);
      rows.push(...this.burstRows(this.burst, true));
    } else if (this.busy && !this.textBuf && (this.phase === "waiting" || this.phase === "thinking")) {
      const lead = this.phase === "thinking" ? "Thinking" : "Working";
      rows.push([[" ", ""], ["◆ ", P.accent], [lead, `${P.bold}${P.text}`]]);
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
    if (this.width !== this.lastWidth) {
      // The terminal re-wraps old rows at the new width; redraw the whole history instead (as Pi does).
      this.pending = [];
      this._clear = true;
    } else {
      const cols = Math.max(1, this.output.columns || 100);
      let up = 0;
      for (let i = 0; i < this.cursorRow; i++) up += Math.max(1, Math.ceil((this.liveWidths[i] || 0) / cols));
      this._resizeUp = up;
    }
    this.render(true);
  }

  render(force = false, final = false) {
    if (!this.live) return;
    const out = [];
    out.push("\x1b[?25l");
    if (this.lastWidth && this.width !== this.lastWidth) this._clear = true;
    if (this._clear) {
      this._clear = false;
      this._resizeUp = undefined;
      this.pending = this.replay(this.width);
      out.push("\x1b[H\x1b[2J\x1b[3J");
    } else {
      const up = this._resizeUp ?? this.cursorRow;
      this._resizeUp = undefined;
      if (up > 0) out.push(`\x1b[${up}A`);
      out.push("\r\x1b[J");
    }
    this.lastWidth = this.width;
    if (this.pending.length) {
      for (const r of this.pending) out.push(`${r}\x1b[K\r\n`);
      this.pending = [];
    }
    if (final) {
      out.push("\x1b[?25h");
      this.output.write(out.join(""));
      this.liveRows = 0;
      this.cursorRow = 0;
      return;
    }
    const activity = this.liveActivityRows();
    const band = this.bandRows();
    const { rows: comp, cursor } = this.composerRows();
    const sugg = this.suggestionRows();
    const budget = this.height - 1;
    let act = activity;
    const fixed = 1 + band.length + comp.length + sugg.length + (activity.length ? 1 : 0);
    if (act.length + fixed > budget) act = act.slice(Math.max(0, act.length - Math.max(0, budget - fixed)));
    const rows = [[], ...act, ...(act.length ? [[]] : []), ...band, ...comp, ...sugg];
    const painted = rows.map((r) => paint(r));
    out.push(painted.join("\x1b[K\r\n"), "\x1b[K");
    const cursorRow = 1 + act.length + (act.length ? 1 : 0) + band.length + cursor.row;
    const fromBottom = rows.length - 1 - cursorRow;
    if (fromBottom > 0) out.push(`\x1b[${fromBottom}A`);
    out.push(`\r${cursor.col > 0 ? `\x1b[${cursor.col}C` : ""}\x1b[?25h`);
    this.output.write(out.join(""));
    this.liveRows = rows.length;
    this.cursorRow = cursorRow;
    this.liveWidths = rows.map((r) => segWidth(r));
    void force;
  }

  // ---- input ---------------------------------------------------------------------------------
  setBuf(text, cur = text.length) {
    this.buf = text;
    this.cur = cur;
    this.hint = "";
    this.schedule();
  }

  insert(text) {
    this.setBuf(this.buf.slice(0, this.cur) + text + this.buf.slice(this.cur), this.cur + text.length);
  }

  submit() {
    const text = this.buf;
    if (!text.trim()) return;
    this.history.push(text);
    this.histIdx = -1;
    this.setBuf("");
    this.queue.push(text.trim());
    this.onSubmit();
  }

  wordLeft(pos) {
    let i = pos;
    while (i > 0 && /\s/.test(this.buf[i - 1])) i--;
    while (i > 0 && !/\s/.test(this.buf[i - 1])) i--;
    return i;
  }

  wordRight(pos) {
    let i = pos;
    while (i < this.buf.length && /\s/.test(this.buf[i])) i++;
    while (i < this.buf.length && !/\s/.test(this.buf[i])) i++;
    return i;
  }

  key(s, k = {}) {
    if (this.closed) return;
    const name = k.name;
    if (name === "paste-start") { this.pasting = true; return; }
    if (name === "paste-end") { this.pasting = false; return; }
    if (this.pasting) {
      if (name === "return" || name === "enter") this.insert("\n");
      else if (s) this.insert(s.replace(/\r\n?/g, "\n"));
      return;
    }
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
      else if (this.cur < this.buf.length) this.setBuf(this.buf.slice(0, this.cur) + this.buf.slice(this.cur + 1), this.cur);
      return;
    }
    if (name === "escape") { if (this.busy) this.onInterrupt(); return; }
    if (name === "return" || name === "enter") {
      if (k.meta || k.shift) { this.insert("\n"); return; }
      if (this.buf.endsWith("\\") && this.cur === this.buf.length) { this.setBuf(`${this.buf.slice(0, -1)}\n`); return; }
      this.submit();
      return;
    }
    if (name === "tab") {
      if (this.buf.startsWith("/") && !this.buf.includes(" ")) {
        const m = SLASH_COMMANDS.find(([c]) => c.startsWith(this.buf));
        if (m) this.setBuf(`${m[0]} `);
      }
      return;
    }
    if (name === "backspace") {
      if (k.meta || (k.ctrl && name === "w")) { const to = this.wordLeft(this.cur); this.setBuf(this.buf.slice(0, to) + this.buf.slice(this.cur), to); return; }
      if (this.cur > 0) {
        const prev = [...this.buf.slice(0, this.cur)].pop();
        const n = prev ? prev.length : 1;
        this.setBuf(this.buf.slice(0, this.cur - n) + this.buf.slice(this.cur), this.cur - n);
      }
      return;
    }
    if (name === "delete") {
      if (this.cur < this.buf.length) this.setBuf(this.buf.slice(0, this.cur) + this.buf.slice(this.cur + 1), this.cur);
      return;
    }
    if (k.ctrl && name === "w") { const to = this.wordLeft(this.cur); this.setBuf(this.buf.slice(0, to) + this.buf.slice(this.cur), to); return; }
    if (k.ctrl && name === "u") { const ls = this.buf.lastIndexOf("\n", this.cur - 1) + 1; this.setBuf(this.buf.slice(0, ls) + this.buf.slice(this.cur), ls); return; }
    if (k.ctrl && name === "k") { let le = this.buf.indexOf("\n", this.cur); if (le < 0) le = this.buf.length; this.setBuf(this.buf.slice(0, this.cur) + this.buf.slice(le), this.cur); return; }
    if ((k.ctrl && name === "a") || name === "home") { this.cur = this.buf.lastIndexOf("\n", this.cur - 1) + 1; this.schedule(); return; }
    if ((k.ctrl && name === "e") || name === "end") { const le = this.buf.indexOf("\n", this.cur); this.cur = le < 0 ? this.buf.length : le; this.schedule(); return; }
    if (name === "left" || (k.ctrl && name === "b")) {
      this.cur = k.meta || k.ctrl && name === "left" ? this.wordLeft(this.cur) : Math.max(0, this.cur - 1);
      this.schedule();
      return;
    }
    if (name === "right" || (k.ctrl && name === "f")) {
      this.cur = k.meta || k.ctrl && name === "right" ? this.wordRight(this.cur) : Math.min(this.buf.length, this.cur + 1);
      this.schedule();
      return;
    }
    if (k.meta && name === "b") { this.cur = this.wordLeft(this.cur); this.schedule(); return; }
    if (k.meta && name === "f") { this.cur = this.wordRight(this.cur); this.schedule(); return; }
    if (name === "up" || name === "down") {
      if (this.buf.includes("\n")) {
        const ls = this.buf.lastIndexOf("\n", this.cur - 1) + 1;
        const col = this.cur - ls;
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
        this.schedule();
        return;
      }
      if (!this.history.length) return;
      if (name === "up") this.histIdx = this.histIdx < 0 ? this.history.length - 1 : Math.max(0, this.histIdx - 1);
      else if (this.histIdx >= 0) this.histIdx = this.histIdx + 1 >= this.history.length ? -1 : this.histIdx + 1;
      this.setBuf(this.histIdx < 0 ? "" : this.history[this.histIdx]);
      return;
    }
    if (k.ctrl || k.meta) return;
    if (s && !/[\x00-\x08\x0b-\x1f\x7f]/.test(s)) this.insert(s);
  }
}
