import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createAnthropicProvider } from "../src/providers/anthropic.js";
import { createOpenAiChatProvider, createOpenAiResponsesProvider, readChatGptOAuthKey } from "../src/providers/openai.js";
import { parseChatGptModels } from "../src/providers/chatgpt-auth.js";
import { mkdtempSync, writeFileSync, chmodSync, rmSync, readFileSync, statSync, existsSync, mkdirSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";
import { createGeminiProvider } from "../src/providers/gemini.js";
import { capCacheBreakpoints, collectCacheBreakpoints } from "../src/providers/cache-control.js";
import { BASH_TOOL } from "../src/prompt.js";

async function startFakeServer(handler) {
  const server = createServer(handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((r) => server.close(r)),
  };
}

test("capCacheBreakpoints enforces Anthropic's 4-block limit preserving system & newest message", () => {
  const payload = {
    tools: [{ name: "bash", cache_control: { type: "ephemeral" } }],
    system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral" } }],
    messages: [
      { role: "user", content: [{ type: "text", text: "old1", cache_control: { type: "ephemeral" } }] },
      { role: "user", content: [{ type: "text", text: "old2", cache_control: { type: "ephemeral" } }] },
      { role: "user", content: [{ type: "text", text: "old3", cache_control: { type: "ephemeral" } }] },
      { role: "user", content: [{ type: "text", text: "newest", cache_control: { type: "ephemeral" } }] },
    ],
  };
  assert.equal(collectCacheBreakpoints(payload).length, 6);
  const res = capCacheBreakpoints(payload);
  assert.equal(res.remaining, 4);
  assert.equal(res.dropped, 2);
  assert.equal(payload.messages[0].content[0].cache_control, undefined);
  assert.equal(payload.messages[1].content[0].cache_control, undefined);
  assert.ok(payload.messages[3].content[0].cache_control);
  assert.ok(payload.system[0].cache_control);
});

test("Anthropic provider streams text and tool_use with <=4 cache breakpoints", async () => {
  let seenBody = null;
  const srv = await startFakeServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    seenBody = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    res.writeHead(200, { "content-type": "text/event-stream" });
    const events = [
      { type: "message_start", message: { usage: { input_tokens: 100, cache_read_input_tokens: 50, cache_creation_input_tokens: 20, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Running..." } },
      { type: "content_block_stop", index: 0 },
      { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "tu_1", name: "bash" } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{\"command\":\"ls\"}" } },
      { type: "content_block_stop", index: 1 },
      { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 18 } },
      { type: "message_stop" },
    ];
    for (const ev of events) res.write(`data: ${JSON.stringify(ev)}\n\n`);
    res.end();
  });

  try {
    const provider = createAnthropicProvider({ baseUrl: srv.baseUrl, apiKeyEnv: "TEST_ANTH_KEY", env: { TEST_ANTH_KEY: "test-key" } });
    const deltas = [];
    const reply = await provider.complete({
      systemPrompt: "sys",
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      tools: [BASH_TOOL],
      model: "test-anth-model",
      onDelta: (d) => deltas.push(d),
    });
    assert.ok(collectCacheBreakpoints(seenBody).length <= 4);
    assert.equal(reply.stopReason, "tool_use");
    assert.equal(reply.content[0].text, "Running...");
    assert.deepEqual(reply.content[1], { type: "tool_use", id: "tu_1", name: "bash", input: { command: "ls" } });
    assert.equal(reply.usage.cacheRead, 50);
    assert.equal(deltas.length, 1);
  } finally {
    await srv.close();
  }
});

test("OpenAI Chat and Responses providers stream text, tool calls, and cached usage", async () => {
  const srv = await startFakeServer(async (req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (req.url.endsWith("/chat/completions")) {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Hi " } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "bash", arguments: "{\"command\":\"pwd\"}" } }] }, finish_reason: "tool_calls" }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 120, prompt_tokens_details: { cached_tokens: 80 }, completion_tokens: 12 } })}\n\n`);
      res.write("data: [DONE]\n\n");
    } else {
      res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Done" })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", usage: { input_tokens: 90, input_tokens_details: { cached_tokens: 30 }, output_tokens: 5 } } })}\n\n`);
    }
    res.end();
  });

  try {
    const chat = createOpenAiChatProvider({ baseUrl: srv.baseUrl, apiKeyEnv: "TEST_OAI_KEY", env: { TEST_OAI_KEY: "k" } });
    const r1 = await chat.complete({
      systemPrompt: "sys",
      messages: [{ role: "user", content: [{ type: "text", text: "go" }] }],
      tools: [BASH_TOOL],
      model: "test-chat",
    });
    assert.equal(r1.stopReason, "tool_use");
    assert.equal(r1.content[1].input.command, "pwd");
    assert.equal(r1.usage.input, 40);
    assert.equal(r1.usage.cacheRead, 80);

    const resp = createOpenAiResponsesProvider({ baseUrl: srv.baseUrl, apiKeyEnv: "TEST_OAI_KEY", env: { TEST_OAI_KEY: "k" } });
    const r2 = await resp.complete({
      systemPrompt: "sys",
      messages: [{ role: "user", content: [{ type: "text", text: "go" }] }],
      tools: [BASH_TOOL],
      model: "test-resp",
    });
    assert.equal(r2.content[0].text, "Done");
    assert.equal(r2.usage.input, 60);
    assert.equal(r2.usage.cacheRead, 30);
  } finally {
    await srv.close();
  }
});

