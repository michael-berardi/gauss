import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import {
  GaussAgent,
  SUPPORTED_PROVIDERS,
  createProvider,
  createOpenAiResponsesProvider,
  createUsapManager,
  normalizeUsapDispatchInput,
  applyTodoOp,
  finishVerdict,
  openWorkPhrases,
  promptAsksForHeavyTools,
  renderUsapPanelRows,
} from "../src/index.js";
import { emptyTodoState, renderTodoText, stripRedundantPhaseNumber } from "../src/todo.js";
import { renderTodoPanelRows } from "../src/tui/todo-panel.js";
import { USAP_DISPATCH_SCHEMA } from "../src/usap.js";
import { parseArgs } from "../src/cli.js";
import { listSavedSessions } from "../src/interactive.js";
import { createMcpBridge } from "../src/providers/agy/mcp-bridge.js";
import { AgyAcpSession } from "../src/providers/agy/acp-session.js";
import { GaussTui, burstSummary } from "../src/tui/app.js";
import { VirtualTerm, makeTtyPair } from "./vterm.mjs";

test("USAP marks workers hitting maxTurnsReached as failed (preserving partial output) and rejects invalid numeric/boolean inputs", async () => {
  const mgr = createUsapManager({
    getDefaults: () => ({ provider: "mock", model: "parent-m", effort: "high", cwd: process.cwd() }),
    createAgent: async ({ maxTurns, model, effort, tools }) => new GaussAgent({
      provider: {
        name: "mock",
        async complete() {
          return {
            content: [
              { type: "text", text: `partial-${model}-${effort}-tools:${tools.length}` },
              { type: "tool_use", id: "t1", name: "bash", input: { command: "echo hi" } },
            ],
            stopReason: "tool_use",
            usage: { input: 10, output: 5 },
          };
        },
      },
      model,
      effort,
      tools,
      maxTurns,
      persistSession: false,
      finishGuard: false,
      meter: false,
    }),
  });

  // Invalid maxConcurrency must be rejected before creating a run
  const badConc = await mgr.dispatchTool.execute("c1", {
    goal: "Bad concurrency",
    maxConcurrency: "abc",
    tasks: [{ label: "w1", task: "do work" }],
  });
  assert.equal(badConc.isError, true);
  assert.match(badConc.output, /maxConcurrency/i);
  assert.equal(mgr.snapshot().length, 0);

  // Invalid boolean allowBash rejected
  const badBool = await mgr.dispatchTool.execute("c2", {
    goal: "Bad bool",
    allowBash: "false",
    tasks: [{ label: "w1", task: "do work" }],
  });
  assert.equal(badBool.isError, true);
  assert.match(badBool.output, /allowBash/i);

  // Worker reaching maxTurns=1 must be marked failed, not done
  const res = await mgr.dispatchTool.execute("c3", {
    goal: "Exhaust turns",
    maxTurns: 1,
    tasks: [{ label: "w1", task: "loop forever" }],
  });
  assert.equal(res.isError, true);
  assert.equal(res.details.run.state, "failed");
  assert.equal(res.details.run.done, 0);
  assert.equal(res.details.run.failed, 1);
  assert.match(res.output, /\[failed\] w1/);
  assert.match(res.output, /Reached maxTurns limit \(1\)/);
  assert.match(res.output, /partial: partial-parent-m-high-tools:1/);
});

test("USAP forwards hub actions, supports workers/workersJson aliases, enforces top-level defaults & allowBash:false, and supports cross-provider routing", async () => {
  const seen = [];
  const mgr = createUsapManager({
    getDefaults: () => ({ provider: "agy", model: "parent-model", effort: "high", cwd: "/tmp" }),
    createAgent: async (cfg) => {
      seen.push(cfg);
      return {
        async runTurn() {
          return { text: `ok:${cfg.provider}:${cfg.model}:${cfg.effort}:bash=${cfg.tools.length}`, stopReason: "end_turn" };
        },
        async close() {},
      };
    },
  });

  // Hub action forwarded on usap_subagents (observed in session 5d3c7f21 turn 304)
  const listRes = await mgr.dispatchTool.execute("h1", { op: "list" });
  assert.equal(listRes.isError, false);
  assert.match(listRes.output, /no subagent runs/);

  // Ambiguous hub action + dispatch fields rejected
  const ambig = await mgr.dispatchTool.execute("h2", { op: "list", goal: "x", tasks: ["y"] });
  assert.equal(ambig.isError, true);
  assert.match(ambig.output, /ambiguous/i);

  // Empty workers array rejected with actionable error (observed in session 5d3c7f21 turn 305)
  const emptyW = await mgr.dispatchTool.execute("h3", { goal: "Wave", workers: [] });
  assert.equal(emptyW.isError, true);
  assert.match(emptyW.output, /tasksJson|self-contained/i);

  // Top-level defaults + stripped tasks recovery + run-level allowBash:false prevents task override + provider/model prefix
  const dispatch = await mgr.dispatchTool.execute("h4", {
    goal: "Run defaults",
    model: "worker-default",
    effort: "medium",
    maxTurns: 7,
    allowBash: false,
    tasks: [null, null],
    tasksJson: JSON.stringify([
      { label: "w1", task: "inherit defaults", allowBash: true, provider: "agy" },
      { label: "w2", task: "cross provider", provider: "openai-codex", model: "openai-codex/gpt-test" },
      { label: "w3", task: "slash model stays opaque without explicit provider", model: "anthropic/vendor-model" },
    ]),
  });
  assert.equal(dispatch.isError, false);
  assert.equal(seen.length, 3);
  assert.equal(seen[0].provider, "agy");
  assert.equal(seen[0].model, "worker-default");
  assert.equal(seen[0].effort, "medium");
  assert.equal(seen[0].maxTurns, 7);
  assert.equal(seen[0].tools.length, 0, "run-level allowBash:false must block task allowBash:true");

  assert.equal(seen[1].provider, "openai-codex");
  assert.equal(seen[1].model, "gpt-test");
  assert.equal(seen[1].effort, "", "cross-provider worker must not blindly inherit incompatible parent effort");

  assert.equal(seen[2].provider, "agy");
  assert.equal(seen[2].model, "anthropic/vendor-model", "opaque gateway model ID must not silently switch provider");

  // Contradictory provider + prefix rejected
  const conflict = await mgr.dispatchTool.execute("h5", {
    goal: "Bad route",
    tasks: [{ label: "x", task: "t", provider: "agy", model: "openai/m1" }],
  });
  assert.equal(conflict.isError, true);
  assert.match(conflict.output, /conflicting provider/i);

  // workersJson alias works
  const aliasRes = await mgr.dispatchTool.execute("h6", {
    goal: "Alias",
    workersJson: JSON.stringify([{ label: "a1", task: "hi" }]),
  });
  assert.equal(aliasRes.isError, false);
  assert.match(aliasRes.output, /\[done\] a1/);
});

