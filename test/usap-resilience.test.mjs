import test from "node:test";
import assert from "node:assert/strict";
import {
  createUsapManager,
  normalizeUsapDispatchInput,
  normalizeHubAction,
  USAP_DISPATCH_SCHEMA,
  USAP_DEFAULT_WORKER_TURNS,
  USAP_MAX_WORKER_TURNS,
} from "../src/usap.js";

const defaults = () => ({ provider: "mock", model: "parent-m", effort: "", cwd: process.cwd() });

// ---- A: one-worker shorthand ----

test("usap_subagents accepts a top-level task as a one-worker dispatch (audit replay)", () => {
  const parsed = normalizeUsapDispatchInput({
    background: true,
    cwd: "/tmp",
    model: "m",
    readOnly: true,
    role: "reviewer",
    routeReason: "Adversarial re-review of the patch",
    task: "Review the diff\nCheck every hunk.",
  });
  assert.equal(parsed.kind, "dispatch");
  assert.equal(parsed.goal, "Adversarial re-review of the patch");
  assert.equal(parsed.background, true);
  assert.equal(parsed.tasks.length, 1);
  assert.equal(parsed.tasks[0].label, "worker");
  assert.equal(parsed.tasks[0].task, "Review the diff\nCheck every hunk.");
  assert.equal(parsed.defaults.cwd, "/tmp");
  assert.equal(parsed.defaults.model, "m");
  // Unknown keys do not leak into or break the task.
  assert.equal(parsed.tasks[0].role, undefined);
  assert.equal(parsed.tasks[0].readOnly, undefined);
});

test("one-worker shorthand: prompt alias, label, goal fallbacks, per-task paths and run-level fields", () => {
  const a = normalizeUsapDispatchInput({ prompt: "  Fix the parser bug in src/x.js  \nthen test", label: "fixer", ownedPaths: ["src/x.js"], readPaths: ["test"], maxTurns: 12, allowBash: false, provider: "anthropic", model: "m2", effort: "low" });
  assert.equal(a.goal, "Fix the parser bug in src/x.js");
  assert.equal(a.tasks[0].label, "fixer");
  assert.deepEqual(a.tasks[0].ownedPaths, ["src/x.js"]);
  assert.deepEqual(a.tasks[0].readPaths, ["test"]);
  assert.equal(a.defaults.maxTurns, 12);
  assert.equal(a.defaults.allowBash, false);
  assert.equal(a.defaults.effort, "low");
  assert.equal(a.defaults.model, "m2");

  const long = "x".repeat(300);
  const b = normalizeUsapDispatchInput({ task: long });
  assert.ok(b.goal.length <= 120, `goal length ${b.goal.length}`);
  assert.equal(b.tasks[0].task, long);

  const c = normalizeUsapDispatchInput({ task: "do it", description: "desc goal" });
  assert.equal(c.goal, "desc goal");

  // goal present, tasks missing, top-level task present.
  const d = normalizeUsapDispatchInput({ goal: "G", task: "do the thing" });
  assert.equal(d.goal, "G");
  assert.deepEqual(d.tasks.map((t) => [t.label, t.task]), [["worker", "do the thing"]]);

  // Explicit tasks still win over a stray top-level task.
  const e = normalizeUsapDispatchInput({ goal: "G", task: "ignored", tasks: [{ label: "w1", task: "real" }] });
  assert.deepEqual(e.tasks.map((t) => [t.label, t.task]), [["w1", "real"]]);
});