test("Gemini provider streams function calls and text", async () => {
  const srv = await startFakeServer(async (req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({
      candidates: [{ content: { parts: [{ functionCall: { name: "bash", args: { command: "date" } } }] } }],
      usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 25, candidatesTokenCount: 10 },
    })}\n\n`);
    res.end();
  });

  try {
    const gem = createGeminiProvider({ baseUrl: srv.baseUrl, apiKeyEnv: "TEST_GEM_KEY", env: { TEST_GEM_KEY: "k" } });
    const r = await gem.complete({
      systemPrompt: "sys",
      messages: [{ role: "user", content: [{ type: "text", text: "time?" }] }],
      tools: [BASH_TOOL],
      model: "test-gem",
    });
    assert.equal(r.stopReason, "tool_use");
    assert.equal(r.content[0].name, "bash");
    assert.equal(r.content[0].input.command, "date");
    assert.equal(r.usage.input, 75);
    assert.equal(r.usage.cacheRead, 25);
  } finally {
    await srv.close();
  }
});

test("ChatGPT sign-in: reads the owner-only Steak Pi openai oauth entry, refuses loose files, renews expiring tokens", async () => {
  const dir = mkdtempSync(joinPath(tmpdir(), "gauss-chatgpt-"));
  const file = joinPath(dir, "auth.json");
  const env = { PI_CODING_AGENT_DIR: dir };
  const write = (v) => { writeFileSync(file, JSON.stringify(v)); chmodSync(file, 0o600); };
  try {
    assert.equal(await readChatGptOAuthKey(env), "", "no file, no key");
    writeFileSync(file, JSON.stringify({ openai: { type: "oauth", access: "tok-live", expires: Date.now() + 600_000 } }));
    chmodSync(file, 0o644);
    assert.equal(await readChatGptOAuthKey(env), "", "group/world-readable store is refused");
    chmodSync(file, 0o600);
    assert.equal(await readChatGptOAuthKey(env), "tok-live");
    write({ openai: { type: "api_key", key: "sk-x" } });
    assert.equal(await readChatGptOAuthKey(env), "", "only oauth entries qualify");

    // Expired: renewed with the refresh token under the shared lock; other entries are kept.
    write({ other: { type: "api_key", key: "keep" }, openai: { type: "oauth", access: "tok-old", refresh: "r1", clientId: "cid", expires: Date.now() - 1000 } });
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, body: String(init.body) });
      return new Response(JSON.stringify({ access_token: "tok-new", refresh_token: "r2", expires_in: 3600, scope: "openid offline_access chatgpt.tokens.use.direct" }), { status: 200 });
    };
    assert.equal(await readChatGptOAuthKey(env, { fetchImpl }), "tok-new");
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /auth\.openai\.com\/api\/accounts\/oauth\/token$/);
    assert.match(calls[0].body, /grant_type=refresh_token/);
    assert.match(calls[0].body, /refresh_token=r1/);
    assert.match(calls[0].body, /resource=https%3A%2F%2Fapi\.openai\.com%2Fv1/);
    const saved = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(saved.other.key, "keep");
    assert.equal(saved.openai.refresh, "r2", "the rotated refresh token is stored");
    assert.equal(saved.openai.clientId, "cid");
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(existsSync(`${file}.lock`), false, "lock released");

    // A refusal names how to sign in again.
    write({ openai: { type: "oauth", access: "tok-old", refresh: "dead", clientId: "cid", expires: Date.now() - 1000 } });
    const refuse = async () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
    await assert.rejects(readChatGptOAuthKey(env, { fetchImpl: refuse }), /refused to renew it \(invalid_grant\).*\/login/);
    // No refresh token: named, never silent.
    write({ openai: { type: "oauth", access: "tok-old", expires: Date.now() - 1000 } });
    await assert.rejects(readChatGptOAuthKey(env, { fetchImpl: refuse }), /no refresh token.*\/login/);
    // A lock held by Steak Pi is waited for; a stale one (older than 30 s) is taken over.
    write({ openai: { type: "oauth", access: "tok-old", refresh: "r1", clientId: "cid", expires: Date.now() - 1000 } });
    mkdirSync(`${file}.lock`);
    const old = new Date(Date.now() - 60_000);
    utimesSync(`${file}.lock`, old, old);
    assert.equal(await readChatGptOAuthKey(env, { fetchImpl }), "tok-new");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ChatGPT model catalog keeps listed models in server order with their efforts", () => {
  const models = parseChatGptModels({ models: [
    { slug: "gpt-6.3-astra", display_name: "GPT-6.3-Astra", visibility: "list", default_reasoning_level: "medium", supported_reasoning_levels: [{ effort: "low" }, { effort: "xhigh" }, { effort: "ultra" }, { effort: "persistent" }] },
    { slug: "hidden-one", display_name: "Hidden", visibility: "hide" },
    { slug: "gpt-6.2-sol", visibility: "list", supported_reasoning_levels: ["low"] },
    { display_name: "no slug" },
  ] });
  assert.deepEqual(models, [
    { id: "gpt-6.3-astra", name: "GPT-6.3-Astra", efforts: ["low", "xhigh"], defaultEffort: "medium" },
    { id: "gpt-6.2-sol", name: "gpt-6.2-sol", efforts: ["low"], defaultEffort: null },
  ]);
  assert.deepEqual(parseChatGptModels(null), []);
});