test("USAP redacts telemetry secrets, tracks concurrent tools safely, bounds 12-worker summaries without dropping workers, and supports per-worker hub retrieval", async () => {
  const snapshots = [];
  const mgr = createUsapManager({
    getDefaults: () => ({ provider: "mock", model: "m1", effort: "high", cwd: process.cwd() }),
    onChange: (runs) => snapshots.push(structuredClone(runs)),
    createAgent: async ({ onEvent }) => {
      const agent = Object.freeze({
        async runTurn(brief) {
          onEvent?.({ type: "turn_start" });
          onEvent?.({ type: "tool_start", id: "c1", name: "bash", command: "API_KEY=sk-ant-secret1234567890abcdef curl https://example.com" });
          onEvent?.({ type: "tool_start", id: "c2", name: "bash", command: "env FOO=bar node script.js" });
          onEvent?.({ type: "tool_end", id: "c1", isError: false });
          if (brief.includes("w-fail")) {
            throw new Error("boom with sk-ant-secret1234567890abcdef token");
          }
          onEvent?.({ type: "tool_end", id: "c2", isError: false });
          const labelMatch = /Worker label: (\S+)/.exec(brief);
          const lbl = labelMatch ? labelMatch[1] : "w";
          return { text: `${lbl}: ` + "X".repeat(1200) + ` END-${lbl}`, stopReason: "end_turn" };
        },
        async close() {},
      });
      return agent;
    },
  });

  const tasks = Array.from({ length: 12 }, (_, i) => ({
    label: i === 11 ? "w-fail" : `w-${i + 1}`,
    task: `task ${i + 1}`,
  }));
  const res = await mgr.dispatchTool.execute("b1", { goal: "12 workers", maxConcurrency: 12, tasks });
  assert.equal(res.isError, false, "partial failure preserves isError:false compatibility");
  assert.ok(res.output.length < 9_000, `bounded summary must fit under ACP 10KiB ceiling (got ${res.output.length})`);
  // All 12 worker headers must be present — none dropped
  for (let i = 1; i <= 11; i++) {
    assert.ok(res.output.includes(`- [done] w-${i}`), `missing header for w-${i}`);
  }
  assert.ok(res.output.includes("- [failed] w-fail"));
  assert.doesNotMatch(res.output, /sk-ant-secret1234567890abcdef/, "secrets must be redacted from worker errors");

  // Verify telemetry never leaked env var secret and tracked activeToolCount=2
  const allWorkers = snapshots.flatMap((rs) => rs.flatMap((r) => r.workers));
  assert.ok(allWorkers.some((w) => w.currentTool === "bash:curl"));
  assert.ok(allWorkers.some((w) => w.activeToolCount === 2));
  assert.ok(allWorkers.every((w) => !String(w.currentTool || "").includes("sk-ant-secret")));

  // Retrieve full output for a single worker via usap_hub(worker: "w-7")
  const runId = res.details.run.runId;
  const detail = await mgr.hubTool.execute("b2", { action: "status", runId, worker: "w-7" });
  assert.equal(detail.isError, false);
  assert.ok(detail.output.includes("END-w-7"), "single-worker retrieval must preserve full worker tail");
});

test("openai-codex alias creates canonical openai provider and is in SUPPORTED_PROVIDERS", () => {
  assert.ok(SUPPORTED_PROVIDERS.includes("openai-codex"));
  const p = createProvider("openai-codex", { env: { OPENAI_API_KEY: "test-key" } });
  assert.equal(p.name, "openai");
});

test("todo init accepts ID-only phases and backfills newly supplied IDs on idempotent re-init", () => {
  const r1 = applyTodoOp(emptyTodoState(), {
    op: "init",
    phases: [{ id: "p1", items: [{ id: "p1-repro", title: "Reproduce issue" }] }],
  });
  assert.equal(r1.state.phases.length, 1);
  assert.equal(r1.state.phases[0].id, "p1");
  assert.equal(r1.state.phases[0].title, "p1");
  assert.equal(r1.state.phases[0].items[0].id, "p1-repro");

  // Backfill ids when re-initializing identical shape
  const s0 = applyTodoOp(emptyTodoState(), { op: "init", list: [{ phase: "Audit", items: ["Step A", "Step B"] }] }).state;
  const sDone = applyTodoOp(s0, { op: "done", task: "Step A" }).state;
  const sRe = applyTodoOp(sDone, {
    op: "init",
    list: [{ id: "ph-audit", phase: "Audit", items: [{ id: "i-a", text: "Step A" }, { id: "i-b", text: "Step B" }] }],
  }).state;
  assert.equal(sRe.phases[0].id, "ph-audit");
  assert.equal(sRe.phases[0].items[0].status, "done", "progress preserved");
  assert.equal(sRe.phases[0].items[0].id, "i-a");
  assert.equal(sRe.phases[0].items[1].id, "i-b");
});

test("Finish Guard eliminates observed false positives while preserving genuine catches", () => {
  // False positives observed in 48h audit
  assert.deepEqual(
    openWorkPhrases("Updated `sections.ts` to recognize clean site-paced carry-over turns while still failing `0 pages read`, `0 left`, or appended errors."),
    [],
  );
  assert.deepEqual(
    openWorkPhrases("Updated `run-daily.sh` to exit `0` when clean (while still failing non-zero on real crashes)."),
    [],
  );
  assert.deepEqual(
    openWorkPhrases("### Actions taken & next step\n- Updated the record.\n- Parked J-5602."),
    [],
  );
  assert.deepEqual(
    openWorkPhrases("### 4. Local Installation Status & Next Step\n- Verified build."),
    [],
  );

  // Paired genuine positives MUST still trigger
  assert.ok(openWorkPhrases("The production deployment is still failing.").length > 0);
  assert.ok(openWorkPhrases("Still failing on Windows.").length > 0);
  assert.ok(openWorkPhrases("The tests are still failing with exit code 1.").length > 0);
  assert.ok(openWorkPhrases("The parser works, while the build is still failing.").length > 0);
  assert.ok(openWorkPhrases("Updated `run-daily.sh` (while still failing non-zero on real crashes). However, tests are still failing.").length > 0);
  assert.ok(openWorkPhrases("Next step: run the tests.").length > 0);
  assert.ok(openWorkPhrases("Next step is to deploy.").length > 0);
  assert.ok(openWorkPhrases("### Next step\n- Fix the remaining failure.").length > 0);

  // Blocked todo without real external blocker MUST still trigger
  const v = finishVerdict({
    todos: [{ content: "Finish deploy", status: "blocked", reason: "still building PDFs" }],
    finalText: "Summary complete.",
    lastUserText: "Deploy everything",
  });
  assert.equal(v.block, true);
});

test("promptAsksForHeavyTools matches literal tool names and parallel phrasing while avoiding negations and code nouns", () => {
  assert.equal(promptAsksForHeavyTools("use usap_subagents to inspect these repos"), true);
  assert.equal(promptAsksForHeavyTools("check usap_hub status"), true);
  assert.equal(promptAsksForHeavyTools("parallelize these tasks"), true);
  assert.equal(promptAsksForHeavyTools("spawn three fast independent workers"), true);
  assert.equal(promptAsksForHeavyTools("audit in   parallel"), true);
  assert.equal(promptAsksForHeavyTools("do not delegate this"), false);
  assert.equal(promptAsksForHeavyTools("fix the delegate method in Router.ts"), false);
});

test("MCP bridge detects empty->nonempty, schema changes, and A->B->A->B transitions", async () => {
  const bridge = createMcpBridge({ tools: [], onCall: async () => ({ text: "ok" }) });
  const cfg = await bridge.start();
  const post = async (body, accept = "application/json") => {
    const res = await fetch(cfg.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept,
        authorization: cfg.headers[0].value,
      },
      body: JSON.stringify(body),
    });
    return res.text();
  };
  try {
    await post({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    assert.equal(bridge.hasPendingToolListChange(), false);

    // Empty -> nonempty
    bridge.setTools([{ name: "bash", description: "v1", parameters: { type: "object", properties: {} } }]);
    assert.equal(bridge.hasPendingToolListChange(), true);
    await post({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.equal(bridge.hasPendingToolListChange(), false);

    // Same name, changed description
    bridge.setTools([{ name: "bash", description: "v2", parameters: { type: "object", properties: {} } }]);
    assert.equal(bridge.hasPendingToolListChange(), true);
    const sse1 = await post({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "bash", arguments: {} } }, "text/event-stream");
    assert.match(sse1, /notifications\/tools\/list_changed/);

    // A -> B -> A -> B without relisting must re-notify on second B
    bridge.setTools([{ name: "bash", description: "v1", parameters: { type: "object", properties: {} } }]);
    bridge.setTools([{ name: "bash", description: "v2", parameters: { type: "object", properties: {} } }]);
    const sse2 = await post({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "bash", arguments: {} } }, "text/event-stream");
    assert.match(sse2, /notifications\/tools\/list_changed/);
  } finally {
    await bridge.close();
  }
});