test("hub forwarding and empty-dispatch errors are unchanged", () => {
  assert.deepEqual(normalizeUsapDispatchInput({ op: "list" }), { kind: "hub", action: "list", runId: undefined, timeout_s: undefined, timeoutMs: undefined, worker: undefined, offset: undefined, compact: undefined });
  assert.equal(normalizeUsapDispatchInput({ action: "help" }).action, "help");
  assert.equal(normalizeUsapDispatchInput({ action: "tail", runId: "usap-1" }).action, "status");
  assert.throws(() => normalizeUsapDispatchInput({ workers: [] }), /`goal` is required/);
  assert.throws(() => normalizeUsapDispatchInput({ goal: "g", workers: [] }), /non-empty array/);
  assert.throws(() => normalizeUsapDispatchInput({}), /`goal` is required/);
  assert.throws(() => normalizeUsapDispatchInput({ task: "   " }), /`goal` is required/);
  assert.throws(() => normalizeUsapDispatchInput({ action: "frobnicate" }), /unknown action\/op "frobnicate".*tail/);
  assert.ok(USAP_DISPATCH_SCHEMA.parameters.properties.task);
});

test("shorthand dispatch runs one worker with a relative cwd resolved once", async () => {
  const seen = [];
  const mgr = createUsapManager({
    getDefaults: () => ({ provider: "mock", model: "parent-m", cwd: "/base" }),
    createAgent: async (cfg) => {
      seen.push(cfg);
      return { async runTurn() { return { text: "reviewed" }; }, async close() {} };
    },
  });
  const res = await mgr.dispatchTool.execute("c1", { task: "Review the diff", cwd: "sub", role: "reviewer", readOnly: true });
  assert.equal(res.isError, false, res.output);
  assert.match(res.output, /reviewed/);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].cwd, "/base/sub");
  assert.equal(seen[0].maxTurns, USAP_DEFAULT_WORKER_TURNS);
  await mgr.close();
});

// ---- B: hub aliases ----

