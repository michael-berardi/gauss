import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClaudeCodeProvider } from "../src/providers/claude-code/index.js";
import { createAccountRouting, describeClaudeError, isAccountAuthError } from "../src/providers/claude-code/accounts.js";
import { openUiTranscript } from "../src/ui-transcript.js";
import { runBashTool } from "../src/tool-bash.js";

const REFUSED = 'Claude Code API 403: {"type":"error","error":{"type":"permission_error","message":"OAuth authentication is currently not allowed for this organization.","details":{"error_code":"oauth_not_allowed_for_organization"}}}';

test("auth refusals are recognised and shown as one readable line", () => {
  assert.equal(isAccountAuthError(new Error(REFUSED)), true);
  assert.equal(isAccountAuthError(new Error("Failed to authenticate: OAuth session expired and could not be refreshed")), true);
  assert.equal(isAccountAuthError(new Error("Claude Code API 529: overloaded")), false);
  assert.equal(describeClaudeError(new Error(REFUSED)),
    "Claude API 403: OAuth authentication is currently not allowed for this organization. (oauth_not_allowed_for_organization)");
});

function fakeRouter(accounts, calls = []) {
  return async (args, stdin) => {
    calls.push([args, stdin]);
    if (args[0] === "status") return { providers: { claude: { accounts } } };
    if (args[0] === "select") {
      const ex = (args[args.indexOf("--exclude") + 1] || "").split(",");
      const pick = args.includes("--exclude") ? accounts.find((a) => !ex.includes(a.id)) : accounts[0];
      return pick ? { ok: true, account: pick } : { ok: false, error: "none left" };
    }
    return { ok: true };
  };
}
const acct = (id, dir, extra = {}) => ({ id, label: `Acct ${id}`, launchEnv: { set: { CLAUDE_CONFIG_DIR: dir } }, ...extra });

test("routing: explicit folder is identified, router picks otherwise, refusal moves on", async () => {
  const accounts = [acct("a", "/x/a"), acct("b", "/x/b")];
  const r1 = createAccountRouting({ env: { CLAUDE_CONFIG_DIR: "/x/b" }, call: fakeRouter(accounts) });
  assert.equal((await r1.ensure("m")).id, "b");
  assert.deepEqual(r1.envFor(), { CLAUDE_CONFIG_DIR: "/x/b" });

  const r2 = createAccountRouting({ env: {}, call: fakeRouter(accounts) });
  assert.equal((await r2.ensure("m")).id, "a");
  const notice = await r2.moveAfterFailure("m", new Error(REFUSED));
  assert.match(notice, /Acct a was refused .*continuing on Acct b/);
  assert.deepEqual(r2.envFor(), { CLAUDE_CONFIG_DIR: "/x/b" });
  await assert.rejects(() => r2.moveAfterFailure("m", new Error(REFUSED)), /none left/);

  const r3 = createAccountRouting({ env: {}, call: null });
  assert.equal(await r3.ensure("m"), null);
  assert.deepEqual(r3.envFor(), {});
});

test("routing: owner reserve at floor moves the session", async () => {
  const accounts = [acct("a", "/x/a", { reserve: { ok: false, why: "is at its floor" } }), acct("b", "/x/b")];
  const r = createAccountRouting({ env: {}, call: fakeRouter(accounts) });
  await r.ensure("m");
  assert.match(await r.checkReserve("m"), /continuing on Acct b/);
  assert.equal(r.current.id, "b");
});