test("AgyAcpSession close settles pending RPCs, permission handler refuses allow_always, and steering suffix survives output clamp", async () => {
  const session = new AgyAcpSession({ cwd: process.cwd(), maxToolOutputBytes: 400 });
  // Mock child stdin for _request
  session.child = { stdin: { writable: true, write() {} }, kill() {} };
  const rpcP = session._request("ping", {}, { timeoutMs: 30_000 });
  await session.close();
  await assert.rejects(rpcP, /ACP session closed/);

  // Permission handler must refuse persistent allow_always when allow_once is absent
  const permSession = new AgyAcpSession({ cwd: process.cwd() });
  permSession.declaredTools = new Set(["bash"]);
  const permRes = await permSession._handleServerRequest({
    method: "session/request_permission",
    params: {
      toolCall: { name: "call_mcp_tool", args: { ServerName: "gauss-tools", ToolName: "bash" } },
      options: [
        { optionId: "opt-always", kind: "allow_always" },
        { optionId: "opt-reject", kind: "reject_once" },
      ],
    },
  });
  assert.equal(permRes.outcome.outcome, "cancelled");
  assert.notEqual(permRes.outcome.optionId, "opt-always");

  // Steering suffix preserved under tight MCP byte cap
  const steerSession = new AgyAcpSession({ cwd: process.cwd(), maxToolOutputBytes: 220 });
  let resolvedPayload = null;
  steerSession.parked.set("tc1", { resolve: (v) => { resolvedPayload = v; }, reject: () => {} });
  steerSession.deliverToolResults([
    { role: "tool", tool_use_id: "tc1", name: "bash", content: "A".repeat(1000), is_error: false },
    { role: "user", content: [{ type: "text", text: "CRITICAL_STEER_INSTRUCTION_123" }] },
  ]);
  assert.ok(resolvedPayload);
  assert.ok(resolvedPayload.text.includes("CRITICAL_STEER_INSTRUCTION_123"), "steering suffix must never be dropped");
  assert.ok(Buffer.byteLength(resolvedPayload.text, "utf8") <= 220);
});