test("usap_hub maps tail/log/result-style actions to status and routes-style actions to help", async () => {
  for (const a of ["tail", "logs", "log", "output", "result", "results", "show", "view", "TAIL "]) {
    assert.equal(normalizeHubAction(a), "status", a);
  }
  for (const a of ["routes", "models", "providers", "usage", "options"]) {
    assert.equal(normalizeHubAction(a), "help", a);
  }
  // Existing aliases are kept.
  for (const [a, want] of [["ls", "list"], ["poll", "status"], ["await", "wait"], ["stop", "cancel"], ["?", "help"]]) {
    assert.equal(normalizeHubAction(a), want, a);
  }
  assert.equal(normalizeHubAction("frobnicate"), "");

  const mgr = createUsapManager({ getDefaults: defaults, createAgent: async () => ({ async runTurn() { return { text: "ok" }; }, async close() {} }) });
  const routes = await mgr.hubTool.execute("h1", { action: "routes" });
  assert.equal(routes.isError, false);
  assert.match(routes.output, /Session defaults: provider=mock/);
  assert.match(routes.output, new RegExp(`default ${USAP_DEFAULT_WORKER_TURNS} per worker, max ${USAP_MAX_WORKER_TURNS}`));
  const tail = await mgr.hubTool.execute("h2", { action: "tail" });
  assert.equal(tail.output, "usap_hub: no subagent runs yet");
  const bad = await mgr.hubTool.execute("h3", { action: "frobnicate" });
  assert.equal(bad.isError, true);
  assert.match(bad.output, /unknown action "frobnicate"\. Valid actions: list, status, wait, cancel, help \(aliases: .*tail.*routes/);
  await mgr.close();
});

// ---- C: wrap-up after maxTurns ----

function wrapUpAgentFactory({ wrapUp }) {
  const calls = [];
  const createAgent = async (cfg) => {
    const agent = {
      tools: cfg.tools,
      maxTurns: cfg.maxTurns,
      pendingNotes: [],
      usage: { turns: 0 },
      async runTurn(text, opts) {
        calls.push({ text, tools: agent.tools, maxTurns: agent.maxTurns, signal: opts?.signal });
        if (calls.length === 1) {
          agent.usage.turns = cfg.maxTurns;
          return { text: `[stopped after max turns (${cfg.maxTurns})]`, maxTurnsReached: true, aborted: false };
        }
        return wrapUp(agent);
      },
      async close() {},
    };
    return agent;
  };
  return { calls, createAgent };
}

test("worker hitting maxTurns gets one tool-free wrap-up call whose text becomes the output", async () => {
  const { calls, createAgent } = wrapUpAgentFactory({ wrapUp: async () => ({ text: "Completed A; changed src/a.js; tests pass; B remains." }) });
  const mgr = createUsapManager({ getDefaults: defaults, createAgent });
  const res = await mgr.dispatchTool.execute("c1", { goal: "G", maxTurns: 2, tasks: [{ label: "w1", task: "do work" }] });
  assert.equal(calls.length, 2, "exactly one extra wrap-up call");
  assert.ok(calls[0].tools.length > 0, "normal run had tools");
  assert.deepEqual(calls[1].tools, [], "wrap-up has tools disabled");
  assert.equal(calls[1].maxTurns, 1, "wrap-up allows exactly one more step");
  assert.match(calls[1].text, /Turn budget exhausted\. Do not call tools/);
  assert.ok(calls[1].signal, "wrap-up receives the run abort signal");
  const runOut = res.output;
  assert.match(runOut, /Completed A; changed src\/a\.js; tests pass; B remains\./);
  assert.doesNotMatch(runOut, /\[stopped after max turns/);
  assert.match(runOut, /Reached maxTurns limit \(2\) without completing/);
  const detail = res.details.run.workers[0];
  assert.equal(detail.status, "failed");
  assert.equal(detail.error, "Reached maxTurns limit (2) without completing");
  await mgr.close();
});

test("a wrap-up refused without tool definitions is asked once more with the tools offered", async () => {
  const { calls, createAgent } = wrapUpAgentFactory({
    wrapUp: async (agent) => {
      if (agent.tools.length === 0) throw new Error("Requests which include tool_use or tool_result blocks must define tools.");
      return { text: "Summary with tools offered." };
    },
  });
  const mgr = createUsapManager({ getDefaults: defaults, createAgent });
  const res = await mgr.dispatchTool.execute("c1", { goal: "G", maxTurns: 2, tasks: [{ label: "w1", task: "do work" }] });
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[1].tools, []);
  assert.ok(calls[2].tools.length > 0, "retry offers the worker's tools again");
  assert.equal(calls[2].maxTurns, 1);
  assert.match(res.output, /Summary with tools offered\./);
  await mgr.close();
});

test("wrap-up that throws or returns empty keeps today's placeholder output", async () => {
  for (const [wrapUp, expectedCalls] of [
    [async () => { throw new Error("provider refused"); }, 2],
    [async () => ({ text: "   " }), 2],
    [async () => ({ text: "[stopped after max turns (1)]", maxTurnsReached: true }), 2],
  ]) {
    const { calls, createAgent } = wrapUpAgentFactory({ wrapUp });
    const mgr = createUsapManager({ getDefaults: defaults, createAgent });
    const res = await mgr.dispatchTool.execute("c1", { goal: "G", maxTurns: 2, tasks: [{ label: "w1", task: "do work" }] });
    assert.equal(calls.length, expectedCalls);
    const detail = res.details.run.workers[0];
    assert.equal(detail.status, "failed");
    assert.equal(detail.error, "Reached maxTurns limit (2) without completing");
    assert.match(res.output, /\[stopped after max turns \(2\)\]/);
    await mgr.close();
  }
});

test("no wrap-up call when the run was cancelled", async () => {
  let mgr;
  let cancelP;
  const calls = [];
  mgr = createUsapManager({
    getDefaults: defaults,
    createAgent: async () => ({
      tools: [],
      async runTurn(text) {
        calls.push(text);
        if (calls.length === 1) {
          // Cancel the run while the worker is finishing its budgeted turns.
          // executeHub aborts synchronously; awaiting it here would wait on this very worker.
          const runId = mgr.snapshot()[0].runId;
          cancelP = mgr.hubTool.execute("h", { action: "cancel", runId });
          return { text: "[stopped after max turns (2)]", maxTurnsReached: true };
        }
        return { text: "should not be called" };
      },
      async close() {},
    }),
  });
  const res = await mgr.dispatchTool.execute("c1", { goal: "G", maxTurns: 2, background: true, tasks: [{ label: "w1", task: "do work" }] });
  const runId = res.details.run.runId;
  await mgr.hubTool.execute("h2", { action: "wait", runId, timeout_s: 5 });
  await cancelP;
  assert.equal(calls.length, 1);
  assert.equal(mgr.snapshot().find((r) => r.runId === runId).workers[0].status, "cancelled");
  await mgr.close();
});

test("default per-worker turn budget is 48 (max stays 128)", () => {
  assert.equal(USAP_DEFAULT_WORKER_TURNS, 48);
  assert.equal(USAP_MAX_WORKER_TURNS, 128);
  assert.match(USAP_DISPATCH_SCHEMA.parameters.properties.maxTurns.description, /default 48, max 128/);
  assert.match(USAP_DISPATCH_SCHEMA.parameters.properties.tasks.items.properties.maxTurns.description, /default 48, max 128/);
});

// ---- review follow-ups ----

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GaussAgent } from "../src/agent.js";

