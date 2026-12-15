import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GaussAgent } from "../src/agent.js";
import { formatToolOutput, runBashBatch, runBashTool } from "../src/tool-bash.js";
import { TranscriptStore } from "../src/transcript.js";
import { compactDeterministic, compactOverflow } from "../src/compact.js";
import { runContextCli } from "../src/context-cli.js";
import { BASE_SYSTEM_PROMPT, BASH_TOOL, buildWorkspaceHeader } from "../src/prompt.js";
import { formatMeterLine, addTurnUsage, emptyUsage } from "../src/meter.js";

test("minimal prompt and bash schema have zero mandatory description tax", () => {
  const words = BASE_SYSTEM_PROMPT.trim().split(/\s+/).length;
  assert.ok(words < 160, `expected <160 words, got ${words}`);
  assert.deepEqual(BASH_TOOL.parameters.required, ["command"]);
  assert.equal("description" in BASH_TOOL.parameters.properties, false);
});

test("workspace header lists entries without reading file contents", () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-hdr-"));
  try {
    writeFileSync(join(dir, "app.py"), "secret_contents_never_read");
    writeFileSync(join(dir, "README.md"), "# hi");
    const hdr = buildWorkspaceHeader(dir, "/tmp/t.json");
    assert.match(hdr, /app\.py/);
    assert.match(hdr, /README\.md/);
    assert.doesNotMatch(hdr, /secret_contents_never_read/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bash tool runs cleanly, omits command echo, truncates head+tail, and kills timeouts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-bash-"));
  const outDir = join(dir, "out");
  try {
    const r1 = await runBashTool({ command: "echo hello-world" }, { cwd: dir, outDir, turn: 1, callIndex: 0 });
    assert.equal(r1.exitCode, 0);
    assert.equal(r1.output, "hello-world");
    assert.doesNotMatch(r1.output, /\$ echo/);

    const rSilent = await runBashTool({ command: "true" }, { cwd: dir, outDir, turn: 1, callIndex: 1 });
    assert.equal(rSilent.output, "[exit 0]");

    const rFail = await runBashTool({ command: "echo oops >&2; exit 7" }, { cwd: dir, outDir, turn: 1, callIndex: 2 });
    assert.equal(rFail.exitCode, 7);
    assert.equal(rFail.isError, true);
    assert.match(rFail.output, /oops/);
    assert.match(rFail.output, /\[exit 7/);

    const rTimeout = await runBashTool({ command: "sleep 10", timeout_s: 1 }, { cwd: dir, outDir, turn: 1, callIndex: 3 });
    assert.equal(rTimeout.timedOut, true);
    assert.match(rTimeout.output, /timeout 1s/);

    const big = "A".repeat(2000) + "\nMIDDLE\n" + "Z".repeat(2000);
    const trunc = formatToolOutput(big, { maxChars: 600, outPath: "/tmp/big.txt", exitCode: 0, durationMs: 5 });
    assert.match(trunc, /^AAAA/);
    assert.match(trunc, /ZZZZ$/);
    assert.match(trunc, /chars omitted/);
    assert.match(trunc, /\/tmp\/big\.txt/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runBashBatch executes independent tool calls concurrently and preserves order", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-par-"));
  try {
    const t0 = performance.now();
    const res = await runBashBatch([
      { args: { command: "sleep 0.15; echo first" } },
      { args: { command: "sleep 0.15; echo second" } },
      { args: { command: "sleep 0.15; echo third" } },
    ], { cwd: dir, maxConcurrency: 3 });
    const dt = performance.now() - t0;
    assert.deepEqual(res.map((r) => r.output), ["first", "second", "third"]);
    assert.ok(dt < 380, `expected parallel execution <380ms, took ${dt.toFixed(0)}ms`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("model-editable transcript reloads edits, repairs tool pairs, and rolls back on API rejection", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-tr-"));
  try {
    const store = new TranscriptStore(dir);
    store.messages = [
      { role: "user", content: [{ type: "text", text: "hi" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "bash", input: { command: "echo 1" } }] },
    ];
    assert.equal(store.repairToolPairs(), 1);
    assert.equal(store.messages[2].role, "tool");
    store.save({ good: true });

    // Simulate model editing transcript.json
    const edited = { version: 1, messages: [{ role: "user", content: [{ type: "text", text: "pruned" }] }] };
    writeFileSync(store.file, JSON.stringify(edited));
    const check = store.loadIfEdited();
    assert.equal(check.edited, true);
    assert.equal(store.messages.length, 1);
    assert.equal(store.editPending, true);

    // Roll back to last good
    assert.equal(store.rollbackToLastGood(), true);
    assert.equal(store.messages.length, 3);
    assert.equal(store.editPending, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deterministic compaction and gauss ctx prune shrink verbose tool outputs at zero API cost", () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-ctx-"));
  try {
    const msgs = [
      { role: "user", content: [{ type: "text", text: "task" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "bash", input: { command: "cat huge" } }] },
      { role: "tool", tool_use_id: "t1", name: "bash", content: "line\n".repeat(500), out_path: "/tmp/t001_c0.txt" },
      { role: "assistant", content: [{ type: "text", text: "ok" }] },
      { role: "user", content: [{ type: "text", text: "next" }] },
      { role: "assistant", content: [{ type: "text", text: "done" }] },
    ];
    const res = compactDeterministic(msgs, { keepRecent: 3, minToolChars: 200 });
    assert.equal(res.prunedCount, 1);
    assert.ok(res.savedChars > 1500);
    assert.match(res.messages[2].content, /^\[compacted:/);

    const overflow = compactOverflow(msgs, { targetTokens: 80, keepRecent: 2 });
    assert.ok(overflow.messages.length <= msgs.length);

    const file = join(dir, "transcript.json");
    writeFileSync(file, JSON.stringify({ version: 1, messages: msgs }));
    const statRes = runContextCli(["stat", "--file", file]);
    assert.equal(statRes.exitCode, 0);
    assert.match(statRes.output, /6 messages/);

    const pruneRes = runContextCli(["prune", "--keep", "3", "--min-chars", "200", "--file", file]);
    assert.equal(pruneRes.exitCode, 0);
    assert.match(pruneRes.output, /pruned 1 item/);
    const reloaded = JSON.parse(readFileSync(file, "utf8"));
    assert.match(reloaded.messages[2].content, /^\[compacted:/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("GaussAgent runs multi-turn loop with parallel bash calls and meter", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-agent-"));
  const sessDir = join(dir, "sess");
  try {
    let calls = 0;
    const fakeProvider = {
      name: "fake",
      async complete({ messages }) {
        calls += 1;
        if (calls === 1) {
          assert.match(messages[0].content[0].text, /\[env cwd=/);
          return {
            content: [
              { type: "tool_use", id: "b1", name: "bash", input: { command: "echo alpha > a.txt && cat a.txt" } },
              { type: "tool_use", id: "b2", name: "bash", input: { command: "echo beta > b.txt && cat b.txt" } },
            ],
            stopReason: "tool_use",
            usage: { input: 200, cacheRead: 0, cacheWrite: 150, output: 40, reasoning: 0 },
          };
        }
        const toolMsgs = messages.filter((m) => m.role === "tool");
        assert.equal(toolMsgs.length, 2);
        assert.equal(toolMsgs[0].content, "alpha");
        assert.match(toolMsgs[1].content, /^beta\n\[meter t1/);
        return {
          content: [{ type: "text", text: "Created a.txt and b.txt." }],
          stopReason: "end_turn",
          usage: { input: 50, cacheRead: 350, cacheWrite: 0, output: 15, reasoning: 0 },
        };
      },
    };

    const agent = new GaussAgent({
      provider: fakeProvider,
      model: "test-model",
      cwd: dir,
      sessionDir: sessDir,
      rates: { i: 1e-6, cr: 1e-7, cw: 1.25e-6, o: 5e-6 },
    });

    const res = await agent.runTurn("Create two files");
    assert.equal(res.text, "Created a.txt and b.txt.");
    assert.equal(res.turns, 2);
    assert.equal(res.usage.tools, 2);
    assert.ok(res.usage.costUsd > 0);
    assert.equal(readFileSync(join(dir, "a.txt"), "utf8").trim(), "alpha");
    assert.equal(readFileSync(join(dir, "b.txt"), "utf8").trim(), "beta");

    const u = emptyUsage();
    addTurnUsage(u, { input: 100, cacheRead: 400, cacheWrite: 0, output: 20 });
    const line = formatMeterLine({ turn: 2, contextTokens: 500, contextWindow: 200000, cachedPct: 80, totalCostUsd: 0.002, elapsedMs: 1200 });
    assert.match(line, /80% cached/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("compaction never thrashes on every step (updates lastContextTokens, respects provider contextWindow and stateful sessions)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-compact-loop-"));
  try {
    // 1. Stateful provider (e.g. ACP) reporting 208k occupancy in a 1.05M window across 12 tool steps:
    //    must adopt 1.05M contextWindow, must NOT double-count occupancy into usage.input, and must emit 0 compactions.
    let sStep = 0;
    const statefulEvents = [];
    const statefulProvider = {
      name: "fake-stateful",
      stateful: true,
      async complete() {
        sStep += 1;
        if (sStep <= 12) {
          return {
            content: [{ type: "tool_use", id: `s_${sStep}`, name: "bash", input: { command: `printf 'step-${sStep}: '; head -c 1600 /dev/zero | tr '\\0' 'x'` } }],
            stopReason: "tool_use",
            usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 20, reasoning: 0, contextTokens: 208450, contextWindow: 1_050_000 },
          };
        }
        return {
          content: [{ type: "text", text: "stateful done" }],
          stopReason: "end_turn",
          usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 10, reasoning: 0, contextTokens: 210000, contextWindow: 1_050_000 },
        };
      },
    };
    const agent1 = new GaussAgent({
      provider: statefulProvider,
      model: "m",
      cwd: dir,
      sessionDir: join(dir, "s1"),
      onEvent: (ev) => { if (ev.type === "compaction") statefulEvents.push(ev); },
    });
    const r1 = await agent1.runTurn("run 12 steps");
    assert.equal(r1.text, "stateful done");
    assert.equal(agent1.contextWindow, 1_050_000);
    assert.equal(agent1.lastContextTokens, 210000);
    assert.equal(agent1.usage.input, 0, "occupancy-only updates must not be summed into usage.input");
    assert.equal(agent1.usage.occupancyFallback, 210000);
    assert.equal(statefulEvents.length, 0, "stateful provider within 1.05M window must not compact");

    // 2. Stateless provider hitting >90% overflow: compacts ONCE, then cools down instead of compacting on every single subsequent step.
    let step = 0;
    const compactions = [];
    const statelessProvider = {
      name: "fake-stateless",
      async complete() {
        step += 1;
        if (step <= 10) {
          // Simulate provider reporting 92% occupancy on step 7; without resetting lastContextTokens
          // + cooldown, steps 8, 9, 10 would each trigger a tiny 1-item compaction.
          const ctx = step === 7 ? 19000 : 4000;
          return {
            content: [{ type: "tool_use", id: `u_${step}`, name: "bash", input: { command: `printf 'step-${step}: '; head -c 1600 /dev/zero | tr '\\0' 'y'` } }],
            stopReason: "tool_use",
            usage: { input: ctx, cacheRead: 0, cacheWrite: 0, output: 10, reasoning: 0 },
          };
        }
        return {
          content: [{ type: "text", text: "stateless done" }],
          stopReason: "end_turn",
          usage: { input: 3000, cacheRead: 0, cacheWrite: 0, output: 10, reasoning: 0 },
        };
      },
    };
    const agent2 = new GaussAgent({
      provider: statelessProvider,
      model: "m",
      cwd: dir,
      sessionDir: join(dir, "s2"),
      contextWindow: 20000,
      explicitContextWindow: true,
      onEvent: (ev) => { if (ev.type === "compaction") compactions.push(ev); },
    });
    const r2 = await agent2.runTurn("overflow once");
    assert.equal(r2.text, "stateless done");
    assert.equal(compactions.length, 1, `expected exactly 1 compaction, got ${compactions.length}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("abort before reply drops cancelled user turn so follow-up never executes it; clearSession resets context & stateful provider", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-abort-clear-"));
  try {
    let seenMessages = null;
    let closedCount = 0;
    let call = 0;
    const provider = {
      name: "fake-stateful",
      stateful: true,
      async complete({ messages, signal }) {
        call += 1;
        if (call === 1) {
          await new Promise((_, reject) => {
            signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          });
        }
        seenMessages = structuredClone(messages);
        return {
          content: [{ type: "text", text: "FOLLOW_UP_ONLY" }],
          stopReason: "end_turn",
          usage: { input: 500, cacheRead: 100, output: 10, contextWindow: 1_000_000 },
        };
      },
      async close() { closedCount += 1; },
    };

    const agent = new GaussAgent({ provider, model: "m", cwd: dir, sessionDir: join(dir, "s"), workspaceSnapshot: false });
    const ac = new AbortController();
    const p1 = agent.runTurn("CANCELLED_RUN_SLEEP_12", { signal: ac.signal });
    setTimeout(() => ac.abort(new Error("Interrupted")), 20);
    await assert.rejects(() => p1);
    assert.equal(agent.transcript.messages.length, 0, "unanswered aborted user turn must be dropped");

    const res = await agent.runTurn("ONLY_SAY_OK");
    assert.equal(res.text, "FOLLOW_UP_ONLY");
    const joined = JSON.stringify(seenMessages);
    assert.doesNotMatch(joined, /CANCELLED_RUN_SLEEP_12/, "cancelled prompt must never leak into next turn");
    assert.match(joined, /ONLY_SAY_OK/);
    assert.equal(agent.lastContextTokens, 600);
    assert.equal(agent.contextWindow, 1_000_000);

    await agent.clearSession();
    assert.equal(agent.transcript.messages.length, 0);
    assert.equal(agent.lastContextTokens, 0);
    assert.equal(agent.lastCachedPct, 0);
    assert.equal(closedCount, 1, "clearSession must close stateful provider session");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("GaussAgent persists sanitized lastError in meta.json on errors, keeps aborts separate, clears on recovery, and stays in-memory when persistSession:false", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-lasterr-"));
  const prevData = process.env.GAUSS_DATA_DIR;
  process.env.GAUSS_DATA_DIR = dir;
  try {
    let mode = "fail503";
    const provider = {
      name: "mock",
      async complete() {
        if (mode === "fail503") {
          const err = new Error("upstream 503 failed with key sk-ant-secret1234567890abcdef");
          err.status = 503;
          err.code = "UPSTREAM_UNAVAILABLE";
          throw err;
        }
        if (mode === "abort") {
          throw new Error("aborted");
        }
        return { content: [{ type: "text", text: "recovered ok" }], stopReason: "end_turn", usage: { input: 10, output: 5 } };
      },
    };

    const agent = new GaussAgent({ provider, model: "m1", cwd: dir, sessionId: "err-diag-1", persistSession: true });
    await assert.rejects(() => agent.runTurn("hello"), /upstream 503/);
    const meta1 = JSON.parse(readFileSync(agent.metaFile, "utf8"));
    assert.equal(meta1.turnState, "error");
    assert.equal(meta1.lastError.kind, "http_5xx");
    assert.equal(meta1.lastError.status, 503);
    assert.equal(meta1.lastError.code, "UPSTREAM_UNAVAILABLE");
    assert.equal(meta1.lastError.provider, "mock");
    assert.doesNotMatch(meta1.lastError.message, /sk-ant-secret1234567890abcdef/, "secrets must be redacted from meta.json lastError");

    // Explicit abort must not record lastError
    mode = "abort";
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(() => agent.runTurn("stop", { signal: ac.signal }));
    const meta2 = JSON.parse(readFileSync(agent.metaFile, "utf8"));
    assert.equal(meta2.turnState, "aborted");
    assert.equal(meta2.lastError, undefined);

    // Subsequent successful turn clears any prior lastError
    mode = "fail503";
    await assert.rejects(() => agent.runTurn("fail again"));
    assert.ok(JSON.parse(readFileSync(agent.metaFile, "utf8")).lastError);
    mode = "ok";
    const res = await agent.runTurn("recover");
    assert.equal(res.text, "recovered ok");
    const meta3 = JSON.parse(readFileSync(agent.metaFile, "utf8"));
    assert.equal(meta3.turnState, "final");
    assert.equal(meta3.lastError, undefined);

    // Alphabetic Bearer token, password=..., key-shaped code, and Symbol status must be safely redacted/handled without masking original error
    const weirdProv = {
      name: "base",
      async complete() {
        const err = new Error("Auth failed: Bearer supersecrettoken password=mysecretpass");
        err.status = Symbol("weird");
        err.code = "sk-live-secret1234567890";
        throw err;
      },
    };
    const weirdAgent = new GaussAgent({
      provider: weirdProv,
      model: "m1",
      cwd: dir,
      sessionId: "err-weird-1",
      persistSession: true,
      resolveTurn: () => ({ provider: { name: "routed-p", complete: weirdProv.complete } }),
    });
    await assert.rejects(() => weirdAgent.runTurn("hi"), /Auth failed/);
    const metaW = JSON.parse(readFileSync(weirdAgent.metaFile, "utf8"));
    assert.equal(metaW.turnState, "error");
    assert.equal(metaW.lastError.provider, "routed-p");
    assert.equal(metaW.lastError.turn, 1);
    assert.equal(metaW.lastError.status, undefined);
    assert.equal(metaW.lastError.code, undefined, "key-shaped code must not be persisted");
    assert.doesNotMatch(metaW.lastError.message, /supersecrettoken|mysecretpass/);

    // Mid-provider agent.abort() must persist turnState="aborted" (never leave "running")
    let abortMe;
    const slowProv = {
      name: "slow",
      async complete({ signal }) {
        abortMe.abort();
        if (signal?.aborted) throw new Error("cancelled");
        return { content: [{ type: "text", text: "late" }], stopReason: "end_turn" };
      },
    };
    abortMe = new GaussAgent({ provider: slowProv, model: "m1", cwd: dir, sessionId: "err-abort-mid", persistSession: true });
    const abRes = await abortMe.runTurn("go");
    assert.equal(abRes.aborted, true);
    const metaAb = JSON.parse(readFileSync(abortMe.metaFile, "utf8"));
    assert.equal(metaAb.turnState, "aborted");
    assert.equal(metaAb.lastError, undefined);

    // persistSession: false writes nothing to disk on error
    mode = "fail503";
    const memAgent = new GaussAgent({ provider, model: "m1", cwd: dir, sessionId: "err-mem-only", persistSession: false });
    await assert.rejects(() => memAgent.runTurn("boom"), /upstream 503/);
    assert.equal(existsSync(memAgent.metaFile), false);
  } finally {
    if (prevData === undefined) delete process.env.GAUSS_DATA_DIR;
    else process.env.GAUSS_DATA_DIR = prevData;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("compactDeterministic preserves exit/timeout failure tags on compacted error tool results", () => {
  const msgs = [
    { role: "user", content: [{ type: "text", text: "run" }] },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "bash", input: { command: "long" } }] },
    { role: "tool", tool_use_id: "t1", name: "bash", is_error: true, content: `${"log line\n".repeat(80)}\n[timeout 165s · killed · 165.01s · /tmp/t1.txt]\n[meter t1 · ctx 5k/1M · 165s]`, out_path: "/tmp/t1.txt" },
    { role: "assistant", content: [{ type: "text", text: "ok" }] },
    { role: "user", content: [{ type: "text", text: "next" }] },
    { role: "assistant", content: [{ type: "text", text: "done" }] },
  ];
  const res = compactDeterministic(msgs, { keepRecent: 3, minToolChars: 200 });
  assert.equal(res.prunedCount, 1);
  assert.match(res.messages[2].content, /· error \(timeout 165s\)/);

  // Printed "[exit 0]" inside command stdout must NOT override structured outcome.exitCode = 7
  const spoofMsgs = [
    { role: "user", content: [{ type: "text", text: "run" }] },
    { role: "assistant", content: [{ type: "tool_use", id: "t2", name: "bash", input: { command: "echo" } }] },
    { role: "tool", tool_use_id: "t2", name: "bash", is_error: true, outcome: { exitCode: 7, durationMs: 42 }, content: `${"x\n".repeat(120)}[exit 0]\n[exit 7 · 0.04s]`, out_path: "/tmp/t2.txt" },
    { role: "assistant", content: [{ type: "text", text: "ok" }] },
    { role: "user", content: [{ type: "text", text: "next" }] },
    { role: "assistant", content: [{ type: "text", text: "done" }] },
  ];
  const res2 = compactDeterministic(spoofMsgs, { keepRecent: 3, minToolChars: 200 });
  assert.match(res2.messages[2].content, /· error \(exit 7\)/);
});
