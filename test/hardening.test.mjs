import { test } from "node:test";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { createServer } from "node:http";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GaussAgent, BASH_TOOL, TranscriptStore, runBashTool, compactDeterministic, createClaudeCodeProvider, createAgyProvider, createAnthropicProvider, createGeminiProvider, createOpenAiChatProvider, createOpenAiResponsesProvider, toAnthropicMessages, toChatMessages } from "../src/index.js";
import { ClaudeTurnRelay } from "../src/providers/claude-code/relay.js";
import { runAgyHeadless } from "../src/providers/agy/headless.js";
import { AgyAcpSession, isDeclaredBridgeCall } from "../src/providers/agy/acp-session.js";
import { buildAgyPrompt } from "../src/providers/agy/index.js";

const user = (text) => ({ role: "user", content: [{ type: "text", text }] });
const reply = (content, stopReason = "end_turn") => ({ content: [].concat(content), stopReason, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } });
const text = (t) => ({ type: "text", text: t });
const call = (id, name, input = {}) => ({ type: "tool_use", id, name, input });
const agentWith = (complete, opts = {}) => new GaussAgent({ provider: { name: "mock", complete }, model: "m", cwd: tmpdir(), persistSession: false, workspaceHeader: false, meter: false, ...opts });

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "gauss-hardening-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
async function serve(t, handler) {
  const server = createServer(handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}
const sse = (res, events) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const ev of events) res.write(`data: ${typeof ev === "string" ? ev : JSON.stringify(ev)}\n\n`);
  res.end();
};
function script(dir, name, source) {
  const file = join(dir, name);
  writeFileSync(file, `#!/usr/bin/env node\n${source}`);
  chmodSync(file, 0o755);
  return file;
}
const body = async (req) => { let s = ""; for await (const c of req) s += c; return JSON.parse(s); };
const anthropicReply = (t) => [
  { type: "message_start", message: { usage: { input_tokens: 1 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: t } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
  { type: "message_stop" },
];
// A stand-in for the claude CLI: one request, carrying the system prompt it read when it started.
const FAKE_CLAUDE = `
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
const system = readFileSync(process.argv[process.argv.indexOf("--system-prompt-file") + 1], "utf8");
for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const key = process.env.FAKE_API_KEY ? { "x-api-key": "k" } : { authorization: "Bearer sub" };
  const res = await fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", { method: "POST", headers: { "content-type": "application/json", ...key }, body: JSON.stringify({ system, messages: [] }) });
  await res.text();
}
`;

// ---------------------------------------------------------------- agent loop

test("abort() runs no tool call that had not started", async () => {
  const ran = [];
  let agent;
  const tools = [{ name: "act", parameters: {}, async execute(id) { ran.push(id); if (id === "a") agent.abort(); return { output: "ok" }; } }];
  agent = agentWith(async () => reply([call("a", "act"), call("b", "act"), call("c", "act")], "tool_use"), { tools, serialTools: true });
  const res = await agent.runTurn("go");
  assert.equal(res.aborted, true);
  assert.deepEqual(ran, ["a"]);
  const results = res.messages.filter((m) => m.role === "tool");
  assert.equal(results.length, 3, "every call still has its result");
  assert.match(results[2].content, /turn was stopped/);
});

test("abort() while an approval is pending does not run the approved call", async () => {
  let ran = 0;
  let agent;
  agent = agentWith(async () => reply(call("a", "act"), "tool_use"), {
    tools: [{ name: "act", parameters: {}, async execute() { ran += 1; return { output: "ok" }; } }],
    beforeToolCall: async () => { agent.abort(); return undefined; },
  });
  assert.equal((await agent.runTurn("go")).aborted, true);
  assert.equal(ran, 0);
});

test("a provider error that merely says 'aborted' is a failure, not a silent stop", async () => {
  const agent = agentWith(async () => { throw new Error("upstream aborted the request"); });
  await assert.rejects(() => agent.runTurn("go"), /upstream aborted/);
  let seen = 0;
  const recovering = agentWith(async () => { seen += 1; if (seen === 1) throw new Error("stream canceled by server"); return reply(text("ok")); });
  recovering.onProviderError = async () => ({ retry: true });
  assert.equal((await recovering.runTurn("go")).text, "ok");
});

test("a message steered into a failed or stopped turn keeps its place in the conversation", async () => {
  let agent;
  let n = 0;
  agent = agentWith(async () => { n += 1; if (n === 1) { agent.steer("second"); throw new Error("boom"); } return reply(text("done")); });
  await assert.rejects(() => agent.runTurn("first"), /boom/);
  const res = await agent.runTurn("third");
  assert.deepEqual(res.messages.filter((m) => m.role === "user").map((m) => m.content[0].text), ["first", "second", "third"]);
  assert.equal(n, 2, "nothing was left to answer a second time");
});

test("a recovery may carry the next model's own limits", async () => {
  const seen = [];
  const agent = agentWith(async (req) => { seen.push([req.model, req.maxOutputTokens, req.effort]); if (seen.length === 1) throw new Error("529"); return reply(text("ok")); }, { maxOutputTokens: 64_000, effort: "high" });
  agent.onProviderError = async () => ({ retry: true, model: "small", maxOutputTokens: 4_000, effort: "" });
  await agent.runTurn("go");
  assert.deepEqual(seen, [["m", 64_000, "high"], ["small", 4_000, ""]]);
});

test("compaction trusts the provider's token count over the local estimate", async () => {
  const agent = agentWith(async () => reply(text("ok")), { contextWindow: 10_000, autoCompact: true });
  for (let i = 0; i < 20; i++) agent.transcript.messages.push(user(`question ${i} ${"x".repeat(400)}`), { role: "assistant", content: [text("y".repeat(400))] });
  const before = agent.transcript.messages.length;
  agent.lastContextTokens = 9_500; // the estimate says ~4k: tool schemas are invisible to it
  await agent.runTurn("go");
  assert.ok(agent.transcript.messages.length < before, "old exchanges were folded");
});

test("compaction drops images of old tool results", () => {
  const messages = [user("look"), { role: "assistant", content: [call("a", "read")] }, { role: "tool", tool_use_id: "a", name: "read", content: "Read image", images: [{ type: "image", mime: "image/png", data: "AAAA" }] }, ...Array.from({ length: 6 }, (_, i) => user(`m${i}`))];
  const out = compactDeterministic(messages);
  assert.equal(out.messages[2].images, undefined);
  assert.match(out.messages[2].content, /1 image\(s\) removed/);
});

test("a host that declares no tools never has bash run because a model named it", async (t) => {
  const marker = join(scratch(t), "ran");
  for (const tools of [[], [{ name: "other", parameters: {} }]]) {
    let n = 0;
    const agent = agentWith(async () => { n += 1; return n === 1 ? reply(call("a", "bash", { command: `touch '${marker}'` }), "tool_use") : reply(text("ok")); }, { tools });
    const res = await agent.runTurn("go");
    assert.match(res.messages.find((m) => m.role === "tool").content, /Unknown tool "bash"/);
    assert.equal(existsSync(marker), false);
  }
});

test("hooks work on the built-in bash tool", async (t) => {
  const dir = scratch(t);
  let n = 0;
  const agent = agentWith(async () => { n += 1; return n === 1 ? reply([call("a", "bash", { command: "echo raw" }), call("b", "bash", { command: "echo no" })], "tool_use") : reply(text("ok")); }, {
    cwd: dir, sessionDir: join(dir, "s"), tools: [BASH_TOOL],
    beforeToolCall: async (tc) => (tc.id === "b" ? { block: true, reason: "denied" } : { input: { command: "echo changed" } }),
    afterToolResult: async () => ({ isError: true }),
  });
  const results = (await agent.runTurn("go")).messages.filter((m) => m.role === "tool");
  assert.deepEqual(results.map((m) => m.content), ["changed", "denied"]);
  assert.equal(results[0].is_error, true, "a hook that returns only a flag keeps the output");
});

test("stopping a turn after compaction neither keeps the cancelled request nor cuts off real messages", async () => {
  const seed = (agent) => {
    for (let i = 0; i < 7; i++) agent.transcript.messages.push(user(`question ${i} ${"x".repeat(400)}`), { role: "assistant", content: [text("y".repeat(400))] });
    agent.transcript.messages.push(user("one more"));
    agent.lastContextTokens = 9_500;
    return agent.transcript.messages.length;
  };
  const opts = { contextWindow: 10_000, autoCompact: true, tools: [{ name: "act", parameters: {}, execute: async () => ({ output: "ok" }) }] };
  let agent = agentWith(async () => { agent.abort(); throw new Error("stopped"); }, opts);
  let before = seed(agent);
  let res = await agent.runTurn("cancel me");
  assert.ok(res.messages.length < before, "the turn compacted");
  assert.doesNotMatch(JSON.stringify(res.messages), /cancel me/);

  // Later in the same turn the folded list has grown back to exactly the length at which it once held only the question.
  let n = 0;
  agent = agentWith(async ({ messages }) => {
    if (messages.length === before + 1) { agent.abort(); throw new Error("stopped"); }
    n += 1;
    return reply(call(`t${n}`, "act"), "tool_use");
  }, { ...opts, maxTurns: 30 });
  before = seed(agent);
  res = await agent.runTurn("work");
  assert.equal(res.aborted, true);
  assert.equal(res.messages.length, before + 1, "nothing was cut off");
  assert.equal(res.messages.at(-1).role, "tool");
  assert.doesNotMatch(JSON.stringify(res.messages), /interrupted/);
});

test("a stop that arrives inside a host hook ends the turn before the provider is asked", async () => {
  let asked = 0;
  let agent = agentWith(async () => { asked += 1; return reply(text("late")); });
  agent.transformContext = async () => { agent.abort(); };
  let res = await agent.runTurn("go");
  assert.equal(res.aborted, true);
  assert.deepEqual(res.messages, []);
  agent = agentWith(async () => { asked += 1; return reply(text("late")); });
  agent.resolveTurn = async () => { agent.abort(); throw new Error("hook gave up"); };
  res = await agent.runTurn("go");
  assert.equal(res.aborted, true);
  assert.equal(asked, 0);
});

test("a recovered provider error costs no turn, and recovering forever still ends", async () => {
  let n = 0;
  const once = agentWith(async () => { n += 1; if (n === 1) throw new Error("529"); return reply(text("ok")); }, { maxTurns: 1, onProviderError: async () => ({ retry: true }) });
  assert.equal((await once.runTurn("go")).text, "ok");
  n = 0;
  const never = agentWith(async () => { n += 1; throw new Error("529"); }, { maxTurns: 3, onProviderError: async () => ({ retry: true }) });
  assert.equal((await never.runTurn("go")).maxTurnsReached, true);
  assert.ok(n < 30);
});

test("a price the provider reports is not added to the one computed from rates", async () => {
  const agent = agentWith(async () => ({ content: [text("ok")], usage: { input: 100, output: 0, cost: 0.5 } }), { rates: { input: 0.01 } });
  assert.equal((await agent.runTurn("go")).usage.costUsd, 0.5);
  const priced = agentWith(async () => ({ content: [text("ok")], usage: { input: 100, output: 0, cost: 0 } }), { rates: { input: 0.01 } });
  assert.equal((await priced.runTurn("go")).usage.costUsd, 1);
});

test("a context window the host passes is a ceiling the provider cannot raise", async () => {
  let reported = 1_000_000;
  const complete = async () => ({ content: [text("ok")], usage: { input: 1, output: 1, contextWindow: reported } });
  const budget = agentWith(complete, { contextWindow: 100_000 });
  await budget.runTurn("a");
  assert.equal(budget.contextWindow, 100_000);
  reported = 50_000;
  await budget.runTurn("b");
  assert.equal(budget.contextWindow, 50_000);
  reported = 1_000_000;
  const cli = agentWith(complete, { contextWindow: 200_000, explicitContextWindow: false });
  await cli.runTurn("a");
  assert.equal(cli.contextWindow, 1_000_000, "a mere default gives way");
});

test("a message steered in while a turn is being set up reaches its first model call", async () => {
  let asked = 0;
  const agent = agentWith(async () => { asked += 1; return reply(text("ok")); });
  agent.steer("and this");
  const res = await agent.runTurn("do that");
  assert.deepEqual(res.messages.filter((m) => m.role === "user").map((m) => m.content[0].text), ["do that", "and this"]);
  assert.equal(asked, 1, "one call answers both");
});

test("an unreadable transcript resumes from its last good copy", (t) => {
  const dir = scratch(t);
  const store = new TranscriptStore(dir);
  store.messages = [user("kept")];
  store.save({ good: true });
  writeFileSync(store.file, "{ not json");
  const agent = agentWith(async () => reply(text("ok")), { persistSession: true, sessionDir: dir });
  assert.equal(agent.loadSession(), true);
  assert.equal(agent.transcript.messages[0].content[0].text, "kept");
});

test("bash starts nothing once the turn is stopped", async (t) => {
  const dir = scratch(t);
  const res = await runBashTool({ command: "touch ran" }, { cwd: dir, signal: AbortSignal.abort() });
  assert.equal(res.cancelled, true);
  assert.equal(existsSync(join(dir, "ran")), false);
});

// ---------------------------------------------------------------- message conversion

test("Anthropic messages never replay another model's thinking", () => {
  const assistant = (model, block) => [user("hi"), { role: "assistant", model, content: [block, text("ok")] }];
  const kinds = (messages) => toAnthropicMessages(messages, { targetModel: "claude-x" })[1].content.map((b) => b.type);
  assert.deepEqual(kinds(assistant("claude-x", { type: "thinking", thinking: "t", signature: "sig" })), ["thinking", "text"]);
  assert.deepEqual(kinds(assistant("claude-x", { type: "redacted_thinking", data: "d" })), ["redacted_thinking", "text"]);
  assert.deepEqual(kinds(assistant("other", { type: "thinking", thinking: "t", signature: "sig" })), ["text"]);
  // Recognised by shape when the message does not name its model: an OpenAI-compatible "signature" is refused with a 400.
  assert.deepEqual(kinds(assistant(undefined, { type: "thinking", thinking: "t", signature: "reasoning_content", thinkingField: "reasoning_content" })), ["text"]);
  assert.deepEqual(kinds(assistant(undefined, { type: "thinking", thinking: "t", signature: '[{"type":"reasoning.text"}]' })), ["text"]);
});

test("Anthropic messages carry no blank text block", () => {
  const image = { type: "image", mime: "image/png", data: "AAAA" };
  assert.deepEqual(toAnthropicMessages([{ role: "user", content: [text(""), image] }])[0].content.map((b) => b.type), ["image"]);
  assert.ok(toAnthropicMessages([user("  ")])[0].content[0].text.trim());
});

test("images a tool returned reach the model", () => {
  const messages = [user("look"), { role: "assistant", content: [call("a", "read")] }, { role: "tool", tool_use_id: "a", name: "read", content: "Read image", images: [{ type: "image", mime: "image/png", data: "AAAA" }] }];
  assert.deepEqual(toAnthropicMessages(messages).at(-1).content[0].content.map((b) => b.type), ["text", "image"]);
  const chat = toChatMessages("", messages);
  assert.equal(chat.at(-2).role, "tool");
  assert.equal(chat.at(-1).content.at(-1).image_url.url, "data:image/png;base64,AAAA");
});

// ---------------------------------------------------------------- HTTP providers

test("a stream that closes early is an error, not a complete reply", async (t) => {
  let events = [];
  const baseUrl = await serve(t, async (req, res) => { await body(req); sse(res, events); });
  const ask = (p) => p.complete({ systemPrompt: "s", messages: [user("hi")], tools: [], model: "m" });
  events = anthropicReply("half").slice(0, 3);
  await assert.rejects(() => ask(createAnthropicProvider({ baseUrl, apiKey: "k" })), (e) => e.status === 502 && /upstream_error/.test(e.message));
  events = [];
  await assert.rejects(() => ask(createOpenAiChatProvider({ baseUrl, apiKey: "k" })), /upstream_error/);
  await assert.rejects(() => ask(createOpenAiResponsesProvider({ baseUrl, apiKey: "k" })), /upstream_error/);
});

test("errors inside a 200 stream surface with their status or code", async (t) => {
  let events = [];
  const baseUrl = await serve(t, async (req, res) => { await body(req); sse(res, events); });
  const ask = (p) => p.complete({ systemPrompt: "s", messages: [user("hi")], tools: [], model: "m" });
  events = [{ error: { code: 502, message: "Provider returned error" } }];
  await assert.rejects(() => ask(createOpenAiChatProvider({ baseUrl, apiKey: "k" })), (e) => e.status === 502);
  events = [{ type: "error", code: "rate_limit_exceeded", message: "slow down" }];
  await assert.rejects(() => ask(createOpenAiResponsesProvider({ baseUrl, apiKey: "k" })), /slow down \(rate_limit_exceeded\)/);
  events = [{ type: "error", error: { type: "overloaded_error", message: "busy" } }];
  await assert.rejects(() => ask(createAnthropicProvider({ baseUrl, apiKey: "k" })), /busy \(overloaded_error\)/);
  events = [{ error: { code: 503, message: "down", status: "UNAVAILABLE" } }];
  await assert.rejects(() => ask(createGeminiProvider({ baseUrl, apiKey: "k" })), (e) => e.status === 503);
});

test("Gemini takes JSON Schema tools and gets its thought signatures back", async (t) => {
  const seen = [];
  const baseUrl = await serve(t, async (req, res) => {
    seen.push(await body(req));
    sse(res, [{ candidates: [{ content: { parts: [{ text: "musing", thought: true }, { functionCall: { name: "bash", args: {} }, thoughtSignature: "sig" }] } }] }]);
  });
  const gem = createGeminiProvider({ baseUrl, apiKey: "k" });
  const tools = [{ name: "bash", parameters: { type: "object", properties: {}, additionalProperties: false } }];
  const first = await gem.complete({ systemPrompt: "s", messages: [user("hi")], tools, model: "m" });
  assert.deepEqual(first.content.map((b) => b.type), ["tool_use"], "a thought is not the reply");
  const declared = seen[0].tools[0].functionDeclarations[0];
  assert.equal(declared.parametersJsonSchema.additionalProperties, false);
  assert.equal(declared.parameters, undefined);
  await gem.complete({ systemPrompt: "s", messages: [user("hi"), { role: "assistant", content: first.content }, { role: "tool", tool_use_id: first.content[0].id, name: "bash", content: "ok" }], tools, model: "m" });
  assert.equal(seen[1].contents[1].parts[0].thoughtSignature, "sig");
});

test("a connection lost mid-reply is an outage for every HTTP provider", async (t) => {
  const baseUrl = await serve(t, async (req, res) => {
    await body(req);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(": hi\n\n");
    setTimeout(() => res.destroy(), 20);
  });
  for (const make of [createAnthropicProvider, createOpenAiChatProvider, createOpenAiResponsesProvider, createGeminiProvider]) {
    await assert.rejects(() => make({ baseUrl, apiKey: "k" }).complete({ systemPrompt: "s", messages: [user("hi")], tools: [], model: "m" }), (e) => e.status === 502 && /upstream_error/.test(e.message), make.name);
  }
});

test("an error event carries the status its type stands for", async (t) => {
  const baseUrl = await serve(t, async (req, res) => { await body(req); sse(res, [{ type: "error", error: { type: "overloaded_error", message: "busy" } }]); });
  await assert.rejects(() => createAnthropicProvider({ baseUrl, apiKey: "k" }).complete({ systemPrompt: "s", messages: [user("hi")], tools: [], model: "m" }), (e) => e.status === 529);
});

test("an endpoint that refuses the output cap is asked again the way it wants, once", async (t) => {
  const seen = [];
  const baseUrl = await serve(t, async (req, res) => {
    const p = await body(req);
    seen.push(p);
    const refuse = (message) => res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: { message } }));
    if (p.max_tokens) return void refuse("Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.");
    if (p.max_output_tokens) return void refuse("Unsupported parameter: max_output_tokens");
    if (p.model === "broken") return void refuse("max_completion_tokens is too large");
    sse(res, req.url.endsWith("/responses")
      ? [{ type: "response.output_text.delta", delta: "ok" }, { type: "response.completed", response: { status: "completed" } }]
      : [{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }, "[DONE]"]);
  });
  const ask = (p, model = "m") => p.complete({ systemPrompt: "s", messages: [user("hi")], tools: [], model, maxOutputTokens: 77 });
  const chat = createOpenAiChatProvider({ baseUrl, apiKey: "k" });
  assert.equal((await ask(chat)).content[0].text, "ok");
  await ask(chat);
  assert.deepEqual(seen.map((p) => [p.max_tokens, p.max_completion_tokens]), [[77, undefined], [undefined, 77], [undefined, 77]], "and it is remembered");
  seen.length = 0;
  await assert.rejects(() => ask(chat, "broken"), (e) => e.status === 400);
  assert.equal(seen.length, 2);
  seen.length = 0;
  const responses = createOpenAiResponsesProvider({ baseUrl, apiKey: "k" });
  assert.equal((await ask(responses)).content[0].text, "ok");
  assert.deepEqual(seen.map((p) => p.max_output_tokens), [77, undefined]);
});

