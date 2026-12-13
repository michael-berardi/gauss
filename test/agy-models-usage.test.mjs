import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acpEffortSelection,
  acpModelSelection,

} from "../src/providers/agy/acp-session.js";
import { createAgyProvider } from "../src/providers/agy/index.js";
import {
  groupAgyModels,
  parseAgyModels,
} from "../src/providers/agy/models.js";
import {
  formatAgyUsageMeters,
  parseAgyUsage,
} from "../src/providers/agy/usage.js";
import { GaussAgent } from "../src/agent.js";

const ROOT = process.cwd();
const MODELS_TEXT = [
  "gemini-4-neon-high\tGemini 4 Neon (High)",
  "gemini-4-neon-low\tGemini 4 Neon (Low)",
  "gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
  "gemini-pro-orchestrator\tOrchestrator (Carbon)",
  "claude-opus-5-5-high\tClaude Opus 5.5 (High)",
  "claude-opus-5-5-low\tClaude Opus 5.5 (Low)",
  "claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)",
].join("\n");

const USAGE_TEXT = [
  "Gemini Models\tWeekly Limit Remaining\t0%\t2026-12-12T21:51:55Z",
  "Gemini Models\tFive Hour Limit Remaining\tdisabled\t",
  "Claude and GPT models\tWeekly Limit Remaining\t100%\t2026-12-19T00:41:57Z",
  "Claude and GPT models\tFive Hour Limit Remaining\t99%\t2026-12-12T05:41:57Z",
].join("\n");

test("agy models catalog keeps base model and effort apart and marks Claude-via-Gemini names", () => {
  const entries = parseAgyModels(MODELS_TEXT);
  assert.equal(entries.length, 7);
  const opusHigh = entries.find((e) => e.id === "claude-opus-5-5-high");
  assert.equal(opusHigh.baseId, "claude-opus-5-5");
  assert.equal(opusHigh.effort, "high");
  assert.equal(opusHigh.viaGemini, true);
  assert.equal(opusHigh.displayName, "Claude Opus 5.5 (Gemini)");

  const neon = entries.find((e) => e.id === "gemini-4-neon-high");
  assert.equal(neon.baseId, "gemini-4-neon");
  assert.equal(neon.effort, "high");
  assert.equal(neon.viaGemini, false);
  assert.equal(neon.displayName, "Gemini 4 Neon");

  // "neon" is part of the orchestrator's base id, not an effort level
  const orch = entries.find((e) => e.id === "gemini-pro-orchestrator-neon");
  assert.equal(orch.baseId, "gemini-pro-orchestrator-neon");
  assert.equal(orch.effort, "");

  const groups = groupAgyModels(entries);
  const opus = groups.find((g) => g.baseId === "claude-opus-5-5");
  assert.deepEqual(opus.efforts, ["high", "low"]);
  assert.equal(opus.name, "Claude Opus 5.5 (Gemini)");
});

test("agy usage parses the subscription buckets into one separate Gemini meter", () => {
  const { meters } = parseAgyUsage(USAGE_TEXT);
  assert.equal(meters.length, 1);
  const meter = meters[0];
  assert.equal(meter.id, "gemini");
  assert.equal(meter.label, "Gemini");
  assert.equal(meter.source, "agy");
  assert.equal(meter.buckets.length, 2);

  const gem = meter.buckets.find((b) => b.label === "Gemini Models");
  assert.equal(gem.id, "gemini-models");
  const weekly = gem.windows.find((w) => w.id === "weekly");
  assert.equal(weekly.remainingPct, 0);
  assert.equal(weekly.usedPct, 100);
  assert.equal(weekly.resetsAt, "2026-12-12T21:51:55Z");
  const fiveHour = gem.windows.find((w) => w.id === "five-hour");
  assert.equal(fiveHour.disabled, true);
  assert.equal(fiveHour.remainingPct, null);

  const claude = meter.buckets.find((b) => b.label === "Claude and GPT models");
  assert.equal(claude.windows.find((w) => w.id === "weekly").remainingPct, 100);
  assert.equal(claude.windows.find((w) => w.id === "five-hour").usedPct, 1);

  const lines = formatAgyUsageMeters(meters, { bar: false });
  assert.equal(lines.length, 4);
  assert.match(lines[0], /^Gemini · Gemini Models · weekly 100% used \(0% left\), resets 2026-12-12T21:51:55Z$/);
  assert.match(lines[1], /disabled$/);
});

