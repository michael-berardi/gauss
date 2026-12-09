import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
