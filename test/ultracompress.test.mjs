import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
  BASE_SYSTEM_PROMPT,
  BASH_TOOL,
  GaussAgent,
  ULTRACOMPRESS_MARK,
  archivePathFor,
  buildVccBrief,
  compactOverflow,
  extractVccSections,
  mergeVccSections,
  parsePreviousVccBrief,
  recallMessages,
  recallSession,
} from "../src/index.js";
import { runContextCli } from "../src/context-cli.js";
import { runInteractive } from "../src/interactive.js";

const user = (text) => ({ role: "user", content: [{ type: "text", text }] });
const asst = (blocks) => ({ role: "assistant", content: blocks });
const toolRes = (id, content, opts = {}) => ({
  role: "tool",
  tool_use_id: id,
  name: opts.name || "bash",
  content,
  is_error: Boolean(opts.isError),
});

test("UltraCompress adds zero overhead to default system prompt and tool schema", () => {
  assert.doesNotMatch(BASE_SYSTEM_PROMPT, /ultracompress/i);
  assert.equal(BASH_TOOL.name, "bash");
  assert.deepEqual(Object.keys(BASH_TOOL.parameters.properties), ["command", "timeout_s"]);
});

test("UltraCompress VCC extracts files (bash + structured tools), commits, diagnostics, preferences, and rolling transcript", () => {
  const msgs = [
    user("Fix auth login bug. Never touch billing files."),
    asst([{ type: "tool_use", id: "t1", name: "bash", input: { command: "cat src/auth.js" } }]),
    toolRes("t1", "export function login() { return false; }"),
    asst([{ type: "tool_use", id: "t2", name: "edit", input: { file_path: "src/auth.js" } }]),
    toolRes("t2", "ok", { name: "edit" }),
    asst([{ type: "tool_use", id: "t3", name: "write_file", input: { path: "test/auth.test.mjs" } }]),
    toolRes("t3", "created", { name: "write_file" }),
    asst([{ type: "tool_use", id: "t4", name: "bash", input: { command: "npm test" } }]),
    toolRes("t4", "TypeError: Cannot read properties of undefined (reading 'token')\nexit code 1", { isError: true }),
    asst([{ type: "tool_use", id: "t5", name: "bash", input: { command: "git commit -m \"fix token check\"" } }]),
    toolRes("t5", "[main a1b2c3d] fix token check\n 1 file changed, 3 insertions(+)"),
  ];

  const sections = extractVccSections(msgs);
  assert.ok(sections.filesModified.includes("src/auth.js"));
  assert.ok(sections.filesCreated.includes("test/auth.test.mjs"));
  // Read file promoted to Modified is not duplicated in Read
  assert.ok(!sections.filesRead.includes("src/auth.js"));
  assert.ok(sections.commits.some((c) => c.includes("a1b2c3d") && c.includes("fix token check")));
  assert.ok(sections.keyFacts.some((f) => /TypeError/.test(f)));
  assert.ok(sections.preferences.some((p) => /Never touch billing/i.test(p)));

  const brief = buildVccBrief(msgs, { maxChars: 4000, recallHint: true });
  assert.ok(brief.text.startsWith(ULTRACOMPRESS_MARK));
  assert.match(brief.text, /\[Files And Changes\]/);
  assert.match(brief.text, /Modified: src\/auth\.js/);
  assert.match(brief.text, /Created: test\/auth\.test\.mjs/);
  assert.match(brief.text, /\[Commits\]/);
  assert.match(brief.text, /\[Key Facts\]/);
  assert.match(brief.text, /\[Transcript\]/);
  assert.match(brief.text, /gauss ctx recall/);

  // Structured round-trip merge across repeated compactions preserves sticky facts without bloat
  const parsed = parsePreviousVccBrief(brief.text);
  assert.ok(parsed);
  assert.ok(parsed.filesModified.includes("src/auth.js"));
  assert.ok(parsed.commits.some((c) => c.includes("a1b2c3d")));

  const merged = mergeVccSections(parsed, {
    goal: [],
    filesModified: ["src/session.js"],
    filesCreated: [],
    filesRead: ["src/auth.js"],
    commits: ["deadbeef add session tests"],
    preferences: [],
    keyFacts: ["ENOENT: missing fixture"],
    outstanding: [],
  });
  assert.deepEqual(merged.filesModified, ["src/auth.js", "src/session.js"]);
  assert.ok(!merged.filesRead.includes("src/auth.js"));
  assert.ok(merged.commits.some((c) => c.includes("a1b2c3d")));
  assert.ok(merged.commits.some((c) => c.includes("deadbeef")));
});

