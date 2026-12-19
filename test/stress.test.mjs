import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GaussAgent, TranscriptStore, applyDefaultCacheBreakpoints, capCacheBreakpoints, compactDeterministic, compactOverflow,
  createAgyProvider, createAnthropicProvider, createClaudeCodeProvider, createGeminiProvider, createOpenAiChatProvider, createOpenAiResponsesProvider, estimateTokens,
  formatToolOutput, loadImageParts, runBashTool, toAnthropicMessages, toChatMessages,
} from "../src/index.js";
import { describeError, redactSecrets } from "../src/errors.js";
import { SnapshotManager } from "../src/snapshot.js";

const ROOT = new URL("..", import.meta.url).pathname;
const user = (text) => ({ role: "user", content: [{ type: "text", text }] });
const bash = (id, command = "ls") => ({ type: "tool_use", id, name: "bash", input: { command } });
const result = (id, content) => ({ role: "tool", tool_use_id: id, name: "bash", content });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "gauss-stress-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
async function serve(t, handler) {
  const server = createServer((req, res) => {
    const body = [];
    req.on("data", (c) => body.push(c));
    req.on("end", () => handler(req, res, Buffer.concat(body).toString("utf8")));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}
const frame = (ev, eol = "\n") => `data: ${JSON.stringify(ev)}${eol}${eol}`;
const ok = (res) => { res.writeHead(200, { "content-type": "text/event-stream" }); return res; };
const ask = { systemPrompt: "s", messages: [user("hi")], tools: [], model: "m" };
const done = { choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] };

// ---- providers -------------------------------------------------------------------------------

test("opencode.ai gets its session headers, by hostname alone; a user's own header stands", async (t) => {
  const seen = [];
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  globalThis.fetch = async (url, init) => { seen.push({ url, headers: init.headers }); return new Response("no", { status: 400 }); };
  const run = async (make, opts, req = {}) => {
    await assert.rejects(make({ apiKey: "k", ...opts }).complete({ ...ask, ...req }));
    return seen.at(-1).headers;
  };

  for (const make of [createOpenAiChatProvider, createOpenAiResponsesProvider, createAnthropicProvider]) {
    for (const baseUrl of ["https://opencode.ai/zen/v1", "https://eu.OpenCode.ai/v1"]) {
      const h = await run(make, { baseUrl }, { sessionId: "sess-1" });
      assert.equal(h["x-opencode-session"], "sess-1");
      assert.equal(h["x-opencode-client"], "gauss");
    }
    for (const baseUrl of ["https://api.example.com/opencode.ai", "https://notopencode.ai/v1", "https://opencode.ai.example.com/v1"]) {
      const h = await run(make, { baseUrl }, { sessionId: "sess-1" });
      assert.deepEqual(Object.keys(h).filter((k) => /opencode/i.test(k)), [], baseUrl);
    }
    const own = await run(make, { baseUrl: "https://opencode.ai/v1", headers: async () => ({ "X-OpenCode-Client": "host", "X-Opencode-Session": "mine" }) });
    assert.equal(own["X-OpenCode-Client"], "host");
    assert.deepEqual(Object.keys(own).filter((k) => /opencode/i.test(k)).sort(), ["X-OpenCode-Client", "X-Opencode-Session"]);
  }

  // Without a session id from the host, one provider still names one session.
  const p = createOpenAiChatProvider({ apiKey: "k", baseUrl: "https://opencode.ai/v1" });
  await assert.rejects(p.complete(ask));
  await assert.rejects(p.complete(ask));
  assert.match(seen.at(-1).headers["x-opencode-session"], /^[0-9a-f-]{36}$/);
  assert.equal(seen.at(-1).headers["x-opencode-session"], seen.at(-2).headers["x-opencode-session"]);
});

test("direct Responses scopes cache affinity to the conversation and preserves host headers", async (t) => {
  const seen = [];
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  globalThis.fetch = async (url, { headers, body }) => {
    seen.push({ headers, payload: JSON.parse(body) });
    return new Response(frame({ type: "response.completed", response: { status: "completed", usage: {
      input_tokens: 3456, input_tokens_details: { cached_tokens: 3072 }, output_tokens: 16,
    } } }));
  };
  const provider = createOpenAiResponsesProvider({ apiKey: "k" });
  const sessionId = "conversation/α";
  const first = await provider.complete({ ...ask, sessionId });
  const messages = [...ask.messages, { role: "assistant", content: [bash("one")] }, result("one", "done")];
  await provider.complete({ ...ask, sessionId, messages });
  await createOpenAiResponsesProvider({ apiKey: "k" }).complete({ ...ask, sessionId, messages: [...messages, user("next")] });
  const affinity = seen[0].headers.session_id;
  assert.match(affinity, /^[a-f0-9]{64}$/);
  for (const [i, { headers, payload }] of seen.entries()) {
    assert.equal(headers.session_id, affinity);
    assert.equal(headers["x-client-request-id"], undefined);
    assert.equal(payload.store, false);
    if (i) assert.deepEqual(payload.input.slice(0, seen[i - 1].payload.input.length), seen[i - 1].payload.input);
  }
  assert.equal(seen[1].payload.input.at(-1).type, "function_call_output");
  assert.equal(first.usage.input, 384);
  assert.equal(first.usage.cacheRead, 3072);
  await provider.complete({ ...ask, sessionId: "conversation/β" });
  assert.notEqual(seen.at(-1).headers.session_id, affinity);
  await provider.complete(ask);
  assert.equal(seen.at(-1).headers.session_id, undefined);

  const own = { Session_Id: "host", "X-Client-Request-Id": "request" };
  await createOpenAiResponsesProvider({ apiKey: "k", headers: async () => own }).complete({ ...ask, sessionId });
  const headers = seen.at(-1).headers;
  assert.equal(headers.Session_Id, "host");
  assert.equal(headers["X-Client-Request-Id"], "request");
  assert.equal(headers.session_id, undefined);
  assert.equal(headers["x-client-request-id"], undefined);
});

test("Responses affinity stays off Chat Completions and other endpoints", async (t) => {
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  const seen = [];
  globalThis.fetch = async (url, { headers }) => { seen.push(headers); return new Response("no", { status: 400 }); };
  for (const provider of [
    createOpenAiChatProvider({ apiKey: "k" }),
    ...["https://api.example.com/v1", "https://api.openai.com.other/v1", "https://other.openai.com/v1",
      "https://chatgpt.com/backend-api", "http://api.openai.com/v1", "https://api.openai.com/custom"]
      .map((baseUrl) => createOpenAiResponsesProvider({ apiKey: "k", baseUrl })),
  ]) {
    await assert.rejects(provider.complete({ ...ask, sessionId: "sess" }), { status: 400 });
    assert.equal(seen.at(-1).session_id, undefined);
    assert.equal(seen.at(-1)["x-client-request-id"], undefined);
  }
});

test("the agent names its session to the provider", async () => {
  let got;
  const provider = { name: "mock", async complete(req) { got = req.sessionId; return { content: [{ type: "text", text: "ok" }], usage: {} }; } };
  await new GaussAgent({ provider, model: "m", sessionId: "abc", persistSession: false, cwd: tmpdir() }).runTurn("x");
  assert.equal(got, "abc");
});

test("streams survive byte-by-byte delivery, CRLF, keep-alives, split characters, and a last event without its blank line", async (t) => {
  const reply = "héllo 🙂 世界";
  const providers = {
    chat: [createOpenAiChatProvider, [{ choices: [{ delta: { content: reply } }] }, { choices: [{ delta: {}, finish_reason: "stop" }], usage: { completion_tokens: 7 } }]],
    responses: [createOpenAiResponsesProvider, [{ type: "response.output_text.delta", delta: reply }, { type: "response.completed", response: { status: "completed", usage: { output_tokens: 7 } } }]],
    anthropic: [createAnthropicProvider, [{ type: "message_start", message: { usage: {} } }, { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: reply } }, { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 7 } }]],
    gemini: [createGeminiProvider, [{ candidates: [{ content: { parts: [{ text: reply }] } }] }, { candidates: [{ finishReason: "STOP" }], usageMetadata: { candidatesTokenCount: 7 } }]],
  };
  for (const eol of ["\n", "\r\n"]) {
    for (const [name, [make, events]] of Object.entries(providers)) {
      const raw = Buffer.from(`: keep-alive${eol}${eol}${eol}${events.map((e) => frame(e, eol)).join(`:${eol}${eol}`)}`.trimEnd());
      const url = await serve(t, (req, res) => {
        ok(res);
        let i = 0;
        const step = () => { if (i < raw.length) { res.write(raw.subarray(i, ++i)); setImmediate(step); } else res.end(); };
        step();
      });
      const r = await make({ baseUrl: url, apiKey: "k" }).complete(ask);
      assert.deepEqual(r.content, [{ type: "text", text: reply }], name);
      assert.equal(r.usage.output, 7, `${name}: usage of the last event`);
    }
  }
});

