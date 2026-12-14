import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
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
import { GaussTui } from "../src/tui/app.js";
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

  // 3. Live Subagents row shows when running, disappears when settled
  tui.setUsapRuns([{ state: "running", running: 2, queued: 1, done: 1, total: 4, workers: [{ label: "w1", status: "running" }] }]);
  assert.equal(tui.usapPanelRows(80).length, 1);
  tui.setUsapRuns([{ state: "done", running: 0, queued: 0, done: 4, total: 4, workers: [] }]);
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
  input.write("\x1b[<0;29\x1b[<0;30;10M");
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
