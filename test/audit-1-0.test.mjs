import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GaussAgent } from "../src/agent.js";
import { buildAgyPrompt, createAgyProvider, detectAgyErrorBanner } from "../src/providers/agy/index.js";
import { incompleteStreamError, readBody } from "../src/providers/anthropic.js";
import { isPermanentOrNoRetryError, isTransientNetworkError } from "../src/errors.js";
import { sweepTempDirs } from "../src/session-gc.js";
import { runBashTool } from "../src/tool-bash.js";
import { createUsapManager } from "../src/usap.js";
import { renderTodoPanelRows } from "../src/tui/todo-panel.js";
import { GaussTui, errorLine } from "../src/tui/app.js";
import { finishVerdict, isExternalBlocker } from "../src/finish-guard.js";
import { createPalette } from "../src/tui/term.js";
import { VirtualTerm, makeTtyPair } from "./vterm.mjs";

const plain = (rows) => rows.map((r) => r.map(([t]) => t).join(""));

test("buildAgyPrompt preserves goal & operator constraints, stays <=120k, never promotes [harness], never splits tool pairs", () => {
  const msgs = [
    { role: "user", content: [{ type: "text", text: "ORIGINAL_GOAL: build the payment ledger with strict audit logs" }] },
    { role: "user", content: [{ type: "text", text: "[harness] FINISH GUARD: keep going synthetic reminder" }] },
  ];
  for (let i = 0; i < 45; i++) {
    msgs.push({
      role: "assistant",
      content: [{ type: "tool_use", id: `c${i}`, name: "bash", input: { command: `step_${i}` } }],
    });
    msgs.push({
      role: "tool",
      tool_use_id: `c${i}`,
      name: "bash",
      content: `TOOL_OUTPUT_${i}_` + "x".repeat(4500),
    });
    if (i % 5 === 0) {
      msgs.push({ role: "user", content: [{ type: "text", text: `CONSTRAINT_${i}: ` + "k".repeat(3500) }] });
    }
  }
  msgs.push({ role: "user", content: [{ type: "text", text: "Use Astra 6.3 subagent for that" }] });

  const prompt = buildAgyPrompt(msgs, 0);
  // Extract history section between wrapper header and ---
  const sepIdx = prompt.indexOf("\n\n---\n\n");
  const historyBody = prompt.slice(prompt.indexOf("\n\n") + 2, sepIdx);
  assert.ok(historyBody.length <= 120_000, `history exceeded 120k cap: ${historyBody.length}`);
  assert.match(prompt, /ORIGINAL_GOAL: build the payment ledger with strict audit logs/);
  assert.doesNotMatch(prompt.split("[... ")[0], /FINISH GUARD/, "synthetic [harness] notes must not be pinned as operator instructions");
  const recentPart = prompt.slice(prompt.indexOf("most recent turns follow ...]"));
  const firstRecentLine = recentPart.split("\n\n")[1] || "";
  assert.ok(!firstRecentLine.startsWith("Result of "), `recent tail must not start with orphaned tool result: ${firstRecentLine.slice(0, 80)}`);
  assert.match(prompt, /TOOL_OUTPUT_44_/);
  assert.match(prompt, /Use Astra 6\.3 subagent for that/);
});

test("detectAgyErrorBanner handles multiline/trailing failure banners and never rejects HTTP 200/SUCCESS", () => {
  const multi = detectAgyErrorBanner("⚠ INVALID_ARGUMENT (code 400): bad payload\n\nDetails: field x invalid", { stepTokens: 5000 });
  assert.equal(multi?.status, 400);

  const trailing = detectAgyErrorBanner("Partial thought before fail.\n⚠ INTERNAL (code 500): backend crashed", { stepTokens: 5000 });
  assert.equal(trailing?.status, 500);

  const ok200 = detectAgyErrorBanner("⚠ SUCCESS (code 200): all checks passed", { stepTokens: 500 });
  assert.equal(ok200, null);

  const note = detectAgyErrorBanner("⚠ Note: remember to run migrations.", { stepTokens: 500 });
  assert.equal(note, null);

  const zeroTok = detectAgyErrorBanner("⚠ Third-party quota reached.", { stepTokens: 0 });
  assert.ok(zeroTok);
});