test("every HTTP provider takes headers computed from the key in use", async (t) => {
  const seen = [];
  const baseUrl = await serve(t, async (req, res) => { seen.push(req.headers["x-account"]); req.resume(); res.writeHead(418).end(); });
  for (const make of [createAnthropicProvider, createOpenAiChatProvider, createOpenAiResponsesProvider, createGeminiProvider]) {
    await assert.rejects(() => make({ baseUrl, apiKey: async () => "key", headers: async (key) => ({ "x-account": `of-${key}` }) }).complete({ systemPrompt: "s", messages: [user("hi")], tools: [], model: "m" }), (e) => e.status === 418);
  }
  assert.deepEqual(seen, ["of-key", "of-key", "of-key", "of-key"]);
});

test("streamed reasoning_details are joined into the entries they came from", async (t) => {
  const piece = (d) => ({ choices: [{ delta: { reasoning_details: [d] } }] });
  const baseUrl = await serve(t, async (req, res) => {
    await body(req);
    sse(res, [
      piece({ type: "reasoning.text", text: "Let me ", index: 0, id: null, signature: null }), piece({ type: "reasoning.text", text: "think.", index: 0 }),
      piece({ type: "reasoning.text", signature: "sig", index: 0 }), piece({ type: "reasoning.encrypted", data: "AA", index: 1 }), piece({ type: "reasoning.encrypted", data: "BB", index: 2 }),
      { choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] },
    ]);
  });
  const res = await createOpenAiChatProvider({ baseUrl, apiKey: "k" }).complete({ systemPrompt: "s", messages: [user("hi")], tools: [], model: "m" });
  const sent = toChatMessages("", [{ role: "assistant", model: "m", content: res.content }], { targetModel: "m" });
  assert.deepEqual(sent[0].reasoning_details, [
    { type: "reasoning.text", text: "Let me think.", index: 0, id: null, signature: "sig" },
    { type: "reasoning.encrypted", data: "AA", index: 1 }, { type: "reasoning.encrypted", data: "BB", index: 2 },
  ]);
});

