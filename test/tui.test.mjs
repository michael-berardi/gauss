import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { cut, strWidth, wrapSegs, segWidth, createPalette } from "../src/tui/term.js";
import { createMarkdown } from "../src/tui/markdown.js";
import { GaussTui, burstSummary, errorLine } from "../src/tui/app.js";

const plain = (rows) => rows.map((r) => r.map(([t]) => t).join(""));
const strip = (s) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");

test("width-aware cut and wrap never exceed the row", () => {
  assert.equal(strWidth("日本"), 4);
  assert.equal(cut("hello world", 6), "hello…");
  const rows = wrapSegs([["the quick brown fox jumps over the lazy dog", ""]], 12, { first: [[" ", ""]], rest: [[" ", ""]] });
  for (const r of rows) assert.ok(segWidth(r) <= 12, JSON.stringify(r));
  assert.deepEqual(plain(rows), [" the quick", " brown fox", " jumps over", " the lazy", " dog"]);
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
});

test("burst summary and error line", () => {
  const b = { steps: new Set([1, 2]), calls: [{ done: true }, { done: true, isError: true }, { done: false }] };
  assert.deepEqual(burstSummary(b).parts, ["2 steps", "3 commands", "1 failed"]);
  assert.equal(errorLine("ls: x: No such file\n[exit 1 · 0.01s]"), "ls: x: No such file");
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

test("editor keys: insert, word delete, history, multi-line paste, slash completion", () => {
  const tui = new GaussTui({ input: new PassThrough(), output: new PassThrough(), env: {}, model: {}, onSubmit() {}, onInterrupt() {}, onExit() {} });
  for (const ch of "hello world") tui.key(ch, { name: ch });
  tui.key(undefined, { name: "w", ctrl: true });
  assert.equal(tui.buf, "hello ");
  tui.key(undefined, { name: "paste-start" });
  tui.key("a\r\nb", { name: undefined });
  tui.key(undefined, { name: "paste-end" });
  assert.equal(tui.buf, "hello a\nb");
  tui.key("\r", { name: "return" });
  assert.deepEqual(tui.queue, ["hello a\nb"]);
  tui.key(undefined, { name: "up" });
  assert.equal(tui.buf, "hello a\nb");
  tui.setBuf("/co");
  tui.key("\t", { name: "tab" });
  assert.equal(tui.buf, "/context ");
});
