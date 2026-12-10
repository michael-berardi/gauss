import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VirtualTerm, makeTtyPair } from "./vterm.mjs";
import { cleanText, createPalette, fitSegs, segWidth, strWidth, wrapSegs } from "../src/tui/term.js";
import { createMarkdown } from "../src/tui/markdown.js";
import { GaussTui, errorLine } from "../src/tui/app.js";
import { GaussAgent } from "../src/agent.js";
import { createOpenAiChatProvider } from "../src/providers/openai.js";
import { runInteractive } from "../src/interactive.js";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const plain = (rows) => rows.map((r) => r.map(([t]) => t).join(""));

/** Glyph widths as terminals draw them, kept apart from the TUI's own table. */
function realWidth(ch) {
  const cp = ch.codePointAt(0);
  if (cp < 32 || cp === 0x200d || (cp >= 0xfe00 && cp <= 0xfe0f) || /\p{Mn}/u.test(ch)) return 0;
  if (/\p{Emoji_Presentation}/u.test(ch) && !(cp >= 0x1f1e6 && cp <= 0x1f1ff)) return 2;
  return (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xff00 && cp <= 0xff60) ? 2 : 1;
}

function makeTui(t, { cols = 80, rows = 24, env = { NO_COLOR: "1" }, model = { name: "model-alpha", effort: "high", usage: () => ({ contextTokens: 2000, contextWindow: 200000, input: 500, output: 100 }) }, ...hooks } = {}) {
  const vt = new VirtualTerm(cols, rows, realWidth);
  const tty = makeTtyPair(vt);
  const tui = new GaussTui({ input: tty.input, output: tty.output, env, model, onSubmit() {}, onInterrupt() {}, onExit() {}, ...hooks });
  tui.start({});
  t.after(() => tui.close());
  return { vt, tty, tui };
}
const press = (tui, name, s, extra = {}) => tui.key(s, { name, ...extra });

const REFUSED = JSON.stringify({ error: { message: "Incorrect API key provided: test-key. You can find your API key at https://example.com/account/api-keys.", type: "invalid_request_error", param: null, code: "invalid_api_key" } }, null, 2);

test("virtual terminal: a failed turn shows one clean error, and the band and composer below it stay whole", async (t) => {
  for (const [cols, rows] of [[120, 36], [72, 22], [46, 14]]) {
    const vt = new VirtualTerm(cols, rows, realWidth);
    const tty = makeTtyPair(vt);
    const realFetch = globalThis.fetch;
    t.after(() => { globalThis.fetch = realFetch; });
    globalThis.fetch = async () => { await wait(60); return new Response(REFUSED, { status: 401 }); };
    const agent = new GaussAgent({ provider: createOpenAiChatProvider({ apiKey: "test-key" }), model: "m", cwd: tmpdir(), persistSession: false });
    const session = runInteractive({ agent, opts: {}, input: tty.input, output: tty.output, env: { NO_COLOR: "1" } });
    tty.input.write("hello there\r");
    await wait(40);
    tty.input.write("a longer draft typed while the turn was still running");
    for (let i = 0; i < 60 && !vt.screenLines().some((l) => /! error/.test(l)); i++) await wait(20);
    await wait(60);

    const screen = vt.screenLines();
    const text = screen.join("\n");
    assert.equal(vt.wrapCount, 0);
    assert.doesNotMatch(vt.raw, /test-key/);
    assert.doesNotMatch(text, /[{}]|queued until/, `${cols}x${rows}:\n${text}`);
    assert.match(text.replace(/\s+/g, " "), /! OpenAI Chat API 401 invalid_api_key: Incorrect API key provided: \[redacted\]\. You can find your API key at/);
    const at = screen.findIndex((l) => l.startsWith(" ! OpenAI Chat API 401"));
    assert.ok(at > 0, text);
    let end = at + 1;
    while (screen[end]) { assert.match(screen[end], /^ {3}\S/, "continuation rows keep the margin"); end += 1; }
    assert.match(screen[end + 1], /^◆ m\b.*! error/, text);
    const composer = screen.findIndex((l) => l.startsWith("╰─ a longer draft typed"));
    assert.ok(composer > end, text);
    assert.equal(screen.filter((l) => l.includes("╰─")).length, 1, text);
    assert.equal(screen.filter((l) => l.includes("hello there")).length, 1, text);

    tty.input.write("\x03\x03\x03");
    await session;
    globalThis.fetch = realFetch;
  }
});

