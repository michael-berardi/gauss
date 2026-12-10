import { PassThrough } from "node:stream";
import { strWidth } from "../src/tui/term.js";

/**
 * Small VT100/tmux-faithful virtual terminal for TUI redraw regression tests.
 * Implements cursor-up (A), cursor-down (B), cursor-right (C), CUP (H), CR, LF,
 * erase-line (K / 2K), erase-display (J / 2J / 3J), autowrap, and a scrollback buffer.
 * Models tmux's history behavior: ED 2 (`ESC[2J`) and ED 0 (`ESC[J`) at (0, 0) push
 * the visible screen into scrollback before clearing.
 */
export class VirtualTerm {
  constructor(cols = 100, rows = 20, width = strWidth) {
    this.width = width; // of one glyph: pass an independent table to check the TUI's own measurements
    this.cols = cols;
    this.rows = rows;
    this.scrollback = [];
    this.screen = Array.from({ length: rows }, () => []);
    this.row = 0;
    this.col = 0;
    this.pendingWrap = false;
    this.wrapCount = 0;
    this.raw = "";
  }

  _lineText(cells) {
    return cells.join("").replace(/ +$/, "");
  }

  _pushScreenToScrollback() {
    let lastNonEmpty = -1;
    for (let i = 0; i < this.screen.length; i++) {
      if (this._lineText(this.screen[i]).length > 0) lastNonEmpty = i;
    }
    for (let i = 0; i <= lastNonEmpty; i++) {
      this.scrollback.push(this._lineText(this.screen[i]));
    }
  }

  _scrollUp() {
    this.scrollback.push(this._lineText(this.screen.shift()));
    this.screen.push([]);
  }

  _newline() {
    this.pendingWrap = false;
    if (this.row < this.rows - 1) this.row++;
    else this._scrollUp();
  }

  _putChar(ch) {
    const w = this.width(ch);
    if (w === 0) return;
    if (this.pendingWrap || this.col + w > this.cols) {
      this.wrapCount++;
      this.col = 0;
      this._newline();
    }
    const line = this.screen[this.row];
    while (line.length < this.col) line.push(" ");
    line[this.col] = ch;
    for (let k = 1; k < w; k++) line[this.col + k] = "";
    this.col += w;
    if (this.col >= this.cols) {
      this.col = this.cols - 1;
      this.pendingWrap = true;
    }
  }

  resize(newCols, newRows = this.rows) {
    this.cols = newCols;
    if (newRows < this.rows) {
      const drop = this.rows - newRows;
      for (let i = 0; i < drop; i++) this.scrollback.push(this._lineText(this.screen.shift()));
      this.row = Math.max(0, this.row - drop);
    } else if (newRows > this.rows) {
      for (let i = this.rows; i < newRows; i++) this.screen.push([]);
    }
    this.rows = newRows;
    this.col = Math.min(this.col, Math.max(0, newCols - 1));
    this.pendingWrap = false;
  }

  feed(data) {
    const s = String(data);
    this.raw += s;
    let i = 0;
    while (i < s.length) {
      const ch = s[i];
      if (ch === "\x1b" && s[i + 1] === "[") {
        let j = i + 2;
        while (j < s.length && !/[A-Za-z]/.test(s[j])) j++;
        if (j >= s.length) break;
        const params = s.slice(i + 2, j);
        const cmd = s[j];
        i = j + 1;
        if (params.startsWith("?")) continue; // private mode (cursor visibility, paste, sync output)
        const nums = params ? params.split(";").map((x) => (x === "" ? 0 : Number(x))) : [];
        const n0 = nums[0] || 0;
        switch (cmd) {
          case "m": break; // SGR
          case "A":
            this.row = Math.max(0, this.row - (n0 || 1));
            this.pendingWrap = false;
            break;
          case "B":
            this.row = Math.min(this.rows - 1, this.row + (n0 || 1));
            this.pendingWrap = false;
            break;
          case "C":
            this.col = Math.min(this.cols - 1, this.col + (n0 || 1));
            this.pendingWrap = false;
            break;
          case "H":
          case "f": {
            const r = (nums[0] || 1) - 1;
            const c = (nums[1] || 1) - 1;
            this.row = Math.max(0, Math.min(this.rows - 1, r));
            this.col = Math.max(0, Math.min(this.cols - 1, c));
            this.pendingWrap = false;
            break;
          }
          case "K":
            if (n0 === 2) this.screen[this.row] = [];
            else if (n0 === 0) this.screen[this.row] = this.screen[this.row].slice(0, this.col);
            this.pendingWrap = false;
            break;
          case "J":
            if (n0 === 3) {
              this.scrollback = [];
            } else if (n0 === 2 || (n0 === 0 && this.row === 0 && this.col === 0)) {
              // Tmux pushes the visible screen to history on ED 2 and on ED 0 at (0,0).
              this._pushScreenToScrollback();
              this.screen = Array.from({ length: this.rows }, () => []);
            } else if (n0 === 0) {
              this.screen[this.row] = this.screen[this.row].slice(0, this.col);
              for (let r = this.row + 1; r < this.rows; r++) this.screen[r] = [];
            }
            this.pendingWrap = false;
            break;
          default:
            break;
        }
        continue;
      }
      if (ch === "\r") { this.col = 0; this.pendingWrap = false; i++; continue; }
      if (ch === "\n") { this._newline(); i++; continue; }
      const cp = s.codePointAt(i);
      const glyph = String.fromCodePoint(cp);
      this._putChar(glyph);
      i += glyph.length;
    }
  }

  screenLines() {
    return this.screen.map((r) => this._lineText(r));
  }

  allLines() {
    return [...this.scrollback, ...this.screenLines()];
  }
}

export function makeTtyPair(vt) {
  const input = new PassThrough();
  const output = new PassThrough();
  input.isTTY = true;
  input.setRawMode = () => {};
  output.isTTY = true;
  output.columns = vt.cols;
  output.rows = vt.rows;
  output.on("data", (chunk) => vt.feed(chunk.toString("utf8")));
  return {
    input,
    output,
    resize(cols, rows = vt.rows) {
      vt.resize(cols, rows);
      output.columns = cols;
      output.rows = rows;
      output.emit("resize");
    },
  };
}