test("a cut-off stream never runs a tool and never passes for a whole reply", async (t) => {
  const tool = { choices: [{ delta: { tool_calls: [{ index: 0, id: "a", function: { name: "act", arguments: "" } }] } }] };
  let url = await serve(t, (req, res) => ok(res).end(frame(tool)));
  await assert.rejects(createOpenAiChatProvider({ baseUrl: url }).complete(ask), (e) => e.status === 502);

  url = await serve(t, (req, res) => ok(res).end(frame({ choices: [{ delta: { content: "half" } }] })));
  const notices = [];
  const r = await createOpenAiChatProvider({ baseUrl: url }).complete({ ...ask, onNotice: (n) => notices.push(n) });
  assert.equal(r.stopReason, "incomplete");
  assert.equal(notices.length, 1);

  url = await serve(t, (req, res) => ok(res).end(frame({ type: "response.output_text.delta", delta: "half" })));
  await assert.rejects(createOpenAiResponsesProvider({ baseUrl: url }).complete(ask), (e) => e.status === 502);

  url = await serve(t, (req, res) => ok(res).end('data: {"choices":[{"delta":{"content":"a"}}]}\n\ndata: {"choices":[{"del'));
  assert.equal((await createOpenAiChatProvider({ baseUrl: url }).complete(ask)).content[0].text, "a");
});