test("CLI validates --resume, parses --long, and GaussAgent protects last_good, rejects newSession overwrite, handles post-abort completion, and supports lazyPersist", async () => {
  assert.equal(parseArgs(["--long"]).long, true);
  const bin = join(process.cwd(), "bin/gauss");
  assert.throws(
    () => execFileSync(process.execPath, [bin, "--provider", "openai", "--model", "m1", "--resume", "../escape", "-p", "hi"], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, OPENAI_API_KEY: "x", GAUSS_CONFIG_DIR: join(tmpdir(), "gauss-no-config") }, // not the settings of whoever runs the tests
    }),
    /Invalid --resume/i,
  );

  const root = mkdtempSync(join(tmpdir(), "gauss-audit-agent-"));
  const env = { ...process.env, GAUSS_HOME: root, XDG_DATA_HOME: root };
  try {
    // 1. Protect surviving last_good.json when primary transcript.json is missing
    const recoverId = "recover-last-good";
    const recoverDir = join(root, "gauss", "sessions", recoverId);
    mkdirSync(recoverDir, { recursive: true });
    const goodData = JSON.stringify({ version: 1, messages: [{ role: "user", content: "saved" }] });
    writeFileSync(join(recoverDir, "transcript.last_good.json"), goodData);
    const recoverAgent = new GaussAgent({
      provider: { name: "mock", async complete() { return { content: [], stopReason: "end_turn" }; } },
      model: "m",
      cwd: root,
      sessionId: recoverId,
      persistSession: true,
      env,
    });
    assert.equal(readFileSync(join(recoverDir, "transcript.last_good.json"), "utf8"), goodData);
    assert.equal(recoverAgent.loadSession(), true);
    assert.equal(recoverAgent.transcript.messages.length, 1);

    // 2. newSession refuses to overwrite existing session
    await assert.rejects(() => recoverAgent.newSession(recoverId), /already exists/i);

    // 3. lazyPersist creates nothing on disk until runTurn()
    const lazyId = "lazy-session-1";
    const lazyAgent = new GaussAgent({
      provider: {
        name: "mock",
        async complete() {
          return { content: [{ type: "text", text: "done" }], stopReason: "end_turn", usage: { input: 5, output: 2 } };
        },
      },
      model: "m",
      cwd: root,
      sessionId: lazyId,
      persistSession: true,
      lazyPersist: true,
      finishGuard: false,
      env,
    });
    assert.equal(existsSync(lazyAgent.sessionDir), false, "lazyPersist must not create empty session dir before first turn");
    await lazyAgent.runTurn("hello");
    assert.equal(existsSync(lazyAgent.transcript.file), true, "lazyPersist materializes on first turn");

    // Empty sessions do not crowd out real sessions in listSavedSessions
    const emptyId = "empty-session-0";
    const emptyDir = join(root, "gauss", "sessions", emptyId);
    mkdirSync(emptyDir, { recursive: true });
    writeFileSync(join(emptyDir, "transcript.json"), JSON.stringify({ version: 1, messages: [] }));
    writeFileSync(join(emptyDir, "meta.json"), JSON.stringify({ sessionId: emptyId, cwd: root, updatedAt: new Date(Date.now() + 60_000).toISOString() }));
    const saved = listSavedSessions({ env, cwd: root, limit: 1 });
    assert.equal(saved.length, 1);
    assert.equal(saved[0].id, lazyId);

    // 4. Post-abort provider completion returns aborted:true (not false final success)
    let agentRef;
    agentRef = new GaussAgent({
      provider: {
        name: "mock",
        async complete() {
          agentRef.abort();
          return { content: [{ type: "text", text: "should not succeed" }], stopReason: "end_turn" };
        },
      },
      model: "m",
      cwd: root,
      persistSession: false,
      finishGuard: false,
      env,
    });
    const abortedRes = await agentRef.runTurn("run");
    assert.equal(abortedRes.aborted, true);
    assert.equal(abortedRes.stopReason, "aborted");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("TUI hit-testing matches actual VirtualTerm screen rows after expand/scroll/collapse, picker keeps selected row visible, and Ctrl+G/GAUSS_NO_MOUSE work", () => {
  // 1. Physical viewport hit-testing on 90x24 with 20 committed history lines + 7 workers + Todo panel
  const vt = new VirtualTerm(90, 24);
  const { input: inp, output } = makeTtyPair(vt);
  const tui = new GaussTui({
    input: inp,
    output,
    env: { TERM: "xterm-256color" },
    model: { name: "test-model", effort: "high", usage: () => ({ contextTokens: 1000, contextWindow: 100_000 }) },
  });
  tui.start();
  for (let i = 1; i <= 20; i++) tui.plain(`history line ${i}`);
  tui.setTodoState({ phases: [{ title: "Phase 1", items: [{ text: "Task 1", status: "in_progress" }, { text: "Task 2", status: "pending" }] }] });
  const sevenWorkers = Array.from({ length: 7 }, (_, i) => ({
    label: `worker-${i + 1}`,
    model: "m1",
    effort: "high",
    status: i < 5 ? "running" : "queued",
    startedAt: i < 5 ? Date.now() - 5000 : 0,
    turns: 2,
    toolSuccesses: 1,
    toolErrors: 0,
    currentTool: i < 5 ? "bash:node" : "",
  }));
  tui.setUsapRuns([{ runId: "usap-1", goal: "Big parallel batch", state: "running", model: "m1", workers: sevenWorkers }]);
  tui.flush();

  const findScreenRow = (needle) => {
    const lines = vt.screenLines();
    const idx = lines.findIndex((l) => l.includes(needle));
    return idx >= 0 ? idx + 1 : -1; // 1-based terminal row
  };

  const initialRow = findScreenRow("Subagents ·");
  assert.ok(initialRow > 0, "Subagents header must be visible initially");
  // Click actual printed row -> expands
  tui._handleSgrMouse(`\x1b[<0;5;${initialRow}M`);
  tui.flush();
  assert.equal(tui.usapExpanded, true);

  const expandedRow = findScreenRow("Subagents ·");
  assert.ok(expandedRow > 0, "Subagents header must be visible when expanded");
  // Click actual printed row -> collapses (this previously failed because scrollback stayed shifted!)
  tui._handleSgrMouse(`\x1b[<0;5;${expandedRow}M`);
  tui.flush();
  assert.equal(tui.usapExpanded, false);

  // Click actual printed row AGAIN after collapse -> MUST re-expand!
  const postCollapseRow = findScreenRow("Subagents ·");
  assert.ok(postCollapseRow > 0, "Subagents header must be visible after collapse");
  assert.ok(
    postCollapseRow >= tui.lastUsapRowSpan.startRow && postCollapseRow <= tui.lastUsapRowSpan.endRow,
    `actual printed row ${postCollapseRow} must fall within registered span ${JSON.stringify(tui.lastUsapRowSpan)}`,
  );
  tui._handleSgrMouse(`\x1b[<0;5;${postCollapseRow}M`);
  tui.flush();
  assert.equal(tui.usapExpanded, true, "clicking actual printed row after collapse must re-expand");

  // Ctrl+G toggles USAP from keyboard
  tui.key("", { name: "g", ctrl: true });
  tui.flush();
  assert.equal(tui.usapExpanded, false);

  // When workers settle, Todo panel actual printed row must match lastTodoRowSpan
  tui.setUsapRuns([]);
  tui.flush();
  const todoRow = findScreenRow("Task 1");
  assert.ok(todoRow > 0);
  assert.ok(
    todoRow >= tui.lastTodoRowSpan.startRow && todoRow <= tui.lastTodoRowSpan.endRow,
    `Todo printed row ${todoRow} must fall within registered span ${JSON.stringify(tui.lastTodoRowSpan)}`,
  );
  tui.close();

  // 2. Picker at 70x14 with both pinned panels active must keep selected item 7 visible
  const vtPick = new VirtualTerm(70, 14);
  const { input: pickIn, output: pickOut } = makeTtyPair(vtPick);
  const tuiPick = new GaussTui({
    input: pickIn,
    output: pickOut,
    env: { TERM: "xterm-256color" },
    model: { name: "test-model", effort: "high", usage: () => ({ contextTokens: 1000, contextWindow: 100_000 }) },
  });
  tuiPick.start();
  tuiPick.setTodoState({ phases: [{ title: "P1", items: [{ text: "T1", status: "in_progress" }] }] });
  tuiPick.setUsapRuns([{ runId: "usap-p", goal: "Run", state: "running", model: "m1", workers: sevenWorkers.slice(0, 3) }]);
  const items = Array.from({ length: 10 }, (_, i) => ({ label: `choice-${i + 1}`, value: i + 1, detail: `detail ${i + 1}` }));
  void tuiPick.pick({ title: "Pick one", items, initial: 6 }); // item 7 (choice-7)
  tuiPick.flush();
  const pickScreen = vtPick.screenLines().join("\n");
  assert.ok(pickScreen.includes("› choice-7"), `selected picker row choice-7 must be visible on 70x14:\n${pickScreen}`);
  tuiPick.close();

  // 3. GAUSS_NO_MOUSE=1 suppresses click hints & multi-run expanded panel groups workers under their run + separates cancelled from failed
  const multiRows = renderUsapPanelRows([
    {
      runId: "usap-a", goal: "Alpha", state: "running", model: "m1",
      workers: [
        { label: "a-run", status: "running", startedAt: Date.now() - 1000 },
        { label: "a-cxl", status: "cancelled", startedAt: 0 },
      ],
    },
    {
      runId: "usap-b", goal: "Beta", state: "running", model: "m2",
      workers: [{ label: "b-run", status: "running", startedAt: Date.now() - 1000 }],
    },
  ], 80, {}, { expanded: true, clickToToggle: false });
  const multiText = multiRows.map((r) => r.map(([t]) => t).join("")).join("\n");
  assert.doesNotMatch(multiText, /click to/);
  assert.match(multiText, /1 cancelled/);
  assert.doesNotMatch(multiText, /failed/);
  // Run A's worker appears BEFORE Run B's heading
  assert.ok(multiText.indexOf("a-run") < multiText.indexOf("Beta"), "workers must be grouped under their own run");

  // 4. Narrow & extreme viewport matrix smoke checks (18x7, 30x12, 46x6, 60x18, 120x40)
  for (const [cols, rows] of [[18, 7], [30, 12], [46, 6], [60, 18], [120, 40]]) {
    const vtm = new VirtualTerm(cols, rows);
    const { input: mIn, output: mOut } = makeTtyPair(vtm);
    const tm = new GaussTui({
      input: mIn,
      output: mOut,
      env: { TERM: "xterm-256color", GAUSS_NO_MOUSE: "1" },
      model: { name: "m", effort: "high", usage: () => ({ contextTokens: 100, contextWindow: 10_000 }) },
    });
    tm.start();
    tm.setTodoState({ phases: [{ title: "P1", items: [{ text: "Do thing", status: "in_progress" }] }] });
    tm.setUsapRuns([{ runId: "usap-m", goal: "Matrix", state: "running", model: "m", workers: sevenWorkers.slice(0, 4) }]);
    tm.flush();
    const lines = vtm.screenLines();
    assert.equal(lines.length, rows);
    assert.ok(!lines.join("\n").includes("click to"), `GAUSS_NO_MOUSE=1 must hide click hints at ${cols}x${rows}`);
    tm.close();
  }
});


test("USAP P1/P2 regressions: truncated stopReasons fail, quoted env secrets never leak, Unicode byte budget reserves all 12 headers + pagination, cancel targets sole active run, array/null numerics rejected", async () => {
  // 1. Truncated stopReasons (max_tokens, length, incomplete)
  for (const sr of ["max_tokens", "length", "incomplete"]) {
    const mgr = createUsapManager({
      getDefaults: () => ({ provider: "mock", model: "m1", effort: "high", cwd: process.cwd() }),
      createAgent: async () => ({
        async runTurn() { return { text: "partial text", stopReason: sr }; },
        async close() {},
      }),
    });
    const r = await mgr.dispatchTool.execute("tr", { goal: "trunc", tasks: [{ label: "w1", task: "go" }] });
    assert.equal(r.details.run.state, "failed", `stopReason=${sr} must fail`);
    assert.match(r.output, /truncated/i);
    assert.match(r.output, /partial: partial text/);
  }

  // 2. Reject array concurrency [2] and null/empty maxTurns
  {
    const mgr = createUsapManager({
      getDefaults: () => ({ provider: "mock", model: "m1", effort: "high", cwd: process.cwd() }),
      createAgent: async () => ({ async runTurn() { return { text: "ok" }; }, async close() {} }),
    });
    const rArr = await mgr.dispatchTool.execute("n1", { goal: "g", maxConcurrency: [2], tasks: [{ label: "w1", task: "go" }] });
    assert.equal(rArr.isError, true);
    const rNull = await mgr.dispatchTool.execute("n2", { goal: "g", tasks: [{ label: "w1", task: "go", maxTurns: null }] });
    assert.equal(rNull.isError, true);
    const rEmpty = await mgr.dispatchTool.execute("n3", { goal: "g", tasks: [{ label: "w1", task: "go", maxTurns: "" }] });
    assert.equal(rEmpty.isError, true);
  }

  // 3. Quoted env assignment never leaks credential into telemetry + 12 Unicode workers reserve all headers + paginated retrieval
  {
    const seenTools = [];
    const mgr = createUsapManager({
      getDefaults: () => ({ provider: "mock", model: "m1", effort: "high", cwd: process.cwd() }),
      onChange: (runs) => {
        for (const r of runs) for (const w of r.workers) if (w.currentTool) seenTools.push(w.currentTool);
      },
      createAgent: async ({ onEvent }) => ({
        async runTurn(brief) {
          onEvent?.({ type: "tool_start", id: "q0", name: "bash", command: 'AUTH="Bearer $(printf "prefix DEMO_MARKER suffix")" curl https://example.com' });
          onEvent?.({ type: "tool_start", id: "q0b", name: "bash", command: 'AUTH="Bearer ${X:-"prefix DEMO_MARKER suffix"}" curl https://example.com' });
          onEvent?.({ type: "tool_end", id: "q0b", isError: false });
          onEvent?.({ type: "tool_end", id: "q0", isError: false });
          onEvent?.({ type: "tool_start", id: "q1", name: "bash", command: 'AUTH="Bearer DEMO_MARKER" curl https://example.com' });
          onEvent?.({ type: "tool_end", id: "q1", isError: false });
          const m = /Worker label: (\S+)/.exec(brief);
          const lbl = m ? m[1] : "w";
          return { text: `${lbl}: ` + "漢".repeat(3000) + ` TAIL-${lbl}`, stopReason: "end_turn" };
        },
        async close() {},
      }),
    });
    const tasks = Array.from({ length: 12 }, (_, i) => ({ label: `u-${i + 1}`, task: `task ${i + 1}` }));
    const res = await mgr.dispatchTool.execute("u1", { goal: "Unicode 12", maxConcurrency: 12, tasks });
    assert.equal(res.isError, false);
    assert.ok(Buffer.byteLength(res.output, "utf8") < 9_500, `UTF-8 bytes must stay under ACP 10KiB clamp (got ${Buffer.byteLength(res.output, "utf8")})`);
    for (let i = 1; i <= 12; i++) {
      assert.ok(res.output.includes(`- [done] u-${i}`), `missing header for u-${i}`);
    }
    assert.ok(seenTools.includes("bash:curl"));
    assert.ok(seenTools.every((t) => !t.includes("DEMO_MARKER")), `quoted secret leaked into telemetry: ${seenTools.join(",")}`);

    // Paginated single-worker retrieval preserves entire tail across pages
    const runId = res.details.run.runId;
    const p1 = await mgr.hubTool.execute("pg1", { action: "status", runId, worker: "u-9", offset: 0 });
    assert.match(p1.output, /pass offset:(\d+) for next page/);
    const nextOffset = Number(/pass offset:(\d+)/.exec(p1.output)[1]);
    const p2 = await mgr.hubTool.execute("pg2", { action: "status", runId, worker: "u-9", offset: nextOffset });
    assert.ok(p2.output.includes("TAIL-u-9"), "second page must deliver full tail of worker output");
  }

  // 4. Cancel without runId cancels sole active run even when a newer completed run exists
  {
    let releaseSlow;
    const slowP = new Promise((r) => { releaseSlow = r; });
    const mgr = createUsapManager({
      getDefaults: () => ({ provider: "mock", model: "m1", effort: "high", cwd: process.cwd() }),
      createAgent: async () => ({
        async runTurn(brief, { signal }) {
          if (brief.includes("slow")) {
            await new Promise((r) => {
              if (signal?.aborted) r();
              else signal?.addEventListener("abort", r, { once: true });
              slowP.then(r);
            });
            return { text: "", aborted: true };
          }
          return { text: "fast done", stopReason: "end_turn" };
        },
        async close() {},
      }),
    });
    const slowRun = await mgr.dispatchTool.execute("c-slow", { goal: "slow", background: true, tasks: [{ label: "slow", task: "slow work" }] });
    await mgr.dispatchTool.execute("c-fast", { goal: "fast", tasks: [{ label: "fast", task: "fast work" }] });
    const cxl = await mgr.dispatchTool.execute("c-cxl", { op: "cancel" });
    releaseSlow();
    assert.equal(cxl.isError, false);
    assert.equal(cxl.details.run.runId, slowRun.details.run.runId, "cancel without runId must target sole active run");
    assert.equal(cxl.details.run.state, "cancelled");
  }
});

test("Finish Guard P2 regressions, routed sync-close provider, and TUI 4000-entry eviction hit-testing", async () => {
  // Finish Guard must NOT exempt "while still failing `npm test`" and MUST catch standalone heading with blank line + * bullet
  assert.ok(openWorkPhrases("I updated the parser while still failing `npm test`.").length > 0);
  assert.ok(openWorkPhrases("### Next step\n\n* Fix the remaining failure.").length > 0);

  // Routed stateful provider with synchronous close() must not throw on maxTurns
  let closedSync = false;
  const routedProv = {
    name: "routed",
    stateful: true,
    async complete() {
      return {
        content: [{ type: "tool_use", id: "t1", name: "noop", input: {} }],
        stopReason: "tool_use",
        usage: { input: 5, output: 2 },
      };
    },
    close() { closedSync = true; }, // synchronous void return!
  };
  const agent = new GaussAgent({
    provider: { name: "base", async complete() { return { content: [], stopReason: "end_turn" }; } },
    model: "m",
    maxTurns: 1,
    persistSession: false,
    finishGuard: false,
    tools: [{ name: "noop", description: "noop", parameters: { type: "object", properties: {} }, async execute() { return { output: "ok" }; } }],
    resolveTurn: async () => ({ provider: routedProv }),
  });
  const maxRes = await agent.runTurn("go");
  assert.equal(maxRes.maxTurnsReached, true);
  assert.equal(closedSync, true);

  // TUI 4000-entry history cap eviction still updates _logRevision and keeps hit-testing aligned
  const vt = new VirtualTerm(90, 24);
  const { input, output } = makeTtyPair(vt);
  const tui = new GaussTui({
    input,
    output,
    env: { TERM: "xterm-256color" },
    model: { name: "m", effort: "high", usage: () => ({ contextTokens: 100, contextWindow: 10_000 }) },
  });
  tui.start();
  for (let i = 0; i < 4005; i++) tui.plain(`line ${i}`);
  tui.setUsapRuns([{
    runId: "usap-cap", goal: "Capped", state: "running", model: "m",
    workers: [{ label: "w1", status: "running", startedAt: Date.now() - 1000 }],
  }]);
  tui.flush();
  const row = vt.screenLines().findIndex((l) => l.includes("Subagents ·")) + 1;
  assert.ok(row > 0);
  assert.ok(row >= tui.lastUsapRowSpan.startRow && row <= tui.lastUsapRowSpan.endRow);
  tui._handleSgrMouse(`\x1b[<0;5;${row}M`);
  tui.flush();
  assert.equal(tui.usapExpanded, true);
  tui.close();
});


test("USAP bounds oversized model/label metadata so 12-worker summaries and paginated worker views never exceed ACP byte limits", async () => {
  const hugeModel = "org/" + "m".repeat(1200);
  const mgr = createUsapManager({
    getDefaults: () => ({ provider: "mock", model: hugeModel, effort: "high", cwd: process.cwd() }),
    createAgent: async () => ({
      async runTurn(brief) {
        return { text: "P".repeat(7500) + " FINAL_MARKER", stopReason: "end_turn" };
      },
      async close() {},
    }),
  });
  const tasks = Array.from({ length: 12 }, (_, i) => ({
    label: `lbl-${i + 1}-` + "L".repeat(300),
    task: `work ${i + 1}`,
  }));
  const res = await mgr.dispatchTool.execute("big-meta", { goal: "G".repeat(1000), maxConcurrency: 12, tasks });
  assert.ok(Buffer.byteLength(res.output, "utf8") < 9_000, `summary bytes ${Buffer.byteLength(res.output, "utf8")} must stay under 9KB`);
  for (let i = 1; i <= 12; i++) {
    assert.ok(res.output.includes(`- [done] lbl-${i}-`), `header for worker ${i} must survive`);
  }
  const runId = res.details.run.runId;
  const page1 = await mgr.hubTool.execute("bm-p1", { action: "status", runId, worker: "1", offset: 0 });
  assert.ok(Buffer.byteLength(page1.output, "utf8") < 8_000, `paginated detail bytes ${Buffer.byteLength(page1.output, "utf8")} must stay under 8KB`);
  const nextOff = Number(/pass offset:(\d+) for next page/.exec(page1.output)[1]);
  const page2 = await mgr.hubTool.execute("bm-p2", { action: "status", runId, worker: "1", offset: nextOff });
  assert.ok(page2.output.includes("FINAL_MARKER"), "second page must deliver FINAL_MARKER without silent truncation");
});


test("TODO panel and renderTodoText deduplicate redundant matching phase numbers while preserving non-matching titles", () => {
  assert.equal(stripRedundantPhaseNumber("1. Triage & Analysis", 1), "Triage & Analysis");
  assert.equal(stripRedundantPhaseNumber("2) Parallel Fixes", 2), "Parallel Fixes");
  assert.equal(stripRedundantPhaseNumber("Phase 1: Foundation", 1), "Phase 1: Foundation");
  assert.equal(stripRedundantPhaseNumber("2. Unrelated", 1), "2. Unrelated");

  const { state } = applyTodoOp(emptyTodoState(), {
    op: "init",
    list: [
      { phase: "1. Triage & Root-Cause Analysis", items: ["Audit failures"] },
      { phase: "2. Parallel Worker Fixes", items: ["Fix extractors", "Fix discovery"] },
      { phase: "3) Integration & Rollout", items: ["Run tests"] },
    ],
  });
  const text = renderTodoText(state);
  assert.match(text, /^1\. Triage & Root-Cause Analysis \(0\/1\)/m);
  assert.match(text, /^2\. Parallel Worker Fixes \(0\/2\)/m);
  assert.match(text, /^3\. Integration & Rollout \(0\/1\)/m);
  assert.doesNotMatch(text, /\b[123]\.\s+[123][.)]/);

  const rows = renderTodoPanelRows(state, 84, {}, { expanded: true });
  const plain = rows.map((r) => r.map(([t]) => t).join("")).join("\n");
  assert.match(plain, /1\. Triage & Root-Cause Analysis · 0\/1/);
  assert.match(plain, /2\. Parallel Worker Fixes · 0\/2/);
  assert.match(plain, /3\. Integration & Rollout · 0\/1/);
  assert.doesNotMatch(plain, /\b[123]\.\s+[123][.)]/);
});

