import test from "node:test";
import assert from "node:assert/strict";
import { createUsapManager } from "../src/usap.js";
import { createLazyToolset } from "../src/lazy-tools.js";
import { GaussAgent } from "../src/agent.js";
import { runBashTool } from "../src/tool-bash.js";

test("hub and forwarded waits honor timeoutMs within the existing wait cap", async (t) => {
  const mgr = createUsapManager({ createAgent: () => ({ runTurn: async () => ({ text: "ok" }) }) });
  t.after(() => mgr.close());
  const res = await mgr.dispatchTool.execute("start", { goal: "check", tasks: ["inspect"] });
  const runId = res.details.run.runId;
  // The run has settled. Inspect the losing timer without actually waiting two minutes.
  const timer = t.mock.method(globalThis, "setTimeout");
  for (const tool of [mgr.hubTool, mgr.dispatchTool]) {
    for (const [options, ms] of [
      [{ timeoutMs: 150000 }, 120000], [{ timeoutMs: 1250 }, 1250],
      [{ timeout_s: 3, timeoutMs: 10 }, 3000], [{}, 60000],
    ]) {
      const r = await tool.execute("wait", { action: "wait", runId, ...options });
      assert.equal(r.isError, false);
      assert.equal(timer.mock.calls.at(-1).arguments[1], ms);
    }
    for (const timeoutMs of [0, -5, null, false, [], 1.5]) {
      const bad = await tool.execute("wait", { action: "wait", runId, timeoutMs });
      assert.equal(bad.isError, true);
      assert.match(bad.output, /timeoutMs/);
    }
    assert.equal(tool.parameters.properties.timeoutMs.type, "integer");
  }
});

test("USAP exposes help and the default read-only brief before dispatch", async (t) => {
  const briefs = [];
  const lazy = createLazyToolset({ persistSession: false, createWorkerAgent: () => ({
    async runTurn(brief) { briefs.push(brief); return { text: "ok" }; },
  }) });
  t.after(() => lazy.close());
  const loaded = await lazy.getTools().find((tool) => tool.name === "load_tools").execute("load", {});
  const dispatch = lazy.getTools().find((tool) => tool.name === "usap_subagents");
  const help = await dispatch.execute("help", { action: "help" });
  for (const text of [loaded.output, dispatch.description, help.output]) {
    assert.match(text, /ownedPaths.*read-only/i);
    if (text !== help.output) assert.match(text, /action:\s*"help"/);
  }
  await dispatch.execute("run", { goal: "check", tasks: ["inspect", { task: "edit", ownedPaths: ["a.txt"] }] });
  assert.ok(briefs.some((s) => s.includes("Read-only worker")));
  assert.ok(briefs.some((s) => s.includes("Owned paths") && s.includes("a.txt")));
});

test("tool-free USAP workers receive no shell or transcript instructions", async (t) => {
  const calls = [];
  const mgr = createUsapManager({ createAgent: (options) => new GaussAgent({
    ...options, provider: { name: "test", async complete(request) {
      calls.push(request);
      return { content: [{ type: "text", text: "Reviewed the supplied brief." }] };
    } },
  }) });
  t.after(() => mgr.close());
  const result = await mgr.dispatchTool.execute("start", {
    goal: "review", allowBash: false, tasks: [{ task: "Check the facts", allowBash: true }],
  });
  assert.equal(result.isError, false, result.output);
  const [call] = calls;
  assert.deepEqual(call.tools, []);
  assert.match(call.systemPrompt, /no tools/i);
  assert.doesNotMatch(call.systemPrompt, /`bash|GAUSS_TRANSCRIPT/);
  assert.doesNotMatch(JSON.stringify(call.messages), /transcript=|inspect and report/);
});

test("tool-free worker cannot pass off an unexecuted invocation as a successful check", async (t) => {
  const pseudo = '<invoke name="bash"><parameter name="command">pwd</parameter></invoke>\nI searched.';
  const mgr = createUsapManager({ createAgent: () => ({ runTurn: async (brief) => ({
    text: brief.includes("example") ? `An XML example: ${pseudo}` : pseudo,
  }) }) });
  t.after(() => mgr.close());
  const bad = await mgr.dispatchTool.execute("check", { goal: "review", tasks: [{ task: "verify", allowBash: false }] });
  assert.equal(bad.isError, true);
  assert.match(bad.output, /no tools|disabled/i);
  assert.match(bad.output, /partial:.*I searched/);
  const good = await mgr.dispatchTool.execute("explain", { goal: "example", allowBash: false, tasks: ["explain"] });
  assert.equal(good.isError, false);
});

test("a bash timeout below the bridge ceiling explains how to avoid repeating it", async () => {
  const res = await runBashTool({ command: "printf start; sleep 10", timeout_s: 1 }, { cwd: process.cwd(), maxTimeoutS: 5, maxOutputBytes: 512 });
  assert.equal(res.timedOut, true);
  assert.match(res.output, /start\n\[timeout 1s · killed/);
  assert.match(res.output, /nohup/);
  assert.doesNotMatch(res.output, /exceeded the single-call tool deadline/);
  assert.ok(Buffer.byteLength(res.output) <= 512);
});