test("parallel calls streamed under one index, or none, stay separate; a call in pieces stays one", async (t) => {
  const tc = (...list) => frame({ choices: [{ delta: { tool_calls: list } }] });
  const cases = [
    [tc({ index: 0, id: "a", function: { name: "bash", arguments: '{"n":1}' } }) + tc({ index: 0, id: "b", function: { name: "bash", arguments: '{"n":2}' } }), [["a", 1], ["b", 2]]],
    [tc({ id: "a", function: { name: "bash", arguments: '{"n":1}' } }, { id: "b", function: { name: "bash", arguments: '{"n":2}' } }), [["a", 1], ["b", 2]]],
    [tc({ index: 0, id: "a", function: { name: "bash", arguments: '{"n"' } }) + tc({ index: 0, id: "a", function: { name: "bash", arguments: ":1}" } }), [["a", 1]]],
    [tc({ index: 1, id: "b", function: { name: "bash", arguments: '{"n":2}' } }) + tc({ index: 0, id: "a", function: { name: "bash", arguments: { n: 1 } } }), [["a", 1], ["b", 2]]],
  ];
  for (const [wire, want] of cases) {
    const url = await serve(t, (req, res) => ok(res).end(wire + frame({ choices: [{ delta: {}, finish_reason: "tool_calls" }] })));
    const r = await createOpenAiChatProvider({ baseUrl: url }).complete(ask);
    assert.deepEqual(r.content.map((c) => [c.id, c.input.n]), want);
  }
});

