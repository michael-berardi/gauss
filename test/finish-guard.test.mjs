import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FINISH_GUARD_MARK,
  GAUSS_FINISH_GUARD,
  GaussAgent,
  finishGuardSettings,
  finishVerdict,
  isErrorTurn,
  isExternalBlocker,
  isOperatorStop,
  isProviderErrorBanner,
  openTodos,
  openWorkPhrases,
  todosOfPhases,
  usageTokensOf,
} from "../src/index.js";
import { parseArgs } from "../src/cli.js";
import { loadConfig } from "../src/config.js";

const USAGE = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 };
const ZERO_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const OPEN_TEXT = "I haven't fixed the parser yet.";
const CLEAN_TEXT = "All done and verified.";

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  delete env.GAUSS_FINISH_GUARD;
  return { ...env, ...extra };
}

/** Mock provider replaying a step list: {text} | {tool, input} | {content, ...} | fn(ctx). */
function seqProvider(steps) {
  const seen = [];
  let calls = 0;
  return {
    name: "mock-finish-guard",
    seen,
    get calls() { return calls; },
    async complete({ messages }) {
      seen.push(messages);
      const step = steps[Math.min(calls, steps.length - 1)];
      calls += 1;
      const r = typeof step === "function" ? step({ messages, call: calls }) : step;
      if (r.tool) {
        return { content: [{ type: "tool_use", id: `t${calls}`, name: r.tool, input: r.input || {} }], stopReason: "tool_use", usage: r.usage || USAGE };
      }
      if (r.content) {
        return { content: r.content, stopReason: r.stopReason || "end_turn", usage: r.usage ?? USAGE, ...(r.extra || {}) };
      }
      return { content: [{ type: "text", text: r.text || "" }], stopReason: r.stopReason || "end_turn", usage: r.usage ?? USAGE, ...(r.extra || {}) };
    },
  };
}

function makeAgent(provider, opts = {}) {
  const scratch = mkdtempSync(join(tmpdir(), "gauss-finish-guard-"));
  const events = [];
  const agent = new GaussAgent({
    provider,
    model: "mock-1",
    cwd: scratch,
    sessionDir: join(scratch, "ghost-session"),
    persistSession: false,
    workspaceHeader: false,
    meter: false,
    env: cleanEnv(),
    onEvent: (ev) => events.push(ev),
    ...opts,
  });
  return { agent, events, cleanup: () => rmSync(scratch, { recursive: true, force: true }) };
}

const guardEvents = (events) => events.filter((e) => e.type === "finish_guard");

// ---------------------------------------------------------------- unit: phrases

test("openWorkPhrases detects unfinished-work wording and strips code/quotes", () => {
  assert.ok(openWorkPhrases(OPEN_TEXT).length > 0);
  assert.ok(openWorkPhrases("Still not done: the build.").length > 0);
  assert.ok(openWorkPhrases("Remaining items: fix the README").length > 0);
  assert.ok(openWorkPhrases("**Next:** I'll add the tests").length > 0);
  assert.deepEqual(openWorkPhrases(CLEAN_TEXT), []);
  // Cited/shown words are not the reply's own report.
  assert.deepEqual(openWorkPhrases("```\nstill not done\n```\nAll verified."), []);
  assert.deepEqual(openWorkPhrases('The string "still not done" is a phrase. Done.'), []);
  assert.deepEqual(openWorkPhrases(""), []);
});

test("openWorkPhrases scans only the 32k tail of a long reply", () => {
  const padded = `${OPEN_TEXT} ${"x".repeat(33_000)} trailing clean text`;
  assert.deepEqual(openWorkPhrases(padded), []);
  const tailOpen = `${"x".repeat(33_000)} ${OPEN_TEXT}`;
  assert.ok(openWorkPhrases(tailOpen).length > 0);
});

// ------------------------------------------------------------- unit: todos/blockers

test("openTodos keeps pending/blocked open and closes done or externally blocked", () => {
  const items = [
    { content: "a", status: "pending" },
    { content: "b", status: "in_progress" },
    { content: "c", status: "done" },
    { content: "d", status: "completed" },
    { content: "e", status: "dropped" },
    { content: "f", status: "cancelled" },
    { content: "g", status: "blocked", blockedReason: "circular import in module x" },
    { content: "h", status: "blocked", blockedReason: "waiting for a 2FA code" },
  ];
  assert.deepEqual(openTodos(items).map((i) => i.content), ["a", "b", "g"]);
  assert.deepEqual(openTodos([]), []);
  assert.deepEqual(openTodos(undefined), []);
});