test("GaussAgent archives folded turns losslessly and supports BM25 recall (persisted + in-memory + CLI)", () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-uc-"));
  try {
    const msgs = [user("Initial task")];
    for (let i = 0; i < 20; i++) {
      const id = `c${i}`;
      const body = i === 3
        ? `prefix ${"filler ".repeat(120)} UNIQUE_DIAGNOSTIC_ZEBRA_991 failure in billing_adapter.js ${"filler ".repeat(120)}`
        : `routine step ${i} ${"payload ".repeat(150)}`;
      msgs.push(
        asst([{ type: "tool_use", id, name: "bash", input: { command: i === 3 ? "sed -i 's/a/b/' src/billing_adapter.js" : `echo step ${i}` } }]),
        toolRes(id, body, { isError: i === 3 }),
      );
    }

    // 1. Persisted session: Stage 2 archives to ultracompress-archive.jsonl (0600) and recalls losslessly
    const fakeProvider = { name: "fake", complete: async () => ({ content: [{ type: "text", text: "ok" }], usage: {} }) };
    const agent = new GaussAgent({
      provider: fakeProvider,
      model: "test-model",
      cwd: dir,
      sessionId: "uc-persisted",
      persistSession: true,
      env: { ...process.env, GAUSS_DATA_DIR: dir },
    });
    agent.transcript.messages = msgs;
    const comp = agent.compactNow({ targetTokens: 900 });
    assert.equal(comp.stage, 2);
    assert.equal(comp.engine, "ultracompress");
    assert.ok(comp.savedChars > 5000);
    assert.match(agent.transcript.messages[1].content[0].text, /UltraCompress VCC/);
    assert.match(agent.transcript.messages[1].content[0].text, /gauss ctx recall/);

    const archiveFile = archivePathFor(agent.sessionDir);
    assert.equal(existsSync(archiveFile), true);
    assert.equal(statSync(archiveFile).mode & 0o777, 0o600);

    // Raw detail folded out of live transcript is still retrievable via agent.recall() and gauss ctx recall
    assert.doesNotMatch(JSON.stringify(agent.transcript.messages), /UNIQUE_DIAGNOSTIC_ZEBRA_991/);
    const hit = agent.recall("UNIQUE_DIAGNOSTIC_ZEBRA_991 billing_adapter");
    assert.ok(hit.total >= 1);
    assert.equal(hit.hits[0].source, "archive");
    assert.match(hit.hits[0].snippet, /UNIQUE_DIAGNOSTIC_ZEBRA_991/);

    const cliRecall = runContextCli(["recall", "UNIQUE_DIAGNOSTIC_ZEBRA_991", "--file", agent.transcript.file]);
    assert.equal(cliRecall.exitCode, 0);
    assert.match(cliRecall.output, /UNIQUE_DIAGNOSTIC_ZEBRA_991/);
    assert.match(cliRecall.output, /\[archive#/);

    // Regex & role filtering
    const rxRes = recallSession(agent.transcript.file, "ZEBRA_\\d+", { regex: true, role: "tool" });
    assert.equal(rxRes.total, 1);

    // 2. In-memory mode (persistSession: false): archives in RAM without touching disk
    const memAgent = new GaussAgent({
      provider: fakeProvider,
      model: "test-model",
      cwd: dir,
      persistSession: false,
      env: { ...process.env, GAUSS_DATA_DIR: join(dir, "never-created") },
    });
    memAgent.transcript.messages = msgs;
    const memComp = memAgent.compactNow({ targetTokens: 900 });
    assert.equal(memComp.stage, 2);
    assert.equal(existsSync(join(dir, "never-created")), false, "in-memory compaction must not write to disk");
    assert.doesNotMatch(memAgent.transcript.messages[1].content[0].text, /gauss ctx recall/);
    const memHit = memAgent.recall("UNIQUE_DIAGNOSTIC_ZEBRA_991");
    assert.ok(memHit.total >= 1);
    assert.equal(memHit.hits[0].source, "archive");

    // 3. gauss ctx compact CLI command
    const cliDir = join(dir, "cli-compact");
    const cliTranscript = join(cliDir, "transcript.json");
    writeFileSync(join(dir, "t.json"), JSON.stringify({ version: 1, messages: msgs }));
    const cliComp = runContextCli(["compact", "--target", "900", "--file", join(dir, "t.json")]);
    assert.equal(cliComp.exitCode, 0);
    assert.match(cliComp.output, /UltraCompress/);
    assert.equal(existsSync(join(dir, "ultracompress-archive.jsonl")), true);
    void cliTranscript;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("BM25 recall centers excerpt on rarest matched term", () => {
  const common = "common ".repeat(300);
  const entries = [
    { source: "archive", message: toolRes("1", `${common} needle_rare_xyz ${common}`) },
    { source: "archive", message: toolRes("2", common) },
    { source: "archive", message: toolRes("3", common) },
  ];
  const res = recallMessages(entries, "common needle_rare_xyz", { snippetChars: 120 });
  assert.equal(res.hits.length, 3);
  assert.match(res.hits[0].snippet, /needle_rare_xyz/);
});

test("interactive TUI injects mid-turn messages immediately via agent.steer() instead of queueing until turn ends", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  input.isTTY = true;
  input.setRawMode = () => {};
  output.isTTY = true;
  output.columns = 80;
  output.rows = 24;
  let rendered = "";
  output.on("data", (d) => { rendered += d.toString("utf8"); });

  let step = 0;
  let releaseTool;
  const toolStarted = new Promise((r) => { releaseTool = r; });
  let finishTool;
  const toolGate = new Promise((r) => { finishTool = r; });
  const seenPrompts = [];

  const provider = {
    name: "fake",
    async complete({ messages }) {
      step += 1;
      seenPrompts.push(messages.map((m) => ({ role: m.role, text: typeof m.content === "string" ? m.content : m.content.map((p) => p.text || p.type).join(" ") })));
      if (step === 1) {
        return {
          content: [{ type: "tool_use", id: "call_1", name: "slow_tool", input: {} }],
          usage: { input: 10, output: 10 },
          stopReason: "tool_use",
        };
      }
      return {
        content: [{ type: "text", text: "Handled your steering update right away." }],
        usage: { input: 20, output: 10 },
        stopReason: "end_turn",
      };
    },
  };

  const agent = new GaussAgent({
    provider,
    model: "test-model",
    cwd: tmpdir(),
    persistSession: false,
    tools: [{
      name: "slow_tool",
      description: "wait",
      parameters: { type: "object", properties: {} },
      async execute() {
        releaseTool();
        await toolGate;
        return { output: "tool done" };
      },
    }],
  });

  const session = runInteractive({ agent, opts: {}, input, output, env: { NO_COLOR: "1" } });

  // Submit first message -> triggers step 1 and parks inside slow_tool
  input.write("first request\r");
  await toolStarted;

  // Send a second message WHILE the turn is running — must be steered into the SAME turn, not queued!
  input.write("actually focus on X\r");
  await new Promise((r) => setTimeout(r, 30));
  finishTool();

  // Wait for step 2 to complete
  for (let i = 0; i < 60 && step < 2; i++) await new Promise((r) => setTimeout(r, 20));
  await new Promise((r) => setTimeout(r, 40));

  assert.equal(step, 2, "steered message must be handled inside the active turn on step 2");
  assert.ok(
    seenPrompts[1].some((m) => m.role === "user" && m.text.includes("actually focus on X")),
    `step 2 must receive the steered message immediately: ${JSON.stringify(seenPrompts[1])}`,
  );
  assert.doesNotMatch(rendered, /queued until turn ends/i);
  assert.doesNotMatch(rendered, /Message \(queued\)/i);

  input.write("/quit\r");
  await session;
});


function makeAutoCompressPriorHistory(topic, filePath, toolText) {
  return [
    { role: "user", content: [{ type: "text", text: topic }] },
    {
      role: "assistant",
      content: [
        { type: "text", text: `Inspecting ${filePath}` },
        { type: "tool_use", id: "t1", name: "bash", input: { command: `cat ${filePath}` } },
      ],
    },
    { role: "tool", tool_use_id: "t1", name: "bash", content: toolText.repeat(75) },
    { role: "assistant", content: [{ type: "text", text: `Fixed the issue in ${filePath}. ${toolText}` }] },
  ];
}

test("UltraCompress auto-compress matches tuned precision/recall across continuations and unrelated tasks", async () => {
  const { detectTopicShift } = await import("../src/ultracompress.js");
  const auth = makeAutoCompressPriorHistory(
    "Fix the OAuth2 refresh token expiry bug in ~/dev/acme-api/src/auth/oauth.ts where JWT sessions drop",
    "src/auth/oauth.ts",
    "export async function refreshOAuthToken(userId, jwtSecret) { /* src/auth/oauth.ts redis token store */ }\n",
  );
  const rust = makeAutoCompressPriorHistory(
    "Optimize the BM25 ranking loop in ~/dev/ultracompress/crates/ultracompress-core/src/recall.rs so cargo test passes",
    "crates/ultracompress-core/src/recall.rs",
    "fn score_bm25(tf: f64, df: usize, dl: usize) -> f64 { /* crates/ultracompress-core/src/recall.rs cargo clippy */ }\n",
  );

  const mustKeep = [
    [auth, "yes"],
    [auth, "now fix it properly"],
    [auth, "why did that fail in production?"],
    [auth, "also add logging when cookies are cleared"],
    [auth, "run all the unit tests and verify the build output cleanly"],
    [auth, "Write unit tests for src/auth/oauth.ts"],
    [auth, "Can refreshOAuthToken handle concurrent requests?"],
    [auth, "Add CSRF protection for cookie-based login endpoints"],
    [auth, "Now check if rate limiting breaks login retries"],
    [rust, "Tune BM25 k1 and b parameters for multi-term queries"],
    [rust, "Fix all cargo clippy warnings in ultracompress-core"],
  ];
  for (const [hist, prompt] of mustKeep) {
    const dec = detectTopicShift(hist, prompt);
    assert.equal(dec.shouldCompress, false, `unexpected compression for "${prompt}": ${JSON.stringify(dec)}`);
  }

  const mustCompress = [
    [auth, "Write a Python script to parse monthly sales CSV files and plot a Matplotlib histogram"],
    [auth, "Write a PostgreSQL query using window functions to deduplicate customer email addresses"],
    [auth, "Fix this Python traceback:\n```\nKeyError: 'invoice_total' in pandas dataframe groupby aggregation\n```"],
    [auth, "In ~/dev/northstar-docs/src/pages/visas.astro update the residency requirements table"],
    [auth, "Forget auth.ts, let's switch to writing a PostgreSQL migration for inventory warehouses"],
    [rust, "Create a SwiftUI photo gallery grid with lazy loading and pinch-to-zoom gestures for iOS 18"],
    [rust, "Give me an ffmpeg command to crop a 4K MOV video to 9:16 vertical aspect ratio and burn SRT subtitles"],
  ];
  for (const [hist, prompt] of mustCompress) {
    const dec = detectTopicShift(hist, prompt);
    assert.equal(dec.shouldCompress, true, `missed compression for "${prompt}": ${JSON.stringify(dec)}`);
  }
});

test("GaussAgent auto-compresses prior unrelated context, archives for recall, and resets stateful provider", async () => {
  const { GaussAgent } = await import("../src/agent.js");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");

  const dir = mkdtempSync(join(tmpdir(), "gauss-ac-"));
  try {
    const seenMessageCounts = [];
    let resetCount = 0;
    const hugeToolOutput =
      "export async function refreshOAuthToken(userId, jwtSecret) { /* src/auth/oauth.ts redis token store */ }\n".repeat(90);

    let turn = 0;
    const provider = {
      name: "mock-stateful",
      stateful: true,
      async reset() { resetCount += 1; },
      async close() { resetCount += 1; },
      async complete({ messages }) {
        seenMessageCounts.push(messages.length);
        turn += 1;
        if (turn === 1) {
          return {
            content: [
              { type: "text", text: "Checking src/auth/oauth.ts." },
              { type: "tool_use", id: "tc1", name: "bash", input: { command: "echo hi" } },
            ],
            stopReason: "tool_use",
            usage: { input: 200, output: 40 },
          };
        }
        if (turn === 2) {
          return {
            content: [{ type: "text", text: `Updated refreshOAuthToken in src/auth/oauth.ts. ${hugeToolOutput}` }],
            stopReason: "end_turn",
            usage: { input: 2500, output: 100 },
          };
        }
        return {
          content: [{ type: "text", text: "Done." }],
          stopReason: "end_turn",
          usage: { input: 300, output: 20 },
        };
      },
    };

    const events = [];
    const agent = new GaussAgent({
      provider,
      model: "mock-model",
      cwd: dir,
      sessionDir: join(dir, "session"),
      workspaceHeader: false,
      finishGuard: false,
      onEvent: (ev) => events.push(ev),
    });

    // Turn 1: auth task builds >2k tokens of context
    await agent.runTurn("Fix the OAuth2 refresh token expiry bug in src/auth/oauth.ts");
    assert.equal(resetCount, 0);

    // Turn 2: related follow-up MUST NOT auto-compress
    await agent.runTurn("Also add unit tests for refreshOAuthToken expiry");
    assert.equal(events.filter((e) => e.type === "compaction").length, 0);
    assert.equal(resetCount, 0);

    // Turn 3: unrelated task MUST auto-compress, archive raw turns, and reset stateful provider
    await agent.runTurn("Write a Python script to parse monthly sales CSV files and plot a Matplotlib histogram");
    const compEvents = events.filter((e) => e.type === "compaction");
    assert.equal(compEvents.length, 1);
    assert.equal(compEvents[0].reason, "unrelated_task");
    assert.equal(resetCount, 1);
    assert.equal(seenMessageCounts.at(-1), 2);
    const recalled = agent.recall("refreshOAuthToken");
    assert.ok(recalled.hits.length >= 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("agy transcript usage delta reads granular input/cacheRead/output and deduplicates step_index", async () => {
  const { readAgyTranscriptUsageDelta } = await import("../src/providers/agy/acp-session.js");
  const { mkdirSync, mkdtempSync, rmSync, writeFileSync, appendFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");

  const home = mkdtempSync(join(tmpdir(), "gauss-agy-usage-"));
  const sid = "12345678-1234-4123-8123-123456789abc";
  const logsDir = join(home, ".gemini", "antigravity-cli", "brain", sid, ".system_generated", "logs");
  mkdirSync(logsDir, { recursive: true });
  const tpath = join(logsDir, "transcript.jsonl");
  try {
    writeFileSync(
      tpath,
      [
        JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 1, input_tokens: 2000, cache_read_tokens: 38000, output_tokens: 150 }),
        JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 1, input_tokens: 2000, cache_read_tokens: 38000, output_tokens: 150 }),
      ].join("\n") + "\n",
    );
    const cursor = { offset: 0, seenSteps: new Set() };
    const u1 = readAgyTranscriptUsageDelta(sid, cursor, { HOME: home });
    assert.ok(u1);
    assert.equal(u1.input, 2000);
    assert.equal(u1.cacheRead, 38000);
    assert.equal(u1.output, 150);
    assert.equal(u1.contextTokens, 40150);

    // Re-reading without new lines returns null
    assert.equal(readAgyTranscriptUsageDelta(sid, cursor, { HOME: home }), null);

    // Appending step 2 returns only step 2 delta
    appendFileSync(
      tpath,
      JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 2, input_tokens: 1000, cache_read_tokens: 49000, output_tokens: 200 }) + "\n",
    );
    const u2 = readAgyTranscriptUsageDelta(sid, cursor, { HOME: home });
    assert.ok(u2);
    assert.equal(u2.input, 1000);
    assert.equal(u2.cacheRead, 49000);
    assert.equal(u2.output, 200);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("Gauss TUI footer renders session-cumulative cache percentage like Steak Pi", async () => {
  const { PassThrough } = await import("node:stream");
  const { GaussTui } = await import("../src/tui/app.js");
  const out = new PassThrough();
  out.columns = 120;
  const tui = new GaussTui({
    input: new PassThrough(),
    output: out,
    env: { NO_COLOR: "1" },
    model: {
      name: "gemini-4-hydrogen-low",
      effort: "low",
      usage: () => ({
        contextTokens: 50_000,
        contextWindow: 1_000_000,
        input: 5_000,
        output: 500,
        cacheRead: 95_000,
        cacheWrite: 0,
        cachedPct: 0, // even if last-step cachedPct is 0, cumulative cache ratio (95%) must show!
        costUsd: 0,
      }),
    },
    onSubmit() {},
    onInterrupt() {},
    onExit() {},
  });
  const rendered = tui.bandRows(120).map((row) => row.map(([t]) => t).join("")).join("\n");
  assert.match(rendered, /95% cache/);
});
