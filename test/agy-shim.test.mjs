import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMcpBridge } from "../src/providers/agy/mcp-bridge.js";
import { AgyAcpSession } from "../src/providers/agy/acp-session.js";
import { createAgyProvider } from "../src/providers/agy/index.js";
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
    assert.ok(elapsed < 2400, `expected clamped call to finish well before 2.5s MCP deadline, took ${elapsed}ms`);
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
      try {
        await fetch(mcp.url, {
          method: "POST",
          headers,
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "bash", arguments: { command: "sleep 0.4 && echo slow-step-done" } } }),
          signal: AbortSignal.timeout(120),
        });
      } catch {
        wedged = true;
      }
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
