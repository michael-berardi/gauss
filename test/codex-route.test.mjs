import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codexAccess, codexAccountId, findCodexAuthFile, CODEX_RESPONSES_URL } from "../src/providers/codex-auth.js";
import { createOpenAiResponsesProvider } from "../src/providers/openai.js";

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const jwt = (acct) => `${b64({ alg: "none" })}.${b64({ "https://api.openai.com/auth": { chatgpt_account_id: acct } })}.sig`;

function agentDir(entries) {
  const dir = mkdtempSync(join(tmpdir(), "gauss-codex-"));
  writeFileSync(join(dir, "auth.json"), JSON.stringify(entries), { mode: 0o600 });
  return dir;
}
const baseEnv = (dir) => ({ HOME: tmpdir(), PATH: process.env.PATH, PI_CODING_AGENT_DIR: dir, GAUSS_CODEX_ACCOUNT_ROUTER: "off" });

test("codexAccountId reads the ChatGPT account claim and tolerates junk", () => {
  assert.equal(codexAccountId(jwt("acct-1")), "acct-1");
  assert.equal(codexAccountId("not-a-token"), "");
  assert.equal(codexAccountId(""), "");
});

test("findCodexAuthFile: Steak Pi folder first, then the account router's codex folder, never a foreign entry", async () => {
  const own = agentDir({ "openai-codex": { type: "oauth", access: jwt("a"), refresh: "r", expires: Date.now() + 3_600_000 } });
  const routed = agentDir({ "openai-codex": { type: "oauth", access: jwt("b"), refresh: "r", expires: Date.now() + 3_600_000 } });
  const empty = agentDir({ openrouter: { type: "api_key", key: "x" } });
  try {
    assert.equal(await findCodexAuthFile({ env: baseEnv(own) }), realpathSync(join(own, "auth.json")));
    const env = { ...baseEnv(empty), GAUSS_CODEX_ACCOUNT_ROUTER: "" };
    const call = async (args) => { assert.deepEqual(args, ["select", "--provider", "codex"]); return { ok: true, account: { id: "primary", agentDir: routed } }; };
    assert.equal(await findCodexAuthFile({ env, call }), realpathSync(join(routed, "auth.json")));
    assert.equal(await findCodexAuthFile({ env, call: async () => ({ ok: false, error: "none" }) }), "");
    assert.equal(await findCodexAuthFile({ env, call: async () => { throw new Error("router down"); } }), "");
    assert.equal(await findCodexAuthFile({ env: baseEnv(empty) }), "", "router off");
  } finally {
    for (const d of [own, routed, empty]) rmSync(d, { recursive: true, force: true });
  }
});