test("claude-code provider retries a 403 on the next routed account", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-acct-"));
  const upstream = createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    if (req.headers["x-test-account"] === "/x/bad") {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(REFUSED.replace(/^Claude Code API 403: /, ""));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const ev of [
      { type: "message_start", message: { usage: { input_tokens: 5, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok on good" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } },
      { type: "message_stop" },
    ]) res.write(`data: ${JSON.stringify(ev)}\n\n`);
    res.end();
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const fake = join(dir, "fake-claude");
  writeFileSync(fake, `#!/usr/bin/env node
import { createInterface } from "node:readline";
for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const r = await fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", { method: "POST",
    headers: { "content-type": "application/json", "x-test-account": process.env.CLAUDE_CONFIG_DIR || "" },
    body: JSON.stringify({ messages: [{ role: "user", content: [{ type: "text", text: "." }] }] }) });
  await r.text();
  process.stdout.write(JSON.stringify({ type: "rate_limit_event", rate_limit_info: { unifiedWindows: { five_hour: 1 } } }) + "\\n");
}
`);
  chmodSync(fake, 0o755);
  const calls = [];
  const notices = [];
  const provider = createClaudeCodeProvider({
    command: fake,
    upstreamBase: `http://127.0.0.1:${upstream.address().port}`,
    env: { PATH: process.env.PATH },
    accountRouter: fakeRouter([acct("bad", "/x/bad"), acct("good", "/x/good")], calls),
  });
  try {
    const reply = await provider.complete({
      systemPrompt: "s", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [], model: "m",
      onNotice: (n) => notices.push(n),
    });
    assert.equal(reply.content[0].text, "ok on good");
    assert.equal(provider.account.id, "good");
    assert.match(notices[0], /Acct bad was refused \(Claude API 403: OAuth authentication/);
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(calls.some(([a]) => a[0] === "ingest" && a.includes("good")), "usage reading reported for the account used");
  } finally {
    await provider.close();
    await new Promise((r) => upstream.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("UI transcript: exclusive 0600 file, header + chained rows, inert without env", () => {
  assert.equal(openUiTranscript({ env: {} }), null);
  const dir = mkdtempSync(join(tmpdir(), "gauss-ui-"));
  const file = join(dir, "11111111-2222-4333-8444-555555555555.jsonl");
  const env = { ULTRATERM_UI_TRANSCRIPT_FILE: file, ULTRATERM_UI_SESSION_ID: "11111111-2222-4333-8444-555555555555" };
  try {
    const ui = openUiTranscript({ env, cwd: dir });
    ui.user("list files");
    ui.assistant([{ type: "text", text: "Looking." }, { type: "tool_use", id: "c1", name: "bash", input: { command: "ls" } }]);
    ui.toolResult({ id: "c1", name: "bash", text: "a.txt", isError: false });
    ui.end("stop");
    ui.close();
    const rows = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(rows[0], { type: "session", version: 3, id: env.ULTRATERM_UI_SESSION_ID, cwd: dir });
    assert.equal(rows[1].parentId, null);
    for (let i = 2; i < rows.length; i++) assert.equal(rows[i].parentId, rows[i - 1].id);
    assert.equal(rows[2].message.content[1].type, "toolCall");
    assert.equal(rows[3].message.role, "toolResult");
    assert.equal(rows.at(-1).message.stopReason, "stop");
    openUiTranscript({ env, cwd: dir }).close();
    assert.equal(readFileSync(file, "utf8").trim().split("\n").length, 1, "a file of no known conversation is replaced, never added to");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("UI transcript goes on in the same file for the same conversation and is replaced for another", () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-ui-again-"));
  const file = join(dir, "t.jsonl");
  const env = { ULTRATERM_UI_TRANSCRIPT_FILE: file, ULTRATERM_UI_SESSION_ID: "11111111-2222-4333-8444-555555555555" };
  const rows = () => readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const first = openUiTranscript({ env, cwd: dir, conversationId: "s1" });
  first.user("one");
  first.close();
  const inode = statSync(file).ino;
  const again = openUiTranscript({ env, cwd: dir, conversationId: "s1" });
  again.user("two");
  assert.equal(statSync(file).ino, inode);
  assert.deepEqual(rows().map((r) => r.conversationId ?? r.message.stopReason ?? r.message.content), ["s1", "one", "aborted", "two"]);
  const list = rows().slice(1);
  for (let i = 1; i < list.length; i++) assert.equal(list[i].parentId, list[i - 1].id);
  const past = [{ role: "user", content: "old" }, { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "bash", input: { command: "ls" } }] },
    { role: "tool", tool_use_id: "c1", name: "bash", content: "a.txt", is_error: false }, { role: "assistant", content: [{ type: "text", text: "done" }] }];
  assert.equal(again.restart({ conversationId: "s2", messages: past }), true);
  again.user("next");
  assert.notEqual(statSync(file).ino, inode);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const now = rows();
  assert.equal(now[0].conversationId, "s2");
  assert.deepEqual(now.slice(1).map((r) => [r.message.role, r.message.stopReason ?? ""]),
    [["user", ""], ["assistant", ""], ["toolResult", ""], ["assistant", ""], ["assistant", "stop"], ["user", ""]]);
  again.close();
  writeFileSync(file, `${readFileSync(file, "utf8")}{"type":"mess`);
  const repaired = openUiTranscript({ env, cwd: dir, conversationId: "s2", messages: past });
  assert.equal(rows().length, 6);
  assert.deepEqual(rows()[3].message, { ...rows()[3].message, role: "toolResult", toolCallId: "c1", content: [{ type: "text", text: "a.txt" }] });
  // A turn that was cut off is closed, and what Gauss itself wrote is not shown as the user's.
  repaired.restart({ conversationId: "s2", messages: [...past, { role: "user", content: "fix it" }, { role: "user", content: "[interrupted turn] x", interrupted: true }] });
  assert.deepEqual(rows().slice(6).map((r) => r.message.stopReason ?? r.message.content), ["fix it", "aborted"]);
  repaired.close();
  rmSync(dir, { recursive: true, force: true });
});

test("bash tools never inherit the pane's UI transcript variables", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-env-"));
  try {
    const r = await runBashTool({ command: "echo \"[${ULTRATERM_UI_TRANSCRIPT_FILE:-none}]\"" }, {
      cwd: dir, env: { PATH: process.env.PATH, ULTRATERM_UI_TRANSCRIPT_FILE: "/leak.jsonl", ULTRATERM_UI_SESSION_ID: "x" },
    });
    assert.match(r.output, /\[none\]/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed account selection is asked again, never taken as 'use the default login'", async () => {
  let selects = 0;
  const call = async (args) => {
    if (args[0] !== "select") return { ok: true };
    selects += 1;
    if (selects === 1) return { ok: false, error: "getaddrinfo ENOTFOUND router.example" };
    return { ok: true, account: acct("b", "/x/b") };
  };
  const r = createAccountRouting({ env: {}, call });
  await assert.rejects(r.ensure("m"), /No Claude account is available/);
  assert.deepEqual(r.envFor(), {}, "nothing chosen yet");
  assert.equal((await r.ensure("m")).id, "b", "the retry selects again");
  assert.deepEqual(r.envFor(), { CLAUDE_CONFIG_DIR: "/x/b" });
  // Concurrent first calls share one selection.
  let n = 0;
  const r2 = createAccountRouting({ env: {}, call: async (args) => { if (args[0] === "select") { n += 1; await new Promise((res) => setTimeout(res, 20)); return { ok: true, account: acct("a", "/x/a") }; } return { ok: true }; } });
  const [x, y] = await Promise.all([r2.ensure("m"), r2.ensure("m")]);
  assert.equal(x.id, "a");
  assert.equal(y.id, "a");
  assert.equal(n, 1);
});

test("an account moved away from (refused, or at its reserve) is never used again when the move itself fails", async () => {
  let selects = 0;
  const seen = [];
  const call = async (args) => {
    if (args[0] === "status") return { providers: { claude: { accounts: [acct("a", "/x/a", { reserve: { ok: false, why: "is at its owner's reserve" } }), acct("b", "/x/b")] } } };
    if (args[0] !== "select") return { ok: true };
    selects += 1;
    seen.push(args.join(" "));
    if (selects === 1) return { ok: true, account: acct("a", "/x/a") };
    if (selects === 2) return { ok: false, error: "getaddrinfo ENOTFOUND router.example" };
    return { ok: true, account: acct("b", "/x/b") };
  };
  const r = createAccountRouting({ env: {}, call });
  assert.equal((await r.ensure("m")).id, "a");
  await assert.rejects(r.checkReserve("m"), /reserve.*ENOTFOUND/);
  assert.deepEqual(r.envFor(), {}, "account a is no longer current");
  assert.equal((await r.ensure("m")).id, "b", "the next request selects again");
  assert.match(seen.at(-1), /--exclude a/, "still excluding the account it moved away from");
});

test("after a failed move away from a pinned login, only a selection with its exclusions may resolve", async () => {
  let selects = 0;
  const seen = [];
  const call = async (args) => {
    if (args[0] === "status") return { providers: { claude: { accounts: [acct("a", "/x/a", { reserve: { ok: false, why: "is at its owner's reserve" } }), acct("b", "/x/b")] } } };
    if (args[0] !== "select") return { ok: true };
    selects += 1;
    seen.push(args.join(" "));
    if (selects === 1) return { ok: false, error: "getaddrinfo ENOTFOUND router.example" };
    return { ok: true, account: acct("b", "/x/b") };
  };
  const r = createAccountRouting({ env: { CLAUDE_CONFIG_DIR: "/x/a" }, call });
  assert.equal((await r.ensure("m")).id, "a", "the pin is identified");
  await assert.rejects(r.checkReserve("m"), /reserve.*ENOTFOUND/);
  assert.equal((await r.ensure("m")).id, "b", "not the pinned login again");
  assert.match(seen.at(-1), /--exclude a/);
});

test("a move under way is visible, and a refusal is charged to the account that ran, not the one selected since", async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const seen = [];
  const call = async (args, stdin) => {
    seen.push([args.join(" "), stdin]);
    if (args[0] === "status") return { providers: { claude: { accounts: [acct("a", "/x/a", { reserve: { ok: false, why: "is at its owner's reserve" } }), acct("b", "/x/b")] } } };
    if (args[0] === "select") {
      if (args.includes("--exclude")) { await gate; return { ok: true, account: acct("b", "/x/b") }; }
      return { ok: true, account: acct("a", "/x/a") };
    }
    return { ok: true };
  };
  const r = createAccountRouting({ env: {}, call });
  await r.ensure("m");
  const move = r.checkReserve("m");
  await new Promise((res) => setTimeout(res, 20));
  assert.equal(r.moving, true, "requests can see that a move away from a is under way");
  release();
  assert.match(await move, /continuing on Acct b/);
  assert.equal(r.moving, false);
  // A late 403 from a request that ran on a: b stays current and is not excluded.
  const note = await r.moveAfterFailure("m", new Error("Claude Code API 403: {}"), "a");
  assert.match(note, /continuing on Acct b/);
  assert.equal(r.current.id, "b");
  // Usage observed on a is reported as a's.
  r.report({ unifiedWindows: { five_hour: 1 } }, undefined, "a");
  await new Promise((res) => setTimeout(res, 10));
  const ingest = seen.find(([a]) => a.startsWith("ingest"));
  assert.match(ingest[0], /--account a/);
});

test("two moves away from the same account at once both land on the next one", async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const call = async (args) => {
    if (args[0] === "status") return { providers: { claude: { accounts: [acct("a", "/x/a", { reserve: { ok: false, why: "is at its owner's reserve" } }), acct("b", "/x/b")] } } };
    if (args[0] === "select") {
      if (args.includes("--exclude")) { await gate; return { ok: true, account: acct("b", "/x/b") }; }
      return { ok: true, account: acct("a", "/x/a") };
    }
    return { ok: true };
  };
  const r = createAccountRouting({ env: {}, call });
  await r.ensure("m");
  const reserveMove = r.checkReserve("m");
  const refusalMove = r.moveAfterFailure("m", new Error("Claude Code API 403: {}"), "a");
  await new Promise((res) => setTimeout(res, 20));
  release();
  assert.match(await reserveMove, /continuing on Acct b/);
  assert.match(await refusalMove, /continuing on Acct b/);
  assert.equal(r.current.id, "b");
});

test("an account the session moved away from is never taken back, even if the router offers it again", async () => {
  let selects = 0;
  const call = async (args) => {
    if (args[0] === "status") return { providers: { claude: { accounts: [acct("a", "/x/a", { reserve: { ok: false, why: "is at its owner's reserve" } }), acct("b", "/x/b")] } } };
    if (args[0] !== "select") return { ok: true };
    selects += 1;
    if (selects <= 2) return { ok: true, account: acct("a", "/x/a") }; // first pick, then offered again despite --exclude a
    return { ok: true, account: acct("b", "/x/b") };
  };
  const r = createAccountRouting({ env: {}, call });
  assert.equal((await r.ensure("m")).id, "a");
  await assert.rejects(r.checkReserve("m"), /offered Acct a again, which was excluded/);
  assert.deepEqual(r.envFor(), {}, "a is not current any more");
  assert.equal((await r.ensure("m")).id, "b");
});

test("a request that starts while a move away is under way waits for it instead of using the account being left", async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const call = async (args) => {
    if (args[0] !== "select") return { ok: true };
    if (args.includes("--exclude")) { await gate; return { ok: true, account: acct("b", "/x/b") }; }
    return { ok: true, account: acct("a", "/x/a") };
  };
  const r = createAccountRouting({ env: {}, call });
  await r.ensure("m");
  const move = r.moveAfterFailure("m", new Error("Claude Code API 403: {}"), "a");
  let second = null;
  const pending = r.ensure("m").then((acc) => { second = acc; });
  await new Promise((res) => setTimeout(res, 30));
  assert.equal(second, null, "the overlapping request is held back");
  release();
  await move;
  await pending;
  assert.equal(second.id, "b");
});

test("overlapping requests on one Claude Code provider run one after the other; a stopped waiter leaves", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-serial-"));
  const order = [];
  const upstream = createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    const tag = /"text":"(first|second|third)"/.exec(body)?.[1] || "?";
    order.push(`start:${tag}`);
    await new Promise((r) => setTimeout(r, 150));
    order.push(`end:${tag}`);
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const ev of [
      { type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `ok ${tag}` } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ]) res.write(`data: ${JSON.stringify(ev)}\n\n`);
    res.end();
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const fake = join(dir, "fake-claude");
  writeFileSync(fake, `#!/usr/bin/env node
import { createInterface } from "node:readline";
for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  const text = JSON.stringify(msg).match(/(first|second|third)/)?.[1] || "?";
  const r = await fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", { method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "user", content: [{ type: "text", text }] }] }) });
  await r.text();
}
`);
  chmodSync(fake, 0o755);
  const provider = createClaudeCodeProvider({ command: fake, upstreamBase: `http://127.0.0.1:${upstream.address().port}`, env: { PATH: process.env.PATH }, accountRouter: null });
  const ask = (text, signal) => provider.complete({ systemPrompt: "s", messages: [{ role: "user", content: [{ type: "text", text }] }], tools: [], model: "m", signal });
  try {
    const stop = new AbortController();
    const first = ask("first");
    const third = ask("third", stop.signal).catch((e) => e);
    const second = ask("second");
    setTimeout(() => stop.abort(new Error("stopped")), 30);
    const [a, b, c] = await Promise.all([first, second, third]);
    assert.equal(a.content[0].text, "ok first");
    assert.equal(b.content[0].text, "ok second");
    assert.ok(c instanceof Error, "the stopped waiter left without running");
    assert.deepEqual(order, ["start:first", "end:first", "start:second", "end:second"]);
  } finally {
    await provider.close?.();
    upstream.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("each request keeps the logins named when it was made, and close() drops requests still waiting", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-snap-"));
  const seen = [];
  const upstream = createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    seen.push(req.headers["x-test-account"]);
    await new Promise((r) => setTimeout(r, 120));
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const ev of [
      { type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ]) res.write(`data: ${JSON.stringify(ev)}\n\n`);
    res.end();
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const fake = join(dir, "fake-claude");
  writeFileSync(fake, `#!/usr/bin/env node
import { createInterface } from "node:readline";
for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const r = await fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", { method: "POST",
    headers: { "content-type": "application/json", "x-test-account": process.env.CLAUDE_CONFIG_DIR || "" },
    body: JSON.stringify({ messages: [{ role: "user", content: [{ type: "text", text: "." }] }] }) });
  await r.text();
}
`);
  chmodSync(fake, 0o755);
  let dirs = ["/x/a"];
  const provider = createClaudeCodeProvider({ command: fake, upstreamBase: `http://127.0.0.1:${upstream.address().port}`, env: { PATH: process.env.PATH }, accountRouter: null, configDirs: () => dirs });
  const ask = () => provider.complete({ systemPrompt: "s", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [], model: "m" });
  try {
    const a = ask();
    dirs = ["/x/b"];
    const b = ask();
    dirs = ["/x/c"];
    await Promise.all([a, b]);
    assert.deepEqual(seen, ["/x/a", "/x/b"], "each request ran on the logins named when it was made");
    const running = ask();
    const queued = ask().catch((e) => e);
    for (let i = 0; i < 100 && seen.length < 3; i++) await new Promise((r) => setTimeout(r, 20)); // the running one arrived
    await provider.close();
    await running.catch(() => {});
    const err = await queued;
    assert.ok(err instanceof Error && /closed while this request waited/.test(err.message));
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(seen.length, 3, "the waiting request never reached the server");
  } finally {
    await provider.close?.();
    upstream.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("close() while a login is still being chosen sends nothing and leaves nothing listening", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-coldclose-"));
  let hits = 0;
  const upstream = createServer(async (req, res) => { hits += 1; for await (const _ of req) { /* drain */ } res.writeHead(500); res.end(); });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const fake = join(dir, "fake-claude");
  writeFileSync(fake, `#!/usr/bin/env node
import { createInterface } from "node:readline";
for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  await fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).catch(() => {});
}
`);
  chmodSync(fake, 0o755);
  let release;
  const gate = new Promise((r) => { release = r; });
  const router = async (args) => {
    if (args[0] === "select") { await gate; return { ok: true, account: acct("a", dir) }; }
    return { ok: true };
  };
  const provider = createClaudeCodeProvider({ command: fake, upstreamBase: `http://127.0.0.1:${upstream.address().port}`, env: { PATH: process.env.PATH }, accountRouter: router });
  try {
    const call = provider.complete({ systemPrompt: "s", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [], model: "m" }).catch((e) => e);
    await new Promise((r) => setTimeout(r, 50));
    await provider.close();
    release();
    const err = await call;
    assert.ok(err instanceof Error && /closed while this request waited/.test(err.message), String(err?.message || err));
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(hits, 0, "nothing reached the server");
  } finally {
    await provider.close?.();
    upstream.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("after a failed reserve check, the next request checks again before anything is sent", async () => {
  let statusCalls = 0;
  let failStatus = false;
  const call = async (args) => {
    if (args[0] === "status") {
      statusCalls += 1;
      if (failStatus) throw new Error("getaddrinfo ENOTFOUND router.example");
      return { providers: { claude: { accounts: [acct("a", "/x/a", { reserve: { ok: true } })] } } };
    }
    if (args[0] === "select") return { ok: true, account: acct("a", "/x/a") };
    return { ok: true };
  };
  const r = createAccountRouting({ env: {}, call });
  await r.ensure("m");
  assert.equal(await r.checkReserve("m"), null);
  assert.equal(r.reserveUnverified, false);
  failStatus = true;
  // A minute later the recheck fails: from then on a check is owed before each request.
  const realNow = Date.now;
  Date.now = () => realNow() + 61_000;
  try {
    await assert.rejects(r.checkReserve("m"), /could not be checked/);
    assert.equal(r.reserveUnverified, true);
    await assert.rejects(r.checkReserve("m"), /could not be checked/, "no one-minute grace while unverified");
    failStatus = false;
    assert.equal(await r.checkReserve("m"), null);
    assert.equal(r.reserveUnverified, false);
  } finally { Date.now = realNow; }
});

test("a reserve the selection declared counts even when the very first status check fails", async () => {
  const call = async (args) => {
    if (args[0] === "status") throw new Error("getaddrinfo ENOTFOUND router.example");
    if (args[0] === "select") return { ok: true, account: acct("a", "/x/a", { reserve: { ok: true } }) };
    return { ok: true };
  };
  const r = createAccountRouting({ env: {}, call });
  await r.ensure("m");
  await assert.rejects(r.checkReserve("m"), /could not be checked/);
  assert.equal(r.reserveUnverified, true);
  // An account the router declared no reserve for is not held back by a failed status call.
  const r2 = createAccountRouting({ env: {}, call: async (args) => {
    if (args[0] === "status") throw new Error("getaddrinfo ENOTFOUND router.example");
    if (args[0] === "select") return { ok: true, account: acct("b", "/x/b") };
    return { ok: true };
  } });
  await r2.ensure("m");
  assert.equal(await r2.checkReserve("m"), null);
  assert.equal(r2.reserveUnverified, false);
});

test("a cached status record without a reserve does not hide the reserve the selection declared", async () => {
  let fail = false;
  const call = async (args) => {
    if (args[0] === "status") {
      if (fail) throw new Error("getaddrinfo ENOTFOUND router.example");
      return { providers: { claude: { accounts: [acct("a", "/x/a")] } } }; // no reserve in this record
    }
    if (args[0] === "select") return { ok: true, account: acct("a", "/x/a", { reserve: { ok: true } }) };
    return { ok: true };
  };
  const r = createAccountRouting({ env: {}, call });
  await r.ensure("m");
  assert.equal(await r.checkReserve("m"), null);
  fail = true;
  const realNow = Date.now;
  Date.now = () => realNow() + 61_000;
  try {
    await assert.rejects(r.checkReserve("m"), /could not be checked/);
    assert.equal(r.reserveUnverified, true);
  } finally { Date.now = realNow; }
});

test("an HTTP refusal whose body is cut off is still that refusal, never asked again", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-cut401-"));
  let hits = 0;
  const upstream = createServer(async (req, res) => {
    hits += 1;
    for await (const _ of req) { /* drain */ }
    res.writeHead(401, { "content-type": "application/json" });
    res.write('{"type":"error","error":{"type":"authentication_error","message":"invalid');
    setTimeout(() => res.socket.destroy(), 20);
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const fake = join(dir, "fake-claude");
  writeFileSync(fake, `#!/usr/bin/env node
import { createInterface } from "node:readline";
for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const r = await fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).catch(() => null);
  if (r) await r.text().catch(() => {});
}
`);
  chmodSync(fake, 0o755);
  const provider = createClaudeCodeProvider({ command: fake, upstreamBase: `http://127.0.0.1:${upstream.address().port}`, env: { PATH: process.env.PATH }, accountRouter: null });
  try {
    const err = await provider.complete({ systemPrompt: "s", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [], model: "m" }).catch((e) => e);
    assert.ok(err instanceof Error);
    assert.equal(err.status, 401, String(err.message));
    assert.notEqual(err.connectionLost, true);
    assert.equal(hits, 1);
  } finally {
    await provider.close?.();
    upstream.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a late failed move does not clear the working login another move landed on", async () => {
  let releaseA;
  const gateA = new Promise((r) => { releaseA = r; });
  let selects = 0;
  const call = async (args) => {
    if (args[0] !== "select") return { ok: true };
    selects += 1;
    if (selects === 1) return { ok: true, account: acct("a", "/x/a") };
    if (selects === 2) { await gateA; throw new Error("router offline"); } // the delayed reserve move
    return { ok: true, account: acct("b", "/x/b") }; // the 403 move
  };
  const r = createAccountRouting({ env: {}, call });
  await r.ensure("m");
  const slow = r.moveAfterFailure("m", new Error("Acct a is at its owner's reserve"), "a").catch((e) => e);
  await new Promise((res) => setTimeout(res, 10));
  const fast = await r.moveAfterFailure("m", new Error("Claude Code API 403: {}"), "a");
  assert.match(fast, /continuing on Acct b/);
  releaseA();
  const late = await slow;
  assert.ok(!(late instanceof Error), "the late failure is not an error for a login that already moved");
  assert.equal(r.current.id, "b");
  assert.deepEqual(r.envFor(), { CLAUDE_CONFIG_DIR: "/x/b" });
});

test("a move that succeeds after an earlier move failed settles the account again", async () => {
  let failA;
  let landB;
  const gateA = new Promise((r) => { failA = r; });
  const gateB = new Promise((r) => { landB = r; });
  let selects = 0;
  const call = async (args) => {
    if (args[0] !== "select") return { ok: true };
    selects += 1;
    if (selects === 1) return { ok: true, account: acct("a", "/x/a") };
    if (selects === 2) { await gateA; throw new Error("router offline"); } // the reserve move, failing first
    await gateB;
    return { ok: true, account: acct("b", "/x/b") }; // the 403 move, landing later
  };
  const r = createAccountRouting({ env: {}, call });
  await r.ensure("m");
  const reserve = r.moveAfterFailure("m", new Error("Acct a is at its owner's reserve"), "a").catch((e) => e);
  await new Promise((res) => setTimeout(res, 5));
  const refusal = r.moveAfterFailure("m", new Error("Claude Code API 403: {}"), "a");
  await new Promise((res) => setTimeout(res, 5));
  failA();
  assert.match(String((await reserve)?.message), /router offline/);
  landB();
  assert.match(await refusal, /continuing on Acct b/);
  assert.equal((await r.ensure("m")).id, "b", "no new selection needed");
  assert.equal(selects, 3);
});