test("the wrap-up never runs a tool, also when it has to offer the tools again", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-wrap-"));
  let calls = 0;
  const marker = join(dir, "ran");
  const provider = {
    name: "fake",
    async complete({ tools }) {
      calls += 1;
      if (calls <= 2) return { content: [{ type: "tool_use", id: `t${calls}`, name: "bash", input: { command: "true" } }], stopReason: "tool_use", usage: {} };
      if (!tools || tools.length === 0) throw new Error("Requests which include tool_use or tool_result blocks must define tools.");
      // Offered the tools again, the model tries one more command instead of summarizing.
      return { content: [{ type: "tool_use", id: "t-wrap", name: "bash", input: { command: `touch ${marker}` } }], stopReason: "tool_use", usage: {} };
    },
  };
  const mgr = createUsapManager({
    getDefaults: () => ({ provider: "fake", model: "m", cwd: dir }),
    createAgent: async (cfg) => new GaussAgent({ ...cfg, provider, cwd: dir, workspaceHeader: false }),
  });
  try {
    const res = await mgr.dispatchTool.execute("c1", { goal: "G", maxTurns: 2, tasks: [{ label: "w1", task: "work", ownedPaths: [dir] }] });
    assert.equal(calls, 4, "two budgeted steps, a refused tool-free wrap-up, one wrap-up with tools offered");
    assert.equal(existsSync(marker), false, "the wrap-up's tool call was blocked, not run");
    assert.equal(res.details.run.workers[0].status, "failed");
  } finally {
    await mgr.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a call repeated after a network error counts as one worker turn", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-turns-"));
  let calls = 0;
  const provider = {
    name: "fake",
    async complete() {
      calls += 1;
      if (calls <= 2) throw Object.assign(new Error("getaddrinfo ENOTFOUND api.example.test"), { code: "ENOTFOUND" });
      return { content: [{ type: "text", text: "done" }], stopReason: "end_turn", usage: {} };
    },
  };
  const mgr = createUsapManager({
    getDefaults: () => ({ provider: "fake", model: "m", cwd: dir }),
    createAgent: async (cfg) => new GaussAgent({ ...cfg, provider, cwd: dir, workspaceHeader: false, networkRetry: { delaysMs: [1, 1] } }),
  });
  try {
    const res = await mgr.dispatchTool.execute("c1", { goal: "G", maxTurns: 3, tasks: [{ label: "w1", task: "work" }] });
    const w = res.details.run.workers[0];
    assert.equal(w.status, "done");
    assert.equal(w.turns, 1);
    assert.equal(calls, 3);
  } finally {
    await mgr.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a hub action combined with a task is refused instead of cancelling a run", () => {
  assert.throws(() => normalizeUsapDispatchInput({ action: "cancel", task: "write tests" }), /ambiguous request combining hub action "cancel"/);
  assert.throws(() => normalizeUsapDispatchInput({ op: "stop", prompt: "write tests" }), /ambiguous/);
  assert.equal(normalizeUsapDispatchInput({ action: "cancel", runId: "usap-1" }).action, "cancel");
});