test("codexAccess renews an expiring token under the lock and writes the rotated refresh token back", async () => {
  const dir = agentDir({
    "openai-codex": { type: "oauth", access: jwt("old"), refresh: "refresh-1", expires: Date.now() + 1000, accountId: "old" },
    openrouter: { type: "api_key", key: "keep-me" },
  });
  try {
    let sent = null;
    const fetchImpl = async (url, init) => {
      sent = { url, body: String(init.body) };
      return new Response(JSON.stringify({ access_token: jwt("new"), refresh_token: "refresh-2", expires_in: 3600 }), { status: 200 });
    };
    const got = await codexAccess({ env: baseEnv(dir), fetchImpl });
    assert.equal(got.accountId, "new");
    assert.equal(sent.url, "https://auth.openai.com/oauth/token");
    assert.match(sent.body, /grant_type=refresh_token/);
    assert.match(sent.body, /refresh_token=refresh-1/);
    const store = JSON.parse(readFileSync(join(dir, "auth.json"), "utf8"));
    assert.equal(store["openai-codex"].refresh, "refresh-2");
    assert.equal(store.openrouter.key, "keep-me", "other sign-ins are kept");
    assert.equal(statSync(join(dir, "auth.json")).mode & 0o777, 0o600);
    // Fresh now: no second renewal.
    const again = await codexAccess({ env: baseEnv(dir), fetchImpl: async () => { throw new Error("must not renew"); } });
    assert.equal(again.accountId, "new");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a refused renewal is a named error and leaves the store untouched", async () => {
  const dir = agentDir({ "openai-codex": { type: "oauth", access: jwt("old"), refresh: "refresh-1", expires: 0 } });
  try {
    const before = readFileSync(join(dir, "auth.json"), "utf8");
    await assert.rejects(
      codexAccess({ env: baseEnv(dir), fetchImpl: async () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 }) }),
      /Codex sign-in could not be renewed \(400 invalid_grant\)/,
    );
    assert.equal(readFileSync(join(dir, "auth.json"), "utf8"), before);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("openai provider without a key or ChatGPT sign-in uses the Codex sign-in on the Codex backend only", async () => {
  const dir = agentDir({ "openai-codex": { type: "oauth", access: jwt("acct-9"), refresh: "r", expires: Date.now() + 3_600_000 } });
  const realFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    const sse = [
      { type: "response.output_text.delta", delta: "PONG" },
      { type: "response.completed", response: { status: "completed", usage: { input_tokens: 10, output_tokens: 2, input_tokens_details: { cached_tokens: 4 } } } },
    ].map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
    return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  try {
    const env = baseEnv(dir);
    const p = createOpenAiResponsesProvider({ env });
    const r = await p.complete({ systemPrompt: "SYS", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [], model: "m", effort: "low", sessionId: "s1" });
    assert.equal(r.content.find((b) => b.type === "text")?.text, "PONG");
    assert.equal(seen.length, 1);
    const req = seen[0];
    assert.equal(req.url, CODEX_RESPONSES_URL);
    assert.equal(req.headers["chatgpt-account-id"], "acct-9");
    assert.equal(req.headers.authorization, `Bearer ${jwt("acct-9")}`);
    assert.equal(req.body.instructions, undefined, "system prompt leads the input instead");
    assert.deepEqual(req.body.input[0], { type: "message", role: "developer", content: [{ type: "input_text", text: "SYS" }] });
    assert.match(req.body.prompt_cache_key, /^[0-9a-f]{64}$/);
    assert.equal(req.body.store, false);

    // A custom endpoint never receives the Codex token.
    const custom = createOpenAiResponsesProvider({ env, baseUrl: "https://gateway.example.test/v1" });
    await assert.rejects(custom.complete({ systemPrompt: "S", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [], model: "m" }), /OpenAI API key missing/);
    assert.equal(seen.length, 1);
  } finally {
    globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

import { chmodSync, existsSync, mkdirSync, symlinkSync, utimesSync } from "node:fs";
import { withStoreLock, writeStoreIfOwned } from "../src/providers/chatgpt-auth.js";

test("store lock: a lock taken over by another process is neither written through nor removed", async () => {
  const dir = agentDir({ a: 1 });
  const file = join(dir, "auth.json");
  try {
    await assert.rejects(withStoreLock(file, async (_f, { owned }) => {
      assert.equal(owned(), true);
      // Another tool judged our lock stale and took it: same path, its own mtime.
      rmSync(`${file}.lock`, { recursive: true });
      mkdirSync(`${file}.lock`);
      const past = new Date(Date.now() - 5000);
      utimesSync(`${file}.lock`, past, past);
      assert.equal(owned(), false);
      writeStoreIfOwned(file, { b: 2 }, owned);
    }), /taken over by another process; not writing/);
    assert.equal(existsSync(`${file}.lock`), true, "the other process's lock is left alone");
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { a: 1 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("store lock: refreshed often enough for a 10 s stale check, and released when ours", async () => {
  const dir = agentDir({});
  const file = join(dir, "auth.json");
  try {
    let first = 0;
    let later = 0;
    await withStoreLock(file, async () => {
      first = statSync(`${file}.lock`).mtimeMs;
      await new Promise((r) => setTimeout(r, 2300));
      later = statSync(`${file}.lock`).mtimeMs;
    });
    assert.ok(later > first, "heartbeat moved the lock's mtime within 2.3 s");
    assert.equal(existsSync(`${file}.lock`), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("store lock: a stale lock that cannot be removed is waited for within the deadline, not spun on", async () => {
  const dir = agentDir({});
  const file = join(dir, "auth.json");
  try {
    mkdirSync(`${file}.lock`);
    writeFileSync(join(`${file}.lock`, "junk"), "x");
    const old = new Date(Date.now() - 120_000);
    utimesSync(`${file}.lock`, old, old);
    const t0 = Date.now();
    await assert.rejects(withStoreLock(file, async () => "never", { waitMs: 300 }), /held by another process/);
    assert.ok(Date.now() - t0 < 3000);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("store lock: a symlinked auth.json is locked at its real path, as Steak Pi does", async () => {
  const dir = agentDir({});
  const real = join(dir, "auth.json");
  const alias = join(dir, "alias.json");
  symlinkSync(real, alias);
  try {
    await withStoreLock(alias, async () => {
      assert.equal(existsSync(`${real}.lock`), true);
      assert.equal(existsSync(`${alias}.lock`), false);
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Codex renewal: a stopped turn never sends it, and once sent it is not cut short by the turn", async () => {
  const dir = agentDir({ "openai-codex": { type: "oauth", access: jwt("old"), refresh: "refresh-1", expires: 0 } });
  try {
    const stopped = new AbortController();
    stopped.abort();
    let sent = 0;
    await assert.rejects(codexAccess({ env: baseEnv(dir), signal: stopped.signal, fetchImpl: async () => { sent += 1; } }), (err) => err.name === "AbortError" || /abort/i.test(err.message));
    assert.equal(sent, 0);
    const turn = new AbortController();
    const got = await codexAccess({
      env: baseEnv(dir),
      signal: turn.signal,
      fetchImpl: async (_url, init) => {
        assert.notEqual(init.signal, turn.signal, "the exchange has its own bound");
        turn.abort(); // the user stops the turn while the provider is rotating the token
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(init.signal.aborted, false);
        return new Response(JSON.stringify({ access_token: jwt("new"), refresh_token: "refresh-2", expires_in: 3600 }), { status: 200 });
      },
    });
    assert.equal(got.accountId, "new");
    assert.equal(JSON.parse(readFileSync(join(dir, "auth.json"), "utf8"))["openai-codex"].refresh, "refresh-2", "the rotated token is saved");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Codex renewal: a sign-in replaced during the exchange is not overwritten, and echoed values stay out of errors", async () => {
  const dir = agentDir({ "openai-codex": { type: "oauth", access: jwt("old"), refresh: "refresh-1", expires: 0 } });
  const file = join(dir, "auth.json");
  try {
    await assert.rejects(codexAccess({
      env: baseEnv(dir),
      fetchImpl: async () => {
        writeFileSync(file, JSON.stringify({ "openai-codex": { type: "oauth", access: jwt("theirs"), refresh: "theirs-1", expires: Date.now() + 3_600_000 } }), { mode: 0o600 });
        return new Response(JSON.stringify({ access_token: jwt("mine"), refresh_token: "mine-2", expires_in: 3600 }), { status: 200 });
      },
    }), (err) => err.noRetry === true && /changed while it was being renewed/.test(err.cause?.message));
    assert.equal(JSON.parse(readFileSync(file, "utf8"))["openai-codex"].refresh, "theirs-1");
    writeFileSync(file, JSON.stringify({ "openai-codex": { type: "oauth", access: jwt("old"), refresh: "refresh-echo", expires: 0 } }), { mode: 0o600 });
    await assert.rejects(
      codexAccess({ env: baseEnv(dir), fetchImpl: async () => new Response(JSON.stringify({ error: "token refresh-echo is not valid" }), { status: 400 }) }),
      (err) => !/refresh-echo/.test(err.message) && /could not be renewed \(400\)/.test(err.message),
    );
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("account-router answers are kept per router and folder, never shared across homes", async () => {
  const dirs = [];
  try {
    const mk = (acct) => {
      const agent = agentDir({ "openai-codex": { type: "oauth", access: jwt(acct), refresh: "r", expires: Date.now() + 3_600_000 } });
      const home = agentDir({});
      const router = join(home, "router.sh");
      writeFileSync(router, `#!/bin/sh\necho '${JSON.stringify({ ok: true, account: { id: acct, agentDir: agent } })}'\n`);
      chmodSync(router, 0o755);
      dirs.push(agent, home);
      return { HOME: home, PATH: process.env.PATH, PI_CODING_AGENT_DIR: home, GAUSS_CLAUDE_ACCOUNT_ROUTER: router, want: realpathSync(join(agent, "auth.json")) };
    };
    const a = mk("acct-a");
    const b = mk("acct-b");
    assert.equal(await findCodexAuthFile({ env: a }), a.want);
    assert.equal(await findCodexAuthFile({ env: b }), b.want);
    assert.equal(await findCodexAuthFile({ env: a }), a.want);
  } finally { for (const d of dirs) rmSync(d, { recursive: true, force: true }); }
});

test("an output cap one endpoint refused is still sent to another endpoint for the same model; stream errors are redacted", async () => {
  const dir = agentDir({ "openai-codex": { type: "oauth", access: jwt("acct-1"), refresh: "r", expires: Date.now() + 3_600_000 } });
  const realFetch = globalThis.fetch;
  const seen = [];
  const sse = (events) => new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  const ok = () => sse([{ type: "response.output_text.delta", delta: "ok" }, { type: "response.completed", response: { status: "completed", usage: {} } }]);
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    seen.push({ url: String(url), cap: body.max_output_tokens });
    if (String(url) !== CODEX_RESPONSES_URL && body.max_output_tokens !== undefined) {
      return new Response(JSON.stringify({ error: { message: "Unsupported parameter: max_output_tokens" } }), { status: 400 });
    }
    return ok();
  };
  try {
    let key = "sk-test-key-123456";
    const p = createOpenAiResponsesProvider({ env: baseEnv(dir), apiKey: async () => key });
    const call = (sessionId) => p.complete({ systemPrompt: "S", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [], model: "m", maxOutputTokens: 500, sessionId });
    await call("with-key"); // API key on api.openai.com: refuses the cap, asked again without it
    key = "";
    await call("with-codex"); // another session on the Codex sign-in: the cap is still sent there
    assert.deepEqual(seen.map((s) => [s.url === CODEX_RESPONSES_URL ? "codex" : "api", s.cap]), [["api", 500], ["api", undefined], ["codex", 500]]);

    globalThis.fetch = async () => sse([{ type: "response.failed", response: { error: { message: `bad token ${jwt("acct-1")}` } } }]);
    key = "";
    await assert.rejects(call("with-codex"), (err) => !err.message.includes(jwt("acct-1")) && /OpenAI response failed/.test(err.message));
  } finally {
    globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

import { isTransientNetworkError } from "../src/errors.js";
import { readdirSync } from "node:fs";

test("the account router runs in the caller's environment (its HOME), so one process serves different homes", async () => {
  const dirs = [];
  try {
    const shared = agentDir({});
    dirs.push(shared);
    const router = join(shared, "router.sh");
    // One router for everyone: it answers from the HOME it runs with.
    writeFileSync(router, `#!/bin/sh\nprintf '{"ok":true,"account":{"id":"x","agentDir":"%s/agent"}}' "$HOME"\n`);
    chmodSync(router, 0o755);
    const mk = (acct) => {
      const home = mkdtempSync(join(tmpdir(), "gauss-home-"));
      dirs.push(home);
      mkdirSync(join(home, "agent"));
      writeFileSync(join(home, "agent", "auth.json"), JSON.stringify({ "openai-codex": { type: "oauth", access: jwt(acct), refresh: "r", expires: Date.now() + 3_600_000 } }), { mode: 0o600 });
      return { HOME: home, PATH: process.env.PATH, PI_CODING_AGENT_DIR: join(home, "pi"), GAUSS_CLAUDE_ACCOUNT_ROUTER: router };
    };
    const a = mk("home-a");
    const b = mk("home-b");
    assert.equal(await findCodexAuthFile({ env: a }), realpathSync(join(a.HOME, "agent", "auth.json")));
    assert.equal(await findCodexAuthFile({ env: b }), realpathSync(join(b.HOME, "agent", "auth.json")));
  } finally { for (const d of dirs) rmSync(d, { recursive: true, force: true }); }
});

test("a symlinked Steak Pi store is used where it points; an unsafe one stops the search instead of switching accounts", async () => {
  const target = agentDir({ "openai-codex": { type: "oauth", access: jwt("linked"), refresh: "r", expires: Date.now() + 3_600_000 } });
  const pi = mkdtempSync(join(tmpdir(), "gauss-pi-"));
  const routed = agentDir({ "openai-codex": { type: "oauth", access: jwt("other"), refresh: "r", expires: Date.now() + 3_600_000 } });
  let asked = 0;
  const call = async () => { asked += 1; return { ok: true, account: { agentDir: routed } }; };
  try {
    symlinkSync(join(target, "auth.json"), join(pi, "auth.json"));
    const env = { HOME: tmpdir(), PATH: process.env.PATH, PI_CODING_AGENT_DIR: pi };
    assert.equal(await findCodexAuthFile({ env, call }), realpathSync(join(target, "auth.json")));
    assert.equal((await codexAccess({ env, call })).accountId, "linked");
    assert.equal(asked, 0, "the router is not asked while the Steak Pi store has the sign-in");
    chmodSync(join(target, "auth.json"), 0o644);
    await assert.rejects(findCodexAuthFile({ env, call }), /must be an owner-only \(0600\) regular file/);
    assert.equal(asked, 0, "an unsafe store is never replaced by another account");
  } finally { for (const d of [target, pi, routed]) rmSync(d, { recursive: true, force: true }); }
});

test("a renewal that may have reached the provider is never repeated; one that never left the machine may be", async () => {
  const fresh = (refresh) => agentDir({ "openai-codex": { type: "oauth", access: jwt("old"), refresh, expires: 0 } });
  const dirs = [];
  const attempt = async (refresh, fetchImpl) => {
    const dir = fresh(refresh);
    dirs.push(dir);
    const err = await codexAccess({ env: baseEnv(dir), fetchImpl }).catch((e) => e);
    assert.equal(JSON.parse(readFileSync(join(dir, "auth.json"), "utf8"))["openai-codex"].refresh, refresh, "nothing saved");
    return err;
  };
  try {
    const reset = await attempt("r-reset", async () => { throw new TypeError("fetch failed", { cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }) }); });
    assert.equal(reset.noRetry, true);
    assert.match(reset.message, /may have taken effect/);
    assert.equal(isTransientNetworkError(reset), false, "the agent does not repeat it");
    const cutBody = await attempt("r-cut", async () => ({ ok: true, status: 200, text: async () => { throw new Error("terminated"); } }));
    assert.equal(cutBody.noRetry, true);
    const garbled = await attempt("r-garbled", async () => new Response("<html>", { status: 200 }));
    assert.equal(garbled.noRetry, true);
    const dns = await attempt("r-dns", async () => { throw new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo ENOTFOUND auth.openai.com"), { code: "ENOTFOUND" }) }); });
    assert.notEqual(dns.noRetry, true);
    assert.equal(isTransientNetworkError(dns), true, "never sent: waiting and asking again is safe");
  } finally { for (const d of dirs) rmSync(d, { recursive: true, force: true }); }
});

test("a staged store write is discarded when the lock is lost or the store changed right before the rename", async () => {
  const dir = agentDir({ v: 1 });
  const file = join(dir, "auth.json");
  try {
    let checks = 0;
    const losesLockWhileStaging = () => (checks += 1) === 1; // ours before staging, gone after
    assert.throws(() => writeStoreIfOwned(file, { v: 2 }, losesLockWhileStaging), /taken over/);
    assert.throws(() => writeStoreIfOwned(file, { v: 3 }, () => true, (cur) => cur.v === 99), /changed while it was being renewed/);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { v: 1 });
    assert.deepEqual(readdirSync(dir).filter((n) => n.endsWith(".tmp")), [], "no staged file is left behind");
    writeStoreIfOwned(file, { v: 4 }, () => true, (cur) => cur.v === 1);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { v: 4 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("only real OAuth error codes are repeated in renewal errors", async () => {
  const dir = agentDir({ "openai-codex": { type: "oauth", access: jwt("old"), refresh: "secret_refresh_value", expires: 0 } });
  try {
    for (const [error, shown] of [["secret_refresh_value", ""], ["invalid_grant", " invalid_grant"]]) {
      const err = await codexAccess({ env: baseEnv(dir), fetchImpl: async () => new Response(JSON.stringify({ error }), { status: 400 }) }).catch((e) => e);
      assert.equal(err.message, `Codex sign-in could not be renewed (400${shown}); sign in again with Steak Pi`);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an error event the provider sent is not a lost connection, whatever its text; nor is a credential error", () => {
  const replied = Object.assign(new Error("OpenAI response failed: upstream ECONNRESET"), { providerReply: true });
  assert.equal(isTransientNetworkError(replied), false);
  const nested = new Error("request failed", { cause: Object.assign(new Error("ECONNRESET"), { code: "invalid_api_key" }) });
  assert.equal(isTransientNetworkError(nested), false);
});

import { chatGptAccessToken } from "../src/providers/chatgpt-auth.js";
import { createGeminiProvider } from "../src/providers/gemini.js";

test("after an uncertain renewal this process never sends that refresh token again, until the store changes", async () => {
  const dir = agentDir({ "openai-codex": { type: "oauth", access: jwt("old"), refresh: "refresh-u1", expires: 0 } });
  const file = join(dir, "auth.json");
  try {
    let posts = 0;
    const lost = async () => { posts += 1; throw new TypeError("fetch failed", { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }) }); };
    const first = await codexAccess({ env: baseEnv(dir), fetchImpl: lost }).catch((e) => e);
    assert.equal(first.noRetry, true);
    const again = await Promise.all([1, 2].map(() => codexAccess({ env: baseEnv(dir), fetchImpl: lost }).catch((e) => e)));
    assert.equal(posts, 1, "neither a later call nor a concurrent waiter resends the spent-or-not token");
    for (const e of again) assert.equal(e.noRetry, true);
    // Steak Pi renewed it meanwhile: a different token, so the mark no longer applies.
    writeFileSync(file, JSON.stringify({ "openai-codex": { type: "oauth", access: jwt("pi"), refresh: "refresh-u2", expires: 0 } }), { mode: 0o600 });
    const ok = await codexAccess({ env: baseEnv(dir), fetchImpl: async () => new Response(JSON.stringify({ access_token: jwt("fresh"), refresh_token: "refresh-u3", expires_in: 3600 }), { status: 200 }) });
    assert.equal(ok.accountId, "fresh");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a renewal success without usable tokens is uncertain and never saved (Codex and ChatGPT sign-in)", async () => {
  const dir = agentDir({ "openai-codex": { type: "oauth", access: jwt("old"), refresh: "refresh-v1", expires: 0 } });
  try {
    const err = await codexAccess({ env: baseEnv(dir), fetchImpl: async () => new Response(JSON.stringify({ access_token: jwt("n"), refresh_token: {}, expires_in: 3600 }), { status: 200 }) }).catch((e) => e);
    assert.equal(err.noRetry, true);
    assert.equal(JSON.parse(readFileSync(join(dir, "auth.json"), "utf8"))["openai-codex"].refresh, "refresh-v1");
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const siwc = agentDir({ openai: { type: "oauth", access: "a", refresh: "refresh-w1", clientId: "c", expires: 0 } });
  try {
    const err = await chatGptAccessToken({ env: baseEnv(siwc), fetchImpl: async () => new Response("{}", { status: 200 }) }).catch((e) => e);
    assert.equal(err.noRetry, true);
    assert.equal(isTransientNetworkError(err), false);
    assert.equal(JSON.parse(readFileSync(join(siwc, "auth.json"), "utf8")).openai.refresh, "refresh-w1");
  } finally { rmSync(siwc, { recursive: true, force: true }); }
});

test("an unreadable Steak Pi store is an error and never sends the search to another account", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-bad-"));
  writeFileSync(join(dir, "auth.json"), '{"openai-codex": {"type": "oau', { mode: 0o600 });
  const routed = agentDir({ "openai-codex": { type: "oauth", access: jwt("other"), refresh: "r", expires: Date.now() + 3_600_000 } });
  let asked = 0;
  try {
    const env = { HOME: tmpdir(), PATH: process.env.PATH, PI_CODING_AGENT_DIR: dir };
    await assert.rejects(findCodexAuthFile({ env, call: async () => { asked += 1; return { ok: true, account: { agentDir: routed } }; } }), /not valid JSON/);
    assert.equal(asked, 0);
  } finally { for (const d of [dir, routed]) rmSync(d, { recursive: true, force: true }); }
});

test("a router answer is cached only in the cache object a provider owns", async () => {
  const empty = agentDir({});
  const a = agentDir({ "openai-codex": { type: "oauth", access: jwt("a"), refresh: "r", expires: Date.now() + 3_600_000 } });
  const b = agentDir({ "openai-codex": { type: "oauth", access: jwt("b"), refresh: "r", expires: Date.now() + 3_600_000 } });
  try {
    const env = { ...baseEnv(empty), GAUSS_CODEX_ACCOUNT_ROUTER: "" };
    const cacheA = {};
    const cacheB = {};
    assert.equal(await findCodexAuthFile({ env, cache: cacheA, call: async () => ({ ok: true, account: { agentDir: a } }) }), realpathSync(join(a, "auth.json")));
    assert.equal(await findCodexAuthFile({ env, cache: cacheB, call: async () => ({ ok: true, account: { agentDir: b } }) }), realpathSync(join(b, "auth.json")));
    let asked = 0;
    assert.equal(await findCodexAuthFile({ env, cache: cacheA, call: async () => { asked += 1; return { ok: false }; } }), realpathSync(join(a, "auth.json")));
    assert.equal(asked, 0, "the owner's cache answers within a minute");
  } finally { for (const d of [empty, a, b]) rmSync(d, { recursive: true, force: true }); }
});

test("a Gemini error event inside a 200 stream is the provider's answer, not a lost connection", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(`data: ${JSON.stringify({ error: { message: "upstream ECONNRESET", status: "UNAVAILABLE" } })}\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
  try {
    const p = createGeminiProvider({ apiKey: "k-test-123456", env: {} });
    const err = await p.complete({ systemPrompt: "s", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [], model: "m" }).catch((e) => e);
    assert.equal(err.providerReply, true);
    assert.equal(isTransientNetworkError(err), false);
  } finally { globalThis.fetch = realFetch; }
});

test("a renewal the server may have applied (5xx, or a save that failed after rotation) is never repeated", async () => {
  const dirs = [];
  const fresh = (refresh) => { const d = agentDir({ "openai-codex": { type: "oauth", access: jwt("old"), refresh, expires: 0 } }); dirs.push(d); return d; };
  try {
    const gw = fresh("r-504");
    let posts = 0;
    const e504 = await codexAccess({ env: baseEnv(gw), fetchImpl: async () => { posts += 1; return new Response("gateway timeout", { status: 504 }); } }).catch((e) => e);
    assert.equal(e504.noRetry, true);
    await codexAccess({ env: baseEnv(gw), fetchImpl: async () => { posts += 1; return new Response("{}", { status: 200 }); } }).catch(() => {});
    assert.equal(posts, 1, "the possibly spent token is not sent again");

    const lost = fresh("r-lost");
    const file = realpathSync(join(lost, "auth.json"));
    let sent = 0;
    const stolen = await codexAccess({
      env: baseEnv(lost),
      fetchImpl: async () => {
        sent += 1;
        // Another process takes the lock over while the exchange is in flight.
        rmSync(`${file}.lock`, { recursive: true, force: true });
        mkdirSync(`${file}.lock`);
        const past = new Date(Date.now() - 3000);
        utimesSync(`${file}.lock`, past, past);
        return new Response(JSON.stringify({ access_token: jwt("new"), refresh_token: "r-lost-2", expires_in: 3600 }), { status: 200 });
      },
    }).catch((e) => e);
    rmSync(`${file}.lock`, { recursive: true, force: true });
    assert.equal(stolen.noRetry, true);
    assert.match(stolen.message, /may have taken effect/);
    assert.equal(JSON.parse(readFileSync(file, "utf8"))["openai-codex"].refresh, "r-lost", "nothing written through a lock that is not ours");
    await codexAccess({ env: baseEnv(lost), fetchImpl: async () => { sent += 1; return new Response("{}", { status: 200 }); } }).catch(() => {});
    assert.equal(sent, 1);
  } finally { for (const d of dirs) rmSync(d, { recursive: true, force: true }); }
});

test("a Codex entry that is there but unusable is an error, not a reason to use another account", async () => {
  const dir = agentDir({ "openai-codex": { type: "oauth", access: null, refresh: "r" } });
  let asked = 0;
  try {
    await assert.rejects(findCodexAuthFile({ env: { ...baseEnv(dir), GAUSS_CODEX_ACCOUNT_ROUTER: "" }, call: async () => { asked += 1; return { ok: false }; } }), /malformed/);
    assert.equal(asked, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a provider's router answer is reused only for exactly the same environment", async () => {
  const empty = agentDir({});
  const a = agentDir({ "openai-codex": { type: "oauth", access: jwt("a"), refresh: "r", expires: Date.now() + 3_600_000 } });
  const b = agentDir({ "openai-codex": { type: "oauth", access: jwt("b"), refresh: "r", expires: Date.now() + 3_600_000 } });
  try {
    const env = { ...baseEnv(empty), GAUSS_CODEX_ACCOUNT_ROUTER: "", XDG_CONFIG_HOME: "/x/a" };
    const cache = {};
    const call = async () => ({ ok: true, account: { agentDir: env.XDG_CONFIG_HOME === "/x/a" ? a : b } });
    assert.equal(await findCodexAuthFile({ env, cache, call }), realpathSync(join(a, "auth.json")));
    env.XDG_CONFIG_HOME = "/x/b"; // a host changes the environment object in place
    assert.equal(await findCodexAuthFile({ env, cache, call }), realpathSync(join(b, "auth.json")));
  } finally { for (const d of [empty, a, b]) rmSync(d, { recursive: true, force: true }); }
});

test("Gemini error events in a 200 stream are redacted like HTTP errors", async () => {
  const realFetch = globalThis.fetch;
  const key = "AIzaFAKEKEYFOR-TESTS-ONLY-1234567890";
  globalThis.fetch = async () => new Response(`data: ${JSON.stringify({ error: { message: `bad key ${key}` } })}\n\n`, { status: 200 });
  try {
    const err = await createGeminiProvider({ apiKey: key, env: {} }).complete({ systemPrompt: "s", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [], model: "m" }).catch((e) => e);
    assert.doesNotMatch(err.message, new RegExp(key));
  } finally { globalThis.fetch = realFetch; }
});

import { createAnthropicProvider } from "../src/providers/anthropic.js";

test("a second caller in this process never sends a refresh token that is being renewed: it waits for that renewal", async () => {
  const dir = agentDir({ "openai-codex": { type: "oauth", access: jwt("old"), refresh: "r-flight", expires: 0 } });
  const file = realpathSync(join(dir, "auth.json"));
  try {
    let posts = 0;
    let release;
    const gate = new Promise((r) => { release = r; });
    const slow = async () => {
      posts += 1;
      // While the reply is delayed, another process judges the lock stale, takes it and lets it go again.
      rmSync(`${file}.lock`, { recursive: true, force: true });
      await gate;
      return new Response(JSON.stringify({ access_token: jwt("new"), refresh_token: "r-flight-2", expires_in: 3600 }), { status: 200 });
    };
    const first = codexAccess({ env: baseEnv(dir), fetchImpl: slow }).catch((e) => e);
    await new Promise((r) => setTimeout(r, 50));
    const second = codexAccess({ env: baseEnv(dir), fetchImpl: slow }).catch((e) => e);
    await new Promise((r) => setTimeout(r, 50));
    release();
    const [a, b] = await Promise.all([first, second]);
    assert.equal(posts, 1, "one POST for one refresh token");
    assert.equal(a.noRetry ?? false, b.noRetry ?? false, "both callers share one outcome");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a provider's router answer is keyed by the environment the router really runs with", async () => {
  const empty = agentDir({});
  const a = agentDir({ "openai-codex": { type: "oauth", access: jwt("a"), refresh: "r", expires: Date.now() + 3_600_000 } });
  const b = agentDir({ "openai-codex": { type: "oauth", access: jwt("b"), refresh: "r", expires: Date.now() + 3_600_000 } });
  const saved = process.env.GAUSS_TEST_ROUTING_HINT;
  try {
    const env = { ...baseEnv(empty), GAUSS_CODEX_ACCOUNT_ROUTER: "" }; // partial: the router also inherits process.env
    const cache = {};
    const call = async () => ({ ok: true, account: { agentDir: process.env.GAUSS_TEST_ROUTING_HINT === "b" ? b : a } });
    process.env.GAUSS_TEST_ROUTING_HINT = "a";
    assert.equal(await findCodexAuthFile({ env, cache, call }), realpathSync(join(a, "auth.json")));
    process.env.GAUSS_TEST_ROUTING_HINT = "b";
    assert.equal(await findCodexAuthFile({ env, cache, call }), realpathSync(join(b, "auth.json")));
  } finally {
    if (saved === undefined) delete process.env.GAUSS_TEST_ROUTING_HINT; else process.env.GAUSS_TEST_ROUTING_HINT = saved;
    for (const d of [empty, a, b]) rmSync(d, { recursive: true, force: true });
  }
});

test("Anthropic error events in a 200 stream are redacted like HTTP errors", async () => {
  const realFetch = globalThis.fetch;
  const key = "sk-ant-FAKEKEYFORTESTSONLY1234567890";
  globalThis.fetch = async () => new Response(`event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "api_error", message: `bad key ${key}` } })}\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
  try {
    const err = await createAnthropicProvider({ apiKey: key, env: {} }).complete({ systemPrompt: "s", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [], model: "m" }).catch((e) => e);
    assert.ok(err instanceof Error);
    assert.doesNotMatch(err.message, new RegExp(key));
  } finally { globalThis.fetch = realFetch; }
});

test("a cached router answer is resolved again on every use: a moved or removed link is followed, never remembered", async () => {
  const empty = agentDir({});
  const a = agentDir({ "openai-codex": { type: "oauth", access: jwt("a"), refresh: "r", expires: Date.now() + 3_600_000 } });
  const b = agentDir({ "openai-codex": { type: "oauth", access: jwt("b"), refresh: "r", expires: Date.now() + 3_600_000 } });
  const routed = mkdtempSync(join(tmpdir(), "gauss-routed-"));
  try {
    symlinkSync(join(a, "auth.json"), join(routed, "auth.json"));
    const env = { ...baseEnv(empty), GAUSS_CODEX_ACCOUNT_ROUTER: "" };
    const cache = {};
    let asked = 0;
    const call = async () => { asked += 1; return { ok: true, account: { agentDir: routed } }; };
    assert.equal(await findCodexAuthFile({ env, cache, call }), realpathSync(join(a, "auth.json")));
    rmSync(join(routed, "auth.json"));
    symlinkSync(join(b, "auth.json"), join(routed, "auth.json"));
    assert.equal(await findCodexAuthFile({ env, cache, call }), realpathSync(join(b, "auth.json")), "the moved link is followed");
    rmSync(join(routed, "auth.json"));
    assert.equal(await findCodexAuthFile({ env, cache, call }), "", "a removed store authorizes nothing");
  } finally { for (const d of [empty, a, b, routed]) rmSync(d, { recursive: true, force: true }); }
});

test("a damaged ChatGPT sign-in is reported, never replaced by the Codex sign-in of another account", async () => {
  const routed = agentDir({ "openai-codex": { type: "oauth", access: jwt("other"), refresh: "r", expires: Date.now() + 3_600_000 } });
  const cases = [
    [{ openai: { type: "oauth", access: null, refresh: "r" } }, /malformed/],
    [[], /not a JSON object/],
    [null, /not a JSON object/],
  ];
  try {
    for (const [content, expected] of cases) {
      const dir = mkdtempSync(join(tmpdir(), "gauss-siwc-"));
      writeFileSync(join(dir, "auth.json"), JSON.stringify(content), { mode: 0o600 });
      const realFetch = globalThis.fetch;
      let fetched = 0;
      globalThis.fetch = async () => { fetched += 1; return new Response("", { status: 500 }); };
      try {
        const env = { HOME: tmpdir(), PATH: process.env.PATH, PI_CODING_AGENT_DIR: dir, GAUSS_CLAUDE_ACCOUNT_ROUTER: "", GAUSS_CODEX_ACCOUNT_ROUTER: "" };
        const p = createOpenAiResponsesProvider({ env });
        await assert.rejects(p.complete({ systemPrompt: "s", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [], model: "m" }), expected);
        assert.equal(fetched, 0);
      } finally {
        globalThis.fetch = realFetch;
        rmSync(dir, { recursive: true, force: true });
      }
    }
  } finally { rmSync(routed, { recursive: true, force: true }); }
});

test("a caller that finds its token already being renewed shares that renewal instead of queueing on the lock", async () => {
  const dir = agentDir({ "openai-codex": { type: "oauth", access: jwt("old"), refresh: "r-join", expires: 0 } });
  try {
    // Nothing here depends on how fast the machine is: the renewal ends only after the second caller has looked at the store,
    // and a shared renewal gives both callers the very same answer, where the lock gives the second one read again.
    let posts = 0;
    let started;
    let release;
    const running = new Promise((r) => { started = r; });
    const gate = new Promise((r) => { release = r; });
    const held = async () => {
      posts += 1;
      started();
      await gate;
      return new Response(JSON.stringify({ access_token: jwt("joined"), refresh_token: "r-join-2", expires_in: 3600 }), { status: 200 });
    };
    const first = codexAccess({ env: baseEnv(dir), fetchImpl: held });
    await running;
    let timer;
    const looked = () => { clearTimeout(timer); timer = setTimeout(release, 50); return Date.now(); };
    const second = codexAccess({ env: baseEnv(dir), fetchImpl: held, now: looked });
    const answer = await first;
    assert.equal(answer.accountId, "joined");
    assert.equal(await second, answer);
    assert.equal(posts, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

import { settleRenewals } from "../src/providers/chatgpt-auth.js";

test("a store link whose target is gone is an error, never a missing sign-in that lets another account in", async () => {
  const pi = mkdtempSync(join(tmpdir(), "gauss-dangling-"));
  const routed = agentDir({ "openai-codex": { type: "oauth", access: jwt("other"), refresh: "r", expires: Date.now() + 3_600_000 } });
  let asked = 0;
  try {
    symlinkSync(join(pi, "moved-away", "auth.json"), join(pi, "auth.json"));
    const env = { HOME: tmpdir(), PATH: process.env.PATH, PI_CODING_AGENT_DIR: pi };
    await assert.rejects(findCodexAuthFile({ env, call: async () => { asked += 1; return { ok: true, account: { agentDir: routed } }; } }), /cannot be resolved/);
    assert.equal(asked, 0);
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => { throw new Error("must not be called"); };
    try {
      const p = createOpenAiResponsesProvider({ env: { ...env, GAUSS_CODEX_ACCOUNT_ROUTER: "" } });
      await assert.rejects(p.complete({ systemPrompt: "s", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [], model: "m" }), /cannot be resolved/);
    } finally { globalThis.fetch = realFetch; }
  } finally { for (const d of [pi, routed]) rmSync(d, { recursive: true, force: true }); }
});

test("environment values that are not strings still separate cached router answers", async () => {
  const empty = agentDir({});
  const a = agentDir({ "openai-codex": { type: "oauth", access: jwt("a"), refresh: "r", expires: Date.now() + 3_600_000 } });
  const b = agentDir({ "openai-codex": { type: "oauth", access: jwt("b"), refresh: "r", expires: Date.now() + 3_600_000 } });
  try {
    const env = { ...baseEnv(empty), GAUSS_CODEX_ACCOUNT_ROUTER: "", TENANT_ID: 1 };
    const cache = {};
    const call = async () => ({ ok: true, account: { agentDir: env.TENANT_ID === 1 ? a : b } });
    assert.equal(await findCodexAuthFile({ env, cache, call }), realpathSync(join(a, "auth.json")));
    env.TENANT_ID = 2;
    assert.equal(await findCodexAuthFile({ env, cache, call }), realpathSync(join(b, "auth.json")));
  } finally { for (const d of [empty, a, b]) rmSync(d, { recursive: true, force: true }); }
});

test("exiting waits for a renewal in flight, so the rotated token is saved first", async () => {
  const dir = agentDir({ "openai-codex": { type: "oauth", access: jwt("old"), refresh: "r-exit", expires: 0 } });
  try {
    const renewal = codexAccess({
      env: baseEnv(dir),
      fetchImpl: async () => {
        await new Promise((r) => setTimeout(r, 300));
        return new Response(JSON.stringify({ access_token: jwt("saved"), refresh_token: "r-exit-2", expires_in: 3600 }), { status: 200 });
      },
    });
    await new Promise((r) => setTimeout(r, 50));
    await settleRenewals(5_000);
    assert.equal(JSON.parse(readFileSync(join(dir, "auth.json"), "utf8"))["openai-codex"].refresh, "r-exit-2");
    await renewal;
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a Steak Pi folder link whose target is gone is an error for both sign-ins, never a reason to switch accounts", async () => {
  const base = mkdtempSync(join(tmpdir(), "gauss-folderlink-"));
  const routed = agentDir({ "openai-codex": { type: "oauth", access: jwt("other"), refresh: "r", expires: Date.now() + 3_600_000 } });
  let asked = 0;
  try {
    symlinkSync(join(base, "moved-agent-dir"), join(base, "agent"));
    const env = { HOME: tmpdir(), PATH: process.env.PATH, PI_CODING_AGENT_DIR: join(base, "agent") };
    await assert.rejects(findCodexAuthFile({ env, call: async () => { asked += 1; return { ok: true, account: { agentDir: routed } }; } }), /points nowhere|cannot be resolved/);
    assert.equal(asked, 0);
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => { throw new Error("must not be called"); };
    try {
      const p = createOpenAiResponsesProvider({ env: { ...env, GAUSS_CODEX_ACCOUNT_ROUTER: "" } });
      await assert.rejects(p.complete({ systemPrompt: "s", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [], model: "m" }), /cannot be resolved/);
    } finally { globalThis.fetch = realFetch; }
  } finally { for (const d of [base, routed]) rmSync(d, { recursive: true, force: true }); }
});

test("a caller that sets its own headers is never switched to the Codex sign-in; its own Authorization is used", async () => {
  const dir = agentDir({ "openai-codex": { type: "oauth", access: jwt("codex-acct"), refresh: "r", expires: Date.now() + 3_600_000 } });
  const realFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init) => {
    const h = init.headers instanceof Headers ? Object.fromEntries(init.headers) : init.headers;
    seen.push([String(url), h.authorization || h.Authorization]);
    return new Response(`data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", usage: {} } })}\n\n`, { status: 200 });
  };
  try {
    for (const headers of [{ Authorization: "Bearer caller-token-123456" }, async () => ({ authorization: "Bearer caller-token-123456" })]) {
      const p = createOpenAiResponsesProvider({ env: baseEnv(dir), headers });
      await p.complete({ systemPrompt: "s", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [], model: "m", credentialKind: "new" });
    }
    assert.deepEqual(seen, [["https://api.openai.com/v1/responses", "Bearer caller-token-123456"], ["https://api.openai.com/v1/responses", "Bearer caller-token-123456"]]);
    // Headers without authorization: as in 0.11.9, a missing key is an error (no sign-in replaces the caller's setup).
    const p = createOpenAiResponsesProvider({ env: baseEnv(dir), headers: { "x-team": "a" } });
    await assert.rejects(p.complete({ systemPrompt: "s", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [], model: "m", credentialKind: "new" }), /OpenAI API key missing/);
    assert.equal(seen.length, 2, "nothing went to the Codex backend");
  } finally {
    globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("only absent headers or an empty plain record leave the Codex sign-in usable; the catalogue lists its models", async () => {
  const { codexCatalogModels } = await import("../src/providers/codex-auth.js");
  const dir = agentDir({ "openai-codex": { type: "oauth", access: jwt("codex-acct"), refresh: "r", expires: Date.now() + 3_600_000 } });
  writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { "openai-codex": { models: [{ id: "m-1", name: "Model One", thinkingLevelMap: { low: "low", xhigh: "xhigh", off: null, ultra: "u" } }] } } }));
  const realFetch = globalThis.fetch;
  let fetched = 0;
  globalThis.fetch = async () => { fetched += 1; return new Response("", { status: 500 }); };
  class ForeignHeaders { constructor() { this._m = new Map([["authorization", "Bearer x-123456"]]); } get(k) { return this._m.get(k.toLowerCase()); } }
  try {
    for (const headers of [new ForeignHeaders(), Object.create({ inherited: true })]) {
      const p = createOpenAiResponsesProvider({ env: baseEnv(dir), headers });
      await assert.rejects(p.complete({ systemPrompt: "s", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [], model: "m" }), /OpenAI API key missing/);
    }
    assert.equal(fetched, 0);
    assert.deepEqual(codexCatalogModels(baseEnv(dir)), [{ id: "m-1", name: "Model One", efforts: ["low", "xhigh"], defaultEffort: null }]);
  } finally {
    globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a connect timeout never left the machine: that renewal may be tried again", async () => {
  const dir = agentDir({ "openai-codex": { type: "oauth", access: jwt("old"), refresh: "r-ct", expires: 0 } });
  try {
    const err = await codexAccess({ env: baseEnv(dir), fetchImpl: async () => { throw new TypeError("fetch failed", { cause: Object.assign(new Error("Connect Timeout Error"), { code: "UND_ERR_CONNECT_TIMEOUT" }) }); } }).catch((e) => e);
    assert.notEqual(err.noRetry, true);
    const ok = await codexAccess({ env: baseEnv(dir), fetchImpl: async () => new Response(JSON.stringify({ access_token: jwt("back"), refresh_token: "r-ct-2", expires_in: 3600 }), { status: 200 }) });
    assert.equal(ok.accountId, "back");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a conversation stays on the sign-in it started on: a sign-out mid-session is an error, never another account", async () => {
  const dir = agentDir({
    openai: { type: "oauth", access: "chatgpt-access-token", refresh: "r", clientId: "c", expires: Date.now() + 3_600_000 },
    "openai-codex": { type: "oauth", access: jwt("codex-acct"), refresh: "r2", expires: Date.now() + 3_600_000 },
  });
  const realFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url) => {
    seen.push(String(url));
    return new Response(`data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", usage: {} } })}\n\n`, { status: 200 });
  };
  try {
    const p = createOpenAiResponsesProvider({ env: baseEnv(dir) });
    const call = () => p.complete({ systemPrompt: "s", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [], model: "m" });
    await call();
    assert.equal(seen[0], "https://api.openai.com/v1/responses");
    // ChatGPT sign-in removed mid-conversation (another tool signed out).
    const store = JSON.parse(readFileSync(join(dir, "auth.json"), "utf8"));
    delete store.openai;
    writeFileSync(join(dir, "auth.json"), JSON.stringify(store), { mode: 0o600 });
    await assert.rejects(call(), /ChatGPT sign-in this conversation uses is gone/);
    assert.equal(seen.length, 1, "nothing went to the Codex account");
  } finally {
    globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a refusal the provider already sent wins over the connection dropping after it; a connect timeout is never sent", async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    const enc = new TextEncoder();
    let pulls = 0;
    const body = new ReadableStream({
      pull(c) {
        pulls += 1;
        if (pulls === 1) c.enqueue(enc.encode(`event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } })}\n\n`));
        else c.error(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }));
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  try {
    const err = await createAnthropicProvider({ apiKey: "sk-ant-test-123456", env: {} }).complete({ systemPrompt: "s", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [], model: "m" }).catch((e) => e);
    assert.match(err.message, /invalid x-api-key/);
    assert.equal(err.providerReply, true);
    assert.equal(isTransientNetworkError(err), false);
    assert.notEqual(err.connectionLost, true);
    assert.equal(calls, 1);
  } finally { globalThis.fetch = realFetch; }
  const dir = agentDir({ "openai-codex": { type: "oauth", access: jwt("old"), refresh: "r-et", expires: 0 } });
  try {
    const err = await codexAccess({ env: baseEnv(dir), fetchImpl: async () => { throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT", syscall: "connect" }) }); } }).catch((e) => e);
    assert.notEqual(err.noRetry, true, "a connect that never completed sent nothing");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a session stays on the kind of credential it started on; each session has its own", async () => {
  const dir = agentDir({
    openai: { type: "oauth", access: "chatgpt-access-token", refresh: "r", clientId: "c", expires: Date.now() + 3_600_000 },
    "openai-codex": { type: "oauth", access: jwt("acct-A"), refresh: "r", expires: Date.now() + 3_600_000 },
  });
  const file = join(dir, "auth.json");
  const realFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push(String(url).includes("chatgpt.com") ? `codex:${init.headers["chatgpt-account-id"]}` : "api");
    return new Response(`data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", usage: {} } })}\n\n`, { status: 200 });
  };
  const write = (o) => writeFileSync(file, JSON.stringify(o), { mode: 0o600 });
  try {
    const p = createOpenAiResponsesProvider({ env: baseEnv(dir) });
    const ask = (sessionId, provider = p) => provider.complete({ systemPrompt: "s", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [], model: "m", sessionId });
    await ask("kind-1"); // ChatGPT sign-in
    write({ "openai-codex": { type: "oauth", access: jwt("acct-A"), refresh: "r", expires: Date.now() + 3_600_000 } }); // signed out of ChatGPT
    await assert.rejects(ask("kind-1"), /ChatGPT sign-in this conversation uses is gone/);
    // A provider made anew for the same session (as /model does) keeps the binding.
    await assert.rejects(ask("kind-1", createOpenAiResponsesProvider({ env: baseEnv(dir) })), /ChatGPT sign-in this conversation uses is gone/);
    await ask("kind-2"); // a new session may use the Codex sign-in
    // Which of the operator's Codex accounts serves it is the router's choice, as with Claude logins.
    write({ "openai-codex": { type: "oauth", access: jwt("acct-B"), refresh: "r", expires: Date.now() + 3_600_000 } });
    await ask("kind-2");
    assert.deepEqual(seen, ["api", "codex:acct-A", "codex:acct-B"]);
    // A key-backed session never falls back to a sign-in when its key callback comes back empty once.
    let key = "sk-test-key-123456";
    const keyed = createOpenAiResponsesProvider({ env: baseEnv(dir), apiKey: async () => key });
    await ask("kind-3", keyed);
    key = "";
    await assert.rejects(ask("kind-3", keyed), /this conversation uses an API key/);
  } finally {
    globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a connect failure on every address never left the machine", async () => {
  const dir = agentDir({ "openai-codex": { type: "oauth", access: jwt("old"), refresh: "r-agg", expires: 0 } });
  try {
    const agg = Object.assign(new AggregateError([
      Object.assign(new Error("connect ETIMEDOUT 1.2.3.4:443"), { code: "ETIMEDOUT", syscall: "connect" }),
      Object.assign(new Error("connect ECONNREFUSED ::1:443"), { code: "ECONNREFUSED", syscall: "connect" }),
    ], "connect failed"), { code: "ETIMEDOUT" });
    const err = await codexAccess({ env: baseEnv(dir), fetchImpl: async () => { throw new TypeError("fetch failed", { cause: agg }); } }).catch((e) => e);
    assert.notEqual(err.noRetry, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Gemini text stopped by a filter is not a finished answer", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "I inspected the" }] }, finishReason: "SAFETY" }] })}\n\n`, { status: 200 });
  try {
    const r = await createGeminiProvider({ apiKey: "k-test-123456", env: {} }).complete({ systemPrompt: "s", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [], model: "m" });
    assert.equal(r.stopReason, "content_filter");
  } finally { globalThis.fetch = realFetch; }
});

test("concurrent first requests of one session cannot bind two kinds of credential", async () => {
  const dir = agentDir({ "openai-codex": { type: "oauth", access: jwt("acct-A"), refresh: "r", expires: Date.now() + 3_600_000 } });
  const realFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url) => {
    seen.push(String(url).includes("chatgpt.com") ? "codex" : "api");
    return new Response(`data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", usage: {} } })}\n\n`, { status: 200 });
  };
  try {
    const keyed = createOpenAiResponsesProvider({ env: baseEnv(dir), apiKey: async () => { await new Promise((r) => setTimeout(r, 30)); return "sk-test-key-123456"; } });
    const signIn = createOpenAiResponsesProvider({ env: baseEnv(dir) });
    const ask = (p) => p.complete({ systemPrompt: "s", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [], model: "m", sessionId: "race-1" });
    const results = await Promise.allSettled([ask(keyed), ask(signIn)]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1, "only one kind wins");
    assert.match(String(results.find((r) => r.status === "rejected").reason.message), /already uses its/);
    assert.equal(seen.length, 1);
  } finally {
    globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Gemini text with no finish reason was cut off", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "I inspected the" }] } }] })}\n\n`, { status: 200 });
  try {
    await assert.rejects(createGeminiProvider({ apiKey: "k-test-123456", env: {} }).complete({ systemPrompt: "s", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [], model: "m" }), /ended before the message was complete/);
  } finally { globalThis.fetch = realFetch; }
});

test("a resumed session keeps the kind of credential it used: the agent records it in meta.json", async () => {
  const { GaussAgent } = await import("../src/agent.js");
  const dir = agentDir({ openai: { type: "oauth", access: "chatgpt-access-token", refresh: "r", clientId: "c", expires: Date.now() + 3_600_000 },
    "openai-codex": { type: "oauth", access: jwt("acct-A"), refresh: "r", expires: Date.now() + 3_600_000 } });
  const home = mkdtempSync(join(tmpdir(), "gauss-resume-"));
  const realFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url) => {
    seen.push(String(url).includes("chatgpt.com") ? "codex" : "api");
    return new Response([{ type: "response.output_text.delta", delta: "ok" }, { type: "response.completed", response: { status: "completed", usage: {} } }].map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { status: 200 });
  };
  const env = { ...baseEnv(dir), GAUSS_HOME: home, XDG_DATA_HOME: home };
  try {
    const first = new GaussAgent({ provider: createOpenAiResponsesProvider({ env }), model: "m", cwd: home, env, workspaceHeader: false, finishGuard: false });
    await first.runTurn("hi");
    assert.equal(first.credentialKind, "chatgpt");
    const sessionDir = first.sessionDir;
    first.close?.();
    // Signed out of ChatGPT; a new process resumes the session (simulated: the in-process binding is cleared).
    const store = JSON.parse(readFileSync(join(dir, "auth.json"), "utf8"));
    delete store.openai;
    writeFileSync(join(dir, "auth.json"), JSON.stringify(store), { mode: 0o600 });
    // A session id this process has never seen stands for "another process": only meta.json carries the binding.
    const resumed = new GaussAgent({ provider: createOpenAiResponsesProvider({ env }), model: "m", cwd: home, env, workspaceHeader: false, finishGuard: false, sessionDir, sessionId: `resumed-${Date.now()}` });
    resumed.loadSession();
    assert.equal(resumed.credentialKind, "chatgpt", "read back from meta.json");
    await assert.rejects(resumed.runTurn("again"), /ChatGPT sign-in this conversation uses is gone/);
    assert.deepEqual(seen, ["api"]);
    resumed.close?.();
  } finally {
    globalThis.fetch = realFetch;
    for (const d of [dir, home]) rmSync(d, { recursive: true, force: true });
  }
});

test("conversations from before kinds were kept never move to the Codex sign-in; the kind is recorded before sending", async () => {
  const { GaussAgent } = await import("../src/agent.js");
  const dir = agentDir({ "openai-codex": { type: "oauth", access: jwt("acct-A"), refresh: "r", expires: Date.now() + 3_600_000 } });
  const home = mkdtempSync(join(tmpdir(), "gauss-legacy-"));
  const realFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url) => {
    seen.push(String(url).includes("chatgpt.com") ? "codex" : "api");
    return new Response(JSON.stringify({ error: { message: "bad key" } }), { status: 401 });
  };
  const env = { ...baseEnv(dir), GAUSS_HOME: home, XDG_DATA_HOME: home };
  try {
    // A 0.11.9 session on disk: a transcript, no credential kind in meta.json.
    const old = new GaussAgent({ provider: { name: "fake", async complete() { return { content: [{ type: "text", text: "hello" }], stopReason: "end_turn", usage: {} }; } }, model: "m", cwd: home, env, workspaceHeader: false, finishGuard: false });
    await old.runTurn("private question");
    const sessionDir = old.sessionDir;
    old.close?.();
    const meta = JSON.parse(readFileSync(join(sessionDir, "meta.json"), "utf8"));
    assert.equal(meta.credentialKind, "unbound", "this version records that no kind was chosen yet");
    delete meta.credentialKind; // what Gauss 0.11.9 wrote
    writeFileSync(join(sessionDir, "meta.json"), JSON.stringify(meta));
    const resumed = new GaussAgent({ provider: createOpenAiResponsesProvider({ env }), model: "m", cwd: home, env, workspaceHeader: false, finishGuard: false, sessionDir, sessionId: `legacy-${Date.now()}` });
    resumed.loadSession();
    assert.equal(resumed.credentialKind, "legacy");
    await assert.rejects(resumed.runTurn("again"), /OpenAI API key missing/);
    assert.deepEqual(seen, [], "nothing replayed to the Codex account");
    resumed.close?.();

    // A new session whose first (keyed) request fails still records its kind before sending.
    const keyed = new GaussAgent({ provider: createOpenAiResponsesProvider({ env, apiKey: "sk-test-key-123456" }), model: "m", cwd: home, env, workspaceHeader: false, finishGuard: false, sessionId: `keyed-${Date.now()}` });
    await assert.rejects(keyed.runTurn("first"), /bad key|401/);
    assert.equal(JSON.parse(readFileSync(join(keyed.sessionDir, "meta.json"), "utf8")).credentialKind, "key");
    keyed.close?.();
  } finally {
    globalThis.fetch = realFetch;
    for (const d of [dir, home]) rmSync(d, { recursive: true, force: true });
  }
});

test("this version's own unbound sessions stay unbound on resume; a shared session id never shares a binding", async () => {
  const { GaussAgent } = await import("../src/agent.js");
  const dir = agentDir({ "openai-codex": { type: "oauth", access: jwt("acct-A"), refresh: "r", expires: Date.now() + 3_600_000 } });
  const home = mkdtempSync(join(tmpdir(), "gauss-unbound-"));
  const realFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url) => {
    seen.push(String(url).includes("chatgpt.com") ? "codex" : "api");
    return new Response([{ type: "response.output_text.delta", delta: "ok" }, { type: "response.completed", response: { status: "completed", usage: {} } }].map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { status: 200 });
  };
  const env = { ...baseEnv(dir), GAUSS_HOME: home, XDG_DATA_HOME: home };
  const noCredsDir = mkdtempSync(join(tmpdir(), "gauss-nocreds-"));
  const noCreds = { ...baseEnv(noCredsDir), GAUSS_HOME: home, XDG_DATA_HOME: home, GAUSS_CODEX_ACCOUNT_ROUTER: "off" };
  try {
    // First request fails locally (no credential at all): the session is still this version's, not legacy.
    const first = new GaussAgent({ provider: createOpenAiResponsesProvider({ env: noCreds }), model: "m", cwd: home, env: noCreds, workspaceHeader: false, finishGuard: false, sessionId: "main" });
    await assert.rejects(first.runTurn("hello"), /OpenAI API key missing/);
    const sessionDir = first.sessionDir;
    first.close?.();
    assert.equal(JSON.parse(readFileSync(join(sessionDir, "meta.json"), "utf8")).credentialKind, "unbound");
    const resumed = new GaussAgent({ provider: createOpenAiResponsesProvider({ env }), model: "m", cwd: home, env, workspaceHeader: false, finishGuard: false, sessionDir, sessionId: "main" });
    resumed.loadSession();
    assert.equal(resumed.credentialKind, "");
    await resumed.runTurn("again"); // now the Codex sign-in is there: allowed for this version's unbound session
    assert.equal(resumed.credentialKind, "codex");
    resumed.close?.();
    // Another conversation that also calls itself "main", recorded on a key, is not taken for the Codex one.
    const keyedDir = mkdtempSync(join(home, "keyed-"));
    writeFileSync(join(keyedDir, "meta.json"), JSON.stringify({ credentialKind: "key" }));
    writeFileSync(join(keyedDir, "transcript.json"), JSON.stringify({ version: 1, messages: [{ role: "user", content: [{ type: "text", text: "secret" }] }, { role: "assistant", content: [{ type: "text", text: "ok" }] }] }));
    const keyed = new GaussAgent({ provider: createOpenAiResponsesProvider({ env }), model: "m", cwd: home, env, workspaceHeader: false, finishGuard: false, sessionDir: keyedDir, sessionId: "main" });
    keyed.loadSession();
    assert.equal(keyed.credentialKind, "key");
    const before = seen.length;
    await assert.rejects(keyed.runTurn("more"), /uses an API key/);
    assert.equal(seen.length, before, "nothing sent to Codex for the keyed conversation");
    keyed.close?.();
  } finally {
    globalThis.fetch = realFetch;
    for (const d of [dir, home, noCredsDir]) rmSync(d, { recursive: true, force: true });
  }
});

test("overlapping turns of one conversation cannot bind two kinds; a bound sign-in never goes to another route", async () => {
  const { GaussAgent } = await import("../src/agent.js");
  const dir = agentDir({ "openai-codex": { type: "oauth", access: jwt("acct-A"), refresh: "r", expires: Date.now() + 3_600_000 } });
  const home = mkdtempSync(join(tmpdir(), "gauss-overlap-"));
  const realFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url) => {
    seen.push(String(url).includes("chatgpt.com") ? "codex" : String(url).includes("localhost") ? "local" : "api");
    return new Response([{ type: "response.output_text.delta", delta: "ok" }, { type: "response.completed", response: { status: "completed", usage: {} } }].map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { status: 200 });
  };
  const env = { ...baseEnv(dir), GAUSS_HOME: home, XDG_DATA_HOME: home };
  try {
    let calls = 0;
    const agent = new GaussAgent({ provider: createOpenAiResponsesProvider({ env, apiKey: async () => (++calls === 1 ? "sk-test-key-123456" : "") }), model: "m", cwd: home, env, workspaceHeader: false, finishGuard: false });
    const results = await Promise.allSettled([agent.runTurn("one"), agent.runTurn("two")]);
    assert.ok(results.some((r) => r.status === "rejected"), "the second turn is refused");
    assert.deepEqual(seen, ["api"]);
    assert.equal(JSON.parse(readFileSync(join(agent.sessionDir, "meta.json"), "utf8")).credentialKind, "key");
    agent.close?.();
    // A Codex-bound conversation resumed onto a local gateway is refused, not sent there without authorization.
    const local = createOpenAiResponsesProvider({ env, baseUrl: "http://localhost:4000/v1" });
    await assert.rejects(local.complete({ systemPrompt: "s", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [], model: "m", credentialKind: "codex" }), /uses the Codex sign-in, which this route/);
    assert.deepEqual(seen, ["api"]);
  } finally {
    globalThis.fetch = realFetch;
    for (const d of [dir, home]) rmSync(d, { recursive: true, force: true });
  }
});

test("Gemini text with an unspecified finish reason was cut off", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "I inspected the" }] }, finishReason: "FINISH_REASON_UNSPECIFIED" }] })}\n\n`, { status: 200 });
  try {
    await assert.rejects(createGeminiProvider({ apiKey: "k-test-123456", env: {} }).complete({ systemPrompt: "s", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [], model: "m" }), /ended before the message was complete/);
  } finally { globalThis.fetch = realFetch; }
});

test("the kind recorded is the credential that authenticates the request; refusals are reported as refusals", async () => {
  const dir = agentDir({ openai: { type: "oauth", access: "chatgpt-access-token", refresh: "r", clientId: "c", expires: Date.now() + 3_600_000 } });
  const realFetch = globalThis.fetch;
  const auths = [];
  let body = [{ type: "response.output_text.delta", delta: "ok" }, { type: "response.completed", response: { status: "completed", usage: {} } }];
  globalThis.fetch = async (url, init) => {
    auths.push(init.headers.authorization || init.headers.Authorization);
    return new Response(body.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { status: 200 });
  };
  try {
    const kinds = [];
    const p = createOpenAiResponsesProvider({ env: baseEnv(dir), headers: { Authorization: "Bearer caller-key-123456" } });
    await p.complete({ systemPrompt: "s", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [], model: "m", credentialKind: "new", onCredentialKind: (k) => kinds.push(k) });
    assert.deepEqual(auths, ["Bearer caller-key-123456"]);
    assert.deepEqual(kinds, ["key"], "the caller's own key, not the ChatGPT sign-in");
    // A ChatGPT-bound conversation is refused when the caller's own header would authenticate it instead.
    await assert.rejects(p.complete({ systemPrompt: "s", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [], model: "m", credentialKind: "chatgpt" }), /would use its API key/);
    assert.equal(auths.length, 1);
    body = [{ type: "response.refusal.delta", delta: "I can't help with that." }, { type: "response.refusal.done", refusal: "I can't help with that." }, { type: "response.completed", response: { status: "completed", usage: {} } }];
    const r = await createOpenAiResponsesProvider({ env: baseEnv(dir), apiKey: "sk-test-key-123456" }).complete({ systemPrompt: "s", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [], model: "m", sessionId: "refusal-1" });
    assert.equal(r.stopReason, "refusal");
    assert.equal(r.content[0].text, "I can't help with that.");
  } finally {
    globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a session cannot be switched while a turn is running", async () => {
  const { GaussAgent } = await import("../src/agent.js");
  const home = mkdtempSync(join(tmpdir(), "gauss-busy-"));
  let release;
  const gate = new Promise((r) => { release = r; });
  const provider = { name: "fake", async complete() { await gate; return { content: [{ type: "text", text: "late" }], stopReason: "end_turn", usage: {} }; } };
  const env = { ...process.env, GAUSS_HOME: home, XDG_DATA_HOME: home };
  try {
    const agent = new GaussAgent({ provider, model: "m", cwd: home, env, workspaceHeader: false, finishGuard: false });
    const turn = agent.runTurn("hi");
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(agent.busy, true);
    const sw = await agent.switchSession("someother");
    assert.equal(sw.ok, false);
    assert.match(sw.reason, /turn is still running/);
    await assert.rejects(agent.newSession(), /turn is still running/);
    release();
    await turn;
    assert.equal(agent.busy, false);
    agent.close?.();
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("caller authorization binds the conversation at any endpoint and keeps working on tool follow-ups", async () => {
  const dir = agentDir({ openai: { type: "oauth", access: "chatgpt-access-token", refresh: "r", clientId: "c", expires: Date.now() + 3_600_000 } });
  const realFetch = globalThis.fetch;
  const auths = [];
  globalThis.fetch = async (url, init) => {
    auths.push([String(url).includes("localhost") ? "local" : "api", init.headers.authorization || init.headers.Authorization]);
    return new Response(`data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", usage: {} } })}\n\n`, { status: 200 });
  };
  try {
    const kinds = [];
    const ask = (p, credentialKind) => p.complete({ systemPrompt: "s", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [], model: "m", credentialKind, onCredentialKind: (k) => kinds.push(k) });
    const local = createOpenAiResponsesProvider({ env: baseEnv(dir), baseUrl: "http://localhost:9999/v1", headers: { Authorization: "Bearer local-key-123456" } });
    await ask(local, "new");
    assert.deepEqual(kinds, ["key"], "bound even at a local endpoint");
    // Resumed at the default endpoint without that header: never replayed on the ChatGPT sign-in.
    await assert.rejects(ask(createOpenAiResponsesProvider({ env: baseEnv(dir) }), "key"), /uses an API key/);
    // Header-only key with ChatGPT signed in: both the first request and the tool follow-up use the caller's key.
    const keyed = createOpenAiResponsesProvider({ env: baseEnv(dir), headers: { Authorization: "Bearer caller-key-123456" } });
    await ask(keyed, "new");
    await ask(keyed, "key");
    assert.deepEqual(auths, [["local", "Bearer local-key-123456"], ["api", "Bearer caller-key-123456"], ["api", "Bearer caller-key-123456"]]);
  } finally {
    globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("clearing a session is refused while a turn is running", async () => {
  const { GaussAgent } = await import("../src/agent.js");
  const home = mkdtempSync(join(tmpdir(), "gauss-busyclear-"));
  let release;
  const gate = new Promise((r) => { release = r; });
  const provider = { name: "fake", async complete() { await gate; return { content: [{ type: "text", text: "late" }], stopReason: "end_turn", usage: {} }; } };
  const env = { ...process.env, GAUSS_HOME: home, XDG_DATA_HOME: home };
  try {
    const agent = new GaussAgent({ provider, model: "m", cwd: home, env, workspaceHeader: false, finishGuard: false });
    const turn = agent.runTurn("hi");
    await new Promise((r) => setTimeout(r, 20));
    await assert.rejects(agent.clearSession(), /turn is still running/);
    release();
    await turn;
    await agent.clearSession();
    agent.close?.();
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("the caller's own token is redacted from errors; header functions run once with the chosen key; Headers keep Authorization", async () => {
  const dir = agentDir({ openai: { type: "oauth", access: "chatgpt-access-token", refresh: "r", clientId: "c", expires: Date.now() + 3_600_000 } });
  const realFetch = globalThis.fetch;
  const auths = [];
  let reply = () => new Response(JSON.stringify({ error: { message: "bad token opaque-caller-secret-987" } }), { status: 401 });
  globalThis.fetch = async (url, init) => {
    const h = init.headers;
    auths.push(h.authorization || h.Authorization);
    return reply();
  };
  try {
    const ask = (p) => p.complete({ systemPrompt: "s", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [], model: "m", credentialKind: "new" });
    const gw = createOpenAiResponsesProvider({ env: baseEnv(dir), baseUrl: "https://gateway.example.test/v1", headers: { Authorization: "Bearer opaque-caller-secret-987" } });
    const e1 = await ask(gw).catch((e) => e);
    assert.doesNotMatch(e1.message, /opaque-caller-secret-987/);
    reply = () => new Response(`data: ${JSON.stringify({ type: "response.failed", response: { error: { message: "bad token opaque-caller-secret-987" } } })}\n\n`, { status: 200 });
    const e2 = await ask(gw).catch((e) => e);
    assert.doesNotMatch(e2.message, /opaque-caller-secret-987/);
    // A header function: called once, with the key chosen (the ChatGPT token here), as before.
    reply = () => new Response(`data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", usage: {} } })}\n\n`, { status: 200 });
    const seenKeys = [];
    await ask(createOpenAiResponsesProvider({ env: baseEnv(dir), headers: (key) => { seenKeys.push(key); return { "x-account": "from-token" }; } }));
    assert.deepEqual(seenKeys, ["chatgpt-access-token"]);
    // Native Headers keep their Authorization: it is the caller's key, not the ChatGPT sign-in.
    auths.length = 0;
    const kinds = [];
    await createOpenAiResponsesProvider({ env: baseEnv(dir), headers: new Headers({ Authorization: "Bearer example-key-123456" }) })
      .complete({ systemPrompt: "s", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [], model: "m", credentialKind: "new", onCredentialKind: (k) => kinds.push(k) });
    assert.deepEqual(auths, ["Bearer example-key-123456"]);
    assert.deepEqual(kinds, ["key"]);
  } finally {
    globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("any Authorization scheme is redacted, and a header function can authenticate despite an expired sign-in", async () => {
  const dir = agentDir({ openai: { type: "oauth", access: "old", refresh: "r", clientId: "c", expires: 0 } });
  const realFetch = globalThis.fetch;
  const basic = Buffer.from("alice:s3cret-pass").toString("base64");
  let reply = () => new Response(JSON.stringify({ error: { message: `bad ${basic} alice:s3cret-pass` } }), { status: 401 });
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("auth.openai.com")) return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
    return reply();
  };
  try {
    const ask = (p) => p.complete({ systemPrompt: "s", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [], model: "m", credentialKind: "new" });
    const gw = createOpenAiResponsesProvider({ env: baseEnv(dir), baseUrl: "https://gateway.example.test/v1", headers: { Authorization: `Basic ${basic}` } });
    const e1 = await ask(gw).catch((e) => e);
    assert.doesNotMatch(e1.message, new RegExp(`${basic}|s3cret-pass`));
    const tok = createOpenAiResponsesProvider({ env: baseEnv(dir), baseUrl: "https://gateway.example.test/v1", headers: { Authorization: "Token opaque-tok-777777" } });
    reply = () => new Response(`data: ${JSON.stringify({ type: "response.failed", response: { error: { message: "bad opaque-tok-777777" } } })}\n\n`, { status: 200 });
    const e2 = await ask(tok).catch((e) => e);
    assert.doesNotMatch(e2.message, /opaque-tok-777777/);
    // Expired ChatGPT sign-in, but the header function authenticates the request itself.
    reply = () => new Response(`data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", usage: {} } })}\n\n`, { status: 200 });
    const fn = createOpenAiResponsesProvider({ env: baseEnv(dir), headers: async () => ({ Authorization: "Bearer fn-key-123456" }) });
    const r = await ask(fn);
    assert.equal(r.credentialKind, "key");
  } finally {
    globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("credentials are redacted whoever chose them, short or with colons", async () => {
  const dir = agentDir({});
  const realFetch = globalThis.fetch;
  const pair = "bob:12:34";
  const b64 = Buffer.from(pair).toString("base64");
  let reply = () => new Response(JSON.stringify({ error: { message: `bad login ${pair}; user bob pass 12:34; raw ${b64}` } }), { status: 401 });
  globalThis.fetch = async () => reply();
  try {
    const ask = (p) => p.complete({ systemPrompt: "s", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [], model: "m", credentialKind: "new" });
    const p = createOpenAiResponsesProvider({ env: baseEnv(dir), baseUrl: "https://gateway.example.test/v1", apiKey: b64, headers: (k) => ({ Authorization: `Basic ${k}` }) });
    const e1 = await ask(p).catch((e) => e);
    assert.doesNotMatch(e1.message, /12:34|bob:12|MTI6MzQ|Ym9i/);
    reply = () => new Response(`data: ${JSON.stringify({ type: "response.failed", response: { error: { message: `bad login ${pair}` } } })}\n\n`, { status: 200 });
    const e2 = await ask(p).catch((e) => e);
    assert.doesNotMatch(e2.message, /12:34/);
  } finally {
    globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});