test("isExternalBlocker recognizes real external blockers only", () => {
  for (const text of [
    "needs a 2FA code",
    "missing API key for the deploy",
    "credential expired, please log in again",
    "waiting on payment / spend approval",
    "needs legal sign-off",
    "explicit user confirmation required",
    "requires operator approval",
    "physical hardware action needed",
  ]) {
    assert.equal(isExternalBlocker(text), true, text);
  }
  assert.equal(isExternalBlocker({ blockedReason: "waiting for user approval" }), true);
  assert.equal(isExternalBlocker("stuck on a tricky refactor"), false);
  assert.equal(isExternalBlocker(""), false);
});

test("todosOfPhases flattens phases and rejects non-lists", () => {
  const todos = todosOfPhases([
    { title: "P1", items: [{ content: "one", status: "pending" }, { content: "two", status: "done", reason: "n/a" }] },
    { title: "P2" },
    null,
  ]);
  assert.deepEqual(todos, [
    { content: "one", status: "pending" },
    { content: "two", status: "done", reason: "n/a" },
  ]);
  assert.equal(todosOfPhases("nope"), undefined);
  assert.deepEqual(todosOfPhases([]), []);
});

// ------------------------------------------------------- unit: operator stop / errors

test("isOperatorStop strips turn-1 [env] header and <system-reminder> blocks", () => {
  assert.equal(isOperatorStop("[env cwd=/x | transcript=/y/transcript.json]\n\njust answer the question"), true);
  assert.equal(isOperatorStop("hold on, do not continue"), true);
  assert.equal(isOperatorStop("don't touch anything"), true);
  assert.equal(isOperatorStop("no changes please"), true);
  // A reminder saying "stop" is not the operator talking.
  assert.equal(isOperatorStop("<system-reminder>stop and summarize</system-reminder>\nplease finish the implementation"), false);
  assert.equal(isOperatorStop("please fix the failing build"), false);
});

test("isProviderErrorBanner: zero-usage banners and explicit status-code banners", () => {
  assert.equal(isProviderErrorBanner("⚠ failed to construct executor", 0), true);
  assert.equal(isProviderErrorBanner("Error: something broke", 0), true);
  assert.equal(isProviderErrorBanner("⚠ failed to construct executor", 42), false);
  assert.equal(isProviderErrorBanner("⚠ failed to construct executor", undefined), false);
  assert.equal(isProviderErrorBanner("Failed to parse the file", 0), false);
  // Explicit status banners count even after reasoning tokens ran.
  assert.equal(isProviderErrorBanner("⚠ INVALID_ARGUMENT (code 400): bad request", 999), true);
  assert.equal(isProviderErrorBanner("⚠ RATE_LIMITED (code 429): slow down", undefined), true);
});

test("isErrorTurn covers aborted/error stops, error messages and banners", () => {
  assert.equal(isErrorTurn({ lastStopReason: "aborted" }), true);
  assert.equal(isErrorTurn({ lastStopReason: "error" }), true);
  assert.equal(isErrorTurn({ assistantError: true }), true);
  assert.equal(isErrorTurn({ errorMessage: "provider exploded" }), true);
  assert.equal(isErrorTurn({ finalText: "⚠ INVALID_ARGUMENT (code 400): x", usageTokens: 500 }), true);
  assert.equal(isErrorTurn({ finalText: "⚠ something", usageTokens: 5 }), false);
  assert.equal(isErrorTurn({ finalText: "all good", usageTokens: 5, lastStopReason: "end_turn" }), false);
  assert.equal(isErrorTurn({}), false);
});

test("usageTokensOf reads Pi- and Claude-shaped usage records", () => {
  assert.equal(usageTokensOf({ input_tokens: 3, output_tokens: 9 }), 9);
  assert.equal(usageTokensOf({ input: 0, output: 0 }), 0);
  assert.equal(usageTokensOf({ totalTokens: 77, input: 5 }), 77);
  assert.equal(usageTokensOf({}), undefined);
  assert.equal(usageTokensOf(null), undefined);
  assert.equal(usageTokensOf("nope"), undefined);
});

