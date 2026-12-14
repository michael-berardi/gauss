/**
 * Terminal primitives for the Gauss TUI: display width, styled segments, wrapping, and a muted neutral palette.
 * Zero dependencies; every function is pure except palette detection (reads env once).
 */

const RESET = "\x1b[0m";

// ---- display width ---------------------------------------------------------------------------

/** Symbols below U+1F300 that terminals draw two cells wide (Unicode: East Asian Wide). */
const WIDE_SYMBOLS = new Set([
  [0x231a, 0x231b], [0x23e9, 0x23ec], [0x23f0], [0x23f3], [0x25fd, 0x25fe], [0x2614, 0x2615], [0x2648, 0x2653], [0x267f], [0x2693],
  [0x26a1], [0x26aa, 0x26ab], [0x26bd, 0x26be], [0x26c4, 0x26c5], [0x26ce], [0x26d4], [0x26ea], [0x26f2, 0x26f3], [0x26f5],
  [0x26fa], [0x26fd], [0x2705], [0x270a, 0x270b], [0x2728], [0x274c], [0x274e], [0x2753, 0x2755], [0x2757], [0x2795, 0x2797],
  [0x27b0], [0x27bf], [0x2b1b, 0x2b1c], [0x2b50], [0x2b55], [0x1f004], [0x1f0cf], [0x1f18e], [0x1f191, 0x1f19a],
  [0x1f200, 0x1f202], [0x1f210, 0x1f23b], [0x1f240, 0x1f248], [0x1f250, 0x1f251], [0x1f260, 0x1f265], [0x1f7e0, 0x1f7eb], [0x1f7f0],
].flatMap(([a, b = a]) => Array.from({ length: b - a + 1 }, (_, i) => a + i)));

const COMBINING_RE = /\p{Mn}|\p{Me}/u;

function cpWidth(cp) {
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (cp < 0x300) return 1;
  // "Draw the symbol before as an emoji" makes it two cells in most terminals. Counted so a row is never longer than
  // it was measured: one wrapped row in the live region would leave a stale copy behind on every redraw.
  if (cp === 0xfe0f) return 1;
  if (
    (cp >= 0x300 && cp <= 0x36f) || (cp >= 0x1ab0 && cp <= 0x1aff) || (cp >= 0x1dc0 && cp <= 0x1dff)
    || (cp >= 0x200b && cp <= 0x200f) || (cp >= 0x2028 && cp <= 0x202e) || (cp >= 0x2060 && cp <= 0x206f)
    || (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xfe20 && cp <= 0xfe2f) || (cp >= 0xe0100 && cp <= 0xe01ef)
    || cp === 0x200d || cp === 0xfeff
  ) return 0;
  if (
    (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3)
    || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe10 && cp <= 0xfe19) || (cp >= 0xfe30 && cp <= 0xfe6f)
    || (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6)
    || (cp >= 0x1f300 && cp <= 0x1f64f) || (cp >= 0x1f680 && cp <= 0x1f6ff) || (cp >= 0x1f900 && cp <= 0x1f9ff)
    || (cp >= 0x1fa70 && cp <= 0x1faff) || (cp >= 0x20000 && cp <= 0x3fffd)
    || WIDE_SYMBOLS.has(cp)
  ) return 2;
  if (cp < 0x2000 && COMBINING_RE.test(String.fromCodePoint(cp))) return 0; // Hebrew points, Arabic and Indic vowel signs
  return 1;
}

const PRINTABLE_ASCII_RE = /^[\x20-\x7e]*$/;

export function strWidth(text) {
  const s = String(text);
  if (PRINTABLE_ASCII_RE.test(s)) return s.length;
  let w = 0;
  for (const ch of s) w += cpWidth(ch.codePointAt(0));
  return w;
}