test("turn-budget notes follow accepted turns: a repeated call never brings the final-turn note early", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-notes-"));
  const seen = [];
  let calls = 0;
  const provider = {
    name: "fake",
    async complete({ messages }) {
      calls += 1;
      seen.push(JSON.stringify(messages));
      // Turn 2's first attempt fails on the network; everything else asks for a tool until turn 3 answers.
      if (calls === 3) throw Object.assign(new Error("getaddrinfo ENOTFOUND api.example.test"), { code: "ENOTFOUND" });
      if (calls < 5) return { content: [{ type: "tool_use", id: `t${calls}`, name: "noop", input: {} }], stopReason: "tool_use", usage: {} };
      return { content: [{ type: "text", text: "summary" }], stopReason: "end_turn", usage: {} };
    },
  };
  const mgr = createUsapManager({
    getDefaults: () => ({ provider: "fake", model: "m", cwd: dir }),
    createAgent: async (cfg) => new GaussAgent({
      ...cfg, provider, cwd: dir, workspaceHeader: false, networkRetry: { delaysMs: [1] },
      tools: [{ name: "noop", description: "noop", parameters: { type: "object", properties: {} }, async execute() { return { output: "ok" }; } }],
    }),
  });
  try {
    const res = await mgr.dispatchTool.execute("c1", { goal: "G", maxTurns: 3, tasks: [{ label: "w1", task: "work" }] });
    // calls: 1 = turn 1, 2 = turn 2, 3 = turn 3 attempt (fails), 4 = turn 3 again, 5 = the tool-free wrap-up
    assert.doesNotMatch(seen[1], /Final turn/, "turn 2 does not carry the final-turn note");
    assert.match(seen[2], /Final turn \(3\/3\)/);
    assert.match(seen[3], /Final turn \(3\/3\)/, "the repeat of turn 3 carries it too");
    assert.equal(calls, 5);
    const w = res.details.run.workers[0];
    assert.equal(w.turns, 4, "three budgeted turns (the repeat counted once) and the wrap-up");
    assert.match(res.output, /summary/);
  } finally {
    await mgr.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("usap_hub refuses an action combined with work to dispatch, and accepts aliases under its schema", async () => {
  const mgr = createUsapManager({
    getDefaults: defaults,
    createAgent: async () => ({ tools: [], async runTurn() { await new Promise((r) => setTimeout(r, 200)); return { text: "ok" }; }, async close() {} }),
  });
  try {
    const started = await mgr.dispatchTool.execute("c1", { goal: "G", background: true, tasks: [{ label: "w1", task: "work" }] });
    assert.equal(started.isError, false);
    const refused = await mgr.hubTool.execute("h1", { action: "cancel", task: "write tests" });
    assert.equal(refused.isError, true);
    assert.match(refused.output, /ambiguous request combining action "cancel"/);
    const list = await mgr.hubTool.execute("h2", { action: "ls" });
    assert.match(list.output, /usap-/);
    assert.equal("enum" in (await import("../src/usap.js")).USAP_HUB_SCHEMA.parameters.properties.action, false, "aliases pass strict validators");
    assert.ok(USAP_DISPATCH_SCHEMA.parameters.properties.ownedPaths, "the one-worker shorthand's ownedPaths is in the schema");
  } finally { await mgr.close(); }
});

test("the wrap-up offers tools again only for a refusal about missing tool definitions", async () => {
  const cases = [
    ["Requests which include tool_use or tool_result blocks must define tools.", 400, 3],
    ["tools are required when history includes function calls", 400, 3],
    ["Function declarations are required when contents contain function calls", undefined, 3],
    ["no tool calls allowed for this model", 400, 2],
    ["This model does not require tools.", 400, 2],
    ["This model doesn't require tools.", 400, 2],
    ["missing tool definitions", 401, 2],
    ["model overloaded", 529, 2],
  ];
  for (const [message, status, expected] of cases) {
    const { calls, createAgent } = wrapUpAgentFactory({
      wrapUp: async (agent) => {
        if (agent.tools.length === 0) throw Object.assign(new Error(message), status ? { status } : {});
        return { text: "summary" };
      },
    });
    const mgr = createUsapManager({ getDefaults: defaults, createAgent });
    await mgr.dispatchTool.execute("c1", { goal: "G", maxTurns: 2, tasks: [{ label: "w1", task: "work" }] });
    assert.equal(calls.length, expected, message);
    await mgr.close();
  }
});

test("a deep 401 in the cause chain is not a missing-tools refusal, and wrapped invocation markup is not a result", async () => {
  let deep = Object.assign(new Error("inner"), { status: 401 });
  for (let i = 0; i < 4; i++) deep = new Error(i === 3 ? "missing tool definitions" : `wrap ${i}`, { cause: deep });
  const { calls, createAgent } = wrapUpAgentFactory({ wrapUp: async (agent) => { if (agent.tools.length === 0) throw deep; return { text: "summary" }; } });
  const mgr = createUsapManager({ getDefaults: defaults, createAgent });
  await mgr.dispatchTool.execute("c1", { goal: "G", maxTurns: 2, tasks: [{ label: "w1", task: "work" }] });
  assert.equal(calls.length, 2);
  await mgr.close();

  const markup = '<function_calls>\n<invoke name="bash">\n<parameter name="command">ls</parameter>\n</invoke>\n</function_calls>\nAll checks passed.';
  const mgr2 = createUsapManager({ getDefaults: defaults, createAgent: async () => ({ tools: [], async runTurn() { return { text: markup }; }, async close() {} }) });
  const res = await mgr2.dispatchTool.execute("c2", { goal: "G", allowBash: false, tasks: [{ label: "t", task: "check" }] });
  assert.equal(res.details.run.workers[0].status, "failed");
  await mgr2.close();
});

test("invocation markup after prose is caught too; markup quoted in a code fence is not", async () => {
  const run = async (text) => {
    const mgr = createUsapManager({ getDefaults: defaults, createAgent: async () => ({ tools: [], async runTurn() { return { text }; }, async close() {} }) });
    const res = await mgr.dispatchTool.execute("c", { goal: "G", allowBash: false, tasks: [{ label: "t", task: "check" }] });
    await mgr.close();
    return res.details.run.workers[0].status;
  };
  assert.equal(await run('I\'ll check.\n<function_calls>\n<invoke name="bash">\n<parameter name="command">ls</parameter>\n</invoke>\n</function_calls>'), "failed");
  assert.equal(await run('The parser handles this input:\n```\n<invoke name="bash">\n```\nIt is rejected correctly.'), "done");
});

test("invocation markup with spaces around = is caught; markup in ~~~ fences is not", async () => {
  const run = async (text) => {
    const mgr = createUsapManager({ getDefaults: defaults, createAgent: async () => ({ tools: [], async runTurn() { return { text }; }, async close() {} }) });
    const res = await mgr.dispatchTool.execute("c", { goal: "G", allowBash: false, tasks: [{ label: "t", task: "check" }] });
    await mgr.close();
    return res.details.run.workers[0].status;
  };
  assert.equal(await run('<function_calls>\n<invoke name = "bash">\n<parameter name="command">ls</parameter>\n</invoke>\n</function_calls>'), "failed");
  assert.equal(await run('Quoted:\n~~~xml\n<invoke name="bash">\n~~~\nFine.'), "done");
  assert.equal(await run('Quoted:\n````\n<invoke name="bash">\n````\nFine.'), "done");
});

test("a worker stays running until its wrap-up summary is in", async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const { createAgent } = wrapUpAgentFactory({ wrapUp: async () => { await gate; return { text: "final summary" }; } });
  const mgr = createUsapManager({ getDefaults: defaults, createAgent });
  try {
    const started = await mgr.dispatchTool.execute("c1", { goal: "G", maxTurns: 2, background: true, tasks: [{ label: "w1", task: "work" }] });
    const runId = started.details.run.id;
    await new Promise((r) => setTimeout(r, 30));
    const mid = await mgr.hubTool.execute("h", { action: "status", runId });
    assert.equal(mid.details.run.workers[0].status, "running", "no result shown while the summary is still coming");
    release();
    const done = await mgr.hubTool.execute("h2", { action: "wait", runId, timeout_s: 5 });
    assert.equal(done.details.run.workers[0].status, "failed");
    assert.match(done.output, /final summary/);
  } finally { await mgr.close(); }
});

test("a blank action never hides the op beside it", () => {
  assert.throws(() => normalizeUsapDispatchInput({ op: "cancel", action: "", task: "run tests" }), /ambiguous request combining hub action "cancel"/);
  assert.equal(normalizeUsapDispatchInput({ op: "list", action: "" }).action, "list");
});

test("a worker stopped while it writes its wrap-up summary is reported cancelled", async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const { createAgent } = wrapUpAgentFactory({ wrapUp: async () => { await gate; return { text: "partial summary" }; } });
  const mgr = createUsapManager({ getDefaults: defaults, createAgent });
  try {
    const started = await mgr.dispatchTool.execute("c1", { goal: "G", maxTurns: 2, background: true, tasks: [{ label: "w1", task: "work" }] });
    const runId = started.details.run.id;
    await new Promise((r) => setTimeout(r, 30));
    const cancelling = mgr.hubTool.execute("h", { action: "cancel", runId });
    await new Promise((r) => setTimeout(r, 20));
    release();
    await cancelling;
    const done = await mgr.hubTool.execute("h2", { action: "wait", runId, timeout_s: 5 });
    assert.equal(done.details.run.workers[0].status, "cancelled");
  } finally { await mgr.close(); }
});