test("a tool call whose arguments were cut off is answered, not run", async (t) => {
  let hits = 0;
  const baseUrl = await serve(t, async (req, res) => {
    await body(req);
    hits += 1;
    sse(res, hits === 1
      ? [{ choices: [{ delta: { tool_calls: [{ index: 0, id: "a", function: { name: "act", arguments: '{"only":"one' } }] }, finish_reason: "length" }] }]
      : [{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }]);
  });
  for (const extra of [{ tools: [{ name: "act", parameters: {}, execute: async () => { throw new Error("ran"); } }] }, { tools: [BASH_TOOL] }]) {
    hits = 0;
    const agent = new GaussAgent({ provider: createOpenAiChatProvider({ baseUrl, apiKey: "k" }), model: "m", cwd: tmpdir(), persistSession: false, workspaceHeader: false, meter: false, ...extra });
    const res = await agent.runTurn("go");
    assert.match(res.messages.find((m) => m.role === "tool").content, /not run: the arguments were not valid JSON/);
    assert.equal(res.text, "ok");
  }
});

test("Gemini: an empty reply names its cause, and thoughts count as output", async (t) => {
  let events = [];
  const baseUrl = await serve(t, async (req, res) => { await body(req); sse(res, events); });
  const ask = () => createGeminiProvider({ baseUrl, apiKey: "k" }).complete({ systemPrompt: "s", messages: [{ role: "user", content: [text(""), { type: "image", mime: "image/png", data: "AAAA" }] }], tools: [], model: "m" });
  await assert.rejects(ask, (e) => e.status === 502);
  events = [{ promptFeedback: { blockReason: "SAFETY" } }];
  await assert.rejects(ask, /refused the prompt \(SAFETY\)/);
  events = [{ candidates: [{ finishReason: "MALFORMED_FUNCTION_CALL" }] }];
  await assert.rejects(ask, /MALFORMED_FUNCTION_CALL/);
  events = [{ candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, thoughtsTokenCount: 7 } }];
  const res = await ask();
  assert.equal(res.usage.output, 9);
  assert.equal(res.usage.reasoning, 7);
});

