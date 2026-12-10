import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClaudeCodeProvider } from "../src/providers/claude-code/index.js";
import { createAccountRouting, describeClaudeError, isAccountAuthError } from "../src/providers/claude-code/accounts.js";
import { openUiTranscript } from "../src/ui-transcript.js";
import { runBashTool } from "../src/tool-bash.js";

const REFUSED = 'Claude Code API 403: {"type":"error","error":{"type":"permission_error","message":"OAuth authentication is currently not allowed for this organization.","details":{"error_code":"oauth_not_allowed_for_organization"}}}';

test("auth refusals are recognised and shown as one readable line", () => {
  assert.equal(isAccountAuthError(new Error(REFUSED)), true);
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
    assert.equal(openUiTranscript({ env, cwd: dir }), null, "never reopens an existing file");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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
