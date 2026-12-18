import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GaussAgent } from "../src/agent.js";
import { isTransientNetworkError } from "../src/errors.js";
import { runBashTool, utf8LocaleEnv } from "../src/tool-bash.js";

const dnsError = () => Object.assign(new Error("getaddrinfo ENOTFOUND api.example.test"), { code: "ENOTFOUND" });
const done = (text) => ({ content: [{ type: "text", text }], stopReason: "end_turn", usage: { input: 1, cacheRead: 0, cacheWrite: 0, output: 1, reasoning: 0 } });

function agentWith(provider, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "gauss-net-"));
  const events = [];
  const agent = new GaussAgent({
    provider, model: "m", cwd: dir, persistSession: false, workspaceHeader: false, finishGuard: false,
    onEvent: (ev) => events.push(ev), ...extra,
  });
  return { agent, events, cleanup: () => { agent.close?.(); rmSync(dir, { recursive: true, force: true }); } };
}

test("isTransientNetworkError: connection failures yes, server answers and other errors no", () => {
  assert.equal(isTransientNetworkError(dnsError()), true);
  assert.equal(isTransientNetworkError(new Error("getaddrinfo ENOTFOUND api.anthropic.com")), true);
  assert.equal(isTransientNetworkError(new TypeError("fetch failed", { cause: Object.assign(new Error("x"), { code: "ECONNRESET" }) })), true);
  assert.equal(isTransientNetworkError(Object.assign(new Error("ECONNRESET"), { status: 502 })), false);
  assert.equal(isTransientNetworkError(new Error("Claude API 400: invalid request")), false);
  assert.equal(isTransientNetworkError(null), false);
  // Waiting does not fix these.
  assert.equal(isTransientNetworkError(new TypeError("fetch failed", { cause: Object.assign(new Error("certificate has expired"), { code: "CERT_HAS_EXPIRED" }) })), false);
  assert.equal(isTransientNetworkError(new Error("request failed", { cause: Object.assign(new Error("ECONNRESET"), { status: 401 }) })), false);
  assert.equal(isTransientNetworkError(new TypeError("fetch failed")), false, "a bare fetch failed names no cause");
  assert.equal(isTransientNetworkError(Object.assign(new Error("x"), { code: "ERR_TLS_CERT_ALTNAME_INVALID" })), false);
  // A TLS handshake cut off by the network is still a dropped connection.
  assert.equal(isTransientNetworkError(Object.assign(new Error("Client network socket disconnected before secure TLS connection was established"), { code: "ECONNRESET" })), true);
});

test("a DNS failure before any output is retried and the turn completes", async () => {
  let calls = 0;
  const provider = { name: "fake", async complete() { calls += 1; if (calls < 3) throw dnsError(); return done("back online"); } };
  const { agent, events, cleanup } = agentWith(provider, { networkRetry: { delaysMs: [1, 1, 1] } });
  try {
    const res = await agent.runTurn("hi");
    assert.equal(res.text, "back online");
    assert.equal(calls, 3);
    assert.equal(res.turns, 1, "failed connection attempts are not turns");
    const notices = events.filter((e) => e.type === "notice" && /Network error/.test(e.text));
    assert.equal(notices.length, 2);
    assert.match(notices[0].text, /ENOTFOUND.*trying again in 0s \(1\/3\)/);
  } finally { cleanup(); }
});

test("network retries are bounded; the last failure still ends the turn", async () => {
  let calls = 0;
  const provider = { name: "fake", async complete() { calls += 1; throw dnsError(); } };
  const { agent, cleanup } = agentWith(provider, { networkRetry: { delaysMs: [1, 1] } });
  try {
    await assert.rejects(agent.runTurn("hi"), /ENOTFOUND/);
    assert.equal(calls, 3);
  } finally { cleanup(); }
});

test("no repeat once output has streamed, for HTTP answers, with a host router (set at any time), or when switched off", async () => {
  const cases = [
    { name: "streamed", provider: { name: "f", async complete({ onDelta }) { onDelta({ text: "partial" }); throw dnsError(); } }, extra: { networkRetry: { delaysMs: [1] } } },
    { name: "http", provider: { name: "f", async complete() { throw Object.assign(new Error("getaddrinfo ENOTFOUND"), { status: 503 }); } }, extra: { networkRetry: { delaysMs: [1] } } },
    { name: "router", provider: { name: "f", async complete() { throw dnsError(); } }, extra: { onProviderError: async () => null } },
    { name: "router-set-later", provider: { name: "f", async complete() { throw dnsError(); } }, extra: {}, later: async () => null },
    { name: "off", provider: { name: "f", async complete() { throw dnsError(); } }, extra: { networkRetry: false } },
    { name: "env-off", provider: { name: "f", async complete() { throw dnsError(); } }, extra: { env: { ...process.env, GAUSS_NETWORK_RETRY: "0" } } },
  ];
  for (const c of cases) {
    let calls = 0;
    const wrapped = { name: c.provider.name, complete: (args) => { calls += 1; return c.provider.complete(args); } };
    const { agent, cleanup } = agentWith(wrapped, c.extra);
    if (c.later) agent.onProviderError = c.later; // Carl assigns its router per turn, after construction
    try {
      await assert.rejects(agent.runTurn("hi"), undefined, c.name);
      assert.equal(calls, 1, `${c.name}: exactly one attempt`);
    } finally { cleanup(); }
  }
});

