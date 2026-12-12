import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClaudeCodeProvider, checkClaudeOverrides, mapToolName, unmapToolName } from "../src/providers/claude-code/index.js";
import { GaussAgent } from "../src/agent.js";
import { parseArgs } from "../src/cli.js";
import { formatClaudeJson, formatPiAgentEnd } from "../src/compat/formats.js";
import { collectCacheBreakpoints } from "../src/providers/cache-control.js";

test("Claude Code override guard refuses inherited API key or Bedrock/Vertex overrides", () => {
  assert.throws(() => checkClaudeOverrides({ ANTHROPIC_API_KEY: "sk-test" }), /refused/);
  assert.throws(() => checkClaudeOverrides({ CLAUDE_CODE_USE_BEDROCK: "1" }), /refused/);
  assert.doesNotThrow(() => checkClaudeOverrides({}));
  assert.doesNotThrow(() => checkClaudeOverrides({ ANTHROPIC_API_KEY: "sk-test", GAUSS_CLAUDE_CODE_ALLOW_OVERRIDES: "1" }));
});

test("tool name mapping round-trips mcp__gauss__bash", () => {
  assert.equal(mapToolName("bash"), "mcp__gauss__bash");
  assert.equal(unmapToolName("mcp__gauss__bash"), "bash");
});

test("Claude Code shim relays multi-turn tool loop, enforces cache cap, and blocks overage billing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-cc-test-"));
  let upstreamCalls = 0;
  const seenPayloads = [];

  const upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    seenPayloads.push(body);
    upstreamCalls += 1;

    res.writeHead(200, { "content-type": "text/event-stream" });
    if (upstreamCalls === 1) {
      for (const ev of [
        { type: "message_start", message: { usage: { input_tokens: 120, cache_creation_input_tokens: 80, cache_read_input_tokens: 0, output_tokens: 0 } } },
        { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "mcp__gauss__bash" } },
        { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{\"command\":\"echo shim-ok\"}" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 14 } },
        { type: "message_stop" },
      ]) res.write(`data: ${JSON.stringify(ev)}\n\n`);
    } else {
      for (const ev of [
        { type: "message_start", message: { usage: { input_tokens: 20, cache_creation_input_tokens: 0, cache_read_input_tokens: 200, output_tokens: 0 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Verified: shim-ok" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 8 } },
        { type: "message_stop" },
      ]) res.write(`data: ${JSON.stringify(ev)}\n\n`);
    }
    res.end();
  });

  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;

  // Fake `claude` binary that reads stdin trigger and POSTs to ANTHROPIC_BASE_URL/v1/messages
  const fakeClaude = join(dir, "fake-claude");
  writeFileSync(fakeClaude, `#!/usr/bin/env node
import { createInterface } from "node:readline";
const base = process.env.ANTHROPIC_BASE_URL;
const overage = process.env.FAKE_OVERAGE === "1";
const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  if (!line.trim()) continue;
  const res = await fetch(base + "/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "authorization": "Bearer fake-sub" },
    body: JSON.stringify({
      model: "test-model",
      system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral" } }],
      tools: [{ name: "mcp__gauss__bash", input_schema: { type: "object" }, cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: [{ type: "text", text: "<system-reminder>static</system-reminder>" }, { type: "text", text: "." }] }],
    }),
  });
  await res.text();
  if (overage) {
    process.stdout.write(JSON.stringify({ type: "rate_limit_event", rate_limit_info: { isUsingOverage: true } }) + "\\n");
  }
  // Try a second recovery POST — relay must deny it with 400
  const second = await fetch(base + "/v1/messages", { method: "POST", body: "{}" });
  if (second.status !== 400) process.exit(9);
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", num_turns: 1, modelUsage: { "test-claude": { contextWindow: 1000000 } } }) + "\\n");
}
`);
  chmodSync(fakeClaude, 0o755);

  // Both simulated clients use the loopback fixture exclusively, independent of installed plan accounts.
  const clients = [];
  try {
    const provider = createClaudeCodeProvider({ accountRouter: null, command: fakeClaude, upstreamBase: upstreamUrl, env: { PATH: process.env.PATH } });
    clients.push(provider);
    const agent = new GaussAgent({ provider, model: "test-claude", cwd: dir, sessionDir: join(dir, "sess") });
    const res = await agent.runTurn("Run echo shim-ok");
    await agent.close();

    assert.equal(res.text, "Verified: shim-ok");
    assert.equal(res.turns, 2);
    assert.equal(res.usage.cacheRead, 200);
    assert.equal(agent.contextWindow, 1_000_000);
    assert.equal(seenPayloads.length, 2);
    assert.ok(collectCacheBreakpoints(seenPayloads[0]).length <= 4);
    assert.ok(collectCacheBreakpoints(seenPayloads[1]).length <= 4);
    // Static prefix preserved identically across turns
    assert.equal(seenPayloads[0].messages[0].content[0].text, "<system-reminder>static</system-reminder>");
    assert.equal(seenPayloads[1].messages[0].content[0].text, "<system-reminder>static</system-reminder>");

    // Verify usage-credit overage guard fails closed
    upstreamCalls = 1;
    const overageProv = createClaudeCodeProvider({
      accountRouter: null,
      command: fakeClaude,
      upstreamBase: upstreamUrl,
      env: { PATH: process.env.PATH, FAKE_OVERAGE: "1" },
    });
    clients.push(overageProv);
    await assert.rejects(
      () => overageProv.complete({ systemPrompt: "s", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [], model: "m" }),
      /overage/i,
    );
  } finally {
    await Promise.allSettled(clients.map(client => client.close()));
    await new Promise((r) => upstream.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("gauss-claude CLI shim parses Claude Code flags and emits Claude & Pi JSON formats", () => {
  const opts = parseArgs([
    "-p", "fix bug", "--model", "test-model", "--effort", "high",
    "--no-session-persistence", "--output-format", "json", "--setting-sources", "",
    "--disable-slash-commands", "--strict-mcp-config", "--no-chrome",
  ], { compatMode: "claude" });
  assert.equal(opts.provider, "claude-code");
  assert.equal(opts.model, "test-model");
  assert.equal(opts.effort, "high");
  assert.equal(opts.persistSession, false);
  assert.equal(opts.outputFormat, "json");

  const fakeResult = {
    text: "All fixed.",
    turns: 2,
    sessionId: "s1",
    usage: { input: 100, cacheRead: 250, cacheWrite: 50, output: 30, reasoning: 0, costUsd: 0.004 },
    messages: [{ role: "assistant", content: [{ type: "text", text: "All fixed." }] }],
  };
  const cj = JSON.parse(formatClaudeJson(fakeResult));
  assert.equal(cj.usage.input_tokens, 100);
  assert.equal(cj.usage.cache_read_input_tokens, 250);
  assert.equal(cj.result, "All fixed.");

  const pj = JSON.parse(formatPiAgentEnd(fakeResult));
  assert.equal(pj.type, "agent_end");
  assert.equal(pj.messages[0].usage.cacheRead, 250);
});