// ---------------------------------------------------------------- Claude Code

test("Claude Code: repeated upstream outages fail the turn instead of hanging it", { timeout: 20_000 }, async (t) => {
  let hits = 0;
  const upstreamBase = await serve(t, (req, res) => { hits += 1; req.resume(); res.writeHead(529, { "content-type": "application/json" }).end('{"error":{"type":"overloaded_error","message":"Overloaded"}}'); });
  const provider = createClaudeCodeProvider({ command: script(scratch(t), "claude", FAKE_CLAUDE), upstreamBase, env: { PATH: process.env.PATH }, accountRouter: null });
  t.after(() => provider.close());
  await assert.rejects(() => provider.complete({ systemPrompt: "s", messages: [user("hi")], tools: [], model: "m" }), (e) => /Overloaded/.test(e.message) && e.status === 529);
  assert.equal(hits, 3);
});

test("Claude Code: an idle upstream that never answers times out", { timeout: 20_000 }, async (t) => {
  const upstreamBase = await serve(t, (req) => { req.resume(); });
  const provider = createClaudeCodeProvider({ command: script(scratch(t), "claude", FAKE_CLAUDE), upstreamBase, idleTimeoutMs: 150, env: { PATH: process.env.PATH }, accountRouter: null });
  t.after(() => provider.close());
  await assert.rejects(() => provider.complete({ systemPrompt: "s", messages: [user("hi")], tools: [], model: "m" }), /idle timeout/);
});