test("a busy or unreachable endpoint is tried again when asked for, and never by default", async (t) => {
  let hits = 0;
  let headers = {};
  let status = 503;
  const url = await serve(t, (req, res) => { hits += 1; if (hits < 3) res.writeHead(status, headers).end("busy"); else ok(res).end(frame(done)); });
  const go = (opts, req) => { hits = 0; return createOpenAiChatProvider({ baseUrl: url, ...opts }).complete({ ...ask, ...req }); };

  await assert.rejects(go({}), (e) => e.status === 503);
  assert.equal(hits, 1, "a host that routes to fallbacks is told at once");

  headers = { "retry-after-ms": "5" };
  const notices = [];
  assert.equal((await go({ maxRetries: 2 }, { onNotice: (n) => notices.push(n) })).content[0].text, "ok");
  assert.equal(hits, 3);
  assert.equal(notices.length, 2);

  headers = { "retry-after": "3600" };
  await assert.rejects(go({ maxRetries: 2 }), (e) => e.status === 503);
  assert.equal(hits, 1, "an hour is not waited for");

  headers = {};
  status = 401;
  await assert.rejects(go({ maxRetries: 2 }), (e) => e.status === 401);
  assert.equal(hits, 1);

  status = 529;
  const stop = new AbortController();
  const t0 = performance.now();
  setTimeout(() => stop.abort(new Error("stopped")), 50);
  await assert.rejects(go({ maxRetries: 5 }, { signal: stop.signal }), /stopped/);
  assert.ok(performance.now() - t0 < 350, "stopping does not wait for the next attempt");

  const gone = createServer();
  await new Promise((r) => gone.listen(0, "127.0.0.1", r));
  const { port } = gone.address();
  await new Promise((r) => gone.close(r));
  await assert.rejects(createOpenAiChatProvider({ baseUrl: `http://127.0.0.1:${port}` }).complete(ask), /^Error: OpenAI Chat API: fetch failed \(.*ECONNREFUSED/);
});

test("half an emoji in the conversation never makes a request invalid", async (t) => {
  let body = "";
  const url = await serve(t, (req, res, raw) => { body = raw; ok(res).end(frame(done)); });
  await createOpenAiChatProvider({ baseUrl: url }).complete({ ...ask, messages: [user("cut \ud83d here, whole 🙂 here, \\ud83d written out")] });
  assert.doesNotMatch(body.replaceAll("\\\\", ""), /\\ud/i);
  assert.equal(JSON.parse(body).messages[1].content, "cut � here, whole 🙂 here, \\ud83d written out");
});

test("hand-edited messages with plain string content reach every API", () => {
  const messages = [user("q"), { role: "assistant", content: "answer" }, { role: "user", content: "more" }, { role: "assistant", content: [null, bash("a")] }, { role: "tool", tool_use_id: "a", content: [{ type: "text", text: "T" }] }];
  assert.deepEqual(toAnthropicMessages(messages).map((m) => m.role), ["user", "assistant", "user", "assistant", "user"]);
  assert.equal(toAnthropicMessages(messages)[1].content[0].text, "answer");
  assert.equal(toAnthropicMessages(messages)[4].content[0].content, "T");
  assert.equal(toChatMessages("", messages)[1].content, "answer");
  assert.equal(toChatMessages("", messages).at(-1).content, "T");
});

test("cache breakpoints: the newest message is never the one given up, and the previous request's stays marked", () => {
  const cc = () => ({ cache_control: { type: "ephemeral" } });
  const crowded = { tools: [cc()], system: [cc(), cc(), cc()], messages: [{ role: "user", content: [{ type: "text", text: "old", ...cc() }] }, { role: "user", content: [{ type: "text", text: "new", ...cc() }] }] };
  assert.deepEqual(capCacheBreakpoints(crowded), { remaining: 4, dropped: 2 });
  assert.ok(crowded.messages[1].content[0].cache_control);
  assert.ok(crowded.system[2].cache_control);

  // One step of 30 parallel calls puts more blocks after the last pinned message than the API looks back over.
  const ids = Array.from({ length: 30 }, (_, i) => `c${i}`);
  const payload = { system: [{ type: "text", text: "s" }], tools: [{ name: "bash" }], messages: toAnthropicMessages([user("go"), { role: "assistant", content: ids.map((id) => bash(id)) }, ...ids.map((id) => result(id, "r"))]) };
  applyDefaultCacheBreakpoints(payload);
  assert.ok(payload.messages[0].content.at(-1).cache_control, "where the previous request was pinned");
  assert.ok(payload.messages[2].content.at(-1).cache_control);
  assert.ok(capCacheBreakpoints(payload).remaining <= 4);
});

test("provider errors are one clear sentence without keys", async (t) => {
  const body = JSON.stringify({ error: { message: "Incorrect API key provided: test-key. You can find your API key at https://example.com/keys.", type: "invalid_request_error", param: null, code: "invalid_api_key" } }, null, 2);
  const url = await serve(t, (req, res) => res.writeHead(401).end(body));
  for (const make of [createOpenAiChatProvider, createOpenAiResponsesProvider, createAnthropicProvider, createGeminiProvider]) {
    await assert.rejects(make({ baseUrl: url, apiKey: "test-key" }).complete(ask), (e) => {
      assert.equal(e.status, 401);
      assert.doesNotMatch(e.message, /test-key/);
      assert.match(describeError(e), /401 invalid_api_key: Incorrect API key provided: \[redacted\]\. You can find your API key at https:\/\/example\.com\/keys\.$/);
      return true;
    });
  }
  const cut = `OpenAI Chat API 400: ${JSON.stringify({ error: { message: `${"long ".repeat(200)}`, code: "x" } }).slice(0, 500)}`;
  assert.match(describeError(new Error(cut)), /^OpenAI Chat API 400: long long/);
  assert.equal(describeError(new Error("OpenAI Chat API 502: <!DOCTYPE html><html><head><title>502 Bad Gateway</title></head></html>")), "OpenAI Chat API 502: 502 Bad Gateway");
  assert.equal(describeError(new Error("OpenAI Chat API 404: page not found")), "OpenAI Chat API 404: page not found");
  assert.equal(describeError(undefined), "unknown error");
  for (const secret of ["sk-proj-Abc123_def-456", "Bearer abcdef123456", "AIzaSyA1234567890abcdefghijklmn", "ghp_0123456789abcdefABCDEF", "eyJhbGciOiJI.eyJzdWIiOiIx.c2ln"]) {
    assert.doesNotMatch(redactSecrets(`refused ${secret} here`), new RegExp(secret.replace(/^Bearer /, "")), secret);
  }
  const plain = "Unexpected token: } at position: 41; Bearer authentication required; max tokens: 4096; see https://example.com/keys: docs";
  assert.equal(redactSecrets(plain), plain);
});

// ---- compaction and transcript ----------------------------------------------------------------

function conversation(steps, { size = 2000, requests = [] } = {}) {
  const m = [user("FIRST TASK")];
  for (let i = 0; i < steps; i++) {
    if (requests[i]) m.push({ role: "assistant", content: [{ type: "text", text: "done" }] }, user(requests[i]));
    m.push({ role: "assistant", content: [{ type: "thinking", thinking: "t".repeat(300), signature: "s" }, bash(`c${i}`, `echo ${i}`)] }, result(`c${i}`, `línea 🙂 ${i}\n`.repeat(size / 10)));
  }
  return m;
}
function assertValid(messages, why) {
  const open = new Set();
  for (const m of messages) {
    if (m.role === "tool") { assert.ok(open.delete(m.tool_use_id), `${why}: a result without its call`); continue; }
    assert.equal(open.size, 0, `${why}: a call without its result`);
    for (const b of m.role === "assistant" && Array.isArray(m.content) ? m.content : []) if (b.type === "tool_use") open.add(b.id);
  }
  assert.equal(open.size, 0, why);
  assert.ok(JSON.stringify(messages).isWellFormed() && !/\\ud[89a-f]/.test(JSON.stringify(messages)), `${why}: half an emoji`);
}

test("an overflow fold keeps what the user asked for, also when folded again", () => {
  const big = conversation(120, { requests: { 60: "SECOND REQUEST: only touch billing", 90: `LONG ${"🙂".repeat(9000)}` } });
  const once = compactOverflow(big, { targetTokens: 1500 });
  assert.equal(once.stage, 2);
  assertValid(once.messages, "folded once");
  assert.equal(once.messages[0].content[0].text, "FIRST TASK");
  assert.match(JSON.stringify(once.messages), /LONG/);
  assert.ok(estimateTokens([once.messages[1]]) < 900, "what is carried over stays small");

  const two = compactOverflow(conversation(60, { requests: { 20: "SECOND REQUEST: only touch billing" } }), { targetTokens: 4000 });
  const again = compactOverflow([...two.messages, ...conversation(40).slice(1)], { targetTokens: 4000 });
  assertValid(again.messages, "folded twice");
  assert.equal(JSON.stringify(again.messages).split("SECOND REQUEST: only touch billing").length - 1, 1);
});

test("compaction never removes results the model has not seen, and never makes an output longer", () => {
  const ids = Array.from({ length: 10 }, (_, i) => `p${i}`);
  const messages = [user("go"), { role: "assistant", content: ids.map((id) => bash(id)) }, ...ids.map((id) => result(id, `${id} `.repeat(500)))];
  for (const list of [messages, [...messages, user("steered in")]]) {
    for (const m of compactDeterministic(list).messages.filter((x) => x.role === "tool")) assert.match(m.content, /^p\d /);
  }
  const short = { ...result("x", "y".repeat(210)), out_path: `/${"deep/".repeat(60)}out.txt` };
  const out = compactDeterministic([user("a"), short, ...Array.from({ length: 6 }, () => user("b"))], { minToolChars: 200 });
  assert.equal(out.messages[1], short);
  assert.equal(out.prunedCount, 0);
  const emoji = compactDeterministic([user("a"), result("x", `a${"🙂".repeat(400)}`), ...Array.from({ length: 6 }, () => user("b"))]);
  assert.ok(emoji.messages[1].content.isWellFormed());
});

test("a transcript mangled in any way is repaired into one every API accepts", () => {
  const store = new TranscriptStore("/nonexistent");
  store.messages = [user("a"), result("gone", "orphan"), { role: "assistant", content: [bash("k"), bash("k2")] }, user("steered"), result("k", "R"), result("k", "again"), { role: "assistant", content: "done" }, result("k2", "too late")];
  store.repairToolPairs();
  assert.deepEqual(store.messages.map((m) => m.role), ["user", "assistant", "tool", "tool", "user", "assistant"]);
  assert.equal(store.messages[2].content, "R");
  assertValid(store.messages, "repaired");
  assert.equal(store.repairToolPairs(), 0, "a whole transcript is left alone");

  let seed = 7;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  for (let round = 0; round < 200; round++) {
    const m = conversation(12, { size: 600, requests: { 5: "mid" } });
    for (let k = 0; k < 6; k++) {
      const at = rnd(m.length);
      if (rnd(3) === 0) m.splice(at, 1); else if (rnd(2)) m.splice(rnd(m.length), 0, m.splice(at, 1)[0]); else m.splice(at, 0, m[rnd(m.length)]);
    }
    store.messages = m;
    store.repairToolPairs();
    // Compacting what was repaired keeps it valid.
    const ids = store.messages.flatMap((x) => (x.role === "assistant" && Array.isArray(x.content) ? x.content : [])).filter((b) => b.type === "tool_use").length;
    assert.equal(store.messages.filter((x) => x.role === "tool").length, ids, `round ${round}`);
    const folded = compactOverflow(store.messages, { targetTokens: 300, keepRecent: 2 + rnd(6) });
    const again = new TranscriptStore("/nonexistent");
    again.messages = folded.messages;
    assert.equal(again.repairToolPairs(), 0, `round ${round}: the fold split a call from its result`);
  }
});

test("800 messages: compaction stays fast, and an edit is found without reading an unchanged file", (t) => {
  const big = conversation(400, { size: 12000 });
  const t0 = performance.now();
  compactOverflow(big, { targetTokens: 2000 });
  assert.ok(performance.now() - t0 < 1000);

  const store = new TranscriptStore(join(scratch(t), "s"));
  store.messages = [user("aaaa")];
  store.save();
  assert.deepEqual(store.loadIfEdited(), { edited: false });
  // Same size, modification time put back: still an edit.
  const { atime, mtime } = statSync(store.file);
  writeFileSync(store.file, readFileSync(store.file, "utf8").replace("aaaa", "bbbb"));
  utimesSync(store.file, atime, mtime);
  assert.equal(store.loadIfEdited().edited, true);
  assert.equal(store.messages[0].content[0].text, "bbbb");
  for (const bad of ["{", "", "\u0000\u0001", '{"messages":[{"role":"x"}]}', '{"messages":[null]}', "[1]"]) {
    writeFileSync(store.file, bad);
    assert.match(store.loadIfEdited().note, /edit ignored/, JSON.stringify(bad));
    assert.equal(store.messages[0].content[0].text, "bbbb");
  }
});

test("an image is read from disk once, again when it changes, and a file that is none is named", (t) => {
  const path = join(scratch(t), "a.png");
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(20)]);
  writeFileSync(path, png);
  const messages = [{ role: "user", content: [{ type: "image", path }] }];
  const first = loadImageParts(messages)[0].content[0];
  assert.equal(loadImageParts(messages)[0].content[0], first);
  writeFileSync(path, Buffer.concat([png, png]));
  assert.notEqual(loadImageParts(messages)[0].content[0].data, first.data);
  writeFileSync(path, "<svg>not a bitmap</svg>");
  assert.match(loadImageParts(messages)[0].content[0].text, /only PNG, JPEG, GIF and WebP/);
});