test("a wrap-up that still tried to call a tool is no summary: the worker's own words are kept", async () => {
  const { createAgent } = wrapUpAgentFactory({
    wrapUp: async (agent) => {
      if (agent.tools.length === 0) throw new Error("Requests which include tool_use or tool_result blocks must define tools.");
      return { text: "I will check again first.", maxTurnsReached: true };
    },
  });
  const mgr = createUsapManager({ getDefaults: defaults, createAgent });
  const res = await mgr.dispatchTool.execute("c1", { goal: "G", maxTurns: 2, tasks: [{ label: "w1", task: "work" }] });
  assert.doesNotMatch(res.output, /I will check again first/);
  assert.match(res.output, /\[stopped after max turns \(2\)\]/);
  await mgr.close();
});

test("a wrap-up cut off by its output limit is no summary", async () => {
  for (const stopReason of ["max_tokens", "length", "incomplete"]) {
    const { createAgent } = wrapUpAgentFactory({ wrapUp: async () => ({ text: "I inspected the", stopReason }) });
    const mgr = createUsapManager({ getDefaults: defaults, createAgent });
    const res = await mgr.dispatchTool.execute("c1", { goal: "G", maxTurns: 2, tasks: [{ label: "w1", task: "work" }] });
    assert.doesNotMatch(res.output, /I inspected the/, stopReason);
    await mgr.close();
  }
});