test("Claude Code: a missing CLI fails the turn and leaves the host running", async (t) => {
  const provider = createClaudeCodeProvider({ command: join(scratch(t), "no-such-claude"), env: { PATH: "" }, accountRouter: null });
  t.after(() => provider.close());
  const ask = () => provider.complete({ systemPrompt: "s", messages: [user("hi")], tools: [], model: "m" });
  await assert.rejects(ask, /could not run .*no-such-claude/);
  await assert.rejects(ask, /could not run/, "and the provider is still usable");
});

test("Claude Code: a login that is an API key is refused before anything is forwarded", async (t) => {
  let hits = 0;
  const upstreamBase = await serve(t, (_req, res) => { hits += 1; res.end(); });
  const provider = createClaudeCodeProvider({ command: script(scratch(t), "claude", FAKE_CLAUDE), upstreamBase, env: { PATH: process.env.PATH, FAKE_API_KEY: "1" }, accountRouter: null });
  t.after(() => provider.close());
  await assert.rejects(() => provider.complete({ systemPrompt: "s", messages: [user("hi")], tools: [], model: "m" }), /API key, not a Claude subscription/);
  assert.equal(hits, 0);
});

test("Claude Code: a worker warmed for one prompt never answers another of the same length", async (t) => {
  const systems = [];
  const upstreamBase = await serve(t, async (req, res) => { systems.push((await body(req)).system); sse(res, anthropicReply("ok")); });
  const provider = createClaudeCodeProvider({ command: script(scratch(t), "claude", FAKE_CLAUDE), upstreamBase, env: { PATH: process.env.PATH }, accountRouter: null });
  t.after(() => provider.close());
  const ask = (systemPrompt, tools = []) => provider.complete({ systemPrompt, messages: [user("hi")], tools, model: "m", effort: "" });
  await ask("group A");
  provider.prewarm({ model: "m", effort: "", systemPrompt: "group A", tools: [] });
  await new Promise((r) => setTimeout(r, 400)); // the worker has read its prompt
  await ask("group B");
  assert.deepEqual(systems, ["group A", "group B"]);
});

test("Claude Code: another login is tried on a 403 refusal, never after output", async (t) => {
  let hits = 0;
  let mode = "refuse";
  const upstreamBase = await serve(t, async (req, res) => {
    await body(req);
    hits += 1;
    if (mode === "refuse" && hits === 1) return void res.writeHead(403, { "content-type": "application/json" }).end('{"error":{"type":"permission_error","message":"OAuth authentication is currently not allowed for this organization."}}');
    if (mode === "late") return void sse(res, [...anthropicReply("partial").slice(0, 3), { type: "error", error: { type: "rate_limit_error", message: "rate limit" } }]);
    sse(res, anthropicReply("ok"));
  });
  const dirs = [scratch(t), scratch(t)];
  const provider = createClaudeCodeProvider({ command: script(scratch(t), "claude", FAKE_CLAUDE), upstreamBase, configDirs: dirs, env: { PATH: process.env.PATH }, accountRouter: null });
  t.after(() => provider.close());
  const ask = () => provider.complete({ systemPrompt: "s", messages: [user("hi")], tools: [], model: "m" });
  assert.equal((await ask()).content[0].text, "ok");
  assert.equal(hits, 2);
  mode = "late";
  hits = 0;
  await assert.rejects(ask, /rate limit/);
  assert.equal(hits, 1);
});

test("the Claude relay serves one turn at a time", async (t) => {
  const relay = new ClaudeTurnRelay({ upstreamBase: "http://127.0.0.1:9" });
  await relay.start();
  t.after(() => relay.close());
  relay.beginTurn().done.catch(() => {});
  assert.throws(() => relay.beginTurn(), /busy with another turn/);
  relay.finishTurn();
  assert.doesNotThrow(() => relay.beginTurn());
});

test("Claude Code: a turn stopped while a login is being chosen sends nothing", async (t) => {
  let hits = 0;
  const upstreamBase = await serve(t, async (req, res) => { await body(req); hits += 1; sse(res, anthropicReply("late")); });
  const dir = scratch(t);
  const stop = new AbortController();
  const accountRouter = async () => { stop.abort(new Error("Interrupted")); return { ok: true, account: { id: "one", configDir: dir } }; };
  const provider = createClaudeCodeProvider({ command: script(scratch(t), "claude", FAKE_CLAUDE), upstreamBase, env: { PATH: process.env.PATH }, accountRouter });
  t.after(() => provider.close());
  await assert.rejects(() => provider.complete({ systemPrompt: "s", messages: [user("hi")], tools: [], model: "m", signal: stop.signal }), /Interrupted/);
  assert.equal(hits, 0);
  const relay = new ClaudeTurnRelay({ upstreamBase });
  t.after(() => relay.close());
  assert.throws(() => relay.beginTurn({ signal: stop.signal }), /cancelled/);
});

test("Claude Code: each model has its own context window, and a swept temp folder is made again", async (t) => {
  const root = scratch(t);
  const upstreamBase = await serve(t, async (req, res) => { await body(req); sse(res, anthropicReply("ok")); });
  const command = script(scratch(t), "claude", `${FAKE_CLAUDE}
const model = process.argv[process.argv.indexOf("--model") + 1];
if (model !== "quiet") process.stdout.write(JSON.stringify({ type: "result", modelUsage: { "a-helper": { contextWindow: 200000 }, ["big-" + model]: { contextWindow: 1000000 } } }) + "\\n");
`);
  const provider = createClaudeCodeProvider({ command, upstreamBase, tmpRoot: root, env: { PATH: process.env.PATH }, accountRouter: null });
  t.after(() => provider.close());
  const ask = (model) => provider.complete({ systemPrompt: "s", messages: [user("hi")], tools: [], model });
  assert.equal((await ask("large")).usage.contextWindow, 1_000_000, "the model asked for, not a helper listed first");
  assert.equal(provider.contextWindow, 1_000_000);
  for (const name of readdirSync(root)) rmSync(join(root, name), { recursive: true });
  assert.equal((await ask("quiet")).usage.contextWindow, undefined, "another model's window says nothing about this one");
  assert.equal(provider.contextWindow, 0);
});

