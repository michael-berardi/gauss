import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BASH_TOOL,
  createLazyToolset,
  createTodoTool,
  createUsapManager,
  GaussAgent,
  LAZY_CALL_THRESHOLD,
  LOAD_TOOLS_NAME,
  loadTodoState,
  promptAsksForHeavyTools,
} from "../src/index.js";
import { isTodoTool, todosOfDetails } from "../src/finish-guard.js";
import { createMcpBridge } from "../src/providers/agy/mcp-bridge.js";
import { PassThrough } from "node:stream";
import { runInteractive } from "../src/interactive.js";
import { burstSummary, GaussTui } from "../src/tui/app.js";
import { renderTodoPanelRows } from "../src/tui/todo-panel.js";
import { hasActiveUsapRuns, renderUsapPanelRows, usapModelLabel, usapVisualSignature } from "../src/tui/usap-panel.js";
import { createPalette, paint, segWidth } from "../src/tui/term.js";
import { VirtualTerm, makeTtyPair } from "./vterm.mjs";

test("todo tool persists phased plan to todo.json and feeds finish-guard todosOfDetails", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-todo-"));
  const updates = [];
  try {
    const todo = createTodoTool({ getSessionDir: () => dir, persistSession: true, onChange: (s) => updates.push(s) });
    assert.equal(isTodoTool(todo.name), true);

    const r1 = await todo.execute("c1", {
      op: "init",
      list: [
        { phase: "Build", items: ["Edit file", "Run tests"] },
        { phase: "Ship", items: ["Tag release"] },
      ],
    });
    assert.equal(r1.isError, false);
    assert.match(r1.output, /1\. Build \(0\/2\)/);
    assert.equal(todosOfDetails(r1.details).length, 3);

    const r2 = await todo.execute("c2", { op: "start", task: "Edit file" });
    assert.equal(r2.isError, false);
    assert.match(r2.output, /\[>\] Edit file/);

    const r3 = await todo.execute("c3", { op: "done", task: "Edit file" });
    assert.equal(r3.isError, false);
    assert.match(r3.output, /\[x\] Edit file/);

    const r4 = await todo.execute("c4", { op: "block", task: "Run tests", reason: "waiting on fixture" });
    assert.equal(r4.isError, false);
    assert.match(r4.output, /\[!\] Run tests — waiting on fixture/);

    const onDisk = loadTodoState(dir);
    assert.equal(onDisk.phases.length, 2);
    assert.equal(onDisk.phases[0].items[0].status, "done");
    assert.equal(onDisk.phases[0].items[1].status, "blocked");
    assert.ok(updates.length >= 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("usap_subagents runs parallel bounded workers and supports background + usap_hub status/wait", async () => {
  const seen = [];
  const snapshots = [];
  const usap = createUsapManager({
    getDefaults: () => ({ cwd: tmpdir(), model: "mock-model", effort: "low" }),
    onChange: (snap) => snapshots.push(snap),
    createAgent: async ({ model }) => ({
      async runTurn(prompt) {
        seen.push({ model, prompt });
        await new Promise((r) => setTimeout(r, 25));
        const m = /Worker label:\s*(.+)/.exec(prompt);
        return { text: `done:${m?.[1] || "w"}` };
      },
      async close() {},
    }),
  });

  // Foreground parallel fan-out
  const fg = await usap.dispatchTool.execute("u1", {
    goal: "Audit two modules",
    tasks: [
      { label: "mod-a", task: "Check A" },
      { label: "mod-b", task: "Check B", model: "fast-model" },
    ],
  });
  assert.equal(fg.isError, false);
  assert.match(fg.output, /done:mod-a/);
  assert.match(fg.output, /done:mod-b/);
  assert.equal(seen.length, 2);
  assert.ok(seen.some((s) => s.model === "fast-model"));

  // Background + usap_hub wait
  const bg = await usap.dispatchTool.execute("u2", {
    goal: "Background work",
    background: true,
    tasks: [{ label: "bg-1", task: "Do bg" }],
  });
  assert.equal(bg.isError, false);
  const runId = /usap-[0-9a-f]+/.exec(bg.output)?.[0];
  assert.ok(runId);
  const waited = await usap.hubTool.execute("u3", { action: "wait", runId, timeout_s: 5 });
  assert.equal(waited.isError, false);
  assert.match(waited.output, /done:bg-1/);
  assert.ok(snapshots.length > 0);
  await usap.cancelAll();
});

test("createLazyToolset starts minimal (bash + load_tools) and activates todo + usap on demand", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-lazy-"));
  try {
    assert.equal(promptAsksForHeavyTools("Delegate this to subagents in parallel"), true);
    assert.equal(promptAsksForHeavyTools("Track the tasks in a todo list"), true);
    assert.equal(promptAsksForHeavyTools("Fix typo in README.md"), false);

    const lazy = createLazyToolset({ getSessionDir: () => dir, persistSession: true });
    assert.equal(lazy.loaded, false);
    assert.deepEqual(lazy.getTools().map((t) => t.name), ["bash", LOAD_TOOLS_NAME]);

    // Loader tool activates all 3 heavy tools in one shot
    const loader = lazy.getTools().find((t) => t.name === LOAD_TOOLS_NAME);
    const res = await loader.execute();
    assert.equal(res.isError, false);
    assert.match(res.output, /todo, usap_subagents, usap_hub/);
    assert.equal(lazy.loaded, true);
    assert.deepEqual(lazy.getTools().map((t) => t.name), ["bash", "todo", "usap_subagents", "usap_hub"]);

    // Call-count trigger activates at LAZY_CALL_THRESHOLD
    const lazy2 = createLazyToolset({ getSessionDir: () => dir, persistSession: false });
    for (let i = 1; i < LAZY_CALL_THRESHOLD; i++) assert.equal(lazy2.onToolCompleted("bash"), false);
    assert.equal(lazy2.onToolCompleted("bash"), true);
    assert.equal(lazy2.loaded, true);

    // Default programmatic GaussAgent stays pure bash-only (zero extra tools)
    const bare = new GaussAgent({ provider: { name: "mock", async complete() { return { content: [], stopReason: "end_turn" }; } }, model: "m", persistSession: false });
    assert.deepEqual(bare.tools.map((t) => t.name), ["bash"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Antigravity MCP bridge emits notifications/tools/list_changed over SSE when setTools expands tools mid-turn", async () => {
  const loadTool = { name: "load_tools", description: "Load", parameters: { type: "object", properties: {} } };
  const todoTool = { name: "todo", description: "Todo", parameters: { type: "object", properties: {} } };
  let bridge;
  bridge = createMcpBridge({
    tools: [loadTool],
    onCall: async () => {
      bridge.setTools([loadTool, todoTool]);
      return { text: "loaded todo" };
    },
  });
  const srv = await bridge.start();
  try {
    const auth = srv.headers[0].value;
    const post = (method, params, accept = "application/json") => fetch(srv.url, {
      method: "POST",
      headers: { authorization: auth, "content-type": "application/json", accept },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const init = await (await post("initialize", {})).json();
    assert.equal(init.result.capabilities.tools.listChanged, true);
    const list1 = await (await post("tools/list", {})).json();
    assert.deepEqual(list1.result.tools.map((t) => t.name), ["load_tools"]);

    const callRes = await post("tools/call", { name: "load_tools", arguments: {} }, "text/event-stream, application/json");
    assert.match(callRes.headers.get("content-type"), /text\/event-stream/);
    const sseBody = await callRes.text();
    assert.match(sseBody, /notifications\/tools\/list_changed/);
    assert.match(sseBody, /loaded todo/);

    const list2 = await (await post("tools/list", {})).json();
    assert.deepEqual(list2.result.tools.map((t) => t.name), ["load_tools", "todo"]);
  } finally {
    await bridge.close();
  }
});

test("Gauss TUI supports click-to-expand tool bursts (mouse + Ctrl+O) and collapsible pinned Todo panel (mouse + Ctrl+T)", () => {
  const vt = new VirtualTerm(90, 28);
  const { input, output } = makeTtyPair(vt);
  const tui = new GaussTui({ input, output, env: {}, model: { name: "test-model", effort: "high" } });
  tui.start({ provider: "agy/test-model", cwd: "/tmp" });

  // 1. Committed tool burst starts collapsed, expands on click or Ctrl+O, collapses back
  tui.turnStart();
  tui.toolStart({ id: "t1", name: "bash", command: "echo alpha" });
  tui.toolEnd({ id: "t1", exitCode: 0, durationMs: 40, isError: false, output: "alpha-line-1\nalpha-line-2" });
  tui.toolStart({ id: "t2", name: "bash", command: "echo beta" });
  tui.toolEnd({ id: "t2", exitCode: 0, durationMs: 30, isError: false, output: "beta-line-1" });
  tui.turnEnd({ ok: true });
  tui.render(true);

  const burstSpan = tui.lastBurstSpans[0];
  assert.ok(burstSpan, "committed burst must register a clickable row span");
  assert.equal(tui.log[burstSpan.logIndex].burst.expanded, false);

  // Left-click SGR mouse press on the burst row expands it
  tui.key(undefined, { sequence: `\x1b[<0;5;${burstSpan.startRow}M` });
  assert.equal(tui.log[burstSpan.logIndex].burst.expanded, true);
  assert.match(vt.allLines().join("\n"), /alpha-line-1/);
  assert.match(vt.allLines().join("\n"), /beta-line-1/);

  // Ctrl+O collapses it back
  tui.key(undefined, { name: "o", ctrl: true });
  assert.equal(tui.log[burstSpan.logIndex].burst.expanded, false);

  // 2. Pinned Todo panel: 0 rows when empty, compact when collapsed, full phases when clicked / Ctrl+T
  assert.equal(tui.todoPanelRows(80).length, 0);
  tui.setTodoState({
    phases: [
      { title: "Phase A", items: [{ text: "Step 1", status: "done" }, { text: "Step 2", status: "in_progress" }] },
      { title: "Phase B", items: [{ text: "Step 3", status: "pending" }] },
    ],
  });
  tui.render(true);
  assert.ok(tui.lastTodoRowSpan, "pinned todo panel must register clickable row span");
  assert.equal(tui.todoExpanded, false);

  // Click on the pinned Todo panel expands all phases
  tui.key(undefined, { sequence: `\x1b[<0;4;${tui.lastTodoRowSpan.startRow}M` });
  assert.equal(tui.todoExpanded, true);
  tui.render(true);
  assert.match(vt.allLines().join("\n"), /Phase B/);
  assert.match(vt.allLines().join("\n"), /Step 3/);

  // Ctrl+T collapses it again
  tui.key(undefined, { name: "t", ctrl: true });
  assert.equal(tui.todoExpanded, false);

  // 3. Live boxed Subagents panel shows when running, disappears when settled
  tui.setUsapRuns([{ state: "running", runId: "usap-1", goal: "Audit", running: 1, queued: 0, done: 0, total: 1, workers: [{ label: "w1", status: "running", model: "worker-fast" }] }]);
  const liveUsapRows = tui.usapPanelRows(80);
  assert.equal(liveUsapRows.length, 4, "boxed USAP panel renders top border, header, 1 worker row, and bottom border");
  assert.match(liveUsapRows[0].map(([t]) => t).join(""), /^╭─+╮$/);
  assert.match(liveUsapRows[1].map(([t]) => t).join(""), /Subagents · 1 working · 0\/1 done/);
  assert.match(liveUsapRows[2].map(([t]) => t).join(""), /· w1/);
  assert.match(liveUsapRows[3].map(([t]) => t).join(""), /^╰─+╯$/);
  tui.setUsapRuns([{ state: "done", runId: "usap-1", running: 0, queued: 0, done: 1, total: 1, workers: [{ label: "w1", status: "done" }] }]);
  assert.equal(tui.usapPanelRows(80).length, 0);

  tui.close();
});

test("Gauss TUI strips raw terminal mouse and private CSI sequences before readline so clicks never inject text into composer, picker, or paste", async () => {
  const vt = new VirtualTerm(90, 28);
  const { input, output } = makeTtyPair(vt);
  const tui = new GaussTui({ input, output, env: {}, model: { name: "test-model", effort: "high" } });
  tui.start({ provider: "agy/test-model", cwd: "/tmp" });

  // Prepare a committed tool burst and pinned Todo panel so we can verify real raw-stream clicking works
  tui.turnStart();
  tui.toolStart({ id: "m1", name: "bash", command: "echo click-target" });
  tui.toolEnd({ id: "m1", exitCode: 0, durationMs: 25, isError: false, output: "click-target-output" });
  tui.turnEnd({ ok: true });
  tui.setTodoState({
    phases: [
      { title: "Phase 1", items: [{ text: "Item 1", status: "in_progress" }] },
      { title: "Phase 2", items: [{ text: "Item 2", status: "pending" }] },
    ],
  });
  tui.render(true);

  const burstSpan = tui.lastBurstSpans[0];
  assert.ok(burstSpan);
  assert.ok(tui.lastTodoRowSpan);

  // 1. Clicking anywhere on the terminal sends raw SGR press+release through input; composer must stay empty
  input.write("\x1b[<0;29;20M\x1b[<0;29;20m");
  assert.equal(tui.buf, "");

  // 2. Raw SGR left-click on the committed burst row toggles it without injecting text
  input.write(`\x1b[<0;5;${burstSpan.startRow}M\x1b[<0;5;${burstSpan.startRow}m`);
  assert.equal(tui.log[burstSpan.logIndex].burst.expanded, true);
  assert.equal(tui.buf, "");
  input.write(`\x1b[<0;5;${burstSpan.startRow}M\x1b[<0;5;${burstSpan.startRow}m`);
  assert.equal(tui.log[burstSpan.logIndex].burst.expanded, false);
  assert.equal(tui.buf, "");

  // 3. Raw SGR left-click on the pinned Todo panel toggles it without injecting text
  input.write(`\x1b[<0;4;${tui.lastTodoRowSpan.startRow}M\x1b[<0;4;${tui.lastTodoRowSpan.startRow}m`);
  assert.equal(tui.todoExpanded, true);
  assert.equal(tui.buf, "");
  input.write(`\x1b[<0;4;${tui.lastTodoRowSpan.startRow}M\x1b[<0;4;${tui.lastTodoRowSpan.startRow}m`);
  assert.equal(tui.todoExpanded, false);
  assert.equal(tui.buf, "");

  // 4. Chunk-split SGR mouse sequence + mouse wheel + right click + X10 + URXVT + DA1/DA2 + malformed SGR
  for (const part of ["\x1b", "[<0;2", "9;20", "M", "\x1b[<0;29;20m"]) input.write(part);
  input.write("\x1b[<64;10;5M\x1b[<65;10;5M\x1b[<2;10;5M\x1b[<2;10;5m");
  input.write("\x1b[M !\"");
  input.write("\x1b[32;29;20M");
  input.write("\x1b[?1;2c\x1b[>0;276;0c");
  input.write("\x1b[<0;29\x1b[<0;30;20M");
  assert.equal(tui.buf, "");

  // 5. Click immediately before a dropped path / typed text preserves only the real text
  input.write("\x1b[<0;29;20M\x1b[<0;29;20m'/tmp/drop.png'");
  assert.equal(tui.buf, "'/tmp/drop.png'");
  tui.setBuf("");

  // 6. Clicking during bracketed paste does not pollute the paste buffer
  input.write("\x1b[200~hello\x1b[<0;12;8M\x1b[<0;12;8m world\x1b[201~");
  assert.equal(tui.buf, "hello world");
  tui.setBuf("");

  // 7. Clicking while a picker is open does not inject into picker query or toggle bursts/todo underneath
  const pickPromise = tui.pick({ title: "Test Picker", items: [{ label: "alpha", value: "a" }, { label: "beta", value: "b" }] });
  input.write(`\x1b[<0;4;${tui.lastTodoRowSpan.startRow}M\x1b[<0;4;${tui.lastTodoRowSpan.startRow}m`);
  assert.equal(tui.picker?.query, "");
  assert.equal(tui.todoExpanded, false);
  input.write("\r");
  assert.equal(await pickPromise, "a");
  assert.equal(tui.buf, "");

  // 8. Truncated SGR sequence that times out is dropped cleanly rather than leaked into composer
  input.write("\x1b[<0;29");
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(tui.buf, "");

  // 9. Direct readline-split fallback into tui.key() also swallows SGR mouse cleanly
  tui.key(undefined, { sequence: "\x1b[<", name: undefined, code: "[<" });
  for (const ch of "0;29;20M") tui.key(ch, { sequence: ch, name: ch.toLowerCase() });
  assert.equal(tui.buf, "");

  // 10. Normal arrow/cursor movement & UTF-8 text still work cleanly after mouse activity
  input.write("ab🚀cd");
  input.write("\x1b[D\x1b[DX");
  assert.equal(tui.buf, "ab🚀Xcd");

  tui.close();
});

test("pinned plan panel renders a Steak Pi-grade rounded box with composer spacing, hanging-indent wrap, exact hit-testing, and intact short-height bounds", () => {
  const vt = new VirtualTerm(90, 26);
  const { input, output, resize } = makeTtyPair(vt);
  const tui = new GaussTui({
    input,
    output,
    env: { COLORTERM: "truecolor", GAUSS_THEME: "dark" },
    model: { name: "test-model", effort: "high" },
  });
  tui.start({ provider: "claude/test-model", cwd: "/tmp" });
  tui.user("Plan the rollout");
  tui.turnStart();
  tui.toolStart({ id: "t1", name: "todo", args: { op: "init" } });
  tui.toolEnd({ id: "t1", exitCode: 0, durationMs: 10, isError: false, output: "ok" });
  tui.turnEnd({ ok: true });

  const bigPlan = {
    phases: [
      { title: "Phase 1: Audit", items: [{ text: "Audit existing code", status: "done" }] },
      {
        title: "Phase 2: Build",
        items: [
          { text: "Step 2.1", status: "done" },
          { text: "Step 2.2", status: "done" },
          { text: "Step 2.3", status: "done" },
          { text: "Step 2.4", status: "done" },
          { text: "Step 2.5 active task with a long description that must wrap cleanly with a six column hanging indent inside the rounded frame", status: "in_progress" },
          { text: "Step 2.6 pending", status: "pending" },
          { text: "Step 2.7 blocked item", status: "blocked", reason: "waiting on fixture" },
          { text: "Step 2.8 pending", status: "pending" },
          { text: "Step 2.9 pending", status: "pending" },
        ],
      },
      { title: "Phase 3: Verify", items: [{ text: "Run tests", status: "pending" }] },
      { title: "Phase 4: Docs", items: [{ text: "Update changelog", status: "pending" }] },
      { title: "Phase 5: Ship", items: [{ text: "Tag release", status: "pending" }] },
    ],
  };

  tui.setTodoState(bigPlan);
  tui.render(true);

  const screen = vt.screenLines();
  assert.ok(tui.lastTodoRowSpan, "pinned todo panel must register a row span");
  const topLine = screen[tui.lastTodoRowSpan.startRow - 1];
  const botLine = screen[tui.lastTodoRowSpan.endRow - 1];
  assert.ok(topLine.startsWith("╭") && topLine.trimEnd().endsWith("╮"), `expected top rounded border at row ${tui.lastTodoRowSpan.startRow}, got: ${topLine}`);
  assert.ok(botLine.startsWith("╰") && botLine.trimEnd().endsWith("╯"), `expected bottom rounded border at row ${tui.lastTodoRowSpan.endRow}, got: ${botLine}`);

  // Blank breathing line strictly between the bottom border of the plan panel and the composer band
  const gapLine = screen[tui.lastTodoRowSpan.endRow];
  const bandLine = screen[tui.lastTodoRowSpan.endRow + 1];
  assert.equal(gapLine.trim(), "", "must leave a blank spacing row between the plan panel and composer band");
  assert.match(bandLine, /^◆ test-model/, "composer band must follow the spacing row");

  // Bounded default view: shows TODO header, earlier/more summaries, markers, blocked reason, hanging indent wrap
  const panelText = screen.slice(tui.lastTodoRowSpan.startRow - 1, tui.lastTodoRowSpan.endRow).join("\n");
  assert.match(panelText, /TODO 5\/13 done · 1 blocked · click or Ctrl\+T to expand/);
  assert.match(panelText, /… 1 earlier phase/);
  assert.match(panelText, /2\. Phase 2: Build · 4\/9/);
  assert.match(panelText, /\[x\] Step 2\.4/);
  assert.match(panelText, /\[>\] Step 2\.5 active task/);
  assert.match(panelText, /│ {7}column/, "wrapped continuation line must keep a 6-column hanging indent inside the box");
  assert.match(panelText, /\[!\] Step 2\.7 blocked item — waiting on fixture/);

  // Clicking the actual rendered top border row toggles to expanded view (shows Phase 1 and Phase 5)
  input.write(`\x1b[<0;4;${tui.lastTodoRowSpan.startRow}M\x1b[<0;4;${tui.lastTodoRowSpan.startRow}m`);
  assert.equal(tui.todoExpanded, true);
  tui.render(true);
  const expScreen = vt.screenLines();
  const expPanel = expScreen.slice(tui.lastTodoRowSpan.startRow - 1, tui.lastTodoRowSpan.endRow).join("\n");
  assert.match(expPanel, /click or Ctrl\+T to collapse/);
  assert.match(expPanel, /1\. Phase 1: Audit · 1\/1/);
  assert.match(expPanel, /5\. Phase 5: Ship · 0\/1/);

  // Short terminal height: box must re-bound cleanly and NEVER slice off its bottom rounded border
  resize(90, 11);
  tui.render(true);
  const shortScreen = vt.screenLines();
  assert.ok(tui.lastTodoRowSpan, "short terminal should still show a compact intact plan box");
  const shortTop = shortScreen[tui.lastTodoRowSpan.startRow - 1];
  const shortBot = shortScreen[tui.lastTodoRowSpan.endRow - 1];
  assert.ok(shortTop.startsWith("╭") && shortTop.trimEnd().endsWith("╮"), "short-height top border intact");
  assert.ok(shortBot.startsWith("╰") && shortBot.trimEnd().endsWith("╯"), "short-height bottom border intact");

  // Pure renderer checks: strikethrough ANSI on done items, uniform width, narrow hint never breaks mid-word, unframed fallback <24 cols
  const P = createPalette({ COLORTERM: "truecolor", GAUSS_THEME: "dark" });
  const rows80 = renderTodoPanelRows(bigPlan, 80, P, { expanded: false, clickToToggle: true });
  for (const r of rows80) assert.equal(segWidth(r), 80, "every framed row must equal exact target width");
  const paintedDone = rows80.map((r) => paint(r)).find((line) => line.includes("[x]"));
  assert.ok(paintedDone?.includes("\x1b[9m"), "completed items must render with strikethrough ANSI");

  const rows38 = renderTodoPanelRows(bigPlan, 38, P, { expanded: false, clickToToggle: true });
  const header38 = rows38[1].map(([t]) => t).join("");
  assert.doesNotMatch(header38, /clic…/, "narrow header must never truncate the click hint mid-word");
  for (const r of rows38) assert.equal(segWidth(r), 38);

  const rows20 = renderTodoPanelRows(bigPlan, 20, P, { expanded: false, clickToToggle: true });
  assert.ok(rows20.length > 0 && !rows20[0][0][0].startsWith("╭"), "widths below 24 cols fall back to unframed layout");
  for (const r of rows20) assert.ok(segWidth(r) <= 20);

  tui.close();
});

test("todo state machine auto-promotes, keeps init idempotent, demotes on single start, supports phase done/drop, and reset removes todo.json", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-todo-sm-"));
  try {
    const todo = createTodoTool({ getSessionDir: () => dir, persistSession: true });

    // 1. init auto-promotes earliest pending task
    const init1 = await todo.execute("1", {
      op: "init",
      list: [
        { phase: "Alpha", items: ["First", "Second"] },
        { phase: "Beta", items: ["Third"] },
      ],
    });
    assert.equal(init1.isError, false);
    assert.match(init1.output, /\[>\] First/);
    assert.match(init1.output, /Overall: 0\/3 done\./);

    // 2. done completes First and auto-promotes Second
    const d1 = await todo.execute("2", { op: "done", task: "First" });
    assert.match(d1.output, /\[x\] First/);
    assert.match(d1.output, /\[>\] Second/);

    // 3. Re-running identical init is idempotent (preserves progress)
    const initAgain = await todo.execute("3", {
      op: "init",
      list: [
        { phase: "Alpha", items: ["First", "Second"] },
        { phase: "Beta", items: ["Third"] },
      ],
    });
    assert.match(initAgain.output, /\[x\] First/);
    assert.match(initAgain.output, /\[>\] Second/);

    // 4. Single start demotes Second and activates Third
    const s1 = await todo.execute("4", { op: "start", task: "Third" });
    assert.match(s1.output, /\[ \] Second/);
    assert.match(s1.output, /\[>\] Third/);

    // 5. Phase-level done completes all items in Alpha
    const dp = await todo.execute("5", { op: "done", phase: "Alpha" });
    assert.match(dp.output, /\[x\] Second/);
    assert.match(dp.output, /Overall: 2\/3 done\./);

    // 6. reset() removes persisted todo.json
    todo.reset();
    assert.equal(loadTodoState(dir).phases.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("todo tool accepts action/read aliases (list/get/show/status/empty) without disk writes and lists valid ops on unknown op", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-todo-alias-"));
  try {
    let changes = 0;
    const todo = createTodoTool({ getSessionDir: () => dir, persistSession: true, onChange: () => { changes += 1; } });
    const init = await todo.execute("t1", {
      op: "init",
      list: [{ phase: "Audit", items: ["Check GSC", "Deploy fixes"] }],
    });
    assert.equal(init.isError, false);

    // Common model guesses after compaction or finish guard must succeed cleanly as read-only views
    for (const args of [{ action: "list" }, { op: "list" }, { op: "get" }, { op: "show" }, { op: "status" }, {}]) {
      const res = await todo.execute("tv", args);
      assert.equal(res.isError, false, `expected success for ${JSON.stringify(args)}: ${res.output}`);
      assert.match(res.output, /1\. Audit \(0\/2\)/);
      assert.match(res.output, /\[>\] Check GSC/);
    }

    // Safe mutation aliases work too
    const done = await todo.execute("td", { action: "complete", task: "Check GSC" });
    assert.equal(done.isError, false);
    assert.match(done.output, /\[x\] Check GSC/);
    assert.match(done.output, /\[>\] Deploy fixes/);

    const added = await todo.execute("ta", { op: "add", task: "Verify live" });
    assert.equal(added.isError, false);
    assert.match(added.output, /\[ \] Verify live/);

    const removed = await todo.execute("tr", { op: "remove", task: "Verify live" });
    assert.equal(removed.isError, false);
    assert.doesNotMatch(removed.output, /Verify live/);

    // Truly unknown op still fails, and tells the caller all valid ops
    const bad = await todo.execute("tb", { op: "bogus" });
    assert.equal(bad.isError, true);
    assert.match(bad.output, /unknown op "bogus"/);
    assert.match(bad.output, /Valid ops:.*init.*done.*view/);
    assert.ok(changes >= 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("usap_subagents rejects null/invalid task entries before spawning, supports tasksJson/string fallbacks, and auto-detaches before tool deadline", async () => {
  let spawned = 0;
  const usap = createUsapManager({
    getDefaults: () => ({ cwd: tmpdir(), model: "mock-model", effort: "low" }),
    createAgent: async () => {
      spawned += 1;
      return {
        async runTurn(prompt) {
          if (prompt.includes("SLOW_WORKER")) {
            await new Promise((r) => setTimeout(r, 1500));
          } else {
            await new Promise((r) => setTimeout(r, 15));
          }
          const m = /Worker label:\s*(.+)/.exec(prompt);
          return { text: `ok:${m?.[1] || "w"}` };
        },
        async close() {},
      };
    },
  });

  try {
    // 1. Null array entries (e.g. from an MCP bridge stripping nested objects) fail fast without creating a run or crashing on .cwd
    const nullRes = await usap.dispatchTool.execute("n1", {
      goal: "Audit network",
      tasks: [null, null, null],
    });
    assert.equal(nullRes.isError, true);
    assert.match(nullRes.output, /null\/invalid entry/);
    assert.match(nullRes.output, /tasksJson/);
    assert.doesNotMatch(nullRes.output, /Cannot read properties of null/);
    assert.equal(spawned, 0);
    assert.equal(usap.snapshot().length, 0);

    // 2. Missing task brief fails fast before creating a run
    const missingTask = await usap.dispatchTool.execute("n2", {
      goal: "Audit network",
      tasks: [{ label: "w1" }],
    });
    assert.equal(missingTask.isError, true);
    assert.match(missingTask.output, /missing a non-empty/);
    assert.equal(spawned, 0);
    assert.equal(usap.snapshot().length, 0);

    // 3. tasksJson JSON-string fallback + prompt alias + plain string task all work
    const viaJson = await usap.dispatchTool.execute("j1", {
      goal: "Parallel audit",
      tasksJson: JSON.stringify([
        { label: "site-a", task: "Check A" },
        { label: "site-b", prompt: "Check B" },
        "Check C",
      ]),
    });
    assert.equal(viaJson.isError, false, viaJson.output);
    assert.match(viaJson.output, /ok:site-a/);
    assert.match(viaJson.output, /ok:site-b/);
    assert.match(viaJson.output, /ok:worker-3/);
    assert.equal(spawned, 3);

    // 4. usap_hub accepts op alias and lists valid actions on unknown action
    const hubList = await usap.hubTool.execute("h1", { op: "list" });
    assert.equal(hubList.isError, false);
    assert.match(hubList.output, /Parallel audit/);

    const hubBad = await usap.hubTool.execute("h2", { action: "bogus" });
    assert.equal(hubBad.isError, true);
    assert.match(hubBad.output, /Valid actions: list, status, wait, cancel/);

    // 5. Foreground run auto-detaches cleanly before ctx.deadlineAt instead of wedging the MCP bridge
    const detachRes = await usap.dispatchTool.execute(
      "d1",
      {
        goal: "Slow foreground audit",
        tasks: [{ label: "slow-1", task: "Run SLOW_WORKER" }],
      },
      undefined,
      { deadlineAt: Date.now() + 8_050 }, // 8s safety margin -> ~1s minimum budget, returns while 1.5s worker still runs
    );
    assert.equal(detachRes.isError, false);
    assert.match(detachRes.output, /auto-detached before the tool deadline/);
    const runId = /usap-[0-9a-f]+/.exec(detachRes.output)?.[0];
    assert.ok(runId);

    // Subsequent usap_hub wait collects the finished worker output
    const waited = await usap.hubTool.execute("h3", { action: "wait", runId, timeout_s: 5 });
    assert.equal(waited.isError, false);
    assert.match(waited.output, /ok:slow-1/);
  } finally {
    await usap.cancelAll();
  }
});

test("todo init infers op from list/listJson, handles null array entries with listJson fallback, and parses JSON string items", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-todo-json-"));
  try {
    const todo = createTodoTool({ getSessionDir: () => dir, persistSession: true });

    // 1. Missing op with list infers init
    const r1 = await todo.execute("t1", {
      list: [{ phase: "Audit", items: ["Check logs", "Patch bug"] }],
    });
    assert.equal(r1.isError, false, r1.output);
    assert.match(r1.output, /1\. Audit \(0\/2\)/);

    // 2. Null entries in list fail fast with actionable listJson guidance
    const rNull = await todo.execute("t2", { op: "init", list: [null, null] });
    assert.equal(rNull.isError, true);
    assert.match(rNull.output, /null\/invalid entry/);
    assert.match(rNull.output, /listJson/);

    // 3. listJson fallback overrides corrupted null list cleanly (even without explicit op)
    const rFallback = await todo.execute("t3", {
      list: [null],
      listJson: JSON.stringify([{ phase: "Ship", items: ["Run tests", "Cut release"] }]),
    });
    assert.equal(rFallback.isError, false, rFallback.output);
    assert.match(rFallback.output, /1\. Ship \(0\/2\)/);

    // 4. append accepts JSON-encoded items string
    const rAppend = await todo.execute("t4", {
      op: "append",
      phase: "Ship",
      items: JSON.stringify(["Bump Carl"]),
    });
    assert.equal(rAppend.isError, false, rAppend.output);
    assert.match(rAppend.output, /Bump Carl/);

    // 5. Gemini 4 Neon natural shapes: action:"set" / phases:[{name,items:[{text}]}] / item alias on done
    const rNeonSet = await todo.execute("t5", {
      action: "set",
      phases: [{ name: "Verify", items: [{ text: "Check ACP", status: "pending" }] }],
    });
    assert.equal(rNeonSet.isError, false, rNeonSet.output);
    assert.match(rNeonSet.output, /1\. Verify \(0\/1\)/);

    const rNeonDone = await todo.execute("t6", {
      action: "done",
      item: "Check ACP",
    });
    assert.equal(rNeonDone.isError, false, rNeonDone.output);
    assert.match(rNeonDone.output, /\[x\] Check ACP/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("usap_subagents prefers valid tasksJson when tasks contains null bridge entries, and GaussAgent treats retired load_tools as idempotent", async () => {
  const usap = createUsapManager({
    createAgent: async () => ({
      async runTurn() { return { text: "worker-ok", aborted: false }; },
      async close() {},
    }),
    getDefaults: () => ({ cwd: tmpdir(), model: "m", effort: "low" }),
  });
  try {
    const res = await usap.dispatchTool.execute("u1", {
      goal: "Dual field fallback",
      tasks: [null, null],
      tasksJson: JSON.stringify([{ label: "w1", task: "Do work" }]),
    });
    assert.equal(res.isError, false, res.output);
    assert.match(res.output, /worker-ok/);
  } finally {
    await usap.cancelAll();
  }

  // GaussAgent handles repeat load_tools call cleanly once todo/usap_subagents are loaded
  let turn = 0;
  const todoTool = createTodoTool({ getSessionDir: () => "", persistSession: false });
  const provider = {
    name: "mock",
    async complete({ messages }) {
      turn += 1;
      if (turn === 1) {
        return { content: [{ type: "tool_use", id: "tc-lt", name: "load_tools", input: {} }], stopReason: "tool_use" };
      }
      const toolMsg = messages.find((m) => m.role === "tool" && m.tool_use_id === "tc-lt");
      return { content: [{ type: "text", text: `isError=${toolMsg.is_error}|${toolMsg.content}` }], stopReason: "end_turn" };
    },
  };
  const agent = new GaussAgent({
    provider,
    model: "m",
    tools: [BASH_TOOL, todoTool],
    persistSession: false,
    meter: false,
  });
  const out = await agent.runTurn("check");
  assert.match(out.text, /^isError=false|Tools already loaded: todo/);
});

test("todo tool handles slot-2 failure shapes (phases with id/title, done step:1, dotted 1.2, item id, atomic bulk steps, update/next/clear, and actionable errors)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-todo-slot2-"));
  try {
    const todo = createTodoTool({ getSessionDir: () => dir, persistSession: true });

    // Exact Call #139 shape from slot 2: phases + phase id/title + item id/title
    const rInit = await todo.execute("s1", {
      op: "init",
      phases: [
        {
          id: "p1",
          title: "Phase 1: Fix auth",
          items: [
            { id: "p1-repro", title: "Reproduce Casey's 'wrong state' / logout issue" },
            { id: "p1-fix", title: "Fix PortalA + PortalB SSO state TTL mismatch" },
            { id: "p1-verify", title: "Run full test suites and verify production" },
          ],
        },
        {
          id: "p2",
          title: "Phase 2: Deep pass",
          items: [
            { id: "p2-audit", title: "Full customer-perspective audit" },
            { id: "p2-report", title: "Send Report #2" },
          ],
        },
      ],
    });
    assert.equal(rInit.isError, false, rInit.output);
    assert.match(rInit.output, /1\. Phase 1: Fix auth \(0\/3\)/);
    assert.match(rInit.output, /\[>\] Reproduce Casey's 'wrong state' \/ logout issue/);

    // Exact Call #169 shape from slot 2: { op: "done", step: 1 }
    const rDoneStep = await todo.execute("s2", { op: "done", step: 1 });
    assert.equal(rDoneStep.isError, false, rDoneStep.output);
    assert.match(rDoneStep.output, /\[x\] Reproduce Casey's 'wrong state' \/ logout issue/);
    assert.match(rDoneStep.output, /\[>\] Fix PortalA \+ PortalB SSO state TTL mismatch/);

    // Implicit active-item done (no task/step arg) completes current in_progress item
    const rDoneActive = await todo.execute("s3", { op: "done" });
    assert.equal(rDoneActive.isError, false, rDoneActive.output);
    assert.match(rDoneActive.output, /\[x\] Fix PortalA \+ PortalB SSO state TTL mismatch/);
    assert.match(rDoneActive.output, /\[>\] Run full test suites and verify production/);

    // Match by item id (persisted across todo.json load/save!)
    const rStartId = await todo.execute("s4", { op: "start", id: "p2-audit" });
    assert.equal(rStartId.isError, false, rStartId.output);
    assert.match(rStartId.output, /\[>\] Full customer-perspective audit/);

    // Match by dotted phase.item ("2.1") and update status alias
    const rUpdateDotted = await todo.execute("s5", { op: "update", task: "2.1", status: "done" });
    assert.equal(rUpdateDotted.isError, false, rUpdateDotted.output);
    assert.match(rUpdateDotted.output, /\[x\] Full customer-perspective audit/);

    // Match by phase number + step number inside phase
    const rPhaseStep = await todo.execute("s6", { op: "done", phase: 2, step: 2 });
    assert.equal(rPhaseStep.isError, false, rPhaseStep.output);
    assert.match(rPhaseStep.output, /\[x\] Send Report #2/);

    // Actionable error message includes open numbered items when a target is not found
    const rMiss = await todo.execute("s7", { op: "done", task: "nonexistent item" });
    assert.equal(rMiss.isError, true);
    assert.match(rMiss.output, /task not found: "nonexistent item"/);
    assert.match(rMiss.output, /Open items:.*3\. "Run full test suites/);

    // Atomic bulk rm by numeric steps removes exact steps without index-shift corruption
    const rFlat = await todo.execute("s8", { op: "init", list: ["Alpha", "Beta", "Gamma", "Delta"] });
    assert.equal(rFlat.isError, false, rFlat.output);
    const rBulkRm = await todo.execute("s9", { op: "rm", steps: [1, 2] });
    assert.equal(rBulkRm.isError, false, rBulkRm.output);
    assert.doesNotMatch(rBulkRm.output, /Alpha|Beta/);
    assert.match(rBulkRm.output, /\[>\] Gamma/);
    assert.match(rBulkRm.output, /\[ \] Delta/);

    // next advances active item; clear empties the plan
    const rNext = await todo.execute("s10", { op: "next" });
    assert.equal(rNext.isError, false, rNext.output);
    assert.match(rNext.output, /\[x\] Gamma/);
    assert.match(rNext.output, /\[>\] Delta/);

    const rClear = await todo.execute("s11", { op: "clear" });
    assert.equal(rClear.isError, false, rClear.output);
    assert.equal(rClear.output, "(no active plan)");
    assert.equal(loadTodoState(dir).phases.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("todo/lazy tools are strictly head-only: never injected in piped non-TTY or headless resumed runs, enabled in live TTY", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-headless-todo-"));
  try {
    // 1. Piped non-TTY runInteractive (!tui.live) must expose ONLY bash (no load_tools, no todo)
    const seenPipedTools = [];
    const pipedProvider = {
      name: "mock",
      async complete({ tools }) {
        seenPipedTools.push((tools || []).map((t) => t.name));
        return { content: [{ type: "text", text: "done headless" }], stopReason: "end_turn" };
      },
    };
    const pipedAgent = new GaussAgent({
      provider: pipedProvider,
      model: "m",
      sessionDir: join(dir, "piped"),
      persistSession: true,
      finishGuard: false,
      meter: false,
    });
    const inStream = new PassThrough();
    const outStream = new PassThrough();
    const pipedRun = runInteractive({
      agent: pipedAgent,
      opts: { long: true },
      input: inStream,
      output: outStream,
      env: {},
    });
    inStream.end("Track all tasks in a todo list and run in parallel\n");
    await pipedRun;
    assert.deepEqual(seenPipedTools, [["bash"]], "piped non-TTY run must never inject load_tools or todo even with --long or todo prompt");

    // 2. Live TTY runInteractive (tui.live === true) DOES inject load_tools -> todo
    const seenTtyTools = [];
    const ttyProvider = {
      name: "mock",
      async complete({ tools }) {
        seenTtyTools.push((tools || []).map((t) => t.name));
        return { content: [{ type: "text", text: "done tty" }], stopReason: "end_turn" };
      },
    };
    const ttyAgent = new GaussAgent({
      provider: ttyProvider,
      model: "m",
      sessionDir: join(dir, "tty"),
      persistSession: true,
      finishGuard: false,
      meter: false,
    });
    const vt = new VirtualTerm(90, 28);
    const { input, output } = makeTtyPair(vt);
    const ttyRun = runInteractive({ agent: ttyAgent, opts: {}, input, output, env: {} });
    input.write("Track the tasks in a todo list\r");
    for (let i = 0; i < 40 && seenTtyTools.length === 0; i++) await new Promise((r) => setTimeout(r, 15));
    input.write("/quit\r");
    await ttyRun;
    assert.equal(seenTtyTools.length, 1);
    assert.ok(seenTtyTools[0].includes("todo"), "live TTY session must expose todo when activated");

    // 3. Headless GaussAgent resuming a session whose meta.json had open todos (and no todo tool / no getTodos)
    // must NOT inject todo finish-guard prompts
    const seedSession = join(dir, "resumed");
    const todo = createTodoTool({ getSessionDir: () => seedSession, persistSession: true });
    let seedTurn = 0;
    const seedAgent = new GaussAgent({
      provider: {
        name: "mock",
        async complete() {
          seedTurn += 1;
          if (seedTurn === 1) {
            return {
              content: [{ type: "tool_use", id: "t1", name: "todo", input: { op: "init", list: [{ phase: "P1", items: ["Open item"] }] } }],
              stopReason: "tool_use",
            };
          }
          return { content: [{ type: "text", text: "Planned." }], stopReason: "end_turn" };
        },
      },
      model: "m",
      tools: [BASH_TOOL, todo],
      sessionDir: seedSession,
      persistSession: true,
      finishGuard: false,
      meter: false,
    });
    await seedAgent.runTurn("plan");

    let headlessCalls = 0;
    const headlessResume = new GaussAgent({
      provider: {
        name: "mock",
        async complete({ tools }) {
          headlessCalls += 1;
          assert.deepEqual(tools.map((t) => t.name), ["bash"]);
          return { content: [{ type: "text", text: "Answered cleanly." }], stopReason: "end_turn" };
        },
      },
      model: "m",
      sessionDir: seedSession,
      persistSession: true,
      finishGuard: { enabled: true, maxPushes: 2 },
      meter: false,
    });
    assert.equal(headlessResume.loadSession(), true);
    const res = await headlessResume.runTurn("status check");
    assert.equal(res.finishGuardPushes, 0, "headless session without todo tool must not inject todo finish-guard pushes");
    assert.equal(headlessCalls, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TUI slot-2 fixes: narrow 66-col Todo panel preserves phase progress, cleanly truncates wrapped tasks, formats todo labels, and recovers retried todo ops", () => {
  const P = createPalette({ COLORTERM: "truecolor", GAUSS_THEME: "dark" });
  const slot2Plan = {
    phases: [
      {
        title: "Phase 1: Fix Casey (Example Customer) 'wrong state' & logout issue",
        items: [
          { text: "Reproduce Casey's 'wrong state' & logout issue and audit all SSO + TV auth edge cases", status: "in_progress" },
          { text: "Fix PortalA + PortalB SSO state TTL mismatch, multi-tab race, auto-recovery/HTML error UX, clock skew, /tv/new host bug, and session lifetime", status: "pending" },
          { text: "Run full test suites (apps/menu & apps/web), commit, push, deploy, and verify production end-to-end", status: "pending" },
          { text: "Send Report #1 to team group via Bot", status: "pending" },
        ],
      },
      {
        title: "Phase 2: Deep customer-perspective debug & optimization pass",
        items: [
          { text: "Full customer-perspective debug & optimization pass (TV connections, WS reconnect, resume/cookies, sync, rendering, auth/UX)", status: "pending" },
          { text: "Fix & optimize all confirmed issues found in customer-perspective pass with regression tests", status: "pending" },
          { text: "Verify all tests + live QA, commit, push, deploy, verify production", status: "pending" },
          { text: "Send Report #2 to team group via Bot", status: "pending" },
        ],
      },
    ],
  };

  // At width 65 (66-col pane minus 1 spare col), phase progress badge "· 0/4" must stay visible!
  const rows65 = renderTodoPanelRows(slot2Plan, 65, P, { expanded: false, clickToToggle: true });
  for (const r of rows65) assert.equal(segWidth(r), 65);
  const plain65 = rows65.map((r) => r.map(([t]) => t).join(""));
  assert.ok(plain65.some((l) => /1\. Phase 1:.*… · 0\/4/.test(l)), `expected phase 1 progress preserved, got:\n${plain65.join("\n")}`);
  assert.ok(plain65.some((l) => /2\. Phase 2:.*… · 0\/4/.test(l)), `expected phase 2 progress preserved, got:\n${plain65.join("\n")}`);
  // Truncated multi-line task before "… N more rows" must end cleanly with single "…" (never "……")
  const moreIdx = plain65.findIndex((l) => /… \d+ more row/.test(l));
  assert.ok(moreIdx > 2);
  const lineBeforeMore = plain65[moreIdx - 1];
  assert.match(lineBeforeMore, /…\s+│$/);
  assert.doesNotMatch(lineBeforeMore, /……/);

  // Tool label formatting + burst recovery for retried todo done
  const vt = new VirtualTerm(80, 24);
  const { input, output } = makeTtyPair(vt);
  const tui = new GaussTui({ input, output, env: {}, model: { name: "m", effort: "high" } });
  assert.equal(tui._formatToolLabel({ name: "todo", args: { op: "done", step: 1 } }), 'todo done "#1"');
  assert.equal(tui._formatToolLabel({ name: "todo", args: { op: "done", id: "p1-repro" } }), 'todo done "p1-repro"');

  const summary = burstSummary({
    calls: [
      { id: "1", name: "todo", command: 'todo done "#1"', done: true, isError: true, err: "todo: task not found" },
      { id: "2", name: "todo", command: 'todo done "Reproduce"', done: true, isError: false, err: "" },
    ],
  });
  assert.equal(summary.failed.length, 0, "succeeding todo done must recover earlier failed todo done");
  assert.equal(summary.recovered.length, 1);
});

test("todo tool handles shorthand op keys, rejects unknown non-empty keys without silent view, normalizes flat itemless phases, and rejects 0-based drop lists atomically", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-todo-v0116-"));
  try {
    const todo = createTodoTool({ getSessionDir: () => dir });

    // 1. All-flat itemless phases array (observed in live session 20261215032239-8ed9c50e) normalizes into a single phase retaining IDs
    const initFlat = await todo.execute("t1", {
      op: "init",
      phases: [
        { id: "p1", title: "Inspect current hero" },
        { id: "p2", title: "Run desktop & mobile audit" },
        { id: "p3", title: "Implement fixes" },
      ],
    });
    assert.equal(initFlat.isError, false, initFlat.output);
    assert.equal(initFlat.details.state.phases.length, 1);
    assert.equal(initFlat.details.state.phases[0].items.length, 3);
    assert.equal(initFlat.details.state.phases[0].items[0].id, "p1");
    assert.equal(initFlat.details.state.phases[0].items[0].status, "in_progress");

    // Mixed phases (one with items, one missing items) must still fail without replacing the live plan
    const initMixed = await todo.execute("t2", {
      op: "init",
      phases: [
        { phase: "Phase A", items: ["ok"] },
        { phase: "Phase B" },
      ],
    });
    assert.equal(initMixed.isError, true);
    assert.match(initMixed.output, /needs at least one item/);
    assert.equal(todo.getState().phases[0].items.length, 3, "failed init must not corrupt existing plan");

    // 2. Shorthand completion {"done": "Inspect current hero"} and {"done": ["Run desktop & mobile audit"]} actually complete tasks instead of silently viewing
    const sh1 = await todo.execute("t3", { done: "Inspect current hero" });
    assert.equal(sh1.isError, false, sh1.output);
    assert.match(sh1.output, /Overall: 1\/3 done/);

    const sh2 = await todo.execute("t4", { done: ["Run desktop & mobile audit"] });
    assert.equal(sh2.isError, false, sh2.output);
    assert.match(sh2.output, /Overall: 2\/3 done/);

    // 3. Unrecognized non-empty object must error explicitly (never silently return view) and must not write disk
    const beforeDisk = readFileSync(join(dir, "todo.json"), "utf8");
    const bogus = await todo.execute("t5", { completed_step: "Implement fixes" });
    assert.equal(bogus.isError, true);
    assert.match(bogus.output, /unrecognized keys: completed_step/);
    assert.equal(readFileSync(join(dir, "todo.json"), "utf8"), beforeDisk);

    // Empty object {} still performs read-only view cleanly
    const emptyView = await todo.execute("t6", {});
    assert.equal(emptyView.isError, false);
    assert.match(emptyView.output, /Overall: 2\/3 done/);

    // 4. {"op": "drop", "list": [0, 1, 2]} rejects 0 with clear 1-based guidance and leaves the plan untouched
    const dropZero = await todo.execute("t7", { op: "drop", list: [0, 1, 2] });
    assert.equal(dropZero.isError, true);
    assert.match(dropZero.output, /1-based/);
    assert.equal(todo.getState().phases[0].items.length, 3, "rejected 0-based drop must leave plan untouched");

    // 0-based rejection runs BEFORE fuzzy substring matching (never drops "Review 0"!)
    const todoZero = createTodoTool({ getSessionDir: () => null, persistSession: false });
    await todoZero.execute("z1", { op: "init", list: [{ phase: "P", items: ["Review 0", "Review 1", "Review 2"] }] });
    const dropZeroFuzzy = await todoZero.execute("z2", { op: "drop", list: [0, 1, 2] });
    assert.equal(dropZeroFuzzy.isError, true);
    assert.match(dropZeroFuzzy.output, /1-based/);
    assert.equal(todoZero.getState().phases[0].items.length, 3, "must not delete Review 0..2 on 0-based drop");

    // Empty shorthand array {"done": []} and null element {"op":"drop","list":[1, null]} must fail without mutating
    const emptyDone = await todoZero.execute("z3", { done: [] });
    assert.equal(emptyDone.isError, true);
    assert.match(emptyDone.output, /non-empty/);
    assert.equal(todoZero.getState().phases[0].items[0].status, "in_progress", "empty done[] must not complete active item");
    const nullDrop = await todoZero.execute("z4", { op: "drop", list: [1, null] });
    assert.equal(nullDrop.isError, true);
    assert.match(nullDrop.output, /invalid entry at index 1/);
    assert.equal(todoZero.getState().phases[0].items.length, 3);

    // Valid 1-based bulk drop via list drops atomically
    const dropValid = await todo.execute("t8", { op: "drop", list: [1, 2] });
    assert.equal(dropValid.isError, false, dropValid.output);
    assert.equal(todo.getState().phases[0].items.length, 1);
    assert.equal(todo.getState().phases[0].items[0].id, "p3");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test("lazy-tools matches space-separated 'sub agents', plural 'USAPs', and modified parallel phrases; fires onAutoActivate once", async () => {
  // Exact phrasing observed in slot 2 that previously missed HEAVY_PROMPT_RE
  assert.equal(promptAsksForHeavyTools("you may use parallel fast sub agents to help you"), true);
  assert.equal(promptAsksForHeavyTools("this is a task well suited to sub agents"), true);
  assert.equal(promptAsksForHeavyTools("we always try to use USAPs when we can"), true);
  assert.equal(promptAsksForHeavyTools("please create a to do list for the rollout"), true);
  assert.equal(promptAsksForHeavyTools("spawn worker sub agents for each repo"), true);
  assert.equal(promptAsksForHeavyTools("rename foo to bar in src/app.js"), false);

  const autoReasons = [];
  const lazy = createLazyToolset({
    getSessionDir: () => null,
    persistSession: false,
    onAutoActivate: (why) => autoReasons.push(why),
  });
  for (let i = 1; i < LAZY_CALL_THRESHOLD; i++) assert.equal(lazy.onToolCompleted("bash"), false);
  assert.equal(lazy.onToolCompleted("bash"), true);
  assert.equal(lazy.onToolCompleted("bash"), false);
  assert.deepEqual(autoReasons, ["calls"]);
  assert.deepEqual(lazy.getTools().map((t) => t.name), ["bash", "todo", "usap_subagents", "usap_hub"]);
});

test("MCP bridge keeps hasPendingToolListChange true until tools/list is actually fetched while avoiding duplicate SSE notices", async () => {
  const loadTool = { name: "load_tools", description: "Load", parameters: { type: "object", properties: {} } };
  const usapTool = { name: "usap_subagents", description: "USAP", parameters: { type: "object", properties: {} } };
  let bridge;
  let calls = 0;
  bridge = createMcpBridge({
    tools: [loadTool],
    onCall: async () => {
      calls += 1;
      if (calls === 1) bridge.setTools([loadTool, usapTool]);
      return { text: `call-${calls}` };
    },
  });
  const srv = await bridge.start();
  try {
    const auth = srv.headers[0].value;
    const post = (method, params, accept = "application/json") => fetch(srv.url, {
      method: "POST",
      headers: { "content-type": "application/json", accept, authorization: auth },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });

    await post("tools/list", {});
    assert.equal(bridge.hasPendingToolListChange(), false);

    // First SSE call expands tools -> emits notifications/tools/list_changed ONCE
    const r1 = await post("tools/call", { name: "load_tools", arguments: {} }, "text/event-stream");
    const t1 = await r1.text();
    assert.match(t1, /notifications\/tools\/list_changed/);
    // Client has NOT called tools/list yet -> pending flag MUST remain true so next turn can recover!
    assert.equal(bridge.hasPendingToolListChange(), true);

    // Second SSE call before tools/list does NOT spam duplicate list_changed notifications
    const r2 = await post("tools/call", { name: "load_tools", arguments: {} }, "text/event-stream");
    const t2 = await r2.text();
    assert.doesNotMatch(t2, /notifications\/tools\/list_changed/);
    assert.equal(bridge.hasPendingToolListChange(), true);

    // Once client actually fetches tools/list, pending flag clears cleanly
    const listed = await (await post("tools/list", {})).json();
    assert.deepEqual(listed.result.tools.map((t) => t.name), ["load_tools", "usap_subagents"]);
    assert.equal(bridge.hasPendingToolListChange(), false);
  } finally {
    await bridge.close();
  }
});

test("USAP manager tracks deterministic live worker telemetry (turns, tool counts, currentTool, effort, error) and structured details", async () => {
  const snapshots = [];
  const usap = createUsapManager({
    getDefaults: () => ({ cwd: tmpdir(), model: "provider/worker-model-20260101", effort: "high" }),
    onChange: (snap) => snapshots.push(snap),
    createAgent: async () => {
      const mock = {
        onEvent: null,
        async runTurn(prompt) {
          mock.onEvent?.({ type: "turn_start", step: 1 });
          mock.onEvent?.({ type: "delta", kind: "text", text: "ignored-token-delta" });
          mock.onEvent?.({ type: "tool_start", name: "bash", command: "npm test -- --grep smoke" });
          await new Promise((r) => setTimeout(r, 10));
          mock.onEvent?.({ type: "tool_end", name: "bash", isError: false });
          mock.onEvent?.({ type: "tool_start", name: "bash", command: "false" });
          mock.onEvent?.({ type: "tool_end", name: "bash", isError: true });
          mock.onEvent?.({ type: "turn_end" });
          if (/fail-me/.test(prompt)) throw new Error("boom-worker");
          return { text: "ok-report" };
        },
        async close() {},
      };
      return mock;
    },
  });

  const res = await usap.dispatchTool.execute("u-tel", {
    goal: "Telemetry check",
    tasks: [
      { label: "good-leaf", task: "Check ok" },
      { label: "bad-leaf", task: "Trigger fail-me" },
    ],
  });
  assert.equal(res.isError, false, "partial failure should not mark entire run as isError");
  assert.equal(res.details?.action, "dispatch");
  assert.equal(res.details?.run?.workers.length, 2);
  const good = res.details.run.workers.find((w) => w.label === "good-leaf");
  const bad = res.details.run.workers.find((w) => w.label === "bad-leaf");
  assert.equal(good.status, "done");
  assert.equal(good.turns, 1);
  assert.equal(good.toolSuccesses, 1);
  assert.equal(good.toolErrors, 1);
  assert.equal(good.effort, "high");
  assert.equal(good.currentTool, "");
  assert.equal(bad.status, "failed");
  assert.match(bad.error, /boom-worker/);
  // Live snapshot captured active tool hint mid-run
  assert.ok(snapshots.some((s) => s.some((r) => r.workers.some((w) => w.currentTool === "bash:npm"))));
  await usap.cancelAll();
});

test("Steak Pi-parity boxed USAP pinned panel: layout, width adaptation, sanitization, heightLimit, click-to-expand, and zero-churn dedup", () => {
  const P = createPalette({ COLORTERM: "truecolor", GAUSS_THEME: "dark" });
  const now = 1_700_000_050_000;
  const runs = [{
    runId: "usap-abcd1234",
    goal: "Audit all 10 properties",
    state: "running",
    model: "acme/acme-worker-fast-20260101",
    effort: "high",
    workers: [
      { label: "site-alpha", status: "running", model: "acme/acme-worker-fast-20260101", effort: "high", startedAt: now - 14_000, currentTool: "bash:npm", turns: 3, toolSuccesses: 5, toolErrors: 0 },
      { label: "site-beta\x1b[31m-evil", status: "running", model: "acme/acme-worker-fast-20260101", effort: "medium", startedAt: now - 75_000, turns: 2, toolSuccesses: 2, toolErrors: 1 },
      { label: "site-gamma", status: "queued", model: "acme/acme-worker-fast-20260101", effort: "high", startedAt: 0, turns: 0, toolSuccesses: 0, toolErrors: 0 },
      { label: "site-delta", status: "queued", model: "acme/acme-worker-fast-20260101", effort: "high", startedAt: 0, turns: 0, toolSuccesses: 0, toolErrors: 0 },
      { label: "site-done", status: "done", model: "acme/acme-worker-fast-20260101", effort: "high", startedAt: now - 40_000, endedAt: now - 10_000, turns: 4, toolSuccesses: 6, toolErrors: 0 },
      { label: "site-err", status: "failed", model: "acme/acme-worker-fast-20260101", effort: "high", startedAt: now - 30_000, endedAt: now - 5_000, turns: 1, toolSuccesses: 0, toolErrors: 1, error: "build failed\x1b[2J" },
    ],
  }];

  assert.equal(usapModelLabel("acme/acme-worker-fast-20260101"), "worker-fast");
  assert.equal(hasActiveUsapRuns(runs), true);

  // 1. Standard 84-col boxed view
  const rows84 = renderUsapPanelRows(runs, 84, P, { now, expanded: false, clickToToggle: true });
  for (const r of rows84) assert.equal(segWidth(r), 84);
  const plain84 = rows84.map((r) => r.map(([t]) => t).join(""));
  assert.match(plain84[0], /^╭─+╮$/);
  assert.match(plain84[1], /Subagents · 2 working · 2 queued · 1\/6 done · 1 failed/);
  assert.match(plain84[2], /· site-alpha · bash:npm/);
  assert.match(plain84[2], /worker-fast high/);
  assert.match(plain84[2], /running · 14s/);
  assert.match(plain84[3], /· site-beta-evil/);
  assert.doesNotMatch(plain84.join("\n"), /\x1b/, "worker ANSI escapes must be stripped");
  assert.match(plain84[3], /running · 1m 15s/);
  assert.match(plain84.at(-1), /^╰─+╯$/);

  // 2. Narrow 60-col (< 70) caps visible workers to 3 + overflow row, still framed cleanly
  const rows60 = renderUsapPanelRows(runs, 60, P, { now, expanded: false, clickToToggle: true });
  for (const r of rows60) assert.equal(segWidth(r), 60);
  const plain60 = rows60.map((r) => r.map(([t]) => t).join(""));
  assert.ok(plain60.some((l) => /\+1 assignment · click to expand/.test(l)), `expected +1 overflow at 60 cols, got:\n${plain60.join("\n")}`);

  // 3. Expanded view shows goal, runId, settled/failed workers, per-worker turn/tool stats, and sanitized error
  const expRows = renderUsapPanelRows(runs, 84, P, { now, expanded: true, clickToToggle: true });
  const expText = expRows.map((r) => r.map(([t]) => t).join("")).join("\n");
  assert.match(expText, /Audit all 10 properties/);
  assert.match(expText, /usap-abcd1234/);
  assert.match(expText, /turns 3 · 5 tools ok/);
  assert.match(expText, /! site-err/);
  assert.match(expText, /build failed/);

  // 4. Tight heightLimit preserves rounded top & bottom borders without slicing
  const tight = renderUsapPanelRows(runs, 80, P, { now, expanded: true, heightLimit: 4 });
  assert.equal(tight.length, 6, "top + 4 body rows + bottom");
  assert.match(tight[0].map(([t]) => t).join(""), /^╭─+╮$/);
  assert.match(tight.at(-1).map(([t]) => t).join(""), /^╰─+╯$/);
  assert.match(tight.at(-2).map(([t]) => t).join(""), /… \d+ more rows/);

  // 5. Ultra-narrow (<24 cols) renders unframed cleanly without exceeding width
  const tiny = renderUsapPanelRows(runs, 18, P, { now, expanded: false });
  assert.ok(tiny.length >= 1);
  for (const r of tiny) assert.ok(segWidth(r) <= 18);

  // 6. Interactive VirtualTerm click-to-expand on pinned USAP panel + signature dedup + timer cleanup
  const vt = new VirtualTerm(90, 28);
  const { input, output } = makeTtyPair(vt);
  const tui = new GaussTui({ input, output, env: {}, model: { name: "m", effort: "high" } });
  tui.start({ provider: "mock/m", cwd: "/tmp" });

  let schedules = 0;
  const origSchedule = tui.schedule.bind(tui);
  tui.schedule = () => { schedules += 1; origSchedule(); };

  tui.setUsapRuns(runs);
  assert.equal(schedules, 1);
  assert.ok(tui.usapTickTimer, "active USAP run must start 1s elapsed tick timer");
  // Identical visual snapshot must NOT cause redundant repaint churn
  tui.setUsapRuns(structuredClone(runs));
  assert.equal(schedules, 1, "identical USAP snapshot must suppress no-op repaint");
  assert.equal(usapVisualSignature(runs), usapVisualSignature(structuredClone(runs)));

  tui.render(true);
  assert.ok(tui.lastUsapRowSpan, "pinned USAP panel must register clickable row span");
  assert.equal(tui.usapExpanded, false);

  // Click inside pinned USAP panel toggles expansion
  tui.key(undefined, { sequence: `\x1b[<0;6;${tui.lastUsapRowSpan.startRow}M` });
  assert.equal(tui.usapExpanded, true);
  tui.render(true);
  assert.match(vt.allLines().join("\n"), /Audit all 10 properties/);

  // Click again collapses it
  tui.key(undefined, { sequence: `\x1b[<0;6;${tui.lastUsapRowSpan.startRow}M` });
  assert.equal(tui.usapExpanded, false);

  // Settling all runs clears panel & stops tick timer
  tui.setUsapRuns([{ ...runs[0], state: "done", workers: runs[0].workers.map((w) => ({ ...w, status: "done" })) }]);
  assert.equal(tui.usapTickTimer, null, "settled USAP runs must clear tick timer");
  tui.render(true);
  assert.equal(tui.lastUsapRowSpan, null);
  tui.close();
});

test("TUI enables DECSET 1004 focus reporting and hides hardware cursor on FocusOut without leaking bytes", () => {
  const vt = new VirtualTerm(90, 30);
  const { input, output } = makeTtyPair(vt);
  const writes = [];
  const origWrite = output.write.bind(output);
  output.write = (chunk) => { writes.push(String(chunk)); return origWrite(chunk); };
  const tui = new GaussTui({ input, output, env: {}, model: { name: "test-model", effort: "high" } });
  tui.start({ provider: "agy/test-model", cwd: "/tmp" });
  const initRaw = writes.join("");
  assert.match(initRaw, /\x1b\[\?1004h/);
  writes.length = 0;

  // FocusOut hides hardware cursor (?25l) and never leaks 'O' into composer
  input.write("\x1b[O");
  assert.equal(tui.buf, "");
  assert.equal(tui.unfocused, true);
  assert.ok(writes.join("").includes("\x1b[?25l"), "FocusOut should hide hardware cursor");

  // Subsequent redraw while unfocused keeps cursor hidden (?25l, never ?25h)
  writes.length = 0;
  tui.render(true);
  const blurFrame = writes.join("");
  assert.ok(blurFrame.includes("\x1b[?25l") && !blurFrame.includes("\x1b[?25h"), `Unfocused frame showed hardware cursor: ${JSON.stringify(blurFrame)}`);

  // FocusIn restores hardware cursor (?25h) and never leaks 'I'
  writes.length = 0;
  input.write("\x1b[I");
  assert.equal(tui.buf, "");
  assert.equal(tui.unfocused, false);
  assert.ok(writes.join("").includes("\x1b[?25h"), "FocusIn should restore hardware cursor");

  writes.length = 0;
  tui.close();
  assert.match(writes.join(""), /\x1b\[\?1004l\x1b\[\?2004l\x1b\[\?25h$/);
});
