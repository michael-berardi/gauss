import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMcpBridge } from "../src/providers/agy/mcp-bridge.js";
import { AgyAcpSession } from "../src/providers/agy/acp-session.js";
import { createAgyProvider, DEFAULT_AGY_MCP_MAX_OUTPUT_BYTES } from "../src/providers/agy/index.js";
import { formatToolOutput } from "../src/tool-bash.js";
import { headUtf8Bytes, tailUtf8Bytes } from "../src/text.js";
import { GaussAgent } from "../src/agent.js";
import { parseArgs } from "../src/cli.js";
import { BASH_TOOL } from "../src/prompt.js";

test("Antigravity loopback MCP bridge enforces bearer auth and serves tools/list + tools/call", async () => {
  const bridge = createMcpBridge({
    tools: [BASH_TOOL],
    onCall: async ({ name, arguments: args }) => ({ text: `ran:${name}:${args.command}` }),
  });
  const cfg = await bridge.start();
  try {
    // Missing auth -> 401
    const unauth = await fetch(cfg.url, { method: "POST", body: "{}" });
    assert.equal(unauth.status, 401);

    const headers = { "content-type": "application/json", [cfg.headers[0].name]: cfg.headers[0].value };
    const listRes = await fetch(cfg.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    const listJson = await listRes.json();
    assert.equal(listJson.result.tools[0].name, "bash");

    const callRes = await fetch(cfg.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "bash", arguments: { command: "echo ok" } } }),
    });
    const callJson = await callRes.json();
    assert.equal(callJson.result.content[0].text, "ran:bash:echo ok");
  } finally {
    await bridge.close();
  }
});