test("virtual terminal: text with line breaks, tabs or carriage returns in any row never moves the cursor out of the live region", (t) => {
  const { vt, tui } = makeTui(t, { cols: 72, rows: 22 });
  tui.user("first");
  tui.turnStart();
  for (const c of "typed while it works") press(tui, c, c);
  tui.render(true);
  tui.note("one\ntwo\r\nthree\tfour\rfive", "warning");
  tui.render(true);
  tui.commit(() => [[["raw\nbreak\r\nin a row", ""]]]);
  tui.turnEnd({ ok: false, error: "bad\n{\n  \"x\": 1\n}" });
  tui.render(true);
  const screen = vt.screenLines();
  const text = screen.join("\n");
  for (const want of [" ◇ one", "   two", "   three  four", "   five", "raw break in a row", " ! bad", "   {"]) assert.equal(screen.filter((l) => l.trimEnd() === want).length, 1, `${want}\n${text}`);
  assert.equal(screen.filter((l) => /^╰─ typed while it works$/.test(l)).length, 1, text);
  assert.equal(screen.filter((l) => /model-alpha/.test(l)).length, 1, text);
});

test("output of models and commands cannot drive the terminal", (t) => {
  const { vt, tui } = makeTui(t, {});
  tui.user("look \x1b[2J");
  tui.turnStart();
  tui.text("evil \x1b]52;c;aGk=\x07copied \x1b[31mred\x1b[0m \x9b2J \x1bPq#0\x1b\\ cr\rlf \x1b[3");
  tui.render(true);
  tui.toolStart({ id: "1", command: "npm test \x1b[2J\x07" });
  tui.render(true);
  tui.toolEnd({ id: "1", exitCode: 1, isError: true, durationMs: 5, output: "x\n50%\r\x1b[31merror: it broke\x1b[0m\n[exit 1 · 0.1s]" });
  tui.note("note \x1b]0;title\x07", "warning");
  tui.plain("plain\x1b[?1049h\ttab");
  tui.turnEnd({ ok: true });
  tui.render(true);
  assert.doesNotMatch(vt.raw, /\x1b\]|\x1bP|\x1b\[2J|\x1b\[31m|\x1b\[\?1049|[\x07\x9b]/);
  const text = vt.allLines().join("\n");
  assert.match(text, /evil copied red +crlf/);
  assert.match(text, /└ error: it broke/);
  assert.equal(errorLine("a\r\x1b[1;31mlast\x1b[0m"), "last");
  assert.equal(cleanText("a\nb\tc"), "a\nb\tc");
});

test("markdown code keeps its indentation; a reply stopped inside a code block ends there when replayed", (t) => {
  const P = createPalette({ NO_COLOR: "1" });
  const md = createMarkdown(P);
  md.line("```js", 40);
  assert.deepEqual(plain(md.line("    if (x) {", 40)), ["       if (x) {"]);
  assert.deepEqual(plain(md.line("\t\treturn;", 40)), ["       return;"]);
  for (const w of [1, 2, 3, 6, 12]) for (const r of md.line("                deeply.indented(call)", w)) assert.ok(segWidth(r) <= w);
  md.line("```", 40);
  assert.deepEqual(plain(md.line("   paragraph", 40)), [" paragraph"]);

  const { tui } = makeTui(t, {});
  tui.turnStart();
  tui.text("```js\nconst a = 1;\n");
  tui.turnEnd({ aborted: true });
  tui.turnStart();
  tui.text("# Heading\n- item\n");
  const rows = tui.replay(60);
  assert.ok(rows.includes(" Heading"), rows.join("\n"));
  assert.deepEqual(tui.userRows("def f():\n    return 1", 40).map((r) => plain([r])[0] ?? r).map((r) => String(r).trimEnd()), [" def f():", "     return 1"]);
});

test("virtual terminal: emoji, CJK and accents streamed at every width never wrap or leave a stale row", (t) => {
  const words = ["✅", "❌ failed", "⚡fast", "🟢 up", "⭐⭐⭐⭐⭐", "⏳", "⚠️ careful", "日本語テスト", "한국어", "naïve", "é", "שָׁלוֹם", "👩‍💻", "🇪🇺", "plain words here", "`code ✅`", "**bold ⚡**", "word".repeat(30)];
  for (const cols of [40, 46, 59, 72, 80]) {
    const { vt, tui } = makeTui(t, { cols, rows: 16 });
    tui.turnStart();
    let seed = cols;
    for (let i = 0; i < 60; i++) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      tui.text(`${words[seed % words.length]} `);
      if (i % 9 === 8) tui.text(`\nMARK_${i}_\n`);
      tui.render(true);
    }
    tui.turnEnd({ ok: true });
    tui.render(true);
    assert.equal(vt.wrapCount, 0, `${cols} columns`);
    const all = vt.allLines();
    for (let i = 8; i < 60; i += 9) assert.equal(all.filter((l) => l.includes(`MARK_${i}_`)).length, 1, `${cols}: MARK_${i}`);
    assert.equal(all.filter((l) => l.includes("╰─")).length, 1);
    assert.equal(all.filter((l) => l.includes("model-alpha")).length, 1);
  }
  for (const s of ["✅", "❌", "⚡", "🟢", "⭐", "⏳", "日"]) assert.equal(strWidth(s), 2, s);
  assert.equal(strWidth("é"), 1);
});

test("the editor moves and deletes whole characters, and never sends half of one", (t) => {
  const { tui } = makeTui(t, {});
  for (const ch of ["🙂", "👩‍💻", "é", "🇪🇺", "日"]) {
    tui.setBuf(`a${ch}b`);
    press(tui, "left");
    press(tui, "left");
    assert.equal(tui.cur, 1, ch);
    press(tui, "x", "x");
    assert.equal(tui.buf, `ax${ch}b`);
    press(tui, "right");
    assert.equal(tui.cur, 2 + ch.length, ch);
    press(tui, "left");
    press(tui, "delete");
    assert.equal(tui.buf, "axb", ch);
    tui.setBuf(`a${ch}`);
    press(tui, "backspace");
    assert.equal(tui.buf, "a", ch);
  }
  tui.setBuf("abc\n🙂🙂");
  tui.cur = 1;
  press(tui, "down");
  press(tui, "x", "x");
  assert.ok(tui.buf.isWellFormed(), JSON.stringify(tui.buf));
});

test("pasted line breaks count once, and a draft survives a look at history", (t) => {
  const { tui } = makeTui(t, {});
  press(tui, "paste-start");
  for (const [n, s] of [["a", "a"], ["return", "\r"], ["enter", "\n"], ["b", "b"], ["return", "\r"], ["c", "c"]]) press(tui, n, s);
  press(tui, "paste-end");
  assert.equal(tui.expandPastes(), "a\nb\nc");
  tui.submit();
  tui.queue.length = 0;
  for (const c of "half a thought") press(tui, c, c);
  press(tui, "up");
  assert.match(tui.buf, /paste #1/);
  press(tui, "down");
  assert.equal(tui.buf, "half a thought");
});

test("Esc stops a turn at once", async (t) => {
  const input = new PassThrough();
  Object.assign(input, { isTTY: true, setRawMode() {} });
  const output = new PassThrough();
  Object.assign(output, { isTTY: true, columns: 80, rows: 24 });
  output.resume();
  let at = 0;
  const tui = new GaussTui({ input, output, env: {}, model: {}, onSubmit() {}, onInterrupt() { at ||= performance.now(); }, onExit() {} });
  t.after(() => tui.close());
  tui.start({});
  tui.turnStart();
  input.write("\x1b[A"); // an arrow key is not Esc
  await wait(120);
  assert.equal(at, 0);
  const t0 = performance.now();
  input.write("\x1b");
  for (let i = 0; i < 80 && !at; i++) await wait(5);
  assert.ok(at && at - t0 < 350, `${Math.round(at - t0)} ms`);
});

test("dragging the window edge redraws when it rests, not at every step", async (t) => {
  const { vt, tty, tui } = makeTui(t, { cols: 100, rows: 12 });
  tui.turnStart();
  for (let i = 0; i < 300; i++) tui.text(`Line ${i} with some words\n`);
  tui.turnEnd({ ok: true });
  tui.render(true);
  let writes = 0;
  tty.output.on("data", (d) => { if (String(d).includes("\x1b[3J")) writes += 1; });
  for (let i = 0; i < 40; i++) { tty.resize(100 - i); tui.schedule(); await wait(3); }
  await wait(250);
  assert.ok(writes <= 4, `${writes} full redraws`);
  assert.equal(vt.wrapCount, 0);
  assert.equal(vt.allLines().filter((l) => l.includes("Line 299 ")).length, 1);
  assert.equal(vt.allLines().filter((l) => l.includes("╰─")).length, 1);
});

test("virtual terminal: rows that fill a tiny pane keep their last character", (t) => {
  const { vt, tui } = makeTui(t, { cols: 12, rows: 14 });
  tui.commit(() => [[["abcdefghijkl", ""]]]);
  tui.render(true);
  tui.render(true);
  assert.ok(vt.screenLines().includes("abcdefghijkl"), vt.screenLines().join("\n"));
});

test("a light terminal gets readable colours", () => {
  const luminance = (hex) => hex.match(/\w\w/g).map((h) => parseInt(h, 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)).reduce((a, c, i) => a + c * [0.2126, 0.7152, 0.0722][i], 0);
  const contrast = (sgr, bg) => {
    const hex = sgr.match(/(\d+);(\d+);(\d+)m/).slice(1).map((n) => Number(n).toString(16).padStart(2, "0")).join("");
    const [a, b] = [luminance(hex), luminance(bg)].sort((x, y) => y - x);
    return (a + 0.05) / (b + 0.05);
  };
  for (const [env, bg] of [[{ COLORFGBG: "0;15" }, "ffffff"], [{ GAUSS_THEME: "light" }, "ffffff"], [{}, "000000"], [{ COLORFGBG: "15;0" }, "000000"], [{ GAUSS_THEME: "dark", COLORFGBG: "0;15" }, "000000"]]) {
    const P = createPalette({ COLORTERM: "truecolor", ...env });
    for (const k of ["bright", "text", "muted", "accent", "success", "warning", "error", "code"]) assert.ok(contrast(P[k], bg) >= 4.5, `${JSON.stringify(env)} ${k}: ${contrast(P[k], bg).toFixed(1)}`);
    assert.ok(contrast(P.dim, bg) >= 3.8, `${JSON.stringify(env)} dim`);
  }
});

test("rows are always one row", () => {
  assert.deepEqual(plain([fitSegs([["a\nb\tc\x1b[2Jd", ""]], 40)]), ["a b cd"]);
  for (const w of [1, 5, 20]) for (const r of wrapSegs([["    indented ✅ 日本 text that is long", ""]], w, { first: [[" ", ""]], indent: true })) assert.ok(segWidth(r) <= w);
});

test("the terminal is put back however the process ends", () => {
  const out = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { GaussTui } from ${JSON.stringify(new URL("../src/tui/app.js", import.meta.url).href)};
    import { EventEmitter } from "node:events";
    const output = Object.assign(new EventEmitter(), { isTTY: true, columns: 80, rows: 24, write(s) { process.stdout.write(s); return true; } });
    const input = Object.assign(new EventEmitter(), { isTTY: true, setRawMode() {}, resume() {}, pause() {} });
    new GaussTui({ input, output, env: {}, model: {}, onSubmit() {}, onInterrupt() {}, onExit() {} }).start({});
    setTimeout(() => { throw new Error("crash"); }, 5);
  `], { encoding: "utf8" });
  assert.match(out.stdout, /\x1b\[\?2004l\x1b\[\?25h$/);
});

/** A piped (non-TTY) interactive session fed \`lines\`; resolves to what it printed. */
async function session(agent, lines, opts = {}, env = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  let out = "";
  output.on("data", (d) => { out += d; });
  const run = runInteractive({ agent, opts, input, output, env: { NO_COLOR: "1", ...env } });
  for (const l of lines) input.write(`${l}\n`);
  input.end();
  await run;
  return out;
}
const mock = (complete = async () => ({ content: [{ type: "text", text: "ok" }], usage: {} })) => ({ name: "mock", complete });

test("/context counts one message as one, and /compact reports once", async () => {
  const agent = new GaussAgent({ provider: mock(), model: "m", cwd: tmpdir(), persistSession: false });
  agent.transcript.messages = [{ role: "user", content: "x" }];
  assert.match(await session(agent, ["/context"]), / · 1 msg\n/);
  agent.transcript.messages = [{ role: "user", content: "x" }, { role: "assistant", content: [{ type: "tool_use", id: "a", name: "bash", input: {} }] }, { role: "tool", tool_use_id: "a", content: "long ".repeat(300) }, ...Array.from({ length: 6 }, () => ({ role: "user", content: "y" }))];
  const out = await session(agent, ["/context", "/compact", "/compact"]);
  assert.match(out, / · 9 msgs\n/);
  assert.equal(out.split("compacted 1 item(s)").length - 1, 1, out);
  assert.match(out, /nothing to compact/);
});

test("/model never sends another provider the configured endpoint's address or key", async (t) => {
  const seen = [];
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  globalThis.fetch = async (url, init) => { seen.push({ url: String(url), key: init.headers["x-api-key"] || init.headers.authorization }); return new Response("{}", { status: 400 }); };
  const agent = new GaussAgent({ provider: mock(), model: "m", cwd: mkdtempSync(join(tmpdir(), "gauss-model-")), persistSession: false, contextWindow: 200000, explicitContextWindow: false });
  t.after(() => rmSync(agent.cwd, { recursive: true, force: true }));
  agent.contextWindow = 1_000_000; // reported by the first model
  const opts = { provider: "openai-chat", baseUrl: "https://router.example.com/v1", apiKeyEnv: "ROUTER_KEY", contextWindow: 200000 };
  await session(agent, ["/model anthropic other", "hi", "/model openai-chat m2", "hi"], opts, { ROUTER_KEY: "router-secret", ANTHROPIC_API_KEY: "own-key" });
  assert.deepEqual(seen, [{ url: "https://api.anthropic.com/v1/messages", key: "own-key" }, { url: "https://router.example.com/v1/chat/completions", key: "Bearer router-secret" }]);
  assert.equal(agent.contextWindow, 200000);
});