test("Claude Code: settings that would change the request stay out of the CLI's environment", async (t) => {
  const dir = scratch(t);
  const dump = join(dir, "env.json");
  const upstreamBase = await serve(t, async (req, res) => { await body(req); sse(res, anthropicReply("ok")); });
  const command = script(dir, "claude", `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(dump)}, JSON.stringify(Object.keys(process.env)));\n${FAKE_CLAUDE}`);
  const provider = createClaudeCodeProvider({ command, upstreamBase, env: { PATH: process.env.PATH, ANTHROPIC_CUSTOM_HEADERS: "a: b", CLAUDE_CODE_EXTRA_BODY: "{}", CLAUDE_CODE_EFFORT_LEVEL: "max" }, extraEnv: { DISABLE_TELEMETRY: "1" }, accountRouter: null });
  t.after(() => provider.close());
  await provider.complete({ systemPrompt: "s", messages: [user("hi")], tools: [], model: "m" });
  const names = JSON.parse(readFileSync(dump, "utf8"));
  assert.ok(names.includes("DISABLE_TELEMETRY"));
  assert.deepEqual(names.filter((n) => /CUSTOM_HEADERS|EXTRA_BODY|EFFORT_LEVEL/.test(n)), []);
});

// ---------------------------------------------------------------- Antigravity

test("agy: only calls to Gauss's own bridge are granted", () => {
  const declared = new Set(["bash", "edit", "memory_read"]);
  const granted = (tc) => isDeclaredBridgeCall(tc, declared);
  assert.ok(granted({ name: "mcp_gauss-tools_bash" }));
  assert.ok(granted({ name: "mcp__gauss-tools__memory_read" }));
  assert.ok(granted({ title: "MCP Tool bash" }));
  assert.ok(granted({ title: "MCP Tool mcp_gauss-tools_edit" }));
  assert.ok(granted({ name: "call_mcp_tool", args: { ServerName: "gauss-tools", ToolName: "bash" } }));
  // A guessed name on our own server: the bridge answers it with the list of tools. A refusal would end agy's whole turn.
  assert.ok(granted({ name: "mcp__gauss-tools__undeclared" }));
  assert.ok(granted({ name: "call_mcp_tool", args: { ServerName: "gauss-tools", ToolName: "read_file" } }));

  for (const tc of [
    { name: "bash" }, { name: "edit", title: "Edit file" }, // native tools that share a declared name
    { name: "run_command", title: "Run command: echo gauss-tools" }, // model-written text naming the bridge
    { title: "echo gauss-tools" }, { title: "MCP Tool bash; rm -rf ~" },
    { name: "run_command", args: { ServerName: "gauss-tools", ToolName: "bash" } }, // model-written arguments
    { name: "run_command", title: "MCP Tool bash" },
    { name: "mcp_other_bash", title: "MCP Tool bash" }, { name: "call_mcp_tool", args: { ServerName: "other", ToolName: "bash" } },
    { title: "MCP Tool undeclared" }, // no server named
    {}, undefined,
  ]) assert.equal(granted(tc), false, JSON.stringify(tc));
  assert.equal(isDeclaredBridgeCall({ name: "mcp_gauss-tools_bash" }, new Set()), false);
  // Another server whose name only starts like ours.
  assert.equal(granted({ name: "mcp_gauss-tools_other_exec" }), false);
  assert.equal(granted({ name: "mcp_gauss-tools_bash" }), true);
});

test("agy: a session that starts mid-conversation is told what it missed", () => {
  assert.equal(buildAgyPrompt([user("hello")]), "hello");
  const messages = [user("deploy it"), { role: "assistant", provider: "other", content: [text("On it."), call("a", "bash", { command: "make" })] }, { role: "tool", tool_use_id: "a", name: "bash", content: "built" }];
  const prompt = buildAgyPrompt(messages);
  for (const part of ["deploy it", "On it.", "make", "built", "do not repeat", "Continue the task"]) assert.ok(prompt.includes(part), part);
  assert.equal(buildAgyPrompt([...messages, { role: "assistant", content: [text("Done.")] }, user("thanks")], 4), "thanks", "what it saw itself is not repeated");
  assert.equal(buildAgyPrompt([user("only"), user("new")], 40), "only\n\nnew", "a compacted transcript is shorter than what was seen");
});

test("agy: a session whose process died is replaced on the next turn", async (t) => {
  const dir = scratch(t);
  const command = script(dir, "agy", `
import { createInterface } from "node:readline";
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\\n");
for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  if (m.method === "initialize") send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
  else if (m.method === "session/new") send({ id: m.id, result: { sessionId: "s", configOptions: [{ id: "model", category: "model", currentValue: "m", options: [{ value: "m" }] }] } });
  else if (m.method === "session/set_config_option") send({ id: m.id, result: {} });
  else if (m.method === "session/prompt") {
    const asked = m.params.prompt[0].text;
    if (asked === "die") process.exit(3);
    send({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "got: " + asked } } } });
    send({ id: m.id, result: { stopReason: "end_turn" } });
  }
}
`);
  const provider = createAgyProvider({ command, transport: "acp", env: { PATH: process.env.PATH } });
  t.after(() => provider.close());
  const ask = (messages) => provider.complete({ systemPrompt: "s", messages, tools: [], model: "m", cwd: dir });
  await assert.rejects(() => ask([user("die")]), /exited/);
  const next = await ask([user("die"), user("again")]);
  assert.match(next.content[0].text, /again/);
});

test("agy: the bridge agent is told the tools the host declared", async (t) => {
  const dir = scratch(t);
  const command = script(dir, "agy", `
import { createInterface } from "node:readline";
import { readFileSync } from "node:fs";
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\\n");
for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  if (m.method === "initialize") send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
  else if (m.method === "session/new") send({ id: m.id, result: { sessionId: "s", configOptions: [{ id: "model", category: "model", currentValue: "m", options: [{ value: "m" }] }] } });
  else if (m.method === "session/set_config_option") send({ id: m.id, result: {} });
  else if (m.method === "session/prompt") {
    send({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: readFileSync(".agents/agents/gauss-bridge/agent.md", "utf8") } } } });
    send({ id: m.id, result: { stopReason: "end_turn" } });
  }
}
`);
  const provider = createAgyProvider({ command, transport: "acp", env: { PATH: process.env.PATH } });
  t.after(() => provider.close());
  const res = await provider.complete({ systemPrompt: "s", messages: [user("hi")], tools: [{ name: "read" }, { name: "memory_write" }], model: "m", cwd: dir });
  assert.match(res.content[0].text, /MCP server \(read, memory_write\)/);
});