test("TUI recovers retried usap_subagents with matching goal, preserves distinct-goal failures, and cleans invalid tasksJson labels/errors", () => {
  const vt = new VirtualTerm(96, 24);
  const { input, output } = makeTtyPair(vt);
  const tui = new GaussTui({
    input,
    output,
    env: { TERM: "xterm-256color" },
    model: { name: "m", effort: "high", usage: () => ({ contextTokens: 100, contextWindow: 10_000 }) },
  });
  tui.start();
  tui.turnStart("Run parallel fixes");

  // Initial explore step so burst is multi-call (matching live Working header behavior)
  tui.toolStart({ id: "b0", name: "bash", command: "ls -la" });
  tui.toolEnd({ id: "b0", isError: false, output: "ok" });

  // 1. Malformed tasksJson call fails -> label says "invalid tasksJson", error prefix not duplicated
  tui.toolStart({
    id: "u1",
    name: "usap_subagents",
    args: { goal: "Fix all adapters", background: true, tasksJson: '[{"label":"w1","task":"bad "quote""}]' },
  });
  tui.toolEnd({
    id: "u1",
    isError: true,
    output: 'usap_subagents: invalid JSON in tasksJson: Expected "," or "}" at position 28',
  });
  assert.equal(tui.burst.calls[1].command, "usap_subagents (invalid tasksJson, bg)");
  tui.flush();
  const errScreen = vt.screenLines().join("\n");
  assert.match(errScreen, /usap_subagents \(invalid tasksJson, bg\): invalid JSON in tasksJson/);
  assert.doesNotMatch(errScreen, /usap_subagents \(invalid tasksJson, bg\): usap_subagents:/);

  // 2. Retry with the SAME goal succeeds -> recovers the earlier failure (no stale "1 failed" in Working header)
  tui.toolStart({
    id: "u2",
    name: "usap_subagents",
    args: { goal: "Fix all adapters", background: true, tasksJson: '[{"label":"w1","task":"good"}]' },
  });
  tui.toolEnd({ id: "u2", isError: false, output: "Started background run usap-1234 with 1 worker(s)." });
  const sumRecovered = burstSummary(tui.burst);
  assert.equal(sumRecovered.failed.length, 0);
  assert.equal(sumRecovered.recovered.length, 1);

  // 3. Separate failed wave with a DIFFERENT goal is NOT masked by a later unrelated goal succeeding
  tui.toolStart({ id: "u3", name: "usap_subagents", args: { goal: "Wave A", tasks: [{ label: "a", task: "x" }] } });
  tui.toolEnd({ id: "u3", isError: true, output: "usap_subagents: worker failed" });
  tui.toolStart({ id: "u4", name: "usap_subagents", args: { goal: "Wave B", tasks: [{ label: "b", task: "y" }] } });
  tui.toolEnd({ id: "u4", isError: false, output: "done" });
  const sumDistinct = burstSummary(tui.burst);
  assert.equal(sumDistinct.failed.length, 1);
  assert.equal(sumDistinct.failed[0].id, "u3");
  tui.close();
});