test("ACP model selection maps <base>-<effort>, refuses unoffered values, and never falls back", () => {
  const options = {
    modelOptionId: "model",
    models: [{ id: "claude-opus-5-5", value: "claude-opus-5-5" }, { id: "gemini-4-neon", value: "gemini-4-neon" }],
    effortOptionId: "thought_level",
    efforts: [{ id: "low", value: "low" }, { id: "high", value: "high" }],
  };
  assert.deepEqual(acpModelSelection(options, "claude-opus-5-5-high"), { value: "claude-opus-5-5", baseId: "claude-opus-5-5", effort: "high" });
  assert.deepEqual(acpModelSelection(options, "gemini-4-neon"), { value: "gemini-4-neon", baseId: "gemini-4-neon", effort: "" });
  assert.equal(acpModelSelection(options, ""), null);
  assert.throws(() => acpModelSelection(options, "gemini-4-carbon"), (err) => err.code === "AGY_MODEL_NOT_OFFERED" && /does not offer model "gemini-4-carbon"/.test(err.message));
  assert.throws(() => acpModelSelection({ ...options, modelOptionId: null }, "gemini-4-neon"), (err) => err.code === "AGY_MODEL_NOT_OFFERED");

  assert.deepEqual(acpEffortSelection(options, "high"), { value: "high" });
  assert.deepEqual(acpEffortSelection(options, "off"), { value: "low" });
  assert.throws(() => acpEffortSelection(options, "xhigh"), (err) => err.code === "AGY_EFFORT_NOT_OFFERED");
});