// ------------------------------------------------------------ unit: settings/verdict

test("finishGuardSettings defaults on, caps pushes, and honors env/config opt-outs", () => {
  assert.equal(GAUSS_FINISH_GUARD, "GAUSS_FINISH_GUARD");
  assert.equal(FINISH_GUARD_MARK, "FINISH GUARD");
  const def = finishGuardSettings(undefined, cleanEnv());
  assert.equal(def.enabled, true);
  assert.equal(def.maxPushes, 3);
  assert.ok(def.message.length > 0);

  for (const off of ["0", "false", "off", "no", " OFF "]) {
    assert.equal(finishGuardSettings(undefined, cleanEnv({ GAUSS_FINISH_GUARD: off })).enabled, false, off);
  }
  assert.equal(finishGuardSettings(undefined, cleanEnv({ GAUSS_FINISH_GUARD: "1" })).enabled, true);

  assert.equal(finishGuardSettings(false, cleanEnv()).enabled, false);
  assert.equal(finishGuardSettings({ enabled: false }, cleanEnv()).enabled, false);
  assert.equal(finishGuardSettings({ finishGuard: false }, cleanEnv()).enabled, false);
  assert.equal(finishGuardSettings({ maxPushes: 99 }, cleanEnv()).maxPushes, 20);
  assert.equal(finishGuardSettings({ maxPushes: 0 }, cleanEnv()).maxPushes, 0);
  assert.equal(finishGuardSettings({ message: "  keep going  " }, cleanEnv()).message, "keep going");
  // Env wins over an explicit opt-in object too.
  assert.equal(finishGuardSettings({ enabled: true }, cleanEnv({ GAUSS_FINISH_GUARD: "0" })).enabled, false);
});

