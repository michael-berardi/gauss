import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { GaussAgent } from "../src/agent.js";
import { DEFAULT_MAX_TURNS, isValidSessionId, loadConfig } from "../src/config.js";
import { parseArgs } from "../src/cli.js";

test("DEFAULT_MAX_TURNS is 500 in config and GaussAgent", () => {
  assert.equal(DEFAULT_MAX_TURNS, 500);
  const tmp = mkdtempSync(join(tmpdir(), "gauss-cfg-"));
  try {
    const cfg = loadConfig({ GAUSS_CONFIG_DIR: tmp });
    assert.equal(cfg.maxTurns, 500);
    const agent = new GaussAgent({
      provider: { name: "mock", async complete() { return { content: [{ type: "text", text: "ok" }], stopReason: "end_turn" }; } },
      model: "mock-model",
      cwd: tmp,
      persistSession: false,
    });
    assert.equal(agent.maxTurns, 500);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("isValidSessionId and parseArgs --session-id accept UUIDs and reject traversal", () => {
  const uuid = "123e4567-e89b-12d3-a456-426614174000";
  assert.equal(isValidSessionId(uuid), true);
  assert.equal(isValidSessionId("20261211082519-8f757961"), true);
  assert.equal(isValidSessionId("../escape"), false);
  assert.equal(isValidSessionId("a/b"), false);
  assert.equal(isValidSessionId("a..b"), false);
  assert.equal(isValidSessionId(""), false);

  const parsed = parseArgs(["--session-id", uuid, "--model", "mock/m"]);
  assert.equal(parsed.sessionId, uuid);
  const parsedEq = parseArgs([`--session-id=${uuid}`]);
  assert.equal(parsedEq.sessionId, uuid);
});

test("GaussAgent persists initial meta.json (with sessionId, pid, turnState) and transcript.json on startup and updates turnState", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "gauss-pin-"));
  const dataDir = join(tmp, "data");
  const uuid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  try {
    let closedCount = 0;
    const provider = {
      name: "mock-stateful",
      stateful: true,
      async complete() {
        return { content: [{ type: "text", text: "done" }], stopReason: "end_turn" };
      },
      async close() { closedCount += 1; },
    };
    const agent = new GaussAgent({
      provider,
      model: "mock-model",
      cwd: tmp,
      sessionId: uuid,
      persistSession: true,
      env: { ...process.env, GAUSS_DATA_DIR: dataDir },
    });
    const sessionDir = join(dataDir, "sessions", uuid);
    assert.equal(existsSync(join(sessionDir, "meta.json")), true);
    assert.equal(existsSync(join(sessionDir, "transcript.json")), true);
    const meta0 = JSON.parse(readFileSync(join(sessionDir, "meta.json"), "utf8"));
    assert.equal(meta0.sessionId, uuid);
    assert.equal(meta0.pid, process.pid);
    assert.equal(meta0.turnState, "idle");

    const res = await agent.runTurn("hi");
    assert.equal(res.maxTurnsReached, undefined);
    const meta1 = JSON.parse(readFileSync(join(sessionDir, "meta.json"), "utf8"));
    assert.equal(meta1.turnState, "final");
    assert.equal(closedCount, 0);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("maxTurnsReached closes stateful provider, writes turnState=max_turns, and emits notice", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "gauss-maxturns-"));
  const dataDir = join(tmp, "data");
  const notices = [];
  let closedCount = 0;
  let step = 0;
  try {
    const provider = {
      name: "mock-agy",
      stateful: true,
      async complete() {
        step += 1;
        return {
          content: [{ type: "tool_use", id: `t_${step}`, name: "bash", input: { command: "true" } }],
          stopReason: "tool_use",
        };
      },
      async close() { closedCount += 1; },
    };
    const agent = new GaussAgent({
      provider,
      model: "mock-model",
      cwd: tmp,
      maxTurns: 2,
      persistSession: true,
      env: { ...process.env, GAUSS_DATA_DIR: dataDir },
      onEvent(ev) { if (ev.type === "notice") notices.push(ev.text); },
    });
    const res = await agent.runTurn("loop");
    assert.equal(res.maxTurnsReached, true);
    assert.equal(closedCount, 1);
    assert.ok(notices.some((n) => n.includes("Stopped after max turns (2)")));
    const meta = JSON.parse(readFileSync(join(dataDir, "sessions", agent.sessionId, "meta.json"), "utf8"));
    assert.equal(meta.turnState, "max_turns");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("CLI rejects invalid --session-id traversal", () => {
  const bin = join(process.cwd(), "bin/gauss");
  assert.throws(
    () => execFileSync(process.execPath, [bin, "--provider", "anthropic", "--model", "m", "--session-id", "../bad", "-p", "hi"], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, ANTHROPIC_API_KEY: "test" },
    }),
    /Invalid --session-id/
  );
});