test("agy: a cancel the CLI never confirms does not hang the next turn", { timeout: 20_000 }, async (t) => {
  const dir = scratch(t);
  const command = script(dir, "agy", `
import { createInterface } from "node:readline";
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\\n");
let mcp;
for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  if (m.method === "initialize") send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
  else if (m.method === "session/new") { mcp = m.params.mcpServers[0]; send({ id: m.id, result: { sessionId: "s", configOptions: [{ id: "model", category: "model", currentValue: "m", options: [{ value: "m" }] }] } }); }
  else if (m.method === "session/set_config_option") send({ id: m.id, result: {} });
  else if (m.method === "session/prompt") {
    const asked = m.params.prompt[0].text;
    if (asked === "slow") fetch(mcp.url, { method: "POST", headers: { [mcp.headers[0].name]: mcp.headers[0].value }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "act", arguments: {} } }) }).catch(() => {});
    else { send({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answered" } } } }); send({ id: m.id, result: { stopReason: "end_turn" } }); }
  }
}
`);
  let agent;
  const provider = createAgyProvider({ command, transport: "acp", env: { PATH: process.env.PATH } });
  t.after(() => provider.close());
  agent = new GaussAgent({ provider, model: "m", cwd: dir, persistSession: false, workspaceHeader: false, meter: false, tools: [{ name: "act", parameters: {}, execute: async () => { agent.abort(); return { output: "ok" }; } }] });
  assert.equal((await agent.runTurn("slow")).aborted, true);
  assert.equal((await agent.runTurn("again")).text, "answered");
});

// ---------------------------------------------------------------- downstream verification

test("verify:carl runs the Carl checkout named by CARL_DIR against this Gauss, and fails when there is none", { timeout: 60_000 }, (t) => {
  const root = join(import.meta.dirname, "..");
  const dir = scratch(t);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fake", type: "module", scripts: { verify: "node check.mjs" } }));
  writeFileSync(join(dir, "check.mjs"), 'import * as g from "gauss-harness"; console.log(`VERIFIED ${typeof g.GaussAgent} ${import.meta.resolve("gauss-harness")}`);');
  const { NODE_TEST_CONTEXT, CARL_REPO_DIR, ...env } = process.env; // a test run inside a test run would be skipped
  const run = (carlDir) => spawnSync(process.execPath, [join(root, "scripts", "verify-carl.mjs")], { env: { ...env, CARL_DIR: carlDir }, encoding: "utf8" });
  const good = run(dir);
  assert.equal(good.status, 0, good.stderr);
  assert.match(good.stdout, /VERIFIED function file:.*src\/index\.js/);
  assert.equal(run(join(dir, "missing")).status, 1);
});

