import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { cut, strWidth, wrapSegs, segWidth, fitSegs, createPalette } from "../src/tui/term.js";
import { createMarkdown } from "../src/tui/markdown.js";
import { GaussTui, burstSummary, errorLine } from "../src/tui/app.js";
import { GaussAgent } from "../src/agent.js";
import { runInteractive } from "../src/interactive.js";

const plain = (rows) => rows.map((r) => r.map(([t]) => t).join(""));
const strip = (s) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");

/**
 * Small VT100/tmux-faithful virtual terminal for TUI redraw regression tests.
 * Implements cursor-up (A), cursor-down (B), cursor-right (C), CUP (H), CR, LF,
 * erase-line (K / 2K), erase-display (J / 2J / 3J), autowrap, and a scrollback buffer.
 * Models tmux's history behavior: ED 2 (`ESC[2J`) and ED 0 (`ESC[J`) at (0, 0) push
 * the visible screen into scrollback before clearing.
 */
class VirtualTerm {
  constructor(cols = 100, rows = 20) {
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
    const w = strWidth(ch);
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

function makeTtyPair(vt) {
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

test("width-aware cut and wrap never exceed the row", () => {
  assert.equal(strWidth("日本"), 4);
  assert.equal(cut("hello world", 6), "hello…");
  const rows = wrapSegs([["the quick brown fox jumps over the lazy dog", ""]], 12, { first: [[" ", ""]], rest: [[" ", ""]] });
  for (const r of rows) assert.ok(segWidth(r) <= 12, JSON.stringify(r));
  assert.deepEqual(plain(rows), [" the quick", " brown fox", " jumps over", " the lazy", " dog"]);
  // Edge widths: fitSegs and wrapSegs never exceed tiny widths or wide glyphs
  assert.deepEqual(fitSegs([["hello", ""]], 0), []);
  assert.equal(segWidth(fitSegs([["日本語テスト", ""]], 5)), 5);
  for (const w of [1, 2, 3, 5, 10]) {
    for (const r of wrapSegs([["日本語 abcdefghij", ""]], w, { first: [["   ", ""]], rest: [["   ", ""]] })) {
      assert.ok(segWidth(r) <= w, `row exceeded width ${w}: ${segWidth(r)}`);
    }
  }
});

test("palette is neutral and honours NO_COLOR", () => {
  const off = createPalette({ NO_COLOR: "1" });
  assert.equal(off.accent, "");
  const on = createPalette({ COLORTERM: "truecolor" });
  const [r, g, b] = on.accent.match(/38;2;(\d+);(\d+);(\d+)/).slice(1).map(Number);
  assert.ok(Math.max(r, g, b) - Math.min(r, g, b) < 40, "accent stays low-chroma");
});

test("markdown renders headings, bullets, code fences and inline code", () => {
  const P = createPalette({ NO_COLOR: "1" });
  const md = createMarkdown(P);
  assert.deepEqual(plain(md.line("## Title", 40)), [" Title"]);
  assert.deepEqual(plain(md.line("- item with `code`", 40)), [" - item with code"]);
  md.line("```js", 40);
  assert.equal(md.inFence, true);
  assert.deepEqual(plain(md.line("const x = 1;", 40)), ["   const x = 1;"]);
  md.line("```", 40);
  assert.equal(md.inFence, false);
  // Long fence header never exceeds narrow width
  for (const r of md.line("```typescript-really-long-fence-title-here", 20)) {
    assert.ok(segWidth(r) <= 20);
  }
});

test("burst summary and error line", () => {
  // Homogeneous commands -> never emits tautology like "3 steps · 3 commands"
  const homo = {
    steps: new Set([1, 2, 3]),
    calls: [
      { command: "npm test", done: true },
      { command: "node build.mjs", done: true, isError: true },
      { command: "npm run lint", done: false },
    ],
  };
  assert.deepEqual(burstSummary(homo).parts, ["3 steps", "1 failed"]);

  // Homogeneous read-only exploration -> "N explored", never "N steps · N explored"
  const onlyExplore = {
    steps: new Set([1, 2, 3]),
    calls: [
      { command: "ls -la src", done: true },
      { command: "rg foo src", done: true, exit: 1, isError: true, output: "[exit 1 · 0.01s]" }, // grep no-match is not an error
      { command: "git status -sb", done: true },
    ],
  };
  const ex = burstSummary(onlyExplore);
  assert.deepEqual(ex.parts, ["3 explored"]);
  assert.equal(ex.failed.length, 0);

  // Mixed burst (2 commands + 63 explored, 4 failed) -> matches Steak Pi breakdown
  const mixedCalls = [];
  for (let i = 0; i < 63; i++) {
    mixedCalls.push({ command: `cat file_${i}.js`, done: true, isError: i < 3, exit: i < 3 ? 1 : 0, err: i < 3 ? "missing" : "" });
  }
  mixedCalls.push({ command: "npm test", done: true, isError: true, exit: 1, err: "1 failed" });
  mixedCalls.push({ command: "node check.js", done: true });
  const mixed = burstSummary({ steps: new Set([1]), calls: mixedCalls });
  assert.deepEqual(mixed.parts, ["65 steps", "4 failed", "2 commands", "63 explored"]);

  // Recovered failure (same command passes later) + file mutation detection
  const recovered = burstSummary({
    steps: new Set([1, 2, 3]),
    calls: [
      { command: "npm test", done: true, isError: true, exit: 1, err: "fail" },
      { command: "cat <<'EOF' > src/app.js\nconsole.log(1)\nEOF", done: true },
      { command: "npm test", done: true, isError: false, exit: 0 },
    ],
  });
  assert.equal(recovered.failed.length, 0);
  assert.equal(recovered.recovered.length, 1);
  assert.deepEqual(recovered.parts, ["3 steps", "1 file", "1 recovered", "2 commands"]);

  assert.equal(errorLine("ls: x: No such file\n[exit 1 · 0.01s]"), "ls: x: No such file");

  // Narrow-pane error detail preserves the actual error reason instead of letting a long command swallow it
  const out = new PassThrough();
  out.columns = 46;
  const tui = new GaussTui({ input: new PassThrough(), output: out, env: { NO_COLOR: "1" }, model: { name: "m", effort: "med", usage: () => ({ contextTokens: 1000, contextWindow: 200000 }) }, onSubmit() {}, onInterrupt() {}, onExit() {} });
  const rows = plain(tui.burstRows({
    steps: new Set([1, 2]),
    calls: [
      { command: "ls -la", done: true },
      { command: "sh -c 'echo INTENTIONAL_ERR >&2; exit 2'", done: true, isError: true, exit: 2, err: "INTENTIONAL_ERR" },
    ],
  }, false, 45)).join("\n");
  assert.match(rows, /INTENTIONAL_ERR/, `narrow error row must keep stderr message: ${rows}`);

  // _meterGap never emits a dangling middot followed by extra spaces
  for (let spare = 1; spare <= 10; spare++) {
    const gap = tui._meterGap(spare, 25).map(([t]) => t).join("");
    assert.equal(gap.length, spare);
    assert.doesNotMatch(gap, /· {2,}/, `dangling middot at spare=${spare}: ${JSON.stringify(gap)}`);
  }
});

test("non-TTY output commits history and band rows stay within width", () => {
  const out = new PassThrough();
  let text = "";
  out.on("data", (d) => { text += d; });
  out.columns = 60;
  const tui = new GaussTui({ input: new PassThrough(), output: out, env: { NO_COLOR: "1" },
    model: { name: "m", effort: "high", usage: () => ({ contextTokens: 5000, contextWindow: 200000, cachedPct: 90, input: 10, output: 5, cacheRead: 900, cacheWrite: 0, costUsd: 0.0123 }) },
    onSubmit() {}, onInterrupt() {}, onExit() {} });
  tui.start({ provider: "p/m", cwd: "/w" });
  tui.user("hello");
  tui.turnStart();
  tui.toolStart({ id: "a", command: "ls" });
  tui.toolEnd({ id: "a", exitCode: 0, durationMs: 10, isError: false, output: "x" });
  tui.text("Done.\n");
  tui.turnEnd({ ok: true });
  tui.close();
  const s = strip(text);
  assert.match(s, /GAUSS/);
  assert.match(s, /hello/);
  assert.match(s, /✓ Ran ls/);
  assert.match(s, /Done\./);
  for (const row of tui.bandRows()) assert.ok(segWidth(row) <= tui.width, `band row too wide: ${segWidth(row)}`);
  assert.match(plain(tui.bandRows()).join("\n"), /◫ 3%\/200k · 915 tok · 90% cache · \$0\.012/);
});

test("editor keys: insert, word delete, history, compressed multi-line paste, slash completion", () => {
  const tui = new GaussTui({ input: new PassThrough(), output: new PassThrough(), env: {}, model: {}, onSubmit() {}, onInterrupt() {}, onExit() {} });
  for (const ch of "hello world") tui.key(ch, { name: ch });
  tui.key(undefined, { name: "w", ctrl: true });
  assert.equal(tui.buf, "hello ");
  tui.key(undefined, { name: "paste-start" });
  tui.key("a\r\nb", { name: undefined });
  tui.key(undefined, { name: "paste-end" });
  assert.equal(tui.buf, "hello [paste #1 +2 lines]");
  tui.key("\r", { name: "return" });
  assert.deepEqual(tui.queue, ["hello a\nb"]);
  tui.key(undefined, { name: "up" });
  assert.equal(tui.buf, "hello [paste #1 +2 lines]");
  tui.setBuf("/co");
  tui.key("\t", { name: "tab" });
  assert.equal(tui.buf, "/context ");
});

test("compressed pastes: chips for multi-line/large pastes, atomic cursor/Backspace, inline small pastes, expand only on submit", () => {
  const out = new PassThrough();
  out.columns = 60;
  const tui = new GaussTui({ input: new PassThrough(), output: out, env: { NO_COLOR: "1" }, model: {}, onSubmit() {}, onInterrupt() {}, onExit() {} });

  // 1. Small single-line paste (even with trailing newline) stays inline
  tui.key(undefined, { name: "paste-start" });
  tui.key("check this:\n", {});
  tui.key(undefined, { name: "paste-end" });
  assert.equal(tui.buf, "check this:");
  assert.equal(tui.pastes.size, 0);

  // 2. 27-line paste becomes one compact chip [paste #1 +27 lines] without expanding composer rows
  const twentySeven = Array.from({ length: 27 }, (_, i) => `line ${i + 1}`).join("\n");
  tui.key(" ", { name: "space" });
  tui.key(undefined, { name: "paste-start" });
  tui.key(twentySeven.slice(0, 60), {});
  tui.key(twentySeven.slice(60), {});
  tui.key(undefined, { name: "paste-end" });
  assert.equal(tui.buf, "check this: [paste #1 +27 lines]");
  assert.equal(tui.composerRows(60).rows.length, 1, "27-line paste must stay 1 row in composer");

  // 3. Second multi-line paste in same message gets #2; editing around chips works
  tui.key(" ", { name: "space" });
  tui.key(undefined, { name: "paste-start" });
  tui.key("alpha\nbeta\ngamma", {});
  tui.key(undefined, { name: "paste-end" });
  tui.key("!", {});
  assert.equal(tui.buf, "check this: [paste #1 +27 lines] [paste #2 +3 lines]!");

  // 4. Cursor jumps atomically over chip #2 on Left, then Backspace deletes whole chip #2
  tui.key(undefined, { name: "left" }); // before "!" (right after chip #2)
  assert.equal(tui.cur, tui.buf.length - 1);
  tui.key(undefined, { name: "backspace" }); // deletes entire [paste #2 +3 lines]
  assert.equal(tui.buf, "check this: [paste #1 +27 lines] !");
  assert.equal(tui.pastes.has(2), false);

  // 5. Left across space + chip #1 jumps to before chip #1; typing inserts cleanly before chip #1
  tui.key(undefined, { name: "left" }); // before space
  tui.key(undefined, { name: "left" }); // jumps over entire chip #1
  tui.key("X", { name: "x" });
  assert.equal(tui.buf, "check this: X[paste #1 +27 lines] !");

  // 6. Submit expands chip #1 to full 27-line text and resets paste numbering for next message
  tui.key("\r", { name: "return" });
  assert.equal(tui.queue.length, 1);
  assert.equal(tui.queue[0], `check this: X${twentySeven} !`);
  assert.equal(tui.buf, "");
  assert.equal(tui.pastes.size, 0);
  assert.equal(tui.pasteSeq, 0);

  // 7. Large single-line paste (>400 chars) compresses to [paste #1 N chars] and restarts at #1
  const longLine = "a".repeat(520);
  tui.key(undefined, { name: "paste-start" });
  tui.key(longLine, {});
  tui.key(undefined, { name: "paste-end" });
  assert.equal(tui.buf, "[paste #1 520 chars]");
  tui.key("\r", { name: "return" });
  assert.equal(tui.queue[1], longLine);

  // 8. Literal marker text typed by user is never falsely expanded
  tui.setBuf("literal [paste #1 +27 lines] stays");
  tui.key("\r", { name: "return" });
  assert.equal(tui.queue[2], "literal [paste #1 +27 lines] stays");
});

test("compressed paste expands into user band, agent prompt, and UI transcript on submit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-paste-ui-"));
  const uiFile = join(dir, "ui.jsonl");
  try {
    let seenPrompt = "";
    const provider = {
      name: "fake",
      async complete({ messages }) {
        const last = messages.at(-1);
        seenPrompt = Array.isArray(last?.content) ? last.content.map((b) => b.text || "").join("") : String(last?.content || "");
        return { content: [{ type: "text", text: "ack" }], stopReason: "end_turn", usage: { input: 10, output: 2 } };
      },
    };
    const agent = new GaussAgent({ provider, model: "m", cwd: dir, sessionDir: join(dir, "s"), workspaceSnapshot: false });
    const input = new PassThrough();
    const output = new PassThrough();
    input.isTTY = true;
    output.isTTY = true;
    output.columns = 80;
    output.rows = 24;
    let rendered = "";
    output.on("data", (d) => { rendered += d; });

    const env = {
      NO_COLOR: "1",
      ULTRATERM_UI_TRANSCRIPT_FILE: uiFile,
      ULTRATERM_UI_SESSION_ID: "11111111-2222-3333-4444-555555555555",
    };
    const run = runInteractive({ agent, opts: {}, input, output, env });
    // Send bracketed 4-line paste, check composer chip, then Enter, then /quit
    input.write("\x1b[200~LINE_ONE\nLINE_TWO\nLINE_THREE\nLINE_FOUR\x1b[201~");
    await new Promise((r) => setTimeout(r, 60));
    assert.match(strip(rendered), /\[paste #1 \+4 lines\]/);
    input.write("\r");
    await new Promise((r) => setTimeout(r, 120));
    input.write("/quit\r");
    await run;

    const full = "LINE_ONE\nLINE_TWO\nLINE_THREE\nLINE_FOUR";
    assert.ok(seenPrompt.includes(full), `agent prompt missing full paste: ${seenPrompt}`);
    const cleanOut = strip(rendered);
    for (const ln of ["LINE_ONE", "LINE_TWO", "LINE_THREE", "LINE_FOUR"]) {
      assert.ok(cleanOut.includes(ln), `user band missing ${ln}`);
    }
    const uiRows = readFileSync(uiFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const userRow = uiRows.find((r) => r.type === "message" && r.message?.role === "user");
    assert.equal(userRow?.message?.content, full, "UI transcript must receive full expanded paste");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Steak Pi parity: band, composer gutter/cursor, and thinking/tool/error rows at 46, 80, 120 cols", () => {
  for (const cols of [38, 46, 80, 120]) {
    const out = new PassThrough();
    out.columns = cols;
    const tui = new GaussTui({
      input: new PassThrough(),
      output: out,
      env: { NO_COLOR: "1" },
      model: {
        name: "test-model-long",
        effort: "high",
        usage: () => ({ contextTokens: 12000, contextWindow: 200000, cachedPct: 85, input: 1000, output: 500, cacheRead: 10500, cacheWrite: 0, costUsd: 0.015 }),
      },
      onSubmit() {}, onInterrupt() {}, onExit() {},
    });

    // Idle band shows ready and starts at col 0
    const idleBand = tui.bandRows();
    for (const r of idleBand) assert.ok(segWidth(r) <= tui.width, `idle band exceeded ${tui.width} at cols=${cols}`);
    const idleText = plain(idleBand).join("\n");
    assert.ok(idleText.startsWith("◆ "), `band should start at col 0: ${JSON.stringify(idleText)}`);
    assert.match(idleText, /● ready/);

    // Composer uses ╰─ gutter at col 0, cursor at col 3 before placeholder (zero overlap), never exceeds width
    const { rows: compIdle, cursor: curIdle } = tui.composerRows();
    assert.equal(curIdle.row, 0);
    assert.equal(curIdle.col, 3);
    assert.ok(segWidth(compIdle[0]) <= tui.width);
    assert.match(plain(compIdle)[0], /^╰─  Message/);

    // Busy placeholder also never exceeds width (even at 38 cols!)
    tui.turnStart();
    const { rows: compBusy } = tui.composerRows();
    assert.ok(segWidth(compBusy[0]) <= tui.width, `busy placeholder exceeded ${tui.width} at cols=${cols}`);

    // While waiting/thinking without a burst, band shows ◆ thinking and live activity does NOT duplicate it
    assert.equal(tui.liveActivityRows().length, 0, "no redundant Working row above band before tools");
    assert.match(plain(tui.bandRows()).join("\n"), /◆ thinking/);

    // Single tool running -> ◆ Running <cmd>; band suppresses duplicate status badge
    tui.step(1);
    tui.toolStart({ id: "t1", command: "echo hi" });
    const liveSingle = plain(tui.liveActivityRows()).join("\n");
    assert.match(liveSingle, /◆ Running echo hi/);
    assert.doesNotMatch(plain(tui.bandRows()).join("\n"), /◆ (thinking|working|running)/);

    // After tool ends, live burst switches to ◆ Thinking · Ran <cmd>
    tui.toolEnd({ id: "t1", exitCode: 0, durationMs: 50, isError: false, output: "hi" });
    assert.match(plain(tui.liveActivityRows()).join("\n"), /◆ Thinking · Ran echo hi/);

    // Second tool fails -> mixed burst (1 explore + 1 command, 1 failed) shows breakdown + └ error line
    tui.step(2);
    tui.toolStart({ id: "t2", command: "false-cmd" });
    tui.toolEnd({ id: "t2", exitCode: 1, durationMs: 25, isError: true, output: "boom: missing file\n[exit 1 · 0.02s]" });
    const liveMulti = plain(tui.liveActivityRows()).join("\n");
    if (cols >= 80) assert.match(liveMulti, /◆ Thinking · 2 steps · 1 failed · 1 command · 1 explored/);
    else assert.match(liveMulti, /◆ Thinking · .*1 failed · 1 command/);
    assert.match(liveMulti, /└ ! false-cmd: boom: missing file/);

    // Single failed tool settled -> ! <cmd> failed + └ <err>
    const singleFail = plain(tui.burstRows({
      steps: new Set([1]),
      calls: [{ id: "f1", command: "cat missing", done: true, isError: true, exit: 1, ms: 10, err: "No such file" }],
    }, false)).join("\n");
    assert.match(singleFail, /! cat missing failed/);
    assert.match(singleFail, /└ No such file/);

    tui.close();
  }
});

test("virtual terminal: N redraws, ticks, streaming, tools, and 100 -> 46 -> 120 resizes leave zero duplicate or live frames in scrollback", () => {
  const vt = new VirtualTerm(100, 12);
  const tty = makeTtyPair(vt);
  let usageTick = 0;
  const tui = new GaussTui({
    input: tty.input,
    output: tty.output,
    env: { NO_COLOR: "1" },
    model: {
      name: "model-alpha",
      effort: "high",
      usage: () => ({
        contextTokens: 2000 + usageTick * 100,
        contextWindow: 200000,
        cachedPct: 80,
        input: 500,
        output: 200 + usageTick * 10,
        cacheRead: 1500,
        cacheWrite: 0,
        costUsd: 0.004,
      }),
    },
    onSubmit() {},
    onInterrupt() {},
    onExit() {},
  });

  tui.start({ provider: "p/model-alpha", cwd: "/work" });

  // Commit enough turns and lines to push earlier history well into scrollback (height = 12).
  for (let i = 1; i <= 6; i++) {
    tui.plain(`PREAMBLE_LINE_${i}`);
  }
  tui.render(true);

  // Turn 1: ticks, tool start/end (1 pass, 1 fail), streaming text, more ticks.
  tui.user("USER_PROMPT_ONE");
  tui.turnStart();
  for (let t = 0; t < 8; t++) {
    usageTick++;
    tui.turnStarted = Date.now() - (t + 1) * 1000;
    tui.render(true);
  }
  tui.step(1);
  tui.toolStart({ id: "c1", command: "ls src" });
  for (let t = 0; t < 4; t++) { tui.render(true); }
  tui.toolEnd({ id: "c1", exitCode: 0, durationMs: 300, isError: false, output: "ok" });
  tui.render(true);

  tui.step(2);
  tui.toolStart({ id: "c2", command: "bad-cmd" });
  tui.render(true);
  tui.toolEnd({ id: "c2", exitCode: 1, durationMs: 120, isError: true, output: "fatal: broke\n[exit 1 · 0.12s]" });
  tui.render(true);

  // Stream text incrementally across multiple redraws
  for (const chunk of ["FIRST_COMMITTED_", "REPLY_LINE\n", "SECOND_COMMITTED_", "REPLY_LINE\n"]) {
    tui.text(chunk);
    tui.render(true);
  }
  tui.turnEnd({ ok: true });
  tui.render(true);

  // Open slash suggestions, then clear them (live region grows then shrinks)
  tui.setBuf("/");
  tui.render(true);
  tui.setBuf("");
  tui.render(true);

  // Resize sequence: 100 -> 46 -> 120 columns (with ticks at 46 cols!)
  tty.resize(46, 12);
  tui.user("USER_PROMPT_TWO");
  tui.turnStart();
  for (let t = 0; t < 6; t++) {
    tui.turnStarted = Date.now() - (t + 1) * 1000;
    tui.render(true);
  }
  tui.text("THIRD_COMMITTED_REPLY_LINE\n");
  tui.render(true);
  tui.turnEnd({ ok: true });
  tui.render(true);

  tty.resize(120, 12);
  tui.render(true);

  // Invariants before close:
  assert.equal(vt.wrapCount, 0, "TUI must never emit a row wider than terminal columns");
  assert.doesNotMatch(vt.raw, /\x1b\[2J/, "TUI must not emit ESC[2J (pushes screen to tmux history)");
  assert.doesNotMatch(vt.raw, /\x1b\[0?J/, "TUI must not emit ESC[J (pushes screen to tmux history from row 0)");

  const livePattern = /(◆ Working|◆ Thinking|◆ Running|◆ thinking|◆ responding|╰─|Message \(queued|● ready|✓ complete|◫ \d+%)/;
  for (const line of vt.scrollback) {
    assert.doesNotMatch(line, livePattern, `Live-region frame leaked into scrollback: ${JSON.stringify(line)}`);
  }

  const all = vt.allLines();
  const expectedCommitted = [
    "◆ GAUSS",
    "PREAMBLE_LINE_1",
    "PREAMBLE_LINE_2",
    "PREAMBLE_LINE_3",
    "PREAMBLE_LINE_4",
    "PREAMBLE_LINE_5",
    "PREAMBLE_LINE_6",
    "USER_PROMPT_ONE",
    "! 2 steps · 1 failed · 1 command · 1 explored",
    "└ ! bad-cmd: fatal: broke",
    "FIRST_COMMITTED_REPLY_LINE",
    "SECOND_COMMITTED_REPLY_LINE",
    "USER_PROMPT_TWO",
    "THIRD_COMMITTED_REPLY_LINE",
  ];
  for (const needle of expectedCommitted) {
    const count = all.filter((l) => l.includes(needle)).length;
    assert.equal(count, 1, `Expected "${needle}" exactly once, found ${count}:\n${all.join("\n")}`);
  }

  // Close cleanly removes the live region without leaking anything into scrollback
  tui.close();
  for (const line of vt.allLines()) {
    assert.doesNotMatch(line, livePattern, `Live-region frame remained after close: ${JSON.stringify(line)}`);
  }
});

test("virtual terminal: short 46x6 pane where live region reaches row 0 never leaks frames on ticks", () => {
  const vt = new VirtualTerm(46, 6);
  const tty = makeTtyPair(vt);
  const tui = new GaussTui({
    input: tty.input,
    output: tty.output,
    env: { NO_COLOR: "1" },
    model: { name: "model-alpha", effort: "high", usage: () => ({ contextTokens: 0, contextWindow: 200000 }) },
    onSubmit() {}, onInterrupt() {}, onExit() {},
  });
  tui.start({ provider: "p/model-alpha", cwd: "/work" });
  tui.user("SHORT_PANE_PROMPT");
  tui.turnStart();
  tui.step(1);
  tui.toolStart({ id: "s1", command: "sleep 10" });
  // Simulate 10 once-per-second ticks in a tiny 46x6 pane where cursor moves all the way to row 0!
  for (let t = 1; t <= 10; t++) {
    tui.turnStarted = Date.now() - t * 1000;
    tui.render(true);
  }
  tui.toolEnd({ id: "s1", exitCode: 130, durationMs: 2000, isError: true, output: "[cancelled]" });
  tui.turnEnd({ aborted: true });
  tui.render(true);

  assert.equal(vt.wrapCount, 0);
  const livePattern = /(◆ Working|◆ Thinking|◆ Running|◆ thinking|╰─|Message|! stopped|◫ )/;
  for (const line of vt.scrollback) {
    assert.doesNotMatch(line, livePattern, `Short-pane tick leaked into scrollback: ${JSON.stringify(line)}`);
  }
  const all = vt.allLines();
  assert.equal(all.filter((l) => l.includes("SHORT_PANE_PROMPT")).length, 1);
  assert.equal(all.filter((l) => l.includes("⊘ Interrupted sleep 10")).length, 1);
  tui.close();
});
