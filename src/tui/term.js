/**
 * Terminal primitives for the Gauss TUI: display width, styled segments, wrapping, and a muted neutral palette.
 * Zero dependencies; every function is pure except palette detection (reads env once).
 */

const RESET = "\x1b[0m";

// ---- display width ---------------------------------------------------------------------------

function cpWidth(cp) {
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if ((cp >= 0x300 && cp <= 0x36f) || (cp >= 0x200b && cp <= 0x200f) || (cp >= 0xfe00 && cp <= 0xfe0f) || cp === 0x200d) return 0;
  if (
    (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3)
    || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe4f) || (cp >= 0xff00 && cp <= 0xff60)
    || (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f300 && cp <= 0x1f64f) || (cp >= 0x1f900 && cp <= 0x1f9ff)
    || (cp >= 0x1f680 && cp <= 0x1f6ff) || (cp >= 0x20000 && cp <= 0x3fffd)
  ) return 2;
  return 1;
}

export function strWidth(text) {
  let w = 0;
  for (const ch of String(text)) w += cpWidth(ch.codePointAt(0));
  return w;
}

/** Cut plain text to `width` columns, adding `ellipsis` when cut. */
export function cut(text, width, ellipsis = "…") {
  const s = String(text);
  if (strWidth(s) <= width) return s;
  if (width <= 0) return "";
  const room = width - strWidth(ellipsis);
  let out = "";
  let w = 0;
  for (const ch of s) {
    const cw = cpWidth(ch.codePointAt(0));
    if (w + cw > room) break;
    out += ch;
    w += cw;
  }
  return out + ellipsis;
}

export function oneLine(text) {
  return String(text ?? "").replace(/[\r\n\t]+/g, " ").replace(/ {2,}/g, " ").trim();
}

// ---- palette ---------------------------------------------------------------------------------

/** Muted neutral scheme: grey ink, a cool steel accent, low-chroma state colors. */
export const DARK = Object.freeze({
  bright: "#eceef1",
  text: "#d3d6db",
  muted: "#9ba1aa",
  dim: "#6c727b",
  accent: "#a7b3c3",
  success: "#8db897",
  warning: "#cdb27c",
  error: "#d88d8d",
  code: "#a9bdd5",
  rule: "#3a3f47",
  raised: "#1e2127",
});

function hexRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function to256([r, g, b]) {
  const q = (v) => (v < 48 ? 0 : v < 115 ? 1 : Math.floor((v - 35) / 40));
  if (Math.abs(r - g) < 10 && Math.abs(g - b) < 10) {
    if (r < 8) return 16;
    if (r > 248) return 231;
    return 232 + Math.round(((r - 8) / 247) * 24);
  }
  return 16 + 36 * q(r) + 6 * q(g) + q(b);
}

export function createPalette(env = process.env, { color = true } = {}) {
  const off = !color || env.NO_COLOR !== undefined || env.TERM === "dumb";
  const truecolor = /truecolor|24bit/i.test(env.COLORTERM || "");
  const fg = (hex) => (off ? "" : truecolor ? `\x1b[38;2;${hexRgb(hex).join(";")}m` : `\x1b[38;5;${to256(hexRgb(hex))}m`);
  const bg = (hex) => (off ? "" : truecolor ? `\x1b[48;2;${hexRgb(hex).join(";")}m` : `\x1b[48;5;${to256(hexRgb(hex))}m`);
  const p = {};
  for (const [k, v] of Object.entries(DARK)) p[k] = fg(v);
  p.bold = off ? "" : "\x1b[1m";
  p.raisedBg = bg(DARK.raised);
  p.off = off;
  return p;
}

// ---- segments --------------------------------------------------------------------------------
// A line is an array of [text, style] pairs; style is an SGR prefix string ("" for default).

export function segWidth(segs) {
  let w = 0;
  for (const [t] of segs) w += strWidth(t);
  return w;
}

export function paint(segs, { bg = "" } = {}) {
  let out = "";
  for (const [t, s] of segs) {
    if (!t) continue;
    out += s || bg ? `${bg}${s}${t}${RESET}` : t;
  }
  return out;
}

/** Truncate a segment line to `width`, ending with a styled ellipsis. */
export function fitSegs(segs, width, ellipsisStyle = "") {
  if (segWidth(segs) <= width) return segs;
  const out = [];
  let room = Math.max(0, width - 1);
  for (const [t, s] of segs) {
    const w = strWidth(t);
    if (w <= room) { out.push([t, s]); room -= w; continue; }
    if (room > 0) out.push([cut(t, room, ""), s]);
    break;
  }
  out.push(["…", ellipsisStyle]);
  return out;
}

/**
 * Greedy word wrap of styled segments. `first`/`rest` are prefix segment arrays for the first and continuation rows.
 * Words longer than the row are split by character.
 */
export function wrapSegs(segs, width, { first = [], rest = first } = {}) {
  const tokens = [];
  for (const [t, s] of segs) {
    for (const part of String(t).split(/(\s+)/)) if (part) tokens.push([part, s, /^\s+$/.test(part)]);
  }
  const rows = [];
  let row = [...first];
  let w = segWidth(first);
  let room = Math.max(1, width - w);
  let empty = true;
  const push = () => { rows.push(row); row = [...rest]; w = segWidth(rest); room = Math.max(1, width - w); empty = true; };
  for (const [t, s, space] of tokens) {
    const tw = strWidth(t);
    if (space) {
      if (!empty && tw <= room) { row.push([t, s]); room -= tw; }
      continue;
    }
    if (tw <= room) { row.push([t, s]); room -= tw; empty = false; continue; }
    if (!empty && tw <= width - segWidth(rest)) {
      // drop trailing spaces before breaking
      while (row.length && /^\s+$/.test(row[row.length - 1][0])) row.pop();
      push();
      row.push([t, s]); room -= tw; empty = false;
      continue;
    }
    // hard split
    let chunk = "";
    let cw = 0;
    for (const ch of t) {
      const chw = cpWidth(ch.codePointAt(0));
      if (cw + chw > room) {
        if (chunk) row.push([chunk, s]);
        push();
        chunk = ""; cw = 0;
      }
      chunk += ch; cw += chw;
    }
    if (chunk) { row.push([chunk, s]); room -= cw; empty = false; }
  }
  if (!empty || rows.length === 0) rows.push(row);
  return rows;
}

export function fmtTokens(n) {
  const v = Number(n) || 0;
  if (v >= 1e9) return `${Number((v / 1e9).toPrecision(3))}B`;
  if (v >= 1e6) return `${Number((v / 1e6).toPrecision(3))}M`;
  if (v >= 1e3) return `${Number((v / 1e3).toPrecision(3))}k`;
  return String(Math.round(v));
}

export function fmtElapsed(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

export { RESET };