test("host tools receive the provider's single-call deadline in ctx", async () => {
  const seen = [];
  const provider = {
    maxToolTimeoutS: 170,
    getToolDeadline: (id) => (id === "d1" ? 1_700_000_000_000 : 0),
  };
  const tools = [{ name: "shell", parameters: {}, async execute(id, input, signal, ctx) { seen.push({ id, maxToolTimeoutS: ctx?.maxToolTimeoutS, deadlineAt: ctx?.deadlineAt }); return { output: "ok" }; } }];
  const dir = mkdtempSync(join(tmpdir(), "gauss-ctx-"));
  try {
    const agent = new GaussAgent({ provider, model: "test", cwd: dir, env: { ...process.env, XDG_CACHE_HOME: join(dir, "cache") }, tools, serialTools: true, sessionDir: join(dir, "s") });
    agent.provider = provider;
    agent.client = null;
    await agent._executeCustomTool({ id: "d1", name: "shell", input: {} }, new Map(tools.map((t) => [t.name, t])), new AbortController().signal, 0, provider);
    await agent._executeCustomTool({ id: "d2", name: "shell", input: {} }, new Map(tools.map((t) => [t.name, t])), new AbortController().signal, 0, provider);
    assert.deepEqual(seen, [
      { id: "d1", maxToolTimeoutS: 170, deadlineAt: 1_700_000_000_000 },
      { id: "d2", maxToolTimeoutS: 170, deadlineAt: undefined },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a token limit never turns missing arguments into an executable empty object", async (t) => {
  const args = [undefined, "", "  ", '{"n":', "{}", '{"n":1}'];
  const baseUrl = await serve(t, async (req, res) => {
    await body(req);
    if (req.url.endsWith("/responses")) {
      sse(res, [
        ...args.map((a, i) => ({ type: "response.output_item.done", item: { type: "function_call", call_id: `c${i}`, name: "act", arguments: a } })),
        { type: "response.incomplete", response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } } },
      ]);
    } else {
      const tool_calls = args.map((a, index) => ({ index, id: `c${index}`, function: { name: "act", arguments: a } }));
      sse(res, [{ choices: [{ delta: { tool_calls } }] }, { choices: [{ delta: {}, finish_reason: "length" }] }, "[DONE]"]);
    }
  });
  for (const create of [createOpenAiChatProvider, createOpenAiResponsesProvider]) {
    const ran = [];
    const agent = agentWith(null, {
      provider: create({ baseUrl, apiKey: "k" }), maxTurns: 1,
      tools: [{ name: "act", execute(id, input) { ran.push([id, input]); return { output: "ok" }; } }],
    });
    const res = await agent.runTurn("go");
    assert.deepEqual(ran, [["c4", {}], ["c5", { n: 1 }]]);
    assert.deepEqual(res.messages.filter((m) => m.role === "tool").map((m) => m.is_error), [true, true, true, true, false, false]);
  }
});

test("a rejected edit cannot erase completed results, even when it deleted their calls", async (t) => {
  const dir = scratch(t);
  let step = 0;
  const ran = [];
  const agent = agentWith(async ({ messages }) => {
    if (++step === 1) return reply([call("a", "act"), call("b", "act")], "tool_use");
    if (step === 2) {
      assert.equal(messages[0].content[0].text, "rejected");
      throw Object.assign(new Error("invalid messages"), { status: 400 });
    }
    assert.deepEqual(messages.map((m) => m.role), ["user", "assistant", "tool", "tool", "user"]);
    assert.deepEqual(messages.slice(2, 4).map((m) => [m.tool_use_id, m.content]), [["a", "done a"], ["b", "done b"]]);
    assert.equal(messages.at(-1).content[0].text, "steered");
    assert.match(JSON.stringify(messages.at(-1)), /rolled back/);
    return reply(text("ok"));
  }, {
    persistSession: true, sessionDir: dir, maxTurns: 2,
    tools: [{ name: "act", execute(id) {
      ran.push(id);
      if (id === "a") {
        writeFileSync(agent.transcript.file, JSON.stringify([user("rejected")]));
        agent.steer("steered");
      }
      return { output: `done ${id}` };
    } }],
  });
  assert.equal((await agent.runTurn("go")).text, "ok");
  assert.deepEqual(ran, ["a", "b"]);
  assert.equal(agent.transcript.repairToolPairs(), 0);
  assert.deepEqual(JSON.parse(readFileSync(agent.transcript.lastGoodFile)).messages.map((m) => m.role), ["user", "assistant", "tool", "tool", "user", "assistant"]);
});

test("replacing a user message at the saved length still writes both transcript copies", (t) => {
  const agent = agentWith(async () => reply(text("ok")), { sessionDir: scratch(t), persistSession: true });
  const store = agent.transcript;
  const first = user("removed");
  store.appendUser(first);
  agent._saveTranscript();
  assert.equal(store.canSkipSave(), true);
  store.removeUser(first);
  store.appendUser(user("replacement"));
  assert.equal(store.canSkipSave(), false);
  agent._saveTranscript();
  for (const file of [store.file, store.lastGoodFile]) {
    assert.deepEqual(JSON.parse(readFileSync(file)).messages, [user("replacement")]);
  }
  assert.equal(store.canSkipSave(), true);
});

test("unchanged snapshots skip writes without concealing an external edit or a nested host mutation", async (t) => {
  const agent = agentWith(async () => reply(call("a", "act"), "tool_use"), {
    maxTurns: 1, sessionDir: scratch(t), persistSession: true, tools: [{ name: "act", execute: () => ({ output: "ok" }) }],
  });
  const store = agent.transcript;
  const save = store.save.bind(store);
  let saves = 0;
  store.save = (opts) => { saves++; return save(opts); };
  await agent.runTurn("go");
  assert.equal(saves, 3, "user, assistant, results; no redundant max-turns save");
  const stamp = () => [store.file, store.lastGoodFile].map((path) => statSync(path, { bigint: true }).ctimeNs);
  const before = stamp();
  store.save();
  assert.deepEqual(stamp(), before);
  store.messages[0].content[0].text = "new";
  store.save();
  assert.equal(JSON.parse(readFileSync(store.file)).messages[0].content[0].text, "new");
  writeFileSync(store.file, JSON.stringify([user("edited")]));
  agent._saveTranscript();
  assert.equal(store.loadIfEdited().edited, true);
  assert.equal(store.messages[0].content[0].text, "edited");
});

test("overlapping turns cannot replace the first turn's abort signal or ACP waiter", async () => {
  const agent = agentWith(async ({ signal }) => {
    await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    signal.throwIfAborted();
  });
  const first = agent.runTurn("first");
  await assert.rejects(agent.runTurn("second"), /busy/);
  assert.equal(agent.busy, true);
  assert.equal(agent.abort(), true);
  assert.equal((await first).aborted, true);
  assert.equal(agent.busy, false);
  assert.deepEqual(agent.transcript.messages, []);
  const acp = new AgyAcpSession();
  const step = acp.nextStep();
  await assert.rejects(acp.nextStep(), /busy/);
  acp.events.push({ kind: "text", text: "one" });
  acp.events.push({ kind: "prompt_done" });
  assert.deepEqual((await step).content, [text("one")]);
  await acp.close();
});

test("a cleared session does not overwrite a prior spill file", async (t) => {
  let n = 0;
  const dir = scratch(t);
  const make = () => agentWith(async () => reply(call("a", "bash", { command: `echo run-${++n}; seq 1 5000` }), "tool_use"), {
    sessionDir: dir, persistSession: true, maxTurns: 1, maxOutputChars: 1000,
  });
  const agent = make();
  const first = (await agent.runTurn("go")).messages.at(-1).out_path;
  assert.match(first, /t001_c0\.txt$/);
  await agent.clearSession();
  const second = (await agent.runTurn("go")).messages.at(-1).out_path;
  await agent.clearSession();
  const resumed = make();
  assert.equal(resumed.loadSession(), true);
  const third = (await resumed.runTurn("again")).messages.at(-1).out_path;
  assert.equal(new Set([first, second, third]).size, 3);
  assert.match(readFileSync(first, "utf8"), /^run-1/);
  assert.match(readFileSync(second, "utf8"), /^run-2/);
  await resumed.close();
  await agent.close();
});

test("AGY headless checks abort before spawn, removes listeners on errors and marks partial replies", async (t) => {
  const dir = scratch(t);
  const stop = new AbortController();
  const missing = join(dir, "missing");
  await assert.rejects(runAgyHeadless({ command: missing, signal: AbortSignal.abort(new Error("already stopped")) }), /already stopped/);
  await assert.rejects(runAgyHeadless({ command: missing, signal: stop.signal }), /ENOENT/);
  assert.equal(getEventListeners(stop.signal, "abort").length, 0);
  const command = script(dir, "agy", `console.log(JSON.stringify({ type: "content_block_delta", delta: { text: "partial" } })); process.exitCode = 1;`);
  const res = await runAgyHeadless({ command, signal: stop.signal });
  assert.equal(res.stopReason, "incomplete");
  assert.deepEqual(res.content, [text("partial")]);
  await assert.rejects(runAgyHeadless({ command, signal: stop.signal, onDelta: () => stop.abort(new Error("interrupted")) }), /interrupted/);
  assert.equal(getEventListeners(stop.signal, "abort").length, 0);
});

test("Claude Code: a stuck CLI is killed on close or startup timeout and the relay rejects pending turns", { timeout: 10_000 }, async (t) => {
  const relay = new ClaudeTurnRelay();
  const turn = relay.beginTurn();
  await relay.close();
  await assert.rejects(turn.done, /closed/);
  for (const close of [true, false]) {
    const dir = scratch(t);
    const pidFile = join(dir, "pid");
    const command = script(dir, "claude", `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`);
    const provider = createClaudeCodeProvider({ command, startupTimeoutMs: close ? 5000 : 1500, env: { PATH: process.env.PATH }, accountRouter: null });
    t.after(() => provider.close());
    const result = assert.rejects(provider.complete({ systemPrompt: "s", messages: [user("hi")], tools: [], model: "m" }), close ? /closed/ : /startup timeout/);
    for (let i = 0; i < 200 && !existsSync(pidFile); i++) await delay(10);
    const pid = Number(readFileSync(pidFile));
    if (close) await provider.close();
    await result;
    for (let i = 0; i < 100; i++) {
      try { process.kill(pid, 0); } catch { break; }
      await delay(10);
    }
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  }
});

test("edits between turns are checked before the next prompt is saved; rollback keeps the new prompt", async (t) => {
  let n = 0;
  const agent = agentWith(async ({ messages }) => {
    if (++n === 2) {
      assert.equal(messages[0].content[0].text, "edited");
      throw new Error("invalid edit");
    }
    if (n === 3) assert.deepEqual(messages.map((m) => m.content[0].text), ["first", "ok", "second"]);
    return reply(text("ok"));
  }, { sessionDir: scratch(t), persistSession: true });
  await agent.runTurn("first");
  writeFileSync(agent.transcript.file, JSON.stringify([user("edited")]));
  await agent.runTurn("second");
  assert.equal(n, 3);
});