test("a stop during the network wait ends the turn as aborted without another call", async () => {
  let calls = 0;
  const provider = { name: "fake", async complete() { calls += 1; throw dnsError(); } };
  const { agent, cleanup } = agentWith(provider, { networkRetry: { delaysMs: [60_000] } });
  try {
    const ac = new AbortController();
    const pending = agent.runTurn("hi", { signal: ac.signal }).catch((err) => ({ thrown: err }));
    await new Promise((r) => setTimeout(r, 50));
    ac.abort();
    const res = await pending;
    assert.equal(calls, 1);
    assert.ok(res.thrown || res.aborted, "turn ends as stopped");
  } finally { cleanup(); }
});

test("bash commands get a UTF-8 character locale only when no locale is set", async () => {
  assert.deepEqual(utf8LocaleEnv({ LANG: "de_DE.UTF-8" }, "darwin"), {});
  assert.deepEqual(utf8LocaleEnv({ LC_ALL: "C" }, "darwin"), {});
  assert.deepEqual(utf8LocaleEnv({ LC_CTYPE: "C" }, "linux"), {});
  assert.deepEqual(utf8LocaleEnv({}, "darwin"), { LC_CTYPE: "en_US.UTF-8" });
  assert.deepEqual(utf8LocaleEnv({ LANG: "  " }, "darwin"), { LC_CTYPE: "en_US.UTF-8" });
  assert.deepEqual(utf8LocaleEnv({}, "win32"), {});
  const env = { PATH: process.env.PATH, HOME: process.env.HOME };
  const res = await runBashTool({ command: "printf '%s|%s' \"$LC_CTYPE\" \"$LANG\"" }, { cwd: tmpdir(), env });
  const expected = utf8LocaleEnv(env).LC_CTYPE || "";
  assert.equal(res.output, `${expected}|`);
  const kept = await runBashTool({ command: "printf '%s|%s' \"$LC_CTYPE\" \"$LANG\"" }, { cwd: tmpdir(), env: { ...env, LANG: "C" } });
  assert.equal(kept.output, "|C", "an explicit locale is left alone");
  if (process.platform === "darwin") {
    // The character a locale-less pbcopy broke for the user: one character in, one character out.
    const out = execFileSync("/bin/bash", ["--noprofile", "--norc", "-c", "printf '\\xe2\\x80\\x94' | wc -m"], { env: { ...env, ...utf8LocaleEnv(env) } }).toString().trim();
    assert.equal(out, "1");
  }
});

test("a plain timeout says how to run a long job; a deadline stop keeps its own note", async () => {
  const res = await runBashTool({ command: "sleep 5", timeout_s: 1 }, { cwd: tmpdir() });
  assert.equal(res.timedOut, true);
  assert.match(res.output, /^\[timeout 1s · killed · [\d.]+s[^\]]*\]\n\[timeout_s covers the whole command: check partial work before retrying; raise timeout_s, split it, or run it detached/);
  const capped = await runBashTool({ command: "sleep 5", timeout_s: 30 }, { cwd: tmpdir(), maxTimeoutS: 1 });
  assert.equal(capped.timedOut, true);
  assert.doesNotMatch(capped.output, /\[timeout_s covers/);
  assert.match(capped.output, /tool deadline/);
});

test("what the operator steers in during a network wait goes out with the repeated call", async () => {
  let calls = 0;
  const seen = [];
  let agentRef;
  const provider = {
    name: "fake",
    async complete({ messages }) {
      calls += 1;
      seen.push(JSON.stringify(messages));
      if (calls === 1) {
        setTimeout(() => agentRef.steer("use the other approach"), 5);
        throw dnsError();
      }
      return done("ok");
    },
  };
  const { agent, cleanup } = agentWith(provider, { networkRetry: { delaysMs: [60] } });
  agentRef = agent;
  try {
    const res = await agent.runTurn("hi");
    assert.equal(res.text, "ok");
    assert.equal(calls, 2);
    assert.match(seen[1], /use the other approach/);
  } finally { cleanup(); }
});

test("a reply whose connection drops before any text is asked again", async () => {
  let calls = 0;
  const provider = {
    name: "fake",
    async complete() {
      calls += 1;
      if (calls === 1) {
        const cause = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
        throw Object.assign(new Error("OpenAI Responses stream ended before the message was complete (upstream_error)"), { status: 502, cause, connectionLost: true });
      }
      return done("recovered");
    },
  };
  const { agent, cleanup } = agentWith(provider, { networkRetry: { delaysMs: [1] } });
  try {
    const res = await agent.runTurn("hi");
    assert.equal(res.text, "recovered");
    assert.equal(calls, 2);
  } finally { cleanup(); }
});

test("a Claude Code style wrapped drop is retried; a refusal sent before the drop is not", async () => {
  const wrapped = () => {
    const inner = Object.assign(new Error("Claude Code stream ended before the message was complete"), {
      status: 502, connectionLost: true, cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
    });
    return Object.assign(new Error("Claude Code: stream ended early", { cause: inner }), { status: 502 });
  };
  let calls = 0;
  const provider = { name: "fake", async complete() { calls += 1; if (calls === 1) throw wrapped(); return done("recovered"); } };
  const { agent, cleanup } = agentWith(provider, { networkRetry: { delaysMs: [1] } });
  try {
    assert.equal((await agent.runTurn("hi")).text, "recovered");
    assert.equal(calls, 2);
  } finally { cleanup(); }
  let refusedCalls = 0;
  const refusing = {
    name: "fake",
    async complete() {
      refusedCalls += 1;
      throw Object.assign(new Error("Claude Code stream error: invalid x-api-key"), { providerReply: true, status: 401, cause: Object.assign(new Error("ECONNRESET"), { code: "ECONNRESET" }) });
    },
  };
  const second = agentWith(refusing, { networkRetry: { delaysMs: [1, 1] } });
  try {
    await assert.rejects(second.agent.runTurn("hi"), /invalid x-api-key/);
    assert.equal(refusedCalls, 1);
  } finally { second.cleanup(); }
});