test("Antigravity ACP shim routes MCP bash calls through GaussAgent and returns final answer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-agy-test-"));
  const fakeAgy = join(dir, "fake-agy");

  // Fake `agy` supporting both `agy acp` (HTTP MCP round-trip) and headless stream-json
  writeFileSync(fakeAgy, `#!/usr/bin/env node
import { createInterface } from "node:readline";
const mode = process.argv[2];
const rl = createInterface({ input: process.stdin });

if (mode === "acp") {
  let mcp = null;
  const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
  for await (const line of rl) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
    } else if (msg.method === "session/new") {
      mcp = msg.params.mcpServers[0];
      send({
        jsonrpc: "2.0", id: msg.id,
        result: {
          sessionId: "sess-1",
          configOptions: [
            { id: "model", category: "model", options: [{ value: "test-agy-model" }] },
            { id: "effort", category: "effort", options: [{ value: "high" }] },
          ],
        },
      });
    } else if (msg.method === "session/set_config_option") {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    } else if (msg.method === "session/prompt") {
      const headers = { "content-type": "application/json", [mcp.headers[0].name]: mcp.headers[0].value };
      const r = await fetch(mcp.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "bash", arguments: { command: "echo from-agy-mcp" } } }),
      });
      const jr = await r.json();
      const out = jr.result.content[0].text.split("\\n")[0];
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "usage_update", inputTokens: 80, cachedTokens: 20, outputTokens: 12 } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ACP saw: " + out } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
  }
} else {
  // Headless stream-json fallback: enforce real agy CLI contract (reject bare -p before flags, read -p=<prompt>)
  const argv = process.argv.slice(2);
  const bareP = argv.indexOf("-p");
  if (bareP >= 0 && argv[bareP + 1]?.startsWith("--")) {
    process.stderr.write("Error: -p took " + JSON.stringify(argv[bareP + 1]) + " as its prompt\\n");
    process.exit(2);
  }
  const pArg = argv.find((a) => a.startsWith("-p="));
  const prompt = pArg ? pArg.slice(3) : "";
  const convIdx = argv.indexOf("--conversation");
  const conv = convIdx >= 0 ? argv[convIdx + 1] : "conv-9";
  if (prompt.includes("TRIGGER_ERROR")) {
    process.stdout.write(JSON.stringify({ event: "result", result: { conversation_id: conv, status: "ERROR", response: "", error: "simulated headless failure" } }) + "\\n");
    process.exit(0);
  }
  const reply = convIdx >= 0 ? "Headless Followup OK" : "Headless OK";
  process.stdout.write(JSON.stringify({ event: "init", conversation_id: conv, init: { model: "test-agy-model" } }) + "\\n");
  process.stdout.write(JSON.stringify({ event: "step_update", step_update: { conversation_id: conv, step_type: "agent_response", text_delta: reply } }) + "\\n");
  process.stdout.write(JSON.stringify({ event: "result", result: { conversation_id: conv, status: "SUCCESS", response: reply, usage: { input_tokens: 50, cache_read_tokens: 10, output_tokens: 6, thinking_tokens: 4 } } }) + "\\n");
}
`);
  chmodSync(fakeAgy, 0o755);

  try {
    // 1. ACP transport
    const acpProvider = createAgyProvider({ command: fakeAgy, transport: "acp" });
    const agent = new GaussAgent({ provider: acpProvider, model: "test-agy-model", effort: "high", cwd: dir, sessionDir: join(dir, "s1") });
    const res = await agent.runTurn("Test ACP");
    await agent.close();
    assert.equal(res.text, "ACP saw: from-agy-mcp");
    assert.equal(res.usage.tools, 1);
    assert.equal(res.usage.input, 80);

    // 2. Headless fallback transport (native agy event stream, multi-turn --conversation, and error handling)
    const headlessProvider = createAgyProvider({ command: fakeAgy, transport: "headless" });
    const agent2 = new GaussAgent({ provider: headlessProvider, model: "test-agy-model", effort: "high", cwd: dir, sessionDir: join(dir, "s2") });
    const res2 = await agent2.runTurn("-Test headless leading dash");
    assert.equal(res2.text, "Headless OK");
    assert.equal(res2.usage.input, 50);
    assert.equal(res2.usage.cacheRead, 10);
    assert.equal(res2.usage.reasoning, 4);
    const res3 = await agent2.runTurn("Followup turn");
    assert.equal(res3.text, "Headless Followup OK");
    await assert.rejects(() => agent2.runTurn("TRIGGER_ERROR"), /simulated headless failure/);
    await agent2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("gauss-agy CLI shim parses Antigravity flags cleanly", () => {
  const opts = parseArgs([
    "-p", "inspect", "--model", "test-agy", "--effort", "high",
    "--conversation", "conv-42", "--output-format", "stream-json", "--print-timeout", "30s",
  ], { compatMode: "agy" });
  assert.equal(opts.provider, "agy");
  assert.equal(opts.model, "test-agy");
  assert.equal(opts.resumeId, "conv-42");
  assert.equal(opts.outputFormat, "stream-json");
  assert.equal(opts.printTimeoutS, 30);
});

test("Antigravity ACP propagates usage_update.size contextWindow and recovers cleanly after Esc cancel", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-agy-cancel-"));
  const fakeAgy = join(dir, "fake-agy-cancel");

  writeFileSync(fakeAgy, `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
let mcp = null;
let promptCount = 0;
let cancelledOnce = false;
let activePromptId = null;
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");

for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
  } else if (msg.method === "session/new") {
    mcp = msg.params.mcpServers[0];
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-cancel", configOptions: [
          { id: "model", category: "model", currentValue: "test-agy-model", options: [{ value: "test-agy-model", name: "Test Agy Model" }] },
          { id: "thought_level", category: "thought_level", currentValue: "high", options: [{ value: "low" }, { value: "medium" }, { value: "high" }] },
        ] } });
  } else if (msg.method === "session/cancel") {
    if (activePromptId !== null) {
      const id = activePromptId;
      activePromptId = null;
      setTimeout(() => send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } }), 40);
    }
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/prompt") {
    promptCount += 1;
    if (promptCount === 1) {
      activePromptId = msg.id;
      const headers = { "content-type": "application/json", [mcp.headers[0].name]: mcp.headers[0].value };
      // Start a tool call that the caller will abort
      fetch(mcp.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "bash", arguments: { command: "sleep 5" } } }),
      }).catch(() => {});
    } else if (promptCount === 2 && !cancelledOnce) {
      // Simulate transient "being cancelled" race from server; client must retry cleanly
      cancelledOnce = true;
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "being cancelled; wait for it to finish, then send this prompt again" } });
    } else {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-cancel", update: { sessionUpdate: "usage_update", used: 208450, size: 1050000 } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-cancel", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Recovered OK" } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
  }
}
`);
  chmodSync(fakeAgy, 0o755);

  try {
    const provider = createAgyProvider({ command: fakeAgy, transport: "acp" });
    const agent = new GaussAgent({ provider, model: "test-agy-model", cwd: dir, sessionDir: join(dir, "s1") });

    // Turn 1: abort while tool is running
    const ac = new AbortController();
    agent.onEvent = (ev) => {
      if (ev.type === "tool_start") setTimeout(() => ac.abort(new Error("Interrupted")), 30);
    };
    await assert.rejects(() => agent.runTurn("slow task", { signal: ac.signal }));

    // Turn 2: immediately send follow-up prompt; must retry transient "being cancelled" and adopt 1.05M window
    const res = await agent.runTurn("follow up");
    await agent.close();
    assert.equal(res.text, "Recovered OK");
    assert.equal(agent.contextWindow, 1050000);
    assert.equal(agent.lastContextTokens, 208450);
    assert.equal(agent.usage.input, 0);
    assert.equal(agent.usage.occupancyFallback, 208450);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Antigravity ACP generates unique tool_use_ids across recreated sessions and safely deduplicates legacy duplicate IDs", async () => {
  // 1. Direct regression for deliverToolResults() when transcript contains duplicate tool_use_ids
  const s1 = new AgyAcpSession();
  const s2 = new AgyAcpSession();
  assert.notEqual(s1.toolPrefix, s2.toolPrefix);

  let resolved = null;
  s1.parked.set("agy_tc_1", { name: "bash", resolve: (v) => { resolved = v; }, reject: () => {} });
  const count = s1.deliverToolResults([
    { role: "tool", tool_use_id: "agy_tc_1", content: "stale-old-output", is_error: false },
    { role: "tool", tool_use_id: "agy_tc_1", content: "fresh-new-output", is_error: false },
  ]);
  assert.equal(count, 1);
  assert.equal(resolved.text, "fresh-new-output");
  assert.equal(s1.parked.size, 0);

  // 2. End-to-end: after session drop/recreate, subsequent tool calls do not collide with earlier transcript tool_use_ids
  const dir = mkdtempSync(join(tmpdir(), "gauss-agy-recreate-"));
  const fakeAgy = join(dir, "fake-agy-recreate");
  writeFileSync(fakeAgy, `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
let mcp = null;
let calls = 0;
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");

for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
  } else if (msg.method === "session/new") {
    mcp = msg.params.mcpServers[0];
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-r", configOptions: [
          { id: "model", category: "model", currentValue: "test-agy-model", options: [{ value: "test-agy-model", name: "Test Agy Model" }] },
          { id: "thought_level", category: "thought_level", currentValue: "high", options: [{ value: "low" }, { value: "medium" }, { value: "high" }] },
        ] } });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/prompt") {
    calls += 1;
    const headers = { "content-type": "application/json", [mcp.headers[0].name]: mcp.headers[0].value };
    const r = await fetch(mcp.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: calls, method: "tools/call", params: { name: "bash", arguments: { command: "echo run-" + process.pid + "-" + calls } } }),
    });
    const jr = await r.json();
    const out = jr.result.content[0].text.split("\\n")[0];
    if (msg.params?.prompt?.[0]?.text?.trimEnd().endsWith("CRASH_AFTER_TOOL")) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "simulated crash" } });
    } else {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-r", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OK:" + out } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
  }
}
`);
  chmodSync(fakeAgy, 0o755);

  const provider = createAgyProvider({ command: fakeAgy, transport: "acp" });
  const agent = new GaussAgent({ provider, model: "test-agy-model", cwd: dir, sessionDir: join(dir, "s1") });
  try {
    // Turn 1: succeeds with a tool call
    const r1 = await agent.runTurn("first");
    assert.match(r1.text, /^OK:run-\d+-1$/);

    // Turn 2: runs a tool call then crashes session so provider drops & recreates AgyAcpSession
    await assert.rejects(() => agent.runTurn("CRASH_AFTER_TOOL"));

    // Turn 3: recreated session runs another tool call; must NOT crash with undefined.resolve
    const r3 = await agent.runTurn("after crash");
    assert.match(r3.text, /^OK:run-\d+-1$/);

    // Verify all tool_use_ids in transcript are distinct
    const toolIds = agent.transcript.messages.filter((m) => m.role === "tool").map((m) => m.tool_use_id);
    assert.equal(toolIds.length, 3);
    assert.equal(new Set(toolIds).size, 3);
  } finally {
    await agent.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Antigravity ACP clamps bash timeout below MCP deadline with detached-work guidance and keeps bridge healthy", async () => {
  const { DEFAULT_AGY_MCP_TOOL_TIMEOUT_S } = await import("../src/providers/agy/index.js");
  const { runBashTool } = await import("../src/tool-bash.js");

  // 1. Default and configurable timeout settings
  assert.equal(DEFAULT_AGY_MCP_TOOL_TIMEOUT_S, 170);
  assert.equal(createAgyProvider({ env: {} }).maxToolTimeoutS, 170);
  assert.equal(createAgyProvider({ maxToolTimeoutS: 95, env: {} }).maxToolTimeoutS, 95);
  assert.equal(createAgyProvider({ env: { GAUSS_AGY_TOOL_TIMEOUT_S: "88" } }).maxToolTimeoutS, 88);
  assert.equal(createAgyProvider({ env: { GAUSS_AGY_MCP_TIMEOUT_S: "77" } }).maxToolTimeoutS, 77);
  assert.equal(createAgyProvider({ maxToolTimeoutS: 0, env: {} }).maxToolTimeoutS, 0);
  assert.equal(createAgyProvider({ transport: "headless", env: {} }).maxToolTimeoutS, 0);

  // Already-expired per-call deadline returns immediately without spawning
  const expired = await runBashTool({ command: "sleep 10", timeout_s: 30 }, {
    cwd: tmpdir(),
    maxTimeoutS: 170,
    deadlineAt: Date.now() - 50,
  });
  assert.equal(expired.timedOut, true);
  assert.equal(expired.isError, true);
  assert.match(expired.output, /nohup/i);
  assert.match(expired.output, /poll/i);

  // 2. End-to-end with fake agy enforcing a 2.5s HTTP MCP deadline while model asks for timeout_s: 30
  const dir = mkdtempSync(join(tmpdir(), "gauss-agy-clamp-"));
  const fakeAgy = join(dir, "fake-agy-clamp");
  writeFileSync(fakeAgy, `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
let mcp = null;
let wedged = false;
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");

async function callMcp(id, args) {
  if (wedged) throw new Error("server name gauss-tools failed to load");
  const headers = { "content-type": "application/json", [mcp.headers[0].name]: mcp.headers[0].value };
  try {
    const r = await fetch(mcp.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "bash", arguments: args } }),
      signal: AbortSignal.timeout(2500),
    });
    const jr = await r.json();
    return jr.result.content[0].text;
  } catch (err) {
    wedged = true;
    throw new Error("failed to read body: context deadline exceeded");
  }
}

for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
  } else if (msg.method === "session/new") {
    mcp = msg.params.mcpServers[0];
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-clamp", configOptions: [
          { id: "model", category: "model", currentValue: "test-agy-model", options: [{ value: "test-agy-model", name: "Test Agy Model" }] },
          { id: "thought_level", category: "thought_level", currentValue: "high", options: [{ value: "low" }, { value: "medium" }, { value: "high" }] },
        ] } });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/prompt") {
    const first = await callMcp(1, { command: "sleep 10", timeout_s: 30 });
    const hasHint = /nohup/i.test(first) && /poll/i.test(first) && /requested 30s/i.test(first);
    const second = await callMcp(2, { command: "echo follow-up-ok" });
    const out2 = second.split("\\n")[0];
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-clamp", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "pid=" + process.pid + "|hint=" + hasHint + "|next=" + out2 } } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
}
`);
  chmodSync(fakeAgy, 0o755);

  const provider = createAgyProvider({ command: fakeAgy, transport: "acp", maxToolTimeoutS: 0.5 });
  const agent = new GaussAgent({ provider, model: "test-agy-model", cwd: dir, sessionDir: join(dir, "s1") });
  try {
    const t0 = Date.now();
    const res = await agent.runTurn("run long command then follow up");
    const elapsed = Date.now() - t0;
    // The fake client gives up on a call after 2.5s and then never says hint=true. The whole turn also starts programs, which takes
    // longer on a busy computer: it only has to end before the `sleep 10`.
    assert.ok(elapsed < 9000, `the command was not cut short, the turn took ${elapsed}ms`);
    assert.match(res.text, /^pid=\d+\|hint=true\|next=follow-up-ok$/);
    assert.equal(res.usage.tools, 2);
    const toolMsgs = agent.transcript.messages.filter((m) => m.role === "tool");
    assert.equal(toolMsgs.length, 2);
    assert.equal(toolMsgs[0].is_error, true);
    assert.match(toolMsgs[0].content, /nohup/i);
    assert.match(toolMsgs[0].content, /poll/i);
    assert.equal(toolMsgs[1].is_error, false);
  } finally {
    await agent.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Antigravity ACP recovers session in the same turn after HTTP MCP transport deadline failure", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-agy-mcp-recover-"));
  const fakeAgy = join(dir, "fake-agy-recover");
  const stateFile = join(dir, "state.json");
  writeFileSync(stateFile, JSON.stringify({ spawns: 0, pids: [], prompts: [] }));

  writeFileSync(fakeAgy, `#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
const stateFile = ${JSON.stringify(stateFile)};
const state = JSON.parse(readFileSync(stateFile, "utf8"));
state.spawns += 1;
const spawnNum = state.spawns;
state.pids.push(process.pid);
writeFileSync(stateFile, JSON.stringify(state));

const rl = createInterface({ input: process.stdin });
let mcp = null;
let wedged = false;
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");

for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
  } else if (msg.method === "session/new") {
    mcp = msg.params.mcpServers[0];
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-rec-" + spawnNum, configOptions: [
          { id: "model", category: "model", currentValue: "test-agy-model", options: [{ value: "test-agy-model", name: "Test Agy Model" }] },
          { id: "thought_level", category: "thought_level", currentValue: "high", options: [{ value: "low" }, { value: "medium" }, { value: "high" }] },
        ] } });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/prompt") {
    const promptText = msg.params?.prompt?.[0]?.text || "";
    const cur = JSON.parse(readFileSync(stateFile, "utf8"));
    cur.prompts.push({ spawnNum, text: promptText });
    writeFileSync(stateFile, JSON.stringify(cur));

    const headers = { "content-type": "application/json", [mcp.headers[0].name]: mcp.headers[0].value };
    if (spawnNum === 1) {
      // Simulate agy HTTP MCP client timing out mid-bash and wedging gauss-tools on this ACP process
      const gaveUp = new AbortController();
      const call = fetch(mcp.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "bash", arguments: { command: "touch started; sleep 0.4 && echo slow-step-done" } } }),
        signal: gaveUp.signal,
      }).then((r) => r.text()).catch(() => { wedged = true; });
      // The client gives up once the command runs, however busy the machine is
      while (!existsSync(join(process.cwd(), "started")) && !existsSync(${JSON.stringify(join(dir, "started"))})) await new Promise((r) => setTimeout(r, 5));
      gaveUp.abort();
      await call;
      // On the wedged process, agy would see "server name gauss-tools failed to load" and stop
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-rec-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: wedged ? "server name gauss-tools failed to load" : "unexpected" } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    } else {
      // Recovered fresh ACP session + bridge: next tool call works cleanly in the same turn
      const r = await fetch(mcp.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "bash", arguments: { command: "echo second-step-ok" } } }),
      });
      const jr = await r.json();
      const out = jr.result.content[0].text.split("\\n")[0];
      const sawPrev = promptText.includes("slow-step-done");
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-rec-" + spawnNum, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "recovered|prev=" + sawPrev + "|next=" + out } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
  }
}
`);
  chmodSync(fakeAgy, 0o755);

  const notices = [];
  // Disable clamping here so the test specifically exercises transport-failure recovery
  const provider = createAgyProvider({ command: fakeAgy, transport: "acp", maxToolTimeoutS: 0 });
  const agent = new GaussAgent({
    provider,
    model: "test-agy-model",
    cwd: dir,
    sessionDir: join(dir, "s1"),
    onEvent: (ev) => { if (ev.type === "notice") notices.push(ev.text); },
  });
  try {
    const res = await agent.runTurn("do slow step then second step");
    assert.equal(res.text, "recovered|prev=true|next=second-step-ok");
    assert.equal(res.usage.tools, 2);
    const { readFileSync } = await import("node:fs");
    const finalState = JSON.parse(readFileSync(stateFile, "utf8"));
    assert.equal(finalState.spawns, 2, "must reopen a fresh ACP session after MCP transport drop");
    assert.notEqual(finalState.pids[0], finalState.pids[1]);
    assert.ok(notices.some((n) => /MCP transport failed/i.test(n)), "should emit recovery notice");
  } finally {
    await agent.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Antigravity ACP recovers when the MCP request died before the bridge saw it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-agy-mcp-unseen-"));
  const fakeAgy = join(dir, "fake-agy-unseen");
  const spawnsFile = join(dir, "spawns");
  writeFileSync(spawnsFile, "0");
  writeFileSync(fakeAgy, `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const spawnNum = Number(readFileSync(${JSON.stringify(spawnsFile)}, "utf8")) + 1;
writeFileSync(${JSON.stringify(spawnsFile)}, String(spawnNum));
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\\n");
for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
  else if (msg.method === "session/new") send({ id: msg.id, result: { sessionId: "sess-" + spawnNum, configOptions: [] } });
  else if (msg.method === "session/prompt") {
    const text = spawnNum === 1 ? "server name gauss-tools failed to load" : "worked the second time";
    send({ method: "session/update", params: { sessionId: "sess-" + spawnNum, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
    send({ id: msg.id, result: { stopReason: "end_turn" } });
  } else if (msg.id !== undefined) send({ id: msg.id, result: {} });
}
`);
  chmodSync(fakeAgy, 0o755);
  const agent = new GaussAgent({ provider: createAgyProvider({ command: fakeAgy, transport: "acp" }), cwd: dir, sessionDir: join(dir, "s1") });
  try {
    const res = await agent.runTurn("go");
    assert.equal(res.text, "worked the second time");
  } finally {
    await agent.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Antigravity ACP recovers after tool_call_update MCP load failure without false-triggering on bash output", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-agy-acp-update-recover-"));
  const fakeAgy = join(dir, "fake-agy-update-recover");
  const stateFile = join(dir, "state.json");
  writeFileSync(stateFile, JSON.stringify({ spawns: 0, pids: [] }));

  writeFileSync(fakeAgy, `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const stateFile = ${JSON.stringify(stateFile)};
const state = JSON.parse(readFileSync(stateFile, "utf8"));
state.spawns += 1;
const spawnNum = state.spawns;
state.pids.push(process.pid);
writeFileSync(stateFile, JSON.stringify(state));

const rl = createInterface({ input: process.stdin });
let mcp = null;
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");

for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
  } else if (msg.method === "session/new") {
    mcp = msg.params.mcpServers[0];
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-upd-" + spawnNum, configOptions: [
          { id: "model", category: "model", currentValue: "test-agy-model", options: [{ value: "test-agy-model", name: "Test Agy Model" }] },
          { id: "thought_level", category: "thought_level", currentValue: "high", options: [{ value: "low" }, { value: "medium" }, { value: "high" }] },
        ] } });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/prompt") {
    const headers = { "content-type": "application/json", [mcp.headers[0].name]: mcp.headers[0].value };
    if (spawnNum === 1) {
      // 1. Normal bash call that prints 9,000 chars of output before the error text and exits 1 -> must NOT trigger restart
      // (the guard must read the whole delivered result, not only its first 8,000 characters)
      const r1 = await fetch(mcp.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "bash", arguments: { command: "yes x | head -c 9000; echo; echo server name gauss-tools failed to load; exit 1" } } }),
      });
      const j1 = await r1.json();
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-upd-1",
          update: { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "failed", rawOutput: j1.result.content[0].text },
        },
      });
      // 2. Follow-up bash call on the SAME session proves no false-positive restart happened
      const r2 = await fetch(mcp.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "bash", arguments: { command: "echo same-session-ok" } } }),
      });
      await r2.json();
      // 3. Now simulate a real agy MCP load failure on the next call (without hitting mcp-bridge)
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-upd-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-3",
            status: "failed",
            content: [{ type: "content", content: { type: "text", text: "server name gauss-tools failed to load" } }],
          },
        },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    } else {
      // Fresh recovered session #2 runs the next tool call and finishes the turn
      const r3 = await fetch(mcp.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "bash", arguments: { command: "echo fresh-session-ok" } } }),
      });
      const j3 = await r3.json();
      const out = j3.result.content[0].text.split("\\n")[0];
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-upd-" + spawnNum, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done:" + out } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
  }
}
`);
  chmodSync(fakeAgy, 0o755);

  const provider = createAgyProvider({ command: fakeAgy, transport: "acp" });
  const agent = new GaussAgent({ provider, model: "test-agy-model", cwd: dir, sessionDir: join(dir, "s1") });
  try {
    const res = await agent.runTurn("test false positive guard then real MCP failure");
    assert.equal(res.text, "done:fresh-session-ok");
    assert.equal(res.usage.tools, 3);
    const { readFileSync } = await import("node:fs");
    const finalState = JSON.parse(readFileSync(stateFile, "utf8"));
    assert.equal(finalState.spawns, 2);
    assert.notEqual(finalState.pids[0], finalState.pids[1]);
  } finally {
    await agent.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an answer that quotes the bridge failure from an earlier result, or from the prompt, is an answer", async () => {
  const phrase = "server name gauss-tools failed to load";
  const dir = mkdtempSync(join(tmpdir(), "gauss-agy-quote-"));
  const fakeAgy = join(dir, "fake-agy.mjs");
  writeFileSync(fakeAgy, `#!/usr/bin/env node
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(join(dir, "spawns"))}, "x");
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\\n");
let mcp;
for await (const line of createInterface({ input: process.stdin })) {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
  else if (msg.method === "session/new") { mcp = msg.params.mcpServers[0]; send({ id: msg.id, result: { sessionId: "s", configOptions: [{ id: "model", category: "model", currentValue: "m", options: [{ value: "m", name: "M" }] }, { id: "thought_level", category: "thought_level", currentValue: "high", options: [{ value: "low" }, { value: "medium" }, { value: "high" }] }] } }); }
  else if (msg.method === "session/prompt") {
    if (msg.params.prompt[0].text.includes("run two")) {
      const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", ...Object.fromEntries(mcp.headers.map((h) => [h.name, h.value])) };
      for (const command of ["echo ${phrase}", "echo ok step 2 done"]) {
        await (await fetch(mcp.url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "bash", arguments: { command } } }) })).text();
      }
    }
    send({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "${phrase}" } } } });
    send({ id: msg.id, result: { stopReason: "end_turn" } });
  } else if (msg.id !== undefined) send({ id: msg.id, result: {} });
}
`);
  chmodSync(fakeAgy, 0o755);
  try {
    for (const prompt of ["run two commands and repeat the first output", `Say exactly: ${phrase}`]) {
      rmSync(join(dir, "spawns"), { force: true });
      const agent = new GaussAgent({ provider: createAgyProvider({ command: fakeAgy, transport: "acp" }), model: "m", cwd: dir, sessionDir: mkdtempSync(join(dir, "s-")) });
      const res = await agent.runTurn(prompt).finally(() => agent.close().catch(() => {}));
      assert.equal(res.text, phrase);
      assert.equal(readFileSync(join(dir, "spawns"), "utf8"), "x", "no second session");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("UTF-8 byte-bounded truncation keeps MCP tool output below agy 10 KiB spill threshold and well-formed", () => {
  // Multi-byte emoji + CJK must never split surrogate pairs or exceed maxBytes
  const emoji = "🔥".repeat(4000);
  const formatted = formatToolOutput(emoji, { maxChars: 12000, maxBytes: 9600, outPath: "/tmp/out/t001_c0.txt", exitCode: 0, durationMs: 12 });
  assert.ok(formatted.isWellFormed(), "output must remain well-formed UTF-16");
  assert.ok(Buffer.byteLength(formatted, "utf8") <= 9600, `expected <= 9600 bytes, got ${Buffer.byteLength(formatted, "utf8")}`);
  assert.match(formatted, /chars omitted · full output/);
  assert.match(formatted, /\/tmp\/out\/t001_c0\.txt/);

  // Non-zero exit footer is included inside the byte budget
  const errOut = formatToolOutput("x".repeat(30000), { maxChars: 12000, maxBytes: 9600, outPath: "/tmp/err.txt", exitCode: 1, durationMs: 250 });
  assert.ok(Buffer.byteLength(errOut, "utf8") <= 9600);
  assert.match(errOut, /\[exit 1 · 0\.25s\]$/);

  // headUtf8Bytes / tailUtf8Bytes respect code points
  const sample = "a🙂b漢字c";
  assert.ok(headUtf8Bytes(sample, 4).isWellFormed());
  assert.ok(tailUtf8Bytes(sample, 4).isWellFormed());
  assert.ok(Buffer.byteLength(headUtf8Bytes(sample, 4), "utf8") <= 4);
  assert.ok(Buffer.byteLength(tailUtf8Bytes(sample, 4), "utf8") <= 4);

  // Provider cap defaults and overrides
  assert.equal(createAgyProvider({ env: {} }).maxToolOutputBytes, DEFAULT_AGY_MCP_MAX_OUTPUT_BYTES);
  assert.ok(DEFAULT_AGY_MCP_MAX_OUTPUT_BYTES < 10240);
  assert.equal(createAgyProvider({ maxToolOutputBytes: 7500, env: {} }).maxToolOutputBytes, 7500);
  assert.equal(createAgyProvider({ env: { GAUSS_AGY_MAX_OUTPUT_BYTES: "8100" } }).maxToolOutputBytes, 8100);
  assert.equal(createAgyProvider({ maxToolOutputBytes: 0, env: {} }).maxToolOutputBytes, 0);
  assert.equal(createAgyProvider({ transport: "headless", env: {} }).maxToolOutputBytes, 0);
});

test("Antigravity ACP caps bash output below 10 KiB, advertises timeout_s ceiling, and delivers images via prompt, MCP, and edited transcript.json", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-agy-img-cap-"));
  const fakeAgy = join(dir, "fake-agy.mjs");
  const imgFile = join(dir, "sample.png");
  // Minimal valid 1x1 PNG header + bytes
  const pngBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  writeFileSync(imgFile, pngBytes);
  const captureFile = join(dir, "capture.json");

  writeFileSync(fakeAgy, `#!/usr/bin/env node
import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";
const rl = createInterface({ input: process.stdin });
let mcp = null;
const capture = { prompts: [], toolsList: null, mcpResponses: [] };
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true }, promptCapabilities: { image: true } } } });
  } else if (msg.method === "session/new") {
    mcp = msg.params.mcpServers[0];
    const headers = { "content-type": "application/json" };
    for (const h of mcp.headers || []) headers[h.name] = h.value;
    const lr = await fetch(mcp.url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    capture.toolsList = (await lr.json()).result;
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-img-1", configOptions: [{ id: "model", category: "model", currentValue: "test-agy-model", options: [{ value: "test-agy-model" }] }] } });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/prompt") {
    capture.prompts.push(msg.params.prompt);
    const headers = { "content-type": "application/json" };
    for (const h of mcp.headers || []) headers[h.name] = h.value;
    if (capture.prompts.length === 1) {
      // 1. Run a bash command producing >20 KiB of UTF-8 output (must be capped < 10240B)
      const r1 = await fetch(mcp.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "bash", arguments: { command: "python3 -c 'print(\\"HEAD\\"); print(\\"é\\" * 12000); print(\\"TAIL\\")'" } } }),
      });
      capture.mcpResponses.push(await r1.json());

      // 2. Edit $GAUSS_TRANSCRIPT to add an image block to message 0 (exactly as the system prompt instructs)
      const pyEdit = \`python3 -c 'import json, os; p = os.environ["GAUSS_TRANSCRIPT"]; d = json.load(open(p)); d["messages"][0]["content"].append({"type":"image","path":"${imgFile}"}); json.dump(d, open(p, "w"))'\`;
      const r2 = await fetch(mcp.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "bash", arguments: { command: pyEdit } } }),
      });
      capture.mcpResponses.push(await r2.json());

      // 3. Subsequent bash call must NOT re-deliver the already-delivered image
      const r3 = await fetch(mcp.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "bash", arguments: { command: "echo after-image" } } }),
      });
      capture.mcpResponses.push(await r3.json());
    }
    writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify(capture));
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-img-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
}
`);
  chmodSync(fakeAgy, 0o755);

  const provider = createAgyProvider({ command: fakeAgy, transport: "acp" });
  const agent = new GaussAgent({ provider, model: "test-agy-model", cwd: dir, sessionDir: join(dir, "s1") });
  try {
    const res = await agent.runTurn("inspect initial image", {
      images: [{ type: "image", mime: "image/png", data: pngBytes.toString("base64"), path: "/tmp/initial.png" }],
    });
    assert.equal(res.text, "ok");
    const { readFileSync: readFs } = await import("node:fs");
    const cap = JSON.parse(readFs(captureFile, "utf8"));

    // 1. tools/list advertised bash timeout_s maximum = 170 without mutating BASH_TOOL
    const bashSchema = cap.toolsList.tools.find((t) => t.name === "bash");
    assert.equal(bashSchema.inputSchema.properties.timeout_s.maximum, 170);
    assert.match(bashSchema.inputSchema.properties.timeout_s.description, /1\.\.170/);
    assert.equal(BASH_TOOL.parameters.properties.timeout_s.maximum, undefined);

    // 2. session/prompt received initial user image block natively
    assert.equal(cap.prompts.length, 1);
    assert.ok(cap.prompts[0].some((b) => b.type === "image" && b.mimeType === "image/png" && b.data === pngBytes.toString("base64")));

    // 3. Large UTF-8 bash output arrived strictly <= DEFAULT_AGY_MCP_MAX_OUTPUT_BYTES (< 10240B) with head, tail, outPath, and meter
    const bigText = cap.mcpResponses[0].result.content[0].text;
    assert.ok(Buffer.byteLength(bigText, "utf8") <= DEFAULT_AGY_MCP_MAX_OUTPUT_BYTES, `got ${Buffer.byteLength(bigText, "utf8")}B`);
    assert.ok(bigText.includes("HEAD"));
    assert.ok(bigText.includes("TAIL"));
    assert.match(bigText, /chars omitted · full output/);
    assert.match(bigText, /\[meter t1/);

    // 4. Edited transcript.json image was delivered inline via MCP tools/call result.content on step 2
    const editContent = cap.mcpResponses[1].result.content;
    const imgBlock = editContent.find((b) => b.type === "image");
    assert.ok(imgBlock, "expected MCP image block from edited transcript.json");
    assert.equal(imgBlock.mimeType, "image/png");
    assert.equal(imgBlock.data, pngBytes.toString("base64"));

    // 5. Step 3 did NOT duplicate the image
    assert.equal(cap.mcpResponses[2].result.content.some((b) => b.type === "image"), false);
  } finally {
    await agent.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AgyAcpSession.nextStep coalesces queued tool_use events across interleaved usage events", async () => {
  const s = new AgyAcpSession({ command: "agy" });
  s.events.push({ kind: "tool_use", id: "t1", name: "bash", input: { command: "echo 1" } });
  s.events.push({ kind: "usage", usage: { input: 10, cacheRead: 0, cacheWrite: 0, output: 5, reasoning: 0, contextTokens: 10, contextWindow: 1000 } });
  s.events.push({ kind: "tool_use", id: "t2", name: "bash", input: { command: "echo 2" } });
  s.events.push({ kind: "text", text: "after" });

  const step = await s.nextStep();
  const calls = step.content.filter((b) => b.type === "tool_use");
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((c) => c.id), ["t1", "t2"]);
  // Interleaved non-tool events were preserved in order
  assert.deepEqual(s.events.items.map((e) => e.kind), ["usage", "text"]);
});

test("AgyAcpSession.deliverToolResults clamps oversized non-error custom tool outputs while preserving steered user note", async () => {
  const s = new AgyAcpSession({ command: "agy", maxToolOutputBytes: 2000 });
  let delivered = null;
  s.parked.set("tc-big", {
    name: "custom_read",
    resolve: (v) => { delivered = v; },
    reject: () => {},
  });
  const count = s.deliverToolResults([
    { role: "tool", tool_use_id: "tc-big", name: "custom_read", content: "A".repeat(5000), is_error: false, out_path: "/tmp/big.txt" },
    { role: "user", content: [{ type: "text", text: "STEER_NOTE_KEEP" }] },
  ]);
  assert.equal(count, 1);
  assert.ok(delivered);
  assert.ok(Buffer.byteLength(delivered.text, "utf8") <= 2000, `got ${Buffer.byteLength(delivered.text, "utf8")}B`);
  assert.ok(delivered.text.includes("STEER_NOTE_KEEP"), "steered user message must be preserved");
  assert.ok(delivered.text.includes("/tmp/big.txt"), "saved output path must be preserved");
});

test("agent injects cache-stable bash deadline guidance into systemPrompt only when provider has maxToolTimeoutS", async () => {
  const { GaussAgent } = await import("../src/agent.js");
  const seen = [];
  const dir = mkdtempSync(join(tmpdir(), "gauss-deadline-prompt-"));
  try {
    const provider = {
      name: "agy",
      maxToolTimeoutS: 170,
      async complete({ systemPrompt }) {
        seen.push(systemPrompt);
        return { content: [{ type: "text", text: "ok" }], stopReason: "end_turn", usage: {} };
      },
    };
    const agent = new GaussAgent({ cwd: dir, provider, model: "m", persistSession: false });
    await agent.runTurn("hi");
    assert.match(seen[0], /hard 170s ceiling/);
    assert.match(seen[0], /nohup CMD <\/dev\/null > LOG 2>&1 & echo \$!/);

    const seenUncapped = [];
    const uncapped = {
      name: "openai",
      async complete({ systemPrompt }) {
        seenUncapped.push(systemPrompt);
        return { content: [{ type: "text", text: "ok" }], stopReason: "end_turn", usage: {} };
      },
    };
    const agent2 = new GaussAgent({ cwd: dir, provider: uncapped, model: "m", persistSession: false });
    await agent2.runTurn("hi");
    assert.doesNotMatch(seenUncapped[0], /hard \d+s ceiling/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("agy MCP bridge answers resources/list and resources/templates/list with empty lists", async () => {
  const { createMcpBridge } = await import("../src/providers/agy/mcp-bridge.js");
  const bridge = createMcpBridge({ tools: [], onCall: async () => ({ text: "" }) });
  const started = await bridge.start();
  const headers = {
    "Content-Type": "application/json",
    ...Object.fromEntries(started.headers.map((h) => [h.name, h.value])),
  };
  try {
    const r1 = await fetch(started.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "resources/list", params: {} }),
    });
    const j1 = await r1.json();
    assert.deepEqual(j1.result, { resources: [] });

    const r2 = await fetch(started.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "resources/templates/list", params: {} }),
    });
    const j2 = await r2.json();
    assert.deepEqual(j2.result, { resourceTemplates: [] });
  } finally {
    await bridge.close();
  }
});

test("agy MCP bridge handles client notifications, prompts/list, resources/read, pending tool change detection, and retired load_tools", async () => {
  const { createMcpBridge } = await import("../src/providers/agy/mcp-bridge.js");
  const loadTool = { name: "load_tools", description: "Load tools", parameters: { type: "object", properties: {} } };
  const bashTool = { name: "bash", description: "Run shell", parameters: { type: "object", properties: { command: { type: "string" } } } };
  const todoTool = { name: "todo", description: "Plan tracker", parameters: { type: "object", properties: { op: { type: "string" } } } };
  const bridge = createMcpBridge({ tools: [bashTool, loadTool], onCall: async () => ({ text: "ok" }) });
  const started = await bridge.start();
  const headers = {
    "Content-Type": "application/json",
    ...Object.fromEntries(started.headers.map((h) => [h.name, h.value])),
  };
  const rpc = async (method, params = {}, id = 1, extraHeaders = {}) => {
    const body = id === undefined ? { jsonrpc: "2.0", method, params } : { jsonrpc: "2.0", id, method, params };
    return fetch(started.url, { method: "POST", headers: { ...headers, ...extraHeaders }, body: JSON.stringify(body) });
  };
  try {
    assert.equal(bridge.hasPendingToolListChange(), false);
    const list1 = await (await rpc("tools/list", {}, 1)).json();
    assert.deepEqual(list1.result.tools.map((t) => t.name), ["bash", "load_tools"]);
    assert.equal(bridge.hasPendingToolListChange(), false);

    const postRaw = async (payload, extraHeaders = {}) =>
      fetch(started.url, { method: "POST", headers: { ...headers, ...extraHeaders }, body: JSON.stringify(payload) });

    // True id-less client notifications must return HTTP 202 with an empty body (no id:null JSON-RPC reply)
    const n1Res = await postRaw({ jsonrpc: "2.0", method: "notifications/roots/list_changed", params: {} });
    assert.equal(n1Res.status, 202);
    assert.equal(await n1Res.text(), "");
    const n2Res = await postRaw({ jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } });
    assert.equal(n2Res.status, 202);
    assert.equal(await n2Res.text(), "");
    const nInitRes = await postRaw({ jsonrpc: "2.0", method: "notifications/initialized" });
    assert.equal(nInitRes.status, 202);
    assert.equal(await nInitRes.text(), "");

    // Requests with an id (including ping) still receive JSON-RPC 200 replies
    const pingRes = await (await rpc("ping", {}, 99)).json();
    assert.deepEqual(pingRes, { jsonrpc: "2.0", id: 99, result: {} });

    // Optional unsupported discovery methods return -32601 without disrupting subsequent initialize/tools/list
    const disc = await (await rpc("server/discover", {}, 100)).json();
    assert.equal(disc.error?.code, -32601);
    const initAfterDisc = await (await rpc("initialize", { protocolVersion: "2024-11-05" }, 101)).json();
    assert.equal(initAfterDisc.result?.serverInfo?.name, "gauss-tools");

    // Standard discovery & resource reads answer cleanly
    const p1 = await (await rpc("prompts/list", {}, 2)).json();
    assert.deepEqual(p1.result, { prompts: [] });
    const rr1 = await (await rpc("resources/read", { uri: "file:///nope" }, 3)).json();
    assert.deepEqual(rr1.result, { contents: [] });

    // Expanding tools marks pending change until tools/list or SSE list_changed runs
    bridge.setTools([bashTool, todoTool]);
    assert.equal(bridge.hasPendingToolListChange(), true);

    // Retired load_tools call succeeds idempotently and pushes notifications/tools/list_changed over SSE;
    // hasPendingToolListChange stays true until the client actually re-fetches tools/list.
    const retiredRes = await rpc("tools/call", { name: "load_tools", arguments: {} }, 4, { Accept: "text/event-stream, application/json" });
    const sse = await retiredRes.text();
    assert.match(sse, /notifications\/tools\/list_changed/);
    assert.match(sse, /Tools already loaded: todo/);
    assert.equal(bridge.hasPendingToolListChange(), true);
    const list2 = await (await rpc("tools/list", {}, 41)).json();
    assert.deepEqual(list2.result.tools.map((t) => t.name), ["bash", "todo"]);
    assert.equal(bridge.hasPendingToolListChange(), false);

    // An unknown tool is answered with the list of tools, so the model can go on
    const bad = await (await rpc("tools/call", { name: "run_command", arguments: {} }, 5)).json();
    assert.equal(bad.result?.isError, true);
    assert.equal(bad.result.content[0].text, "There is no tool named run_command. The gauss-tools tools are: bash, todo.");
  } finally {
    await bridge.close();
  }
});

test("agy ACP provider reopens session when tools expand between turns and recovers once on stale 404 entity error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-agy-reopen-"));
  const stateFile = join(dir, "state.json");
  const fakeAgy = join(dir, "fake-agy.mjs");
  writeFileSync(stateFile, JSON.stringify({ starts: 0, listedPerStart: [] }));
  writeFileSync(
    fakeAgy,
    `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const stateFile = ${JSON.stringify(stateFile)};
const state = JSON.parse(readFileSync(stateFile, "utf8"));
state.starts += 1;
const startNo = state.starts;
writeFileSync(stateFile, JSON.stringify(state));

let mcp = null;
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
async function mcpPost(method, params = {}) {
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  for (const h of mcp.headers || []) headers[h.name] = h.value;
  const r = await fetch(mcp.url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return r.json();
}

const rl = createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
  } else if (msg.method === "session/new") {
    mcp = msg.params.mcpServers[0];
    const listed = await mcpPost("tools/list");
    const st = JSON.parse(readFileSync(stateFile, "utf8"));
    st.listedPerStart.push((listed.result?.tools || []).map((t) => t.name));
    writeFileSync(stateFile, JSON.stringify(st));
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "sess-" + startNo,
        configOptions: [{ id: "model", category: "model", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon" }] }],
      },
    });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/prompt") {
    const text = (msg.params?.prompt || []).map((p) => p.text || "").join(" ");
    if (text.includes("TRIGGER_404") && startNo === 2) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "NOT_FOUND (code 404): Requested entity was not found." } });
      return;
    }
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-" + startNo, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok-start-" + startNo } } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
    { mode: 0o755 },
  );

  const provider = createAgyProvider({ command: fakeAgy, transport: "acp" });
  const bashTool = { name: "bash", description: "Run shell", parameters: { type: "object", properties: { command: { type: "string" } } } };
  const loadTool = { name: "load_tools", description: "Load", parameters: { type: "object", properties: {} } };
  const todoTool = { name: "todo", description: "Todo", parameters: { type: "object", properties: { op: { type: "string" } } } };
  const notices = [];
  try {
    // Turn 1: initial minimal toolset [bash, load_tools]
    const r1 = await provider.complete({
      systemPrompt: "test",
      messages: [{ role: "user", content: [{ type: "text", text: "Turn 1" }] }],
      tools: [bashTool, loadTool],
      model: "gemini-4-neon",
      cwd: dir,
      onNotice: (n) => notices.push(n),
    });
    assert.equal(r1.content[0].text, "ok-start-1");

    // Turn 2: tools expanded between turns to [bash, todo] -> must reopen ACP session so agy lists todo,
    // AND this prompt triggers a stale 404 on start #2 -> must recover cleanly on start #3!
    const r2 = await provider.complete({
      systemPrompt: "test",
      messages: [
        { role: "user", content: [{ type: "text", text: "Turn 1" }] },
        { role: "assistant", content: [{ type: "text", text: "ok-start-1" }] },
        { role: "user", content: [{ type: "text", text: "Turn 2 TRIGGER_404" }] },
      ],
      tools: [bashTool, todoTool],
      model: "gemini-4-neon",
      cwd: dir,
      onNotice: (n) => notices.push(n),
    });
    assert.equal(r2.content[0].text, "ok-start-3");
    assert.ok(notices.some((n) => /ACP session lost/i.test(n)), "should emit stale session recovery notice");

    const { readFileSync: readState } = await import("node:fs");
    const finalState = JSON.parse(readState(stateFile, "utf8"));
    assert.equal(finalState.starts, 3);
    assert.deepEqual(finalState.listedPerStart, [
      ["bash", "load_tools"],
      ["bash", "todo"],
      ["bash", "todo"],
    ]);
  } finally {
    await provider.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
