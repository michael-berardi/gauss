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
  // Headless stream-json fallback
  for await (const line of rl) {
    if (!line.trim()) continue;
    process.stdout.write(JSON.stringify({ type: "assistant", conversation_id: "conv-9", message: { content: [{ type: "text", text: "Headless OK" }] } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "result", usage: { input_tokens: 50, output_tokens: 6 } }) + "\\n");
  }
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

    // 2. Headless fallback transport
    const headlessProvider = createAgyProvider({ command: fakeAgy, transport: "headless" });
    const agent2 = new GaussAgent({ provider: headlessProvider, model: "test-agy-model", cwd: dir, sessionDir: join(dir, "s2") });
    const res2 = await agent2.runTurn("Test headless");
    await agent2.close();
    assert.equal(res2.text, "Headless OK");
    assert.equal(res2.usage.input, 50);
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
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-cancel", configOptions: [] } });
  } else if (msg.method === "session/cancel") {
    if (activePromptId !== null) {
      const id = activePromptId;
      activePromptId = null;
      setTimeout(() => send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } }), 40);
    }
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
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-r", configOptions: [] } });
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