test("finishGuardSettings reads a settings file path", () => {
  const scratch = mkdtempSync(join(tmpdir(), "gauss-fg-settings-"));
  try {
    const file = join(scratch, "config.json");
    writeFileSync(file, JSON.stringify({ finishGuard: { maxPushes: 5, message: "again" } }));
    const fromFile = finishGuardSettings(file, cleanEnv());
    assert.equal(fromFile.maxPushes, 5);
    assert.equal(fromFile.message, "again");
    // Missing file keeps defaults.
    assert.equal(finishGuardSettings(join(scratch, "missing.json"), cleanEnv()).maxPushes, 3);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("finishVerdict blocks phrases/open todos, passes clean/stop/error/cap", () => {
  const base = { todos: [], finalText: CLEAN_TEXT, lastUserText: "fix it", continuations: 0 };
  assert.equal(finishVerdict(base).block, false);

  const byPhrase = finishVerdict({ ...base, finalText: OPEN_TEXT });
  assert.equal(byPhrase.block, true);
  assert.match(byPhrase.reason, /FINISH GUARD/);

  const byTodo = finishVerdict({ ...base, todos: [{ content: "write tests", status: "pending" }] });
  assert.equal(byTodo.block, true);
  assert.match(byTodo.reason, /write tests/);

  // Externally blocked todos do not block.
  assert.equal(finishVerdict({ ...base, todos: [{ content: "x", status: "blocked", reason: "needs a password reset link" }] }).block, false);

  // Operator stop passes even with open work.
  assert.equal(finishVerdict({ ...base, finalText: OPEN_TEXT, lastUserText: "just answer, don't do anything" }).block, false);

  // Error turns pass.
  assert.equal(finishVerdict({ ...base, finalText: OPEN_TEXT, lastStopReason: "error" }).block, false);
  assert.equal(finishVerdict({ ...base, finalText: OPEN_TEXT, lastStopReason: "aborted" }).block, false);
  assert.equal(finishVerdict({ ...base, finalText: "⚠ INVALID_ARGUMENT (code 400): nope", usageTokens: 1234 }).block, false);

  // Cap reached passes.
  const capped = finishVerdict({ ...base, finalText: OPEN_TEXT, continuations: 3 });
  assert.equal(capped.block, false);
  assert.match(capped.reason, /push cap/);
  assert.equal(finishVerdict({ ...base, finalText: OPEN_TEXT, continuations: 0, maxPushes: 0 }).block, false);
});

test("loadConfig surfaces finishGuard from config.json, env opt-out wins", () => {
  const scratch = mkdtempSync(join(tmpdir(), "gauss-fg-config-"));
  try {
    const cfgDir = join(scratch, ".config", "gauss");
    writeFileSync(join(scratch, "placeholder"), "");
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(join(cfgDir, "config.json"), JSON.stringify({ finishGuard: { maxPushes: 7 } }));
    const env = cleanEnv({ GAUSS_CONFIG_DIR: cfgDir });
    const cfg = loadConfig(env);
    assert.equal(cfg.finishGuard.enabled, true);
    assert.equal(cfg.finishGuard.maxPushes, 7);

    writeFileSync(join(cfgDir, "config.json"), JSON.stringify({ finishGuard: false }));
    assert.equal(loadConfig(env).finishGuard.enabled, false);

    writeFileSync(join(cfgDir, "config.json"), JSON.stringify({ finishGuard: { enabled: true } }));
    assert.equal(loadConfig(cleanEnv({ GAUSS_CONFIG_DIR: cfgDir, GAUSS_FINISH_GUARD: "off" })).finishGuard.enabled, false);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- integration

test("clean completion passes through with no push and no event", async () => {
  const provider = seqProvider([{ text: CLEAN_TEXT }]);
  const { agent, events, cleanup } = makeAgent(provider);
  try {
    const out = await agent.runTurn("fix it");
    assert.equal(provider.calls, 1);
    assert.equal(out.text, CLEAN_TEXT);
    assert.equal(out.finishGuardPushes, 0);
    assert.equal(guardEvents(events).length, 0);
  } finally { cleanup(); }
});

test("open-work phrase in the final reply pushes once, then clean pass ends", async () => {
  const provider = seqProvider([{ text: OPEN_TEXT }, { text: CLEAN_TEXT }]);
  const { agent, events, cleanup } = makeAgent(provider);
  try {
    const out = await agent.runTurn("fix the parser");
    assert.equal(provider.calls, 2);
    assert.equal(out.text, CLEAN_TEXT);
    assert.equal(out.finishGuardPushes, 1);
    assert.equal(agent.finishGuardPushes, 1);
    const evs = guardEvents(events);
    assert.equal(evs.length, 1);
    assert.equal(evs[0].pushes, 1);
    assert.match(evs[0].reason, /FINISH GUARD/);
    // The second model call saw the guard note queued via pendingNotes.
    assert.match(JSON.stringify(provider.seen[1]), /FINISH GUARD/);
    assert.match(JSON.stringify(provider.seen[1]), /haven't fixed/i);
  } finally { cleanup(); }
});

test("open todos from a custom todo tool (details.state.phases) push until completed", async () => {
  let todoCalls = 0;
  const tools = [{
    name: "todo",
    description: "todo tool",
    parameters: { type: "object", properties: {} },
    async execute() {
      todoCalls += 1;
      const status = todoCalls === 1 ? "pending" : "completed";
      return {
        output: "todos updated",
        details: { state: { phases: [{ title: "Plan", items: [{ content: "write the fix", status }] }] } },
      };
    },
  }];
  const provider = seqProvider([
    { tool: "todo" },
    { text: CLEAN_TEXT },
    { tool: "todo" },
    { text: CLEAN_TEXT },
  ]);
  const { agent, events, cleanup } = makeAgent(provider, { tools });
  try {
    const out = await agent.runTurn("do the work");
    assert.equal(provider.calls, 4);
    assert.equal(out.finishGuardPushes, 1);
    assert.match(guardEvents(events)[0].reason, /write the fix/);
  } finally { cleanup(); }
});

test("open todos from a custom todo tool (details.todos) push", async () => {
  let todoCalls = 0;
  const tools = [{
    name: "todo",
    description: "todo tool",
    parameters: { type: "object", properties: {} },
    async execute() {
      todoCalls += 1;
      return { output: "ok", details: { todos: [{ content: "ship it", status: todoCalls === 1 ? "in_progress" : "done" }] } };
    },
  }];
  const provider = seqProvider([{ tool: "todo" }, { text: CLEAN_TEXT }, { tool: "todo" }, { text: CLEAN_TEXT }]);
  const { agent, events, cleanup } = makeAgent(provider, { tools });
  try {
    const out = await agent.runTurn("ship it");
    assert.equal(provider.calls, 4);
    assert.equal(out.finishGuardPushes, 1);
    assert.match(guardEvents(events)[0].reason, /ship it/);
  } finally { cleanup(); }
});

test("open todos from assistant TodoWrite tool inputs push until completed", async () => {
  const tools = [{
    name: "TodoWrite",
    description: "write todos",
    parameters: { type: "object", properties: { todos: { type: "array" } } },
    async execute() { return { output: "ok" }; },
  }];
  const provider = seqProvider([
    { tool: "TodoWrite", input: { todos: [{ content: "add tests", status: "pending", activeForm: "adding tests" }] } },
    { text: CLEAN_TEXT },
    { tool: "TodoWrite", input: { todos: [{ content: "add tests", status: "completed" }] } },
    { text: CLEAN_TEXT },
  ]);
  const { agent, events, cleanup } = makeAgent(provider, { tools });
  try {
    const out = await agent.runTurn("add tests");
    assert.equal(provider.calls, 4);
    assert.equal(out.finishGuardPushes, 1);
    assert.match(guardEvents(events)[0].reason, /add tests/);
  } finally { cleanup(); }
});

test("host getTodos() callback drives the guard (open, then done)", async () => {
  const queue = [
    [{ content: "host task", status: "pending" }],
    [{ content: "host task", status: "completed" }],
  ];
  const provider = seqProvider([{ text: CLEAN_TEXT }, { text: CLEAN_TEXT }]);
  const { agent, events, cleanup } = makeAgent(provider, { getTodos: () => queue.shift() || [] });
  try {
    const out = await agent.runTurn("do the host task");
    assert.equal(provider.calls, 2);
    assert.equal(out.finishGuardPushes, 1);
    assert.match(guardEvents(events)[0].reason, /host task/);
  } finally { cleanup(); }
});

test("external blocker todos pass through without a push", async () => {
  const provider = seqProvider([{ text: "I need a 2FA code to proceed." }]);
  const { agent, events, cleanup } = makeAgent(provider, {
    getTodos: () => [{ content: "deploy", status: "blocked", blockedReason: "waiting for 2FA code from operator" }],
  });
  try {
    const out = await agent.runTurn("deploy it");
    assert.equal(provider.calls, 1);
    assert.equal(out.finishGuardPushes, 0);
    assert.equal(guardEvents(events).length, 0);
  } finally { cleanup(); }
});

test("operator stop / just-answer prompts pass through even with open phrases", async () => {
  const provider = seqProvider([{ text: OPEN_TEXT }]);
  const { agent, events, cleanup } = makeAgent(provider);
  try {
    const out = await agent.runTurn("just answer the question, don't do anything else");
    assert.equal(provider.calls, 1);
    assert.equal(out.finishGuardPushes, 0);
    assert.equal(guardEvents(events).length, 0);
  } finally { cleanup(); }
});

test("error, aborted and 400-banner turns are never pushed on", async () => {
  const cases = [
    { text: OPEN_TEXT, stopReason: "error" },
    { text: OPEN_TEXT, stopReason: "aborted" },
    {
      content: [
        { type: "thinking", thinking: "hmm" },
        { type: "text", text: "⚠ INVALID_ARGUMENT (code 400): bad request — still not done" },
      ],
      usage: USAGE,
    },
    { text: "⚠ failed to construct executor: still not done", usage: ZERO_USAGE },
  ];
  for (const step of cases) {
    const provider = seqProvider([step]);
    const { agent, events, cleanup } = makeAgent(provider);
    try {
      const out = await agent.runTurn("fix it");
      assert.equal(provider.calls, 1, JSON.stringify(step));
      assert.equal(out.finishGuardPushes, 0);
      assert.equal(guardEvents(events).length, 0);
    } finally { cleanup(); }
  }
});

test("duplicate zero-usage identical reply after a push is not pushed again", async () => {
  const provider = seqProvider([
    { text: OPEN_TEXT, usage: USAGE },
    { text: OPEN_TEXT, usage: ZERO_USAGE },
    { text: OPEN_TEXT, usage: ZERO_USAGE },
  ]);
  const { agent, events, cleanup } = makeAgent(provider);
  try {
    const out = await agent.runTurn("fix it");
    assert.equal(provider.calls, 2);
    assert.equal(out.finishGuardPushes, 1);
    assert.equal(guardEvents(events).length, 1);
  } finally { cleanup(); }
});

test("maxPushes cap ends the turn anyway (integration)", async () => {
  const provider = seqProvider([
    { text: `${OPEN_TEXT} (attempt 1)` },
    { text: `${OPEN_TEXT} (attempt 2)` },
    { text: `${OPEN_TEXT} (attempt 3)` },
    { text: `${OPEN_TEXT} (attempt 4)` },
  ]);
  const { agent, events, cleanup } = makeAgent(provider, { finishGuard: { maxPushes: 2 } });
  try {
    const out = await agent.runTurn("fix it");
    assert.equal(provider.calls, 3);
    assert.equal(out.finishGuardPushes, 2);
    assert.equal(guardEvents(events).length, 2);
  } finally { cleanup(); }
});

test("maxPushes is also bounded by maxTurns", async () => {
  const provider = seqProvider([
    { text: `${OPEN_TEXT} (a)` },
    { text: `${OPEN_TEXT} (b)` },
    { text: `${OPEN_TEXT} (c)` },
  ]);
  const { agent, cleanup } = makeAgent(provider, { finishGuard: { maxPushes: 20 }, maxTurns: 2 });
  try {
    const out = await agent.runTurn("fix it");
    assert.equal(provider.calls, 2);
    assert.equal(out.maxTurnsReached, true);
    assert.equal(out.finishGuardPushes, 1);
  } finally { cleanup(); }
});

test("opt-outs: constructor false, env var, and custom message", async () => {
  // finishGuard: false
  {
    const provider = seqProvider([{ text: OPEN_TEXT }]);
    const { agent, cleanup } = makeAgent(provider, { finishGuard: false });
    try {
      const out = await agent.runTurn("fix it");
      assert.equal(provider.calls, 1);
      assert.equal(out.finishGuardPushes, 0);
    } finally { cleanup(); }
  }
  // GAUSS_FINISH_GUARD=0 via the agent env
  {
    const provider = seqProvider([{ text: OPEN_TEXT }]);
    const { agent, cleanup } = makeAgent(provider, { env: cleanEnv({ GAUSS_FINISH_GUARD: "0" }) });
    try {
      const out = await agent.runTurn("fix it");
      assert.equal(provider.calls, 1);
      assert.equal(out.finishGuardPushes, 0);
      assert.equal(agent.finishGuard.enabled, false);
    } finally { cleanup(); }
  }
  // Custom message reaches the pushed note.
  {
    const provider = seqProvider([{ text: OPEN_TEXT }, { text: CLEAN_TEXT }]);
    const { agent, events, cleanup } = makeAgent(provider, { finishGuard: { message: "CUSTOM PUSH — finish the job" } });
    try {
      await agent.runTurn("fix it");
      assert.match(guardEvents(events)[0].reason, /CUSTOM PUSH/);
    } finally { cleanup(); }
  }
});

test("CLI flags: --no-finish-guard and --finish-guard-max-pushes parse", () => {
  const off = parseArgs(["-p", "hi", "--no-finish-guard"]);
  assert.equal(off.finishGuard, false);

  const capped = parseArgs(["-p", "hi", "--finish-guard-max-pushes", "5"]);
  assert.equal(capped.finishGuardMaxPushes, 5);

  const zero = parseArgs(["-p", "hi", "--finish-guard-max-pushes", "0"]);
  assert.equal(zero.finishGuardMaxPushes, 0);

  const huge = parseArgs(["-p", "hi", "--finish-guard-max-pushes", "99"]);
  assert.equal(huge.finishGuardMaxPushes, 20);

  const bad = parseArgs(["-p", "hi", "--finish-guard-max-pushes", "banana"]);
  assert.equal(bad.finishGuardMaxPushes, null);

  const dflt = parseArgs(["-p", "hi"]);
  assert.equal(dflt.finishGuard, null);
  assert.equal(dflt.finishGuardMaxPushes, null);
});