// ---- bash -------------------------------------------------------------------------------------

test("a background process does not hold up its call, and keeps writing to the saved output", async (t) => {
  const dir = scratch(t);
  const t0 = performance.now();
  const r = await runBashTool({ command: "(sleep 2.5; echo LATE; sleep 20) & echo $!; echo now" }, { cwd: dir, outDir: join(dir, "out") });
  assert.ok(performance.now() - t0 < 2400, "returned while the process was running");
  assert.equal(r.exitCode, 0);
  assert.match(r.output, /now\n\[a background process is still running; its further output goes to /);
  const pid = Number(r.output.split("\n")[0]);
  t.after(() => { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } });
  await wait(2700);
  assert.ok(alive(pid), "it was left running");
  assert.match(readFileSync(r.outPath, "utf8"), /LATE/);
});

test("output still arriving when the shell ends is waited for", async (t) => {
  const dir = scratch(t);
  const r = await runBashTool({ command: "exec 3>&1; (for i in 1 2 3; do sleep 0.05; echo part$i >&3; done) & true" }, { cwd: dir });
  assert.match(r.output, /part1\npart2\npart3/);
});

test("a command that cannot be started is that call's error, and a very long one still runs", async (t) => {
  const dir = scratch(t);
  const opts = { cwd: dir, outDir: join(dir, "out") };
  const nul = await runBashTool({ command: "echo a\u0000b" }, opts);
  assert.ok(nul.isError);
  assert.match(nul.output, /NUL/);
  const long = await runBashTool({ command: `cat <<'EOF' | wc -c\n${"x".repeat(1_300_000)}\nEOF` }, opts);
  assert.equal(long.output.trim(), "1300001");
  // A working directory that is a file cannot be entered. (Short output leaves no saved copy, so make the file here.)
  mkdirSync(join(dir, "out"), { recursive: true });
  writeFileSync(join(dir, "out", "t001_c0.txt"), "1300001\n");
  assert.ok((await runBashTool({ command: "echo hi" }, { cwd: join(dir, "out", "t001_c0.txt") })).isError);
});