test("Antigravity ACP applies base model + effort, re-picks effort after the model switch, and refuses unknown models", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-agy-select-"));
  const fakeAgy = join(dir, "fake-agy-select");
  const logFile = join(dir, "calls.log");
  writeFileSync(logFile, "");

  writeFileSync(fakeAgy, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const logFile = ${JSON.stringify(logFile)};
const rl = createInterface({ input: process.stdin });
let model = "gemini-4-neon";
let thought = "high";
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const configOptions = () => [
  { id: "model", category: "model", currentValue: model, options: [{ value: "gemini-4-neon" }, { value: "claude-opus-5-5" }] },
  { id: "thought_level", category: "thought_level", currentValue: thought, options: [{ value: "low" }, { value: "medium" }, { value: "high" }] },
];
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-select", configOptions: configOptions() } });
  } else if (msg.method === "session/set_config_option") {
    appendFileSync(logFile, msg.params.configId + "=" + msg.params.value + "\\n");
    if (msg.params.configId === "model") {
      model = msg.params.value;
      thought = "low"; // a model switch resets the thought level: Gauss must re-pick it
    } else if (msg.params.configId === "thought_level") {
      thought = msg.params.value;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: configOptions() } });
  } else if (msg.method === "session/prompt") {
    appendFileSync(logFile, "prompt=" + model + ":" + thought + "\\n");
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-select", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ran:" + model + ":" + thought } } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
}
`);
  chmodSync(fakeAgy, 0o755);

  try {
    const provider = createAgyProvider({ command: fakeAgy, transport: "acp" });
    const agent = new GaussAgent({ provider, model: "claude-opus-5-5-high", cwd: dir, sessionDir: join(dir, "s1") });
    const res = await agent.runTurn("which model");
    assert.equal(res.text, "ran:claude-opus-5-5:high");
    assert.deepEqual(provider.offeredEfforts, ["low", "medium", "high"]);

    // Mid-session effort change (e.g. `/thinking medium`, then `/thinking off` -> empty effort) must propagate via session/set_config_option
    agent.effort = "medium";
    const res2 = await agent.runTurn("after medium");
    assert.equal(res2.text, "ran:claude-opus-5-5:medium");

    // Unsupported mid-session effort must refuse without dropping the live ACP session
    agent.effort = "xhigh";
    await assert.rejects(() => agent.runTurn("bad effort"), (err) => err.code === "AGY_EFFORT_NOT_OFFERED");
    assert.deepEqual(provider.offeredEfforts, ["low", "medium", "high"], "live ACP session stays open after pre-prompt selection rejection");

    // Clearing effort (`/thinking off`) maps to the lowest offered level on a base model
    agent.model = "claude-opus-5-5";
    agent.effort = "";
    const res3 = await agent.runTurn("after off");
    assert.equal(res3.text, "ran:claude-opus-5-5:low");

    await agent.close();
    assert.deepEqual(readFileSync(logFile, "utf8").trim().split("\n"), [
      "model=claude-opus-5-5",
      "thought_level=high",
      "prompt=claude-opus-5-5:high",
      "thought_level=medium",
      "prompt=claude-opus-5-5:medium",
      "thought_level=low",
      "prompt=claude-opus-5-5:low",
    ]);

    writeFileSync(logFile, "");
    const provider2 = createAgyProvider({ command: fakeAgy, transport: "acp" });
    const agent2 = new GaussAgent({ provider: provider2, model: "gemini-4-hydrogen-high", cwd: dir, sessionDir: join(dir, "s2") });
    await assert.rejects(() => agent2.runTurn("nope"), (err) => err.code === "AGY_MODEL_NOT_OFFERED" && /gemini-4-hydrogen/.test(err.message));
    await agent2.close().catch(() => {});
    assert.equal(readFileSync(logFile, "utf8"), "", "an unoffered model must never reach a prompt");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("gauss models and gauss usage read the local agy login", () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-agy-cli-"));
  const fakeAgy = join(dir, "fake-agy-cli");
  writeFileSync(fakeAgy, `#!/usr/bin/env node
const cmd = process.argv[2];
if (cmd === "models") process.stdout.write(${JSON.stringify(`${MODELS_TEXT}\n`)});
else if (cmd === "usage") process.stdout.write(${JSON.stringify(`${USAGE_TEXT}\n`)});
else process.exit(2);
`);
  chmodSync(fakeAgy, 0o755);
  const env = {
    ...process.env,
    GAUSS_AGY_BIN: fakeAgy,
    GAUSS_CONFIG_DIR: join(dir, "config"),
    GAUSS_DATA_DIR: join(dir, "data"),
    GAUSS_CACHE_DIR: join(dir, "cache"),
  };
  try {
    const modelsJson = JSON.parse(execFileSync(process.execPath, [join(ROOT, "bin/gauss"), "models", "--json"], { env, encoding: "utf8" }));
    assert.equal(modelsJson.provider, "agy");
    assert.equal(modelsJson.groups.find((g) => g.baseId === "claude-opus-5-5").name, "Claude Opus 5.5 (Gemini)");

    const usageJson = JSON.parse(execFileSync(process.execPath, [join(ROOT, "bin/gauss"), "usage", "--json"], { env, encoding: "utf8" }));
    assert.equal(usageJson.meters[0].label, "Gemini");
    assert.equal(usageJson.meters[0].buckets[0].windows[0].usedPct, 100);

    const human = execFileSync(process.execPath, [join(ROOT, "bin/gauss"), "usage"], { env, encoding: "utf8" });
    assert.match(human, /Gemini · Gemini Models · weekly ━━━━━━━━━━ 100% used \(0% left\), resets 2026-12-12T21:51:55Z/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