test("USAP unwraps cd/setup prefixes in compactToolHint, surfaces currentTool in hub summaries, includes redacted tasksJson error snippets, lists providers in schema, and warns workers before maxTurns", async () => {
  // 1. Schema documents supported providers directly
  for (const p of SUPPORTED_PROVIDERS) {
    assert.ok(USAP_DISPATCH_SCHEMA.parameters.properties.provider.description.includes(p));
    assert.ok(USAP_DISPATCH_SCHEMA.parameters.properties.tasks.items.properties.provider.description.includes(p));
  }

  // 2. tasksJson syntax error includes a redacted snippet near the error position
  const mgrErr = createUsapManager({ getDefaults: () => ({ provider: "mock", model: "m", cwd: process.cwd() }), createAgent: async () => { throw new Error("should not spawn"); } });
  const badJson = await mgrErr.dispatchTool.execute("bad-json", {
    goal: "Test snippet",
    tasksJson: '[{"label":"w1","task":"prefix sk-ant-secret1234567890abcdef "broken" suffix"}]',
  });
  assert.equal(badJson.isError, true);
  assert.match(badJson.output, /invalid JSON in tasksJson:.*near "/);
  assert.doesNotMatch(badJson.output, /sk-ant-secret1234567890abcdef/, "error snippet must redact secrets");

  // 3. compactToolHint unwraps cd/set/export prefixes across &&, ;, and multi-line commands, and hub status shows currentTool
  const seenTools = [];
  let releaseTool;
  const toolBlocked = new Promise((r) => { releaseTool = r; });
  let enteredTool;
  const toolEntered = new Promise((r) => { enteredTool = r; });

  const mgrHint = createUsapManager({
    getDefaults: () => ({ provider: "mock", model: "m", effort: "high", cwd: process.cwd() }),
    onChange: (runs) => {
      for (const r of runs) for (const w of r.workers) if (w.currentTool) seenTools.push(`${w.label}:${w.currentTool}`);
    },
    createAgent: async ({ onEvent }) => ({
      async runTurn(brief) {
        onEvent?.({ type: "turn_start", step: 1 });
        if (brief.includes("w-cd-and")) {
          onEvent?.({ type: "tool_start", id: "t1", name: "bash", command: "cd apps/backend && node --test foo.mjs" });
          enteredTool();
          await toolBlocked;
          onEvent?.({ type: "tool_end", id: "t1", name: "bash", isError: false });
        } else if (brief.includes("w-multiline")) {
          onEvent?.({ type: "tool_start", id: "t2", name: "bash", command: "set -euo pipefail\ncd /tmp\ngit status" });
          onEvent?.({ type: "tool_end", id: "t2", name: "bash", isError: false });
        } else if (brief.includes("w-export-secret")) {
          onEvent?.({ type: "tool_start", id: "t3", name: "bash", command: "export API_KEY=sk-ant-secret1234567890abcdef && curl https://example.com" });
          onEvent?.({ type: "tool_end", id: "t3", name: "bash", isError: false });
        }
        return { text: "ok", stopReason: "end_turn" };
      },
      async close() {},
    }),
  });

  const bg = await mgrHint.dispatchTool.execute("h-start", {
    goal: "Check tool hints",
    background: true,
    maxConcurrency: 3,
    tasks: [
      { label: "w-cd-and", task: "w-cd-and" },
      { label: "w-multiline", task: "w-multiline" },
      { label: "w-export-secret", task: "w-export-secret" },
    ],
  });
  assert.equal(bg.isError, false);
  await toolEntered;

  // Live hub status & single-worker detail must show unwrapped bash:node while worker is running
  const runId = bg.details.run.runId;
  const st = await mgrHint.hubTool.execute("h-st", { action: "status", runId });
  assert.match(st.output, /\[running\] w-cd-and \([^)]*bash:node\)/);
  const det = await mgrHint.hubTool.execute("h-det", { action: "status", runId, worker: "w-cd-and" });
  assert.match(det.output, /worker w-cd-and \[running\] \([^)]*bash:node\)/);

  releaseTool();
  await mgrHint.hubTool.execute("h-wait", { action: "wait", runId, timeout_s: 10 });
  assert.ok(seenTools.includes("w-cd-and:bash:node"), `expected unwrapped bash:node, got ${JSON.stringify(seenTools)}`);
  assert.ok(seenTools.includes("w-multiline:bash:git"), `expected unwrapped bash:git, got ${JSON.stringify(seenTools)}`);
  assert.ok(seenTools.includes("w-export-secret:bash:curl"), `expected unwrapped bash:curl, got ${JSON.stringify(seenTools)}`);
  assert.ok(seenTools.every((t) => !t.includes("sk-ant-secret")), "export secret must never appear in tool hint");

  // 4. Worker brief includes turn budget and GaussAgent receives turn-budget warnings at maxTurns-2 and maxTurns-1
  const seenUserTexts = [];
  let stepNum = 0;
  const mgrBudget = createUsapManager({
    getDefaults: () => ({ provider: "mock", model: "m", effort: "medium", cwd: process.cwd() }),
    createAgent: async ({ maxTurns, onEvent }) => new GaussAgent({
      provider: {
        name: "mock",
        async complete({ messages }) {
          stepNum += 1;
          seenUserTexts.push(JSON.stringify(messages));
          if (stepNum < 6) {
            return {
              content: [{ type: "tool_use", id: `tc-${stepNum}`, name: "noop", input: {} }],
              stopReason: "tool_use",
              usage: { input: 10, output: 5 },
            };
          }
          return {
            content: [{ type: "text", text: "Clean wrap-up summary before hitting maxTurns." }],
            stopReason: "end_turn",
            usage: { input: 10, output: 15 },
          };
        },
      },
      model: "m",
      cwd: process.cwd(),
      maxTurns,
      persistSession: false,
      finishGuard: false,
      meter: false,
      onEvent,
      tools: [{ name: "noop", description: "noop", parameters: { type: "object", properties: {} }, async execute() { return { output: "ok" }; } }],
    }),
  });

  const budgetRes = await mgrBudget.dispatchTool.execute("b-warn", {
    goal: "Test budget warnings",
    maxTurns: 6,
    tasks: [{ label: "w-budget", task: "investigate carefully" }],
  });
  assert.equal(budgetRes.isError, false);
  assert.equal(budgetRes.details.run.state, "done");
  assert.match(budgetRes.output, /Clean wrap-up summary before hitting maxTurns/);
  assert.match(seenUserTexts[0], /Turn budget: 6 steps/);
  assert.match(seenUserTexts[4], /Turn budget warning: 2 steps remaining/);
  assert.match(seenUserTexts[5], /Final turn \(6\/6\)/);
});