test("large output: its ends, its true size, no half characters", async (t) => {
  const dir = scratch(t);
  const r = await runBashTool({ command: "echo FIRST; head -c 5000000 /dev/zero | tr '\\0' 'x'; echo; echo LAST" }, { cwd: dir, outDir: join(dir, "out"), maxOutputChars: 4000 });
  assert.match(r.output, /^FIRST\n/);
  assert.match(r.output, /LAST$/);
  assert.match(r.output, /5000012 bytes total/);
  assert.ok(r.output.length <= 4000);
  assert.equal(statSync(r.outPath).size, 5000012);
  for (let max = 12000; max < 12004; max++) assert.ok(formatToolOutput("🙂".repeat(9000), { maxChars: max }).isWellFormed());
});

// ---- snapshots --------------------------------------------------------------------------------

test("/undo puts the workspace back, leaves the staging area alone, and keeps one index however many turns", (t) => {
  const dir = scratch(t);
  const repo = join(dir, "repo");
  mkdirSync(repo);
  const git = (...a) => execFileSync("git", ["-c", "user.email=a@example.com", "-c", "user.name=n", ...a], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const put = (name, text) => writeFileSync(join(repo, name), text);
  const get = (name) => (existsSync(join(repo, name)) ? readFileSync(join(repo, name), "utf8") : null);
  git("init", "-q");
  put(".gitignore", "*.secret\n");
  put("a.txt", "a");
  put("gone.txt", "g");
  git("add", "-A");
  git("commit", "-qm", "x");
  put("staged.txt", "s");
  git("add", "staged.txt");
  put("mine.txt", "untracked");
  put("k.secret", "ignored");

  const sessionDir = join(dir, "session");
  const snaps = new SnapshotManager(repo, sessionDir);
  for (let i = 0; i < 5; i++) assert.ok(snaps.capture(`turn ${i}`));
  put("a.txt", "EDITED");
  put("new.txt", "made by the agent");
  rmSync(join(repo, "gone.txt"));
  put("k.secret", "changed");
  const staged = git("diff", "--cached", "--name-only");

  const res = snaps.undo();
  assert.ok(res.ok, res.reason);
  assert.equal(get("a.txt"), "a");
  assert.equal(get("gone.txt"), "g");
  assert.equal(get("new.txt"), null);
  assert.equal(get("mine.txt"), "untracked");
  assert.equal(get("k.secret"), "changed", "ignored files are not touched");
  assert.equal(git("diff", "--cached", "--name-only"), staged);
  assert.equal(git("show", `${res.undone}:new.txt`), "made by the agent", "what was undone can be had back");
  assert.deepEqual(readdirSync(join(sessionDir, "snapshots")).sort(), ["index", "manifest.json"]);

  writeFileSync(join(sessionDir, "snapshots", "index.lock"), ""); // a git killed half way
  assert.ok(snaps.capture("after a crash"));
  assert.equal(new SnapshotManager(dir, join(dir, "s2")).undo().ok, false);
});

// ---- shims ------------------------------------------------------------------------------------

function script(dir, name, source) {
  const file = join(dir, name);
  writeFileSync(file, `#!/usr/bin/env node\n${source}`, { mode: 0o755 });
  return file;
}

test("Claude Code: many turns, one stopped half way and one with a listener that throws, leave no process and no file behind", { timeout: 60_000 }, async (t) => {
  const dir = scratch(t);
  const tmpRoot = join(dir, "tmp");
  const pids = join(dir, "pids");
  writeFileSync(pids, "");
  const command = script(dir, "claude", `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
appendFileSync(${JSON.stringify(pids)}, process.pid + "\\n");
for await (const line of createInterface({ input: process.stdin })) {
  const post = () => fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer fake" }, body: JSON.stringify({ model: "m", system: [], messages: [{ role: "user", content: [{ type: "text", text: "." }] }] }) }).then((r) => r.text()).catch(() => "");
  await post();
  if ((await post()) .includes("CONSUMED")) console.log(JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "ok" } }));
  console.log(JSON.stringify({ type: "result", modelUsage: { m: { contextWindow: 123456 } } }));
}
setInterval(() => {}, 1000);
`);
  let hits = 0;
  let slow = false;
  let busy = 2;
  const upstreamBase = await serve(t, (req, res) => {
    hits += 1;
    if (busy > 0) { busy -= 1; res.writeHead(529).end("{}"); return; }
    const raw = Buffer.from([{ type: "message_start", message: { usage: { input_tokens: 5 } } }, { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `réponse 🙂 ${hits}` } }, { type: "content_block_stop", index: 0 }, { type: "message_delta", delta: { stop_reason: "end_turn" } }].map((e) => frame(e, "\r\n")).join("").trimEnd());
    ok(res);
    let i = 0;
    const step = () => { if (i >= raw.length || res.destroyed) { res.end(); return; } res.write(raw.subarray(i, i += 7)); (slow ? (f) => setTimeout(f, 20) : setImmediate)(step); };
    step();
  });
  const provider = createClaudeCodeProvider({ command, upstreamBase, tmpRoot, env: { PATH: process.env.PATH }, accountRouter: null });
  const ask2 = (extra) => provider.complete({ systemPrompt: "s", tools: [], model: "m", messages: [user("hi")], ...extra });

  for (let i = 0; i < 4; i++) {
    const r = await ask2();
    assert.match(r.content[0].text, /^réponse 🙂 \d+$/);
    assert.equal(r.usage.contextWindow, 123456);
    provider.prewarm({ model: "m", systemPrompt: "s", tools: [] });
  }
  assert.equal(hits, 6, "two refusals were retried; a second request of one turn never went out");

  await assert.rejects(ask2({ onDelta() { throw new Error("listener broke"); } }), /listener broke/);
  slow = true;
  const stop = new AbortController();
  await assert.rejects(ask2({ signal: stop.signal, onDelta: () => stop.abort(new Error("Esc")) }));
  slow = false;
  assert.match((await ask2()).content[0].text, /réponse/);
  provider.prewarm({ model: "m", systemPrompt: "s", tools: [] });
  await provider.close();

  await wait(150);
  assert.deepEqual(readdirSync(tmpRoot), []);
  const started = readFileSync(pids, "utf8").trim().split("\n").map(Number);
  assert.ok(started.length >= 7);
  assert.deepEqual(started.filter(alive), []);
});