test("a filtered or failed wrap-up is no summary", async () => {
  for (const stopReason of ["content_filter", "refusal", "error"]) {
    const { createAgent } = wrapUpAgentFactory({ wrapUp: async () => ({ text: "FRAGMENT-OF-SUMMARY", stopReason }) });
    const mgr = createUsapManager({ getDefaults: defaults, createAgent });
    const res = await mgr.dispatchTool.execute("c1", { goal: "G", maxTurns: 2, tasks: [{ label: "w1", task: "work" }] });
    assert.doesNotMatch(res.output, /FRAGMENT-OF-SUMMARY/, stopReason);
    await mgr.close();
  }
});

test("a wrap-up written as tool-call markup is no summary", async () => {
  const markup = '<function_calls>\n<invoke name="bash">\n<parameter name="command">npm test</parameter>\n</invoke>\n</function_calls>\nAll checks passed.';
  const { createAgent } = wrapUpAgentFactory({ wrapUp: async () => ({ text: markup }) });
  const mgr = createUsapManager({ getDefaults: defaults, createAgent });
  const res = await mgr.dispatchTool.execute("c1", { goal: "G", maxTurns: 2, tasks: [{ label: "w1", task: "work" }] });
  assert.doesNotMatch(res.output, /All checks passed/);
  await mgr.close();
});