test("USAP supports help action, hub action aliases, same-provider prefix stripping, cross-provider failure hints, OpenAI login hint, and clean TUI action labels", async () => {
  // 1. Schema no longer advertises misleading "(or provider/model)" without explicit provider
  assert.doesNotMatch(USAP_DISPATCH_SCHEMA.parameters.properties.model.description, /or provider\/model/i);
  assert.doesNotMatch(USAP_DISPATCH_SCHEMA.parameters.properties.tasks.items.properties.model.description, /or provider\/model/i);
  assert.match(USAP_DISPATCH_SCHEMA.parameters.properties.model.description, /pass `provider` separately/i);

  // 2. action:"help" works on both usap_subagents and usap_hub without error
  const seen = [];
  const mgr = createUsapManager({
    getDefaults: () => ({ provider: "agy", model: "base-model", effort: "high", cwd: "/tmp/work" }),
    createAgent: async (cfg) => {
      seen.push(cfg);
      return {
        async runTurn() {
          if (cfg.model === "claude-code/model-x") {
            throw new Error('agy does not offer model "claude-code/model-x" in this session');
          }
          return { text: `ok:${cfg.provider}:${cfg.model}`, stopReason: "end_turn" };
        },
        async close() {},
      };
    },
  });

  const help1 = await mgr.dispatchTool.execute("h-disp", { action: "help" });
  assert.equal(help1.isError, false);
  assert.equal(help1.details.action, "help");
  assert.match(help1.output, /provider=agy, model=base-model, effort=high/);
  assert.match(help1.output, /pass `provider` and `model` as separate fields/);
  for (const prov of SUPPORTED_PROVIDERS) assert.ok(help1.output.includes(prov));

  const help2 = await mgr.hubTool.execute("h-hub", { op: "?" });
  assert.equal(help2.isError, false);
  assert.equal(help2.details.action, "help");
  assert.match(help2.output, /USAP subagents usage:/);

  // 3. Empty status returns helpful message instead of unknown runId ""
  const emptyStatus = await mgr.hubTool.execute("h-empty", { action: "poll" });
  assert.equal(emptyStatus.isError, false, "no runs yet is an answer, not a failed call");
  assert.match(emptyStatus.output, /no subagent runs yet/i);

  // 4. Same-provider prefix stripped on non-gateway providers; cross-provider slash stays opaque and adds hint on failure
  const runRes = await mgr.dispatchTool.execute("r1", {
    goal: "Prefix handling",
    tasks: [
      { label: "same-prov", task: "t1", model: "agy/model-a-high" },
      { label: "same-alias", task: "t2", model: "antigravity/model-b" },
      { label: "cross-slash", task: "t3", model: "claude-code/model-x" },
    ],
  });
  assert.equal(runRes.isError, false);
  assert.equal(seen[0].provider, "agy");
  assert.equal(seen[0].model, "model-a-high");
  assert.equal(seen[1].provider, "agy");
  assert.equal(seen[1].model, "model-b");
  assert.equal(seen[2].provider, "agy", "must never silently switch providers without explicit provider");
  assert.equal(seen[2].model, "claude-code/model-x");
  assert.match(runRes.output, /to target provider "claude-code", pass provider:"claude-code" and model:"model-x" separately/);

  // 5. Gateway providers (openai-chat) never strip vendor prefixes like openai/model-a
  const gwSeen = [];
  const gwMgr = createUsapManager({
    getDefaults: () => ({ provider: "openai-chat", model: "openai/default", cwd: "/tmp" }),
    createAgent: async (cfg) => {
      gwSeen.push(cfg);
      return { async runTurn() { return { text: "ok", stopReason: "end_turn" }; }, async close() {} };
    },
  });
  await gwMgr.dispatchTool.execute("gw1", {
    goal: "Gateway opacity",
    tasks: [{ label: "g1", task: "hi", model: "openai/vendor-model" }],
  });
  assert.equal(gwSeen[0].model, "openai/vendor-model");

  const gwCompatSeen = [];
  const gwCompatMgr = createUsapManager({
    getDefaults: () => ({ provider: "openai-compatible", model: "openai/default", cwd: "/tmp" }),
    createAgent: async (cfg) => {
      gwCompatSeen.push(cfg);
      return { async runTurn() { return { text: "ok", stopReason: "end_turn" }; }, async close() {} };
    },
  });
  await gwCompatMgr.dispatchTool.execute("gw2", {
    goal: "Compatible gateway opacity",
    tasks: [{ label: "g2", task: "hi", model: "anthropic/vendor-model" }],
  });
  assert.equal(gwCompatSeen[0].model, "anthropic/vendor-model");

  // Long upstream error preserves routing hint intact
  const longMgr = createUsapManager({
    getDefaults: () => ({ provider: "agy", model: "base", cwd: "/tmp" }),
    createAgent: async () => ({
      async runTurn() { throw new Error("upstream failure: " + "x".repeat(600)); },
      async close() {},
    }),
  });
  const longRes = await longMgr.dispatchTool.execute("long1", {
    goal: "Long err hint",
    tasks: [{ label: "lw", task: "t", model: "openai-codex/model-z" }],
  });
  assert.match(longRes.output, /to target provider "openai-codex", pass provider:"openai-codex" and model:"model-z" separately/);

  // 6. Hub action aliases: ls -> list, inspect -> status, await -> wait, stop -> cancel
  const lsRes = await mgr.hubTool.execute("a-ls", { action: "ls" });
  assert.equal(lsRes.isError, false);
  assert.match(lsRes.output, /Prefix handling/);

  const inspectRes = await mgr.hubTool.execute("a-ins", { action: "inspect", compact: true });
  assert.equal(inspectRes.isError, false);
  assert.equal(inspectRes.details.action, "status");

  let releaseSlow;
  const slowMgr = createUsapManager({
    getDefaults: () => ({ provider: "mock", model: "m", cwd: "/tmp" }),
    createAgent: async () => ({
      async runTurn(_brief, { signal }) {
        if (!signal?.aborted) {
          await new Promise((res) => {
            releaseSlow = res;
            signal?.addEventListener("abort", res, { once: true });
          });
        }
        return { text: "", aborted: Boolean(signal?.aborted), stopReason: signal?.aborted ? "aborted" : "end_turn" };
      },
      async close() {},
    }),
  });
  const bg = await slowMgr.dispatchTool.execute("bg1", {
    goal: "Cancellable wave",
    background: true,
    tasks: [{ label: "w1", task: "wait" }],
  });
  const bgId = bg.details.run.runId;
  const stopRes = await slowMgr.hubTool.execute("a-stop", { action: "stop", runId: bgId });
  assert.equal(stopRes.isError, false);
  assert.equal(stopRes.details.action, "cancel");
  assert.equal(stopRes.details.run.state, "cancelled");
  releaseSlow?.();

  // 7. OpenAI Responses missing-auth error mentions /login on api.openai.com, omitted on custom baseUrl
  const emptyHome = mkdtempSync(join(tmpdir(), "gauss-oai-noauth-"));
  const oaiDefault = createOpenAiResponsesProvider({ env: { HOME: emptyHome, PI_CODING_AGENT_DIR: emptyHome } });
  await assert.rejects(
    oaiDefault.complete({ systemPrompt: "", messages: [{ role: "user", content: "hi" }], tools: [], model: "m" }),
    /OpenAI API key missing:.*gauss login.*ChatGPT/i,
  );
  const oaiCustom = createOpenAiResponsesProvider({ baseUrl: "https://example.invalid/v1", env: { HOME: emptyHome, PI_CODING_AGENT_DIR: emptyHome } });
  await assert.rejects(
    oaiCustom.complete({ systemPrompt: "", messages: [{ role: "user", content: "hi" }], tools: [], model: "m" }),
    (err) => /OpenAI API key missing:/i.test(err.message) && !/ChatGPT/i.test(err.message),
  );
  rmSync(emptyHome, { recursive: true, force: true });

  // 8. TUI formats invalid usap_subagents action cleanly (not "(0 tasks)") and normalizes hub alias labels
  const vt = new VirtualTerm(96, 24);
  const { input, output } = makeTtyPair(vt);
  const tui = new GaussTui({
    input,
    output,
    env: { TERM: "xterm-256color" },
    model: { name: "m", effort: "high", usage: () => ({ contextTokens: 100, contextWindow: 10_000 }) },
  });
  tui.start();
  tui.turnStart("Check subagents");
  tui.toolStart({ id: "b0", name: "bash", command: "ls" });
  tui.toolEnd({ id: "b0", isError: false, output: "ok" });
  tui.toolStart({ id: "u-bad", name: "usap_subagents", args: { action: "bogus" } });
  tui.toolEnd({ id: "u-bad", isError: true, output: 'usap_subagents: unknown action/op "bogus".' });
  assert.equal(tui.burst.calls[1].command, "usap_subagents bogus");
  tui.toolStart({ id: "h-stop", name: "usap_hub", args: { action: "stop", runId: "usap-1234" } });
  tui.toolEnd({ id: "h-stop", isError: false, output: "cancelled" });
  assert.equal(tui.burst.calls[2].command, "usap_hub cancel usap-1234");
  tui.flush();
  const scr = vt.screenLines().join("\n");
  assert.match(scr, /usap_subagents bogus: unknown action\/op "bogus"/);
  assert.doesNotMatch(scr, /usap_subagents \(0 tasks\)/);
  tui.close();
});