test("agy: noise on its output, an error answer, and a stop half way leave the next turn working", { timeout: 60_000 }, async (t) => {
  const dir = scratch(t);
  const pids = join(dir, "pids");
  writeFileSync(pids, "");
  const command = script(dir, "agy", `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
appendFileSync(${JSON.stringify(pids)}, process.pid + "\\n");
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\\n");
const say = (text) => send({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
process.stdout.write("null\\n42\\n[]\\nnot json\\n{\\n");
for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  process.stdout.write("null\\n");
  if (m.method === "initialize") send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
  else if (m.method === "session/new") send({ id: m.id, result: { sessionId: "s", configOptions: [{ id: "model", category: "model", currentValue: "m", options: [{ value: "m" }] }] } });
  else if (m.method === "session/set_config_option") send({ id: m.id, result: {} });
  else if (m.method === "session/prompt") {
    const asked = m.params.prompt[0].text;
    send({ method: "session/update", params: { sessionId: "s" } });
    send({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: null } } });
    if (/fail$/.test(asked)) send({ id: m.id, error: { code: -32603, message: "quota used up" } });
    else if (/hang$/.test(asked)) say("half");
    else { say("answered "); say(asked.split("\\n").at(-1)); send({ id: m.id, result: { stopReason: "end_turn" } }); }
  }
}
`);
  const provider = createAgyProvider({ command, transport: "acp", env: { PATH: process.env.PATH } });
  const ask2 = (text, extra) => provider.complete({ systemPrompt: "s", messages: [user(text)], tools: [], model: "m", cwd: dir, ...extra });
  assert.equal((await ask2("one")).content[0].text, "answered one");
  await assert.rejects(ask2("fail"), /quota used up/);
  assert.equal((await ask2("two")).content[0].text, "answered two");
  const stop = new AbortController();
  await assert.rejects(ask2("hang", { signal: stop.signal, onDelta: () => stop.abort() }), /cancelled/);
  assert.equal((await ask2("three")).content[0].text, "answered three");
  await provider.close();
  await wait(100);
  assert.deepEqual(readFileSync(pids, "utf8").trim().split("\n").map(Number).filter(alive), []);
});

// ---- the command line -------------------------------------------------------------------------

function cliEnv(dir) {
  const env = { ...process.env, OPENAI_API_KEY: "k", GAUSS_DATA_DIR: join(dir, "data"), GAUSS_CONFIG_DIR: join(dir, "cfg"), GAUSS_CACHE_DIR: join(dir, "cache") };
  for (const k of Object.keys(env)) if (/^GAUSS_(PROVIDER|MODEL|BASE_URL|API_KEY_ENV|EFFORT|MAX_)/.test(k)) delete env[k];
  return env;
}
const cliArgs = (url, ...rest) => [join(ROOT, "bin/gauss"), "-p", "hi", "--provider", "openai-chat", "--model", "m", "--base-url", url, ...rest];

test("gauss -p delivers a reply of any size to a slow reader, and survives one that leaves", { skip: process.platform === "win32" }, async (t) => {
  const dir = scratch(t);
  const url = await serve(t, (req, res) => ok(res).end(frame({ choices: [{ delta: { content: "y".repeat(1_000_000) }, finish_reason: "stop" }] })));
  const run = (tail) => new Promise((done) => {
    const c = spawn("/bin/sh", ["-c", `"$0" "$@" | (${tail})`, process.execPath, ...cliArgs(url)], { cwd: dir, env: cliEnv(dir) });
    let out = "";
    let err = "";
    c.stdout.on("data", (d) => { out += d; });
    c.stderr.on("data", (d) => { err += d; });
    c.on("close", () => done({ out: out.trim(), err }));
  });
  assert.equal((await run("sleep 1; wc -c")).out, "1000001");
  assert.equal((await run("head -c 5")).err, "");
});