test("a wrap-up that ran out of context window is no summary", async () => {
  const { createAgent } = wrapUpAgentFactory({ wrapUp: async () => ({ text: "CUT-OFF-SUMMARY", stopReason: "model_context_window_exceeded" }) });
  const mgr = createUsapManager({ getDefaults: defaults, createAgent });
  const res = await mgr.dispatchTool.execute("c1", { goal: "G", maxTurns: 2, tasks: [{ label: "w1", task: "work" }] });
  assert.doesNotMatch(res.output, /CUT-OFF-SUMMARY/);
  await mgr.close();
});

test("clearing a timed-out run hides it but holds its slot until the child closes", async () => {
  const running = Promise.withResolvers();
  const release = Promise.withResolvers();
  const closing = Promise.withResolvers();
  const closed = Promise.withResolvers();
  let starts = 0;
  const mgr = createUsapManager({ getDefaults: defaults, maxGlobalConcurrency: 1, createAgent: async () => ({
    async runTurn() {
      if (++starts === 1) { running.resolve(); await release.promise; }
      return { text: "ok" };
    },
    async close() { closing.resolve(); await closed.promise; },
  }) });
  const fallback = setTimeout(() => { release.resolve(); closed.resolve(); }, 3000);
  try {
    await mgr.dispatchTool.execute("first", { task: "one", background: true });
    await running.promise;
    await mgr.cancelAll({ clear: true, timeoutMs: 10 });
    assert.deepEqual(mgr.snapshot(), []);
    const next = mgr.dispatchTool.execute("next", { task: "two" });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(starts, 1);
    release.resolve();
    await closing.promise;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(starts, 1);
    closed.resolve();
    assert.equal((await next).details.run.done, 1);
    assert.equal(starts, 2);
  } finally {
    clearTimeout(fallback);
    release.resolve(); closed.resolve();
    await mgr.close();
  }
});

test("a wedged child eventually yields its slot exactly once, even if it later closes", async (t) => {
  const warning = t.mock.method(console, "warn", () => {});
  const stuck = Promise.withResolvers();
  const started = Promise.withResolvers();
  const nextStarted = Promise.withResolvers();
  const finishNext = Promise.withResolvers();
  let starts = 0;
  const mgr = createUsapManager({ getDefaults: defaults, maxGlobalConcurrency: 1, createAgent: async () => ({
    async runTurn() {
      if (++starts === 1) { started.resolve(); await stuck.promise; }
      else if (starts === 2) { nextStarted.resolve(); await finishNext.promise; }
      return { text: "ok" };
    },
  }) });
  const fallback = setTimeout(() => { stuck.resolve(); finishNext.resolve(); }, 3000);
  try {
    const first = mgr.dispatchTool.execute("first", { task: "one" });
    await started.promise;
    await mgr.cancelAll({ clear: true, timeoutMs: 5, drainTimeoutMs: 50 });
    const next = mgr.dispatchTool.execute("next", { task: "two" });
    assert.equal(starts, 1);
    await nextStarted.promise;
    assert.equal(warning.mock.callCount(), 1);
    assert.match(warning.mock.calls[0].arguments[0], /forcibly released/);
    assert.equal((await first).details.run.state, "cancelled");
    const last = mgr.dispatchTool.execute("last", { task: "three" });
    stuck.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(starts, 2, "late completion must not release the second worker's slot");
    finishNext.resolve();
    await Promise.all([next, last]);
    assert.equal(starts, 3);
  } finally {
    clearTimeout(fallback);
    stuck.resolve(); finishNext.resolve();
    await mgr.close();
  }
});