test("incompleteStreamError retries pre-output only, never doubles budget with connectionLost, and never retries permanent/noRetry errors", async () => {
  const err = incompleteStreamError("OpenAI Responses");
  assert.equal(err.status, 502);
  assert.equal(err.incompleteStream, true);

  const dir = mkdtempSync(join(tmpdir(), "gauss-eof-"));
  try {
    // 1. Clean pre-output EOF retries and succeeds
    let attempts = 0;
    const provider = {
      name: "openai",
      async complete() {
        attempts += 1;
        if (attempts < 3) throw incompleteStreamError("OpenAI Responses");
        return { content: [{ type: "text", text: "recovered after eof" }], stopReason: "end_turn", usage: { input: 10, output: 5 } };
      },
    };
    const agent = new GaussAgent({
      provider,
      model: "test-model",
      cwd: dir,
      env: { ...process.env, XDG_CACHE_HOME: join(dir, "cache") },
      persistSession: false,
      finishGuard: false,
      networkRetry: { delaysMs: [1, 1, 1, 1] },
    });
    const res = await agent.runTurn("hello");
    assert.equal(res.text, "recovered after eof");
    assert.equal(attempts, 3);

    // 2. connectionLost via readBody with delaysMs:[0] makes EXACTLY 2 calls (initial + 1 retry), NEVER 3!
    let connAttempts = 0;
    const connProvider = {
      name: "openai",
      async complete() {
        connAttempts += 1;
        const failingStream = {
          async *[Symbol.asyncIterator]() {
            throw Object.assign(new Error("reset"), { code: "ECONNRESET" });
          },
        };
        for await (const _ of readBody(failingStream, "OpenAI Responses")) { /* noop */ }
      },
    };
    const agentConn = new GaussAgent({
      provider: connProvider,
      model: "test-model",
      cwd: dir,
      env: { ...process.env, XDG_CACHE_HOME: join(dir, "cache") },
      persistSession: false,
      finishGuard: false,
      networkRetry: { delaysMs: [0] },
    });
    await assert.rejects(agentConn.runTurn("hello"), /stream ended/);
    assert.equal(connAttempts, 2, "connectionLost must not double-spend incompleteStream retry budget");

    // 3. Wrapped CERT_HAS_EXPIRED or noRetry:true NEVER retries
    let certAttempts = 0;
    const certProvider = {
      name: "openai",
      async complete() {
        certAttempts += 1;
        const cause = Object.assign(new Error("certificate has expired"), { code: "CERT_HAS_EXPIRED" });
        throw Object.assign(incompleteStreamError("OpenAI Responses"), { cause });
      },
    };
    const agentCert = new GaussAgent({
      provider: certProvider,
      model: "test-model",
      cwd: dir,
      env: { ...process.env, XDG_CACHE_HOME: join(dir, "cache") },
      persistSession: false,
      finishGuard: false,
      networkRetry: { delaysMs: [0, 0] },
    });
    await assert.rejects(agentCert.runTurn("hello"));
    assert.equal(certAttempts, 1, "wrapped permanent TLS error must never retry");
    assert.equal(isPermanentOrNoRetryError(Object.assign(incompleteStreamError("X"), { noRetry: true })), true);

    // 4. Post-output incomplete stream MUST NOT retry
    let postAttempts = 0;
    const postProvider = {
      name: "openai",
      async complete({ onDelta }) {
        postAttempts += 1;
        onDelta?.({ kind: "text", text: "partial" });
        throw incompleteStreamError("OpenAI Responses");
      },
    };
    const agent2 = new GaussAgent({
      provider: postProvider,
      model: "test-model",
      cwd: dir,
      env: { ...process.env, XDG_CACHE_HOME: join(dir, "cache") },
      persistSession: false,
      finishGuard: false,
      networkRetry: { delaysMs: [1, 1, 1] },
    });
    await assert.rejects(agent2.runTurn("hello"), /stream ended before the message was complete/);
    assert.equal(postAttempts, 1);

    // 5. Host with onProviderError owns recovery (Carl contract)
    let hostAttempts = 0;
    let hostHookCalled = 0;
    const hostProvider = {
      name: "openai",
      async complete() {
        hostAttempts += 1;
        throw incompleteStreamError("OpenAI Responses");
      },
    };
    const agent3 = new GaussAgent({
      provider: hostProvider,
      model: "test-model",
      cwd: dir,
      env: { ...process.env, XDG_CACHE_HOME: join(dir, "cache") },
      persistSession: false,
      finishGuard: false,
      onProviderError: async () => { hostHookCalled += 1; return null; },
    });
    await assert.rejects(agent3.runTurn("hello"), /stream ended before the message was complete/);
    assert.equal(hostAttempts, 1);
    assert.equal(hostHookCalled, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("isTransientNetworkError recognizes premature close, HTTP/2 stream error, and Undici body timeout", () => {
  assert.equal(isTransientNetworkError(Object.assign(new Error("boom"), { code: "UND_ERR_BODY_TIMEOUT" })), true);
  assert.equal(isTransientNetworkError(Object.assign(new Error("boom"), { code: "ERR_STREAM_PREMATURE_CLOSE" })), true);
  assert.equal(isTransientNetworkError(Object.assign(new Error("boom"), { code: "ERR_HTTP2_STREAM_ERROR" })), true);
  assert.equal(isTransientNetworkError(new Error("Premature close")), true);
});

test("USAP worker preserves partial progress on both thrown errors and returned error stopReasons", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-usap-partial-"));
  try {
    // Case A: thrown error after completed tool
    let stepA = 0;
    const mgrA = createUsapManager({
      getDefaults: () => ({ cwd: dir, provider: "openai", model: "test-model", effort: "medium" }),
      createAgent: (opts) => new GaussAgent({
        ...opts,
        provider: {
          name: "openai",
          async complete() {
            stepA += 1;
            if (stepA === 1) {
              return {
                content: [
                  { type: "text", text: "Analyzed src/foo.js and found the cache leak." },
                  { type: "tool_use", id: "t1", name: "bash", input: { command: "echo ok" } },
                ],
                stopReason: "tool_use",
                usage: { input: 20, output: 15 },
              };
            }
            throw incompleteStreamError("OpenAI Responses");
          },
        },
        env: { ...process.env, XDG_CACHE_HOME: join(dir, "cache") },
        networkRetry: false,
      }),
    });
    const resA = await mgrA.dispatchTool.execute("d1", {
      goal: "Test thrown partial progress",
      tasks: [{ label: "w1", task: "Check foo" }],
      background: false,
    });
    assert.equal(resA.isError, true);
    assert.match(resA.output, /\[failed\] w1/);
    assert.match(resA.output, /partial:/);
    assert.match(resA.output, /Analyzed src\/foo\.js/);

    // Case B: returned { stopReason: "error", text: "" } after completed tool
    let stepB = 0;
    const mgrB = createUsapManager({
      getDefaults: () => ({ cwd: dir, provider: "openai", model: "test-model", effort: "medium" }),
      createAgent: (opts) => new GaussAgent({
        ...opts,
        provider: {
          name: "openai",
          async complete() {
            stepB += 1;
            if (stepB === 1) {
              return {
                content: [
                  { type: "text", text: "Inspected src/bar.js before stopReason error." },
                  { type: "tool_use", id: "t2", name: "bash", input: { command: "echo ok" } },
                ],
                stopReason: "tool_use",
                usage: { input: 20, output: 15 },
              };
            }
            return { content: [], stopReason: "error", usage: { input: 20, output: 0 } };
          },
        },
        env: { ...process.env, XDG_CACHE_HOME: join(dir, "cache") },
        networkRetry: false,
      }),
    });
    const resB = await mgrB.dispatchTool.execute("d2", {
      goal: "Test returned error partial progress",
      tasks: [{ label: "w2", task: "Check bar" }],
      background: false,
    });
    assert.equal(resB.isError, true);
    assert.match(resB.output, /\[failed\] w2/);
    assert.match(resB.output, /partial:/);
    assert.match(resB.output, /Inspected src\/bar\.js/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("in-memory agents omit $GAUSS_TRANSCRIPT from prompt, workspace header, and bash env (and strip inherited)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-inmem-"));
  try {
    let seenPrompt = "";
    let seenUser = "";
    let seenEnvOut = "";
    let turn = 0;
    const provider = {
      name: "fake",
      async complete({ systemPrompt, messages }) {
        turn += 1;
        if (turn === 1) {
          seenPrompt = systemPrompt;
          seenUser = messages[0].content[0].text;
          return {
            content: [{ type: "tool_use", id: "b1", name: "bash", input: { command: 'printf "T=%s|S=%s" "${GAUSS_TRANSCRIPT:-}" "${GAUSS_SESSION:-}"' } }],
            stopReason: "tool_use",
            usage: { input: 10, output: 5 },
          };
        }
        seenEnvOut = messages.find((m) => m.role === "tool")?.content || "";
        return { content: [{ type: "text", text: "done" }], stopReason: "end_turn", usage: { input: 10, output: 5 } };
      },
    };
    const agent = new GaussAgent({
      provider,
      model: "m",
      cwd: dir,
      env: { ...process.env, XDG_CACHE_HOME: join(dir, "cache"), GAUSS_TRANSCRIPT: "/parent/transcript.json", GAUSS_SESSION: "/parent/session" },
      persistSession: false,
      finishGuard: false,
      meter: false,
    });
    await agent.runTurn("check env");
    assert.doesNotMatch(seenPrompt, /GAUSS_TRANSCRIPT/);
    assert.doesNotMatch(seenUser, /transcript=/);
    assert.equal(seenEnvOut, "T=|S=");
    await agent.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bash tool enforces strict maxOutputBytes on large failing spills, deadline timeouts, and expired deadlines", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-spill-"));
  try {
    const outDir = join(dir, "out");
    // 1. Large failing spill (>2 MiB) under 9800B cap reports true size without double-truncation
    const res = await runBashTool(
      { command: 'node -e "process.stdout.write(\'A\'.repeat(2_200_000)); process.exitCode = 1"' },
      { cwd: dir, outDir, turn: 1, callIndex: 0, maxOutputChars: 12_000, maxOutputBytes: 9_800 },
    );
    assert.equal(res.exitCode, 1);
    assert.ok(Buffer.byteLength(res.output, "utf8") <= 9_800, `output must fit byte cap: ${Buffer.byteLength(res.output, "utf8")}`);
    assert.match(res.output, /2200000 bytes total/);
    assert.doesNotMatch(res.output, /full output \(\d+ lines, 9\d\d\dB\)/);
    assert.match(res.output, /\[exit 1 · /);

    // 2. Tight 256-byte cap on timeout + extraSuffix never exceeds 256 bytes
    const timed = await runBashTool(
      { command: "sleep 3", timeout_s: 5 },
      { cwd: dir, outDir, turn: 2, callIndex: 0, maxTimeoutS: 1, maxOutputBytes: 256 },
    );
    assert.equal(timed.timedOut, true);
    assert.ok(Buffer.byteLength(timed.output, "utf8") <= 256, `timed output exceeded 256B: ${Buffer.byteLength(timed.output, "utf8")}`);

    // 3. Tight 256-byte cap on already-expired deadline never exceeds 256 bytes
    const expired = await runBashTool(
      { command: "echo hi", timeout_s: 5 },
      { cwd: dir, outDir, turn: 3, callIndex: 0, maxTimeoutS: 170, deadlineAt: Date.now() - 1000, maxOutputBytes: 256 },
    );
    assert.equal(expired.timedOut, true);
    assert.ok(Buffer.byteLength(expired.output, "utf8") <= 256, `expired output exceeded 256B: ${Buffer.byteLength(expired.output, "utf8")}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pinned todo panel keeps active [>] visible on narrow panes, tight heightLimit:4, preceding pending tasks, and bounded expanded mode", () => {
  const P = createPalette(false);
  const narrowPlan = {
    phases: [{
      id: "1",
      title: "Plan",
      items: [
        { id: "1", status: "done", text: "Completed step one" },
        { id: "2", status: "pending", text: "Long preceding pending task with lots of detail that wraps across multiple lines on a 47-column narrow terminal window" },
        { id: "3", status: "done", text: "Build comprehensive test suite (language, borrowck, contracts, regressions, NIST/RFC vectors, FFI, cross-platform)" },
        { id: "4", status: "in_progress", text: "Run independent Astra and Fable final release sign-off" },
        { id: "5", status: "pending", text: "Publish public release" },
      ],
    }],
  };
  const rendered47 = plain(renderTodoPanelRows(narrowPlan, 47, P, { expanded: false, clickToToggle: true })).join("\n");
  assert.match(rendered47, /\[>\] Run independent Astra/, `active task must stay visible on 47-col pane:\n${rendered47}`);

  const renderedTight = plain(renderTodoPanelRows(narrowPlan, 47, P, { expanded: false, heightLimit: 4, clickToToggle: true })).join("\n");
  assert.match(renderedTight, /\[>\] Run independent Astra/, `active task must stay visible under heightLimit:4:\n${renderedTight}`);

  const renderedExpandedTight = plain(renderTodoPanelRows(narrowPlan, 47, P, { expanded: true, heightLimit: 4, clickToToggle: true })).join("\n");
  assert.match(renderedExpandedTight, /\[>\] Run independent Astra/, `active task must stay visible when expanded under tight heightLimit:\n${renderedExpandedTight}`);

  const completedPlan = {
    phases: [{
      id: "1",
      title: "Plan",
      items: [
        { id: "1", status: "done", text: "First finished task with lots of detail that wraps across lines" },
        { id: "2", status: "done", text: "Second finished task with lots of detail that wraps across lines" },
      ],
    }],
  };
  const compact = plain(renderTodoPanelRows(completedPlan, 47, P, { expanded: false, clickToToggle: true }));
  assert.equal(compact.length, 3);
  assert.match(compact[1], /TODO 2\/2 done/);
  const expanded = plain(renderTodoPanelRows(completedPlan, 47, P, { expanded: true, clickToToggle: true }));
  assert.ok(expanded.length > 4);
});

test("TUI errorLine ignores historical timeout stdout, keeps running timer at width 19, and skips identical live frames", () => {
  assert.equal(
    errorLine("some header\n[timeout 120s · killed · 120.00s]\n[timeout_s covers the whole command: ...]", { timedOut: true, timeoutS: 120 }),
    "timed out after 120s",
  );
  assert.equal(
    errorLine("some header\n[timeout 165s · killed · 165.00s]\n[timeout_s covers the whole command: ...]"),
    "timed out after 165s",
  );
  // Historical timeout line inside stdout followed by real failure must NOT misreport timeout
  assert.equal(
    errorLine("[timeout 10s · killed · 10.00s]\nactual real error\n[exit 1 · 0.12s]", { timedOut: false }),
    "actual real error",
  );
  assert.equal(
    errorLine("[timeout 10s · killed · 10.00s]\nactual real error\n[exit 1 · 0.12s]"),
    "actual real error",
  );

  const vt = new VirtualTerm(47, 24);
  const { input, output } = makeTtyPair(vt);
  let writes = 0;
  const origWrite = output.write.bind(output);
  output.write = (...args) => { writes += 1; return origWrite(...args); };

  const tui = new GaussTui({ input, output, color: false, live: true });
  tui.start({ model: "gemini-4-neon", effort: "high" });
  tui.toolStart({ id: "c1", name: "bash", command: "for i in 1 2 3 4 5 6 7 8 9 10 11 12; do echo very-long-command; done" });
  tui.burst.calls[0].started = Date.now() - 42_000;
  assert.match(plain(tui.burstRows(tui.burst, true, 47)).join("\n"), /42s/);
  assert.match(plain(tui.burstRows(tui.burst, true, 19)).join("\n"), /42s/, "width 19 must still keep elapsed timer");

  tui.toolStart({ id: "c2", name: "bash", command: "echo second-very-long-command-line-for-narrow-pane-width-check" });
  tui.burst.calls[1].started = Date.now() - 19_000;
  const liveMulti = plain(tui.burstRows(tui.burst, true, 47)).join("\n");
  assert.match(liveMulti, /42s/);
  assert.match(liveMulti, /19s/);

  tui.render();
  const afterFirst = writes;
  tui.render();
  assert.equal(writes, afterFirst, "unchanged live frame must skip redundant PTY write");
  tui.close();
});

test("finish-guard requires positive concrete evidence for external waits and rejects negated/vague excuses", () => {
  assert.equal(isExternalBlocker("External rate-limit pacing: detached capture job running (PID 50050, ETA ~01:45)"), true);
  assert.equal(isExternalBlocker("External wait for 90 seconds before polling"), true);
  assert.equal(isExternalBlocker("rate limit, ETA unknown"), false);
  assert.equal(isExternalBlocker("detached job, no ETA"), false);
  assert.equal(isExternalBlocker("cooldown; retry after review"), false);
  assert.equal(isExternalBlocker("rate limited"), false);

  const allowVerdict = finishVerdict({
    finalText: "Capture job PID 50050 is running detached under rate-limit pacing (ETA 01:45).",
    todos: [
      { content: "Fix upload 401", status: "done" },
      { content: "Complete capture", status: "blocked", reason: "External rate-limit pacing: detached job running (PID 50050, ETA 01:45)" },
    ],
  });
  assert.equal(allowVerdict.block, false);

  const blockVerdict = finishVerdict({
    finalText: "Waiting for later.",
    todos: [{ content: "Complete task", status: "blocked", reason: "rate limit, ETA unknown" }],
  });
  assert.equal(blockVerdict.block, true);
});

test("session-gc sweeps stale gauss-agy-* dirs with .gauss-owner.json while preserving live owners and live workers", async () => {
  const root = mkdtempSync(join(tmpdir(), "gauss-gc-agy-"));
  try {
    const oldMs = Date.now() - 48 * 3600 * 1000;
    const oldDate = new Date(oldMs);
    const mkAgyDir = (name, { ownerPid, createdAt = oldMs, workerLogPid = 0 }) => {
      const d = join(root, name);
      const agents = join(d, ".agents", "agents", "gauss-bridge");
      mkdirSync(agents, { recursive: true });
      writeFileSync(join(agents, "agent.md"), "bridge");
      writeFileSync(join(d, "acp.log"), "log");
      if (ownerPid) writeFileSync(join(d, ".gauss-owner.json"), JSON.stringify({ pid: ownerPid, createdAt }));
      if (workerLogPid) writeFileSync(join(d, `acp.log.${workerLogPid}`), "worker log");
      for (const p of [join(agents, "agent.md"), agents, join(d, ".agents", "agents"), join(d, ".agents"), join(d, "acp.log"), ...(ownerPid ? [join(d, ".gauss-owner.json")] : []), ...(workerLogPid ? [join(d, `acp.log.${workerLogPid}`)] : []), d]) {
        utimesSync(p, oldDate, oldDate);
      }
      return d;
    };

    const deadEarlyCrash = mkAgyDir("gauss-agy-Dead1", { ownerPid: 999991 });
    const deadWithWorker = mkAgyDir("gauss-agy-Dead2", { ownerPid: 999992, workerLogPid: 999993 });
    const liveOwner = mkAgyDir("gauss-agy-Live1", { ownerPid: 424242, workerLogPid: 999994 });
    const liveWorker = mkAgyDir("gauss-agy-Live2", { ownerPid: 999995, workerLogPid: 424243 });

    const rep = await sweepTempDirs({
      dir: root,
      now: Date.now(),
      ttlMs: 24 * 3600 * 1000,
      isAlive: (pid) => pid === 424242 || pid === 424243,
    });
    assert.equal(rep.removed, 2);
    assert.equal(existsSync(deadEarlyCrash), false, "early-crash gauss-agy-* with dead owner must be swept");
    assert.equal(existsSync(deadWithWorker), false, "dead gauss-agy-* with owner + dead worker log must be swept");
    assert.equal(existsSync(liveOwner), true, "live owner must be preserved");
    assert.equal(existsSync(liveWorker), true, "live ACP worker must be preserved");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("GaussAgent records version in meta.json and exposes timeout metadata on tool_end", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-meta-ver-"));
  try {
    const toolEnds = [];
    let step = 0;
    const provider = {
      name: "fake",
      async complete() {
        step += 1;
        if (step === 1) {
          return {
            content: [{ type: "tool_use", id: "t1", name: "bash", input: { command: "sleep 3", timeout_s: 1 } }],
            stopReason: "tool_use",
            usage: { input: 10, output: 5 },
          };
        }
        return { content: [{ type: "text", text: "done" }], stopReason: "end_turn", usage: { input: 10, output: 5 } };
      },
    };
    const agent = new GaussAgent({
      provider,
      model: "m",
      cwd: dir,
      env: { ...process.env, XDG_CACHE_HOME: join(dir, "cache") },
      sessionDir: join(dir, "sess"),
      finishGuard: false,
      onEvent: (ev) => { if (ev.type === "tool_end") toolEnds.push(ev); },
    });
    await agent.runTurn("run timeout");
    const meta = JSON.parse(readFileSync(join(dir, "sess", "meta.json"), "utf8"));
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    assert.equal(meta.version, pkg.version);
    assert.equal(toolEnds.length, 1);
    assert.equal(toolEnds[0].timedOut, true);
    assert.equal(toolEnds[0].timeoutS, 1);
    await agent.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("agy ACP rejects explicit status-code banners without streaming them via onDelta, drops poisoned session, and writes .gauss-owner.json", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-agy-banner-"));
  const stateFile = join(dir, "state.json");
  const fakeAgy = join(dir, "fake-agy.mjs");
  writeFileSync(stateFile, JSON.stringify({ starts: 0, ownerFiles: [] }));
  writeFileSync(
    fakeAgy,
    `#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

const stateFile = ${JSON.stringify(stateFile)};
const state = JSON.parse(readFileSync(stateFile, "utf8"));
state.starts += 1;
const startNo = state.starts;
const logIdx = process.argv.indexOf("--log-file");
if (logIdx >= 0 && process.argv[logIdx + 1]) {
  const ownerPath = join(dirname(process.argv[logIdx + 1]), ".gauss-owner.json");
  state.ownerFiles.push(existsSync(ownerPath) ? JSON.parse(readFileSync(ownerPath, "utf8")) : null);
}
writeFileSync(stateFile, JSON.stringify(state));

const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
  } else if (msg.method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "s-" + startNo,
        configOptions: [{ id: "model", currentValue: "m1", options: [{ value: "m1", name: "M1" }] }],
      },
    });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/prompt") {
    if (startNo === 1) {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-1", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "planning..." } } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-1", update: { sessionUpdate: "usage_update", used: 99000, size: 1048576 } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\\n⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.\\n" } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 1000, outputTokens: 20, cachedReadTokens: 98000 } } });
    } else {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-2", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "⚠ Summary note:\\n\\nEverything succeeded cleanly." } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 500, outputTokens: 25 } } });
    }
  }
});
`,
  );
  chmodSync(fakeAgy, 0o755);

  const provider = createAgyProvider({ command: fakeAgy, transport: "acp" });
  try {
    const streamedTextOnError = [];
    await assert.rejects(
      () => provider.complete({
        model: "m1",
        cwd: dir,
        messages: [{ role: "user", content: [{ type: "text", text: "do work" }] }],
        tools: [],
        systemPrompt: "sys",
        onDelta: (d) => { if (d.kind === "text") streamedTextOnError.push(d.text); },
      }),
      (err) => {
        assert.match(err.message, /agy ACP error: INVALID_ARGUMENT \(code 400\)/);
        assert.equal(err.status, 400);
        assert.equal(err.providerReply, true);
        return true;
      },
    );
    assert.equal(streamedTextOnError.length, 0, "rejected ACP error banner must NOT stream text deltas to hosts (e.g. Carl)");

    const streamedTextOnOk = [];
    const res = await provider.complete({
      model: "m1",
      cwd: dir,
      messages: [{ role: "user", content: [{ type: "text", text: "retry cleanly" }] }],
      tools: [],
      systemPrompt: "sys",
      onDelta: (d) => { if (d.kind === "text") streamedTextOnOk.push(d.text); },
    });
    assert.match(res.content.map((b) => b.text || "").join(""), /Everything succeeded cleanly/);
    assert.match(streamedTextOnOk.join(""), /Everything succeeded cleanly/);

    const st = JSON.parse(readFileSync(stateFile, "utf8"));
    assert.equal(st.starts, 2);
    assert.equal(st.ownerFiles[0]?.pid, process.pid);
  } finally {
    await provider.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("round-2 adversarial checks: shared retry budget, wrapped 401/403, zero-token SUCCESS 200, atomic 24-call group, invalid wait evidence, early-return byte caps, width-19 multi-command timers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-r2-"));
  try {
    // 1. Alternating connectionLost + incompleteStream with delaysMs:[0] makes AT MOST 2 calls total (1 retry shared)
    let mixedCalls = 0;
    const mixedAgent = new GaussAgent({
      provider: {
        name: "openai",
        async complete() {
          mixedCalls += 1;
          if (mixedCalls === 1) {
            throw Object.assign(incompleteStreamError("OpenAI"), { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }), connectionLost: true, incompleteStream: false });
          }
          throw incompleteStreamError("OpenAI");
        },
      },
      model: "m",
      cwd: dir,
      env: { ...process.env, XDG_CACHE_HOME: join(dir, "cache") },
      persistSession: false,
      finishGuard: false,
      networkRetry: { delaysMs: [0] },
    });
    await assert.rejects(mixedAgent.runTurn("go"), /stream ended/);
    assert.equal(mixedCalls, 2, "alternating connectionLost + EOF must share retry budget");

    // 2. Wrapped HTTP 401/403 never retries
    let authCalls = 0;
    const authAgent = new GaussAgent({
      provider: {
        name: "openai",
        async complete() {
          authCalls += 1;
          throw Object.assign(incompleteStreamError("OpenAI"), { cause: Object.assign(new Error("denied"), { status: 401 }) });
        },
      },
      model: "m",
      cwd: dir,
      env: { ...process.env, XDG_CACHE_HOME: join(dir, "cache") },
      persistSession: false,
      finishGuard: false,
      networkRetry: { delaysMs: [0, 0] },
    });
    await assert.rejects(authAgent.runTurn("go"));
    assert.equal(authCalls, 1, "wrapped HTTP 401 must never retry");

    // 3. Zero-token SUCCESS/OK 200 not rejected; multiline trailing 500 IS rejected
    assert.equal(detectAgyErrorBanner("⚠ SUCCESS (code 200): all checks passed", { stepTokens: 0 }), null);
    assert.equal(detectAgyErrorBanner("⚠ OK (code 200): done", { stepTokens: 0 }), null);
    const trailingMulti = detectAgyErrorBanner("Draft text\n⚠ INTERNAL (code 500): failed\n\nTrace: xyz", { stepTokens: 100 });
    assert.equal(trailingMulti?.status, 500);

    // 4. Full prompt stays <= 120k even with 119,980-char assistant message + now, and 24-call group never emits orphan results
    const bigSingle = buildAgyPrompt([
      { role: "user", content: [{ type: "text", text: "goal" }] },
      { role: "assistant", content: [{ type: "text", text: "A".repeat(119_980) }] },
      { role: "user", content: [{ type: "text", text: "follow-up" }] },
    ], 0);
    assert.ok(bigSingle.length <= 120_000, `full prompt exceeded 120k: ${bigSingle.length}`);

    const giantGroupMsgs = [
      { role: "user", content: [{ type: "text", text: "goal" }] },
      {
        role: "assistant",
        content: Array.from({ length: 24 }, (_, i) => ({ type: "tool_use", id: `g${i}`, name: "bash", input: { command: `cmd_${i}` } })),
      },
      ...Array.from({ length: 24 }, (_, i) => ({ role: "tool", tool_use_id: `g${i}`, name: "bash", content: "R".repeat(6000) })),
      { role: "user", content: [{ type: "text", text: "next" }] },
    ];
    const giantPrompt = buildAgyPrompt(giantGroupMsgs, 0);
    assert.ok(giantPrompt.length <= 120_000, `giant group prompt exceeded 120k: ${giantPrompt.length}`);
    assert.match(giantPrompt, /Assistant called bash/, "compacted tool group must keep its Assistant called lines");

    // 5. Invalid finish-guard wait evidence rejected
    assert.equal(isExternalBlocker("external wait for 0 seconds"), false);
    assert.equal(isExternalBlocker("cooldown -5s"), false);
    assert.equal(isExternalBlocker("detached job PID 0"), false);
    assert.equal(isExternalBlocker("no cooldown for 10s"), false);
    assert.equal(isExternalBlocker("rate limited until 99:99"), false);

    // 6. Early returns obey strict maxOutputBytes
    const badArgs = await runBashTool({ command: "echo hi", timeout_s: -1 }, { cwd: dir, maxOutputBytes: 40 });
    assert.ok(Buffer.byteLength(badArgs.output, "utf8") <= 40);
    const ac = new AbortController();
    ac.abort();
    const cancelled = await runBashTool({ command: "echo hi" }, { cwd: dir, signal: ac.signal, maxOutputBytes: 4 });
    assert.ok(Buffer.byteLength(cancelled.output, "utf8") <= 4);

    // 7. Width-19 multi-command timers stay intact & tool deadline footer handled
    assert.equal(
      errorLine("partial\n[timeout 120s · killed · 120.00s]\n[tool deadline 120s: command exceeded...]"),
      "timed out after 120s",
    );
    const vt = new VirtualTerm(19, 20);
    const { input, output } = makeTtyPair(vt);
    const tui = new GaussTui({ input, output, color: false, live: true });
    tui.start({ model: "m", effort: "high" });
    tui.toolStart({ id: "a", name: "bash", command: "echo long-command-a" });
    tui.toolStart({ id: "b", name: "bash", command: "echo long-command-b" });
    tui.burst.calls[0].started = Date.now() - 61_000;
    tui.burst.calls[1].started = Date.now() - 662_000;
    const w19 = plain(tui.burstRows(tui.burst, true, 19)).join("\n");
    assert.match(w19, /1m 1s/, `width 19 must keep 1m 1s timer:\n${w19}`);
    assert.match(w19, /11m 2s/, `width 19 must keep 11m 2s timer:\n${w19}`);
    tui.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("round-3 sign-off checks: bare OK/SUCCESS 200, leading OK + trailing 500, huge current prompt cap, mid-run abort cap, meter byte cap, beforeToolCall timedOut:false, invalid calendar date", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-r3-"));
  try {
    // 1. Bare OK/SUCCESS (code 200) without colon not rejected; leading OK + trailing 500 IS rejected
    assert.equal(detectAgyErrorBanner("⚠ OK (code 200)", { stepTokens: 0 }), null);
    assert.equal(detectAgyErrorBanner("⚠ SUCCESS (code 200)", { stepTokens: 0 }), null);
    const masked = detectAgyErrorBanner("⚠ OK (code 200)\n\n⚠ INTERNAL (code 500): crash\n\nmore info", { stepTokens: 50 });
    assert.equal(masked?.status, 500);
    const maskedSingleNl = detectAgyErrorBanner("⚠ OK (code 200)\n⚠ INTERNAL (code 500): crash", { stepTokens: 0 });
    assert.equal(maskedSingleNl?.status, 500);

    // 2. 119,980-char current user message with short history does not exceed 120,000
    const hugeNow = buildAgyPrompt([
      { role: "user", content: [{ type: "text", text: "old" }] },
      { role: "assistant", content: [{ type: "text", text: "ok" }] },
      { role: "user", content: [{ type: "text", text: "U".repeat(119_980) }] },
    ], 0);
    assert.ok(hugeNow.length <= 120_000, `huge current user message prompt exceeded 120k: ${hugeNow.length}`);

    // 3. Mid-execution abort obeys maxOutputBytes: 4
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 40);
    const midAbort = await runBashTool({ command: "sleep 5" }, { cwd: dir, signal: ac.signal, maxOutputBytes: 4 });
    assert.ok(Buffer.byteLength(midAbort.output, "utf8") <= 4, `mid-abort exceeded 4B: ${midAbort.output}`);

    // 4. Provider maxToolOutputBytes: 256 respected even when meter is enabled + beforeToolCall preserves timedOut: false
    const toolEnds = [];
    let toolContentSent = "";
    let step = 0;
    const prov = {
      name: "fake-cap",
      maxToolOutputBytes: 256,
      async complete({ messages }) {
        step += 1;
        if (step === 1) {
          return {
            content: [{ type: "tool_use", id: "x1", name: "bash", input: { command: "echo '[timeout 10s · killed · 10.00s]'; echo real_fail; exit 1" } }],
            stopReason: "tool_use",
            usage: { input: 10, output: 5 },
          };
        }
        toolContentSent = messages.find((m) => m.role === "tool")?.content || "";
        return { content: [{ type: "text", text: "done" }], stopReason: "end_turn", usage: { input: 10, output: 5 } };
      },
    };
    const agent = new GaussAgent({
      provider: prov,
      model: "m",
      cwd: dir,
      env: { ...process.env, XDG_CACHE_HOME: join(dir, "cache") },
      persistSession: false,
      finishGuard: false,
      meter: true,
      beforeToolCall: async () => ({ allow: true }),
      onEvent: (ev) => { if (ev.type === "tool_end") toolEnds.push(ev); },
    });
    await agent.runTurn("run");
    assert.ok(Buffer.byteLength(toolContentSent, "utf8") <= 256, `tool content with meter exceeded 256B: ${Buffer.byteLength(toolContentSent, "utf8")}`);
    assert.equal(toolEnds[0]?.timedOut, false, "beforeToolCall path must preserve timedOut: false");
    assert.equal(errorLine(toolEnds[0].output, { timedOut: toolEnds[0].timedOut }), "real_fail");
    await agent.close();

    // 5. Invalid calendar date 2027-02-31 rejected
    assert.equal(isExternalBlocker("External rate-limit wait until 2027-02-31"), false);
    assert.equal(isExternalBlocker("External rate-limit wait until 2027-02-28"), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