test("gauss -p stops working when nobody reads its answer", { skip: process.platform === "win32" }, async (t) => {
  const dir = scratch(t);
  const url = await serve(t, (req, res) => {
    ok(res);
    const tick = setInterval(() => (res.destroyed ? clearInterval(tick) : res.write(frame({ choices: [{ delta: { content: "word " } }] }))), 20);
  });
  const c = spawn("/bin/sh", ["-c", '"$0" "$@" | head -n 1 >/dev/null', process.execPath, ...cliArgs(url, "--output-format", "stream-json")], { cwd: dir, env: cliEnv(dir), stdio: "ignore", detached: true });
  const exit = new Promise((r) => c.on("exit", () => r("ended")));
  assert.equal(await Promise.race([exit, wait(8000)]), "ended");
});

test("gauss --no-session keeps nothing, yet a long output can be read back while it runs", async (t) => {
  const dir = scratch(t);
  mkdirSync(join(dir, "tmp"));
  const calls = ["seq 1 9000", 'cat "$(ls -d "$TMPDIR"/gauss-out-*)/t001_c0.txt" | tail -n 1'];
  let n = 0;
  let last = "";
  const url = await serve(t, (req, res, body) => {
    last = JSON.parse(body).messages.at(-1).content;
    const command = calls[n];
    n += 1;
    ok(res).end(frame(command ? { choices: [{ delta: { tool_calls: [{ index: 0, id: `c${n}`, function: { name: "bash", arguments: JSON.stringify({ command }) } }] }, finish_reason: "tool_calls" }] } : done));
  });
  const c = spawn(process.execPath, cliArgs(url, "--no-session"), { cwd: dir, env: { ...cliEnv(dir), TMPDIR: join(dir, "tmp") }, stdio: "ignore" });
  assert.equal(await new Promise((r) => c.on("exit", r)), 0);
  assert.match(last, /^9000\n/);
  assert.equal(existsSync(join(dir, "data")), false);
  assert.deepEqual(readdirSync(join(dir, "tmp")).filter((f) => f.startsWith("gauss")), []);
});

test("stopping gauss -p stops the command it was running", { skip: process.platform === "win32" }, async (t) => {
  for (const [sig, want] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) {
    const dir = scratch(t);
    const url = await serve(t, (req, res) => ok(res).end(frame({ choices: [{ delta: { tool_calls: [{ index: 0, id: "a", function: { name: "bash", arguments: JSON.stringify({ command: "echo $$ > pid; sleep 60" }) } }] }, finish_reason: "tool_calls" }] })));
    const c = spawn(process.execPath, cliArgs(url), { cwd: dir, env: cliEnv(dir), stdio: "ignore" });
    const exit = new Promise((r) => c.on("exit", (code) => r(code)));
    for (let i = 0; i < 200 && !(existsSync(join(dir, "pid")) && readFileSync(join(dir, "pid"), "utf8").trim()); i++) await wait(25);
    const pid = Number(readFileSync(join(dir, "pid"), "utf8"));
    c.kill(sig);
    assert.equal(await exit, want);
    await wait(50);
    assert.equal(alive(pid), false, sig);
  }
});

test("gauss -p reports a refused key without printing it; a bad number leaves the default", async (t) => {
  const dir = scratch(t);
  const env = { ...cliEnv(dir), OPENAI_API_KEY: "test-key" };
  let refuse = true;
  const url = await serve(t, (req, res) => (refuse ? res.writeHead(401).end(JSON.stringify({ error: { message: "Incorrect API key provided: test-key.", code: "invalid_api_key" } })) : ok(res).end(frame(done))));
  const run = (...rest) => new Promise((r) => {
    const c = spawn(process.execPath, cliArgs(url, ...rest), { cwd: dir, env });
    let out = "";
    for (const s of [c.stdout, c.stderr]) s.on("data", (d) => { out += d; });
    c.on("close", (code) => r({ code, out }));
  });
  assert.deepEqual(await run(), { code: 1, out: "gauss: OpenAI Chat API 401 invalid_api_key: Incorrect API key provided: [redacted].\n" });
  refuse = false;
  assert.deepEqual(await run("--max-turns", "lots"), { code: 0, out: "ok\n" });
});

test("importing Gauss loads no HTTP server; a path with spaces is a path with spaces", (t) => {
  const loaded = (code) => spawnSync(process.execPath, ["--input-type=module", "-e", `${code}; console.log(JSON.stringify(process.moduleLoadList.filter((m) => /^NativeModule (http|https|tls|http2)$/.test(m))))`], { cwd: ROOT, encoding: "utf8" }).stdout.trim();
  assert.equal(loaded('await import("./src/index.js")'), "[]");
  assert.equal(loaded('await import("./src/cli.js")'), "[]");
  const bin = join(scratch(t), "with space");
  mkdirSync(join(bin, "src"), { recursive: true });
  writeFileSync(join(bin, "package.json"), '{"type":"module"}');
  writeFileSync(join(bin, "src", "config.js"), readFileSync(join(ROOT, "src/config.js")));
  const out = spawnSync(process.execPath, ["--input-type=module", "-e", `console.log((await import(${JSON.stringify(join(bin, "src", "config.js"))})).binDirPath())`], { encoding: "utf8" }).stdout.trim();
  assert.match(out, /with space\/bin$/);
});