const ESCAPES_RE = /\x1b\[[0-?]*[ -/]*[@-~]?|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[PX^_][^\x1b]*(?:\x1b\\)?|\x1b[ -/]*[0-~]?|\x9b[0-?]*[ -/]*[@-~]?/g;
const ROW_BREAKERS_RE = /[\x00-\x1f\x7f-\x9f]/;
const CONTROLS_RE = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/;
const CONTROLS_ALL_RE = new RegExp(CONTROLS_RE.source, "g");

/**
 * Text from a model, a command or a provider, safe to print: terminal escape sequences and control characters removed
 * (newlines and tabs kept). Printed raw they could recolour or clear the screen, or write to the clipboard.
 */
export function cleanText(text) {
  const s = String(text ?? "");
  return CONTROLS_RE.test(s) ? s.replace(ESCAPES_RE, "").replace(CONTROLS_ALL_RE, "") : s;
}

/** The same for rows drawn as they are: a tab would jump an unknown number of cells. */
export function cleanRow(text) {
  return cleanText(text).replace(/\t/g, "  ");
}

/** Physical terminal rows occupied by a single logical line of display width `lineWidth` at `cols` columns. */
export function physRows(lineWidth, cols) {
  const c = Math.max(1, Math.floor(cols || 1));
  if (lineWidth <= 0) return 1;
  return Math.ceil(lineWidth / c);
}

/** Cut plain text to `width` columns, adding `ellipsis` when cut. */
export function cut(text, width, ellipsis = "…") {
  const s = String(text);
  const wMax = Math.max(0, Math.floor(width || 0));
  if (strWidth(s) <= wMax) return s;
  if (wMax <= 0) return "";
  const ew = strWidth(ellipsis);
  if (ew >= wMax) return ew === wMax ? ellipsis : "";
  const room = wMax - ew;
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
  return cleanText(String(text ?? "").replace(/[\r\n\t]+/g, " ")).replace(/ {2,}/g, " ").trim();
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

/** The same scheme for light backgrounds, where the dark one's near-white text cannot be read. */
export const LIGHT = Object.freeze({
  bright: "#16181c",
  text: "#2b2f36",
  muted: "#555c67",
  dim: "#6b727c",
  accent: "#47586f",
  success: "#2c7342",
  warning: "#80600f",
  error: "#a93838",
  code: "#2f5583",
  rule: "#c3c8d0",
  raised: "#e9ebef",
});

/** `GAUSS_THEME=light|dark`, else what the terminal says of its background (`COLORFGBG`, as "15;0"), else dark. */
function isLightTheme(env) {
  if (env.GAUSS_THEME) return /^light$/i.test(env.GAUSS_THEME.trim());
  return /;(?:7|15)$/.test(env.COLORFGBG || "");
}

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
  const scheme = isLightTheme(env) ? LIGHT : DARK;
  for (const [k, v] of Object.entries(scheme)) p[k] = fg(v);
  p.bold = off ? "" : "\x1b[1m";
  p.strike = off ? "" : "\x1b[9m";
  p.raisedBg = bg(scheme.raised);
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

/**
 * Truncate a segment line to `width` columns, ending with a styled ellipsis. Never exceeds `width`, and is always one row:
 * a line break left in the text would move the cursor out of the region the next redraw expects it in.
 */
export function fitSegs(segs, width, ellipsisStyle = "") {
  const wMax = Math.max(0, Math.floor(width || 0));
  if (wMax <= 0) return [];
  if (segs.some(([t]) => ROW_BREAKERS_RE.test(t))) segs = segs.map(([t, s]) => [cleanText(String(t).replace(/[\r\n\t]+/g, " ")), s]);
  if (segWidth(segs) <= wMax) return segs;
  if (wMax === 1) return [["…", ellipsisStyle]];
  const out = [];
  let room = wMax - 1;
  for (const [t, s] of segs) {
    const w = strWidth(t);
    if (w <= room) { out.push([t, s]); room -= w; continue; }
    if (room > 0) {
      const piece = cut(t, room, "");
      if (piece) out.push([piece, s]);
    }
    break;
  }
  out.push(["…", ellipsisStyle]);
  return out;
}

/**
 * Greedy word wrap of styled segments. `first`/`rest` are prefix segment arrays for the first and continuation rows.
 * Words longer than the row are split by character. Guaranteed never to emit a row wider than `width`.
 * Space at the start of the line is dropped unless `indent` is set (code, and text the user typed).
 */
export function wrapSegs(segs, width, { first = [], rest = first, indent = false } = {}) {
  const wMax = Math.max(1, Math.floor(width || 1));
  const safePrefix = (p) => (segWidth(p) < wMax ? p : fitSegs(p, Math.max(0, wMax - 1)));
  const pFirst = safePrefix(first);
  const pRest = safePrefix(rest);
  const firstW = segWidth(pFirst);
  const restW = segWidth(pRest);

  const tokens = [];
  for (const [t, s] of segs) {
    for (const part of String(t).split(/(\s+)/)) if (part) tokens.push([part, s, /^\s+$/.test(part)]);
  }
  const rows = [];
  let row = [...pFirst];
  let room = Math.max(1, wMax - firstW);
  let empty = true;
  const trimRight = (r) => {
    const minLen = rows.length === 0 ? pFirst.length : pRest.length;
    while (r.length > minLen && /^\s+$/.test(r[r.length - 1][0])) r.pop();
  };
  const push = () => {
    trimRight(row);
    rows.push(row);
    row = [...pRest];
    room = Math.max(1, wMax - restW);
    empty = true;
  };
  for (const [t, s, space] of tokens) {
    const tw = strWidth(t);
    if (space) {
      if ((!empty || (indent && rows.length === 0)) && tw < room) { row.push([t, s]); room -= tw; }
      continue;
    }
    if (tw <= room) { row.push([t, s]); room -= tw; empty = false; continue; }
    if (!empty && tw <= wMax - restW) {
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
        if (chunk) { row.push([chunk, s]); empty = false; }
        if (!empty) push();
        chunk = ""; cw = 0;
        if (chw > room) continue; // char wider than entire available cell width
      }
      chunk += ch; cw += chw;
    }
    if (chunk) { row.push([chunk, s]); room -= cw; empty = false; }
  }
  if (!empty || rows.length === 0) {
    trimRight(row);
    rows.push(row);
  }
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
