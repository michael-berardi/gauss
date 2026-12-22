import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { VirtualTerm, makeTtyPair } from "./vterm.mjs";
import * as config from "../src/config.js";
import { GaussAgent } from "../src/agent.js";
import { createProvider } from "../src/providers/index.js";
import { runInteractive } from "../src/interactive.js";

const ROOT = resolve(new URL("..", import.meta.url).pathname);
const BAN = { match: "openai-chat/acme/*-mini", reason: "No plan left; use model-y" };
const BLOCKED = "acme/model-mini";
const ALLOWED = "acme/model-x";
const scratch = mkdtempSync(join(tmpdir(), "gauss-ban-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

// The native binary is built from this checkout, unless GAUSS_NATIVE_BIN names one.
function nativeBinary() {
  if (process.env.GAUSS_NATIVE_BIN) return resolve(process.env.GAUSS_NATIVE_BIN);
  if (spawnSync("clack", ["--version"]).status !== 0) return "";
  const out = join(scratch, "gauss");
  execFileSync("clack", ["build", "--release", "-o", out, "."], { cwd: ROOT, stdio: "pipe" });
  return out;
}
const NATIVE = nativeBinary();
const CLIS = [
  ["node", [process.execPath, join(ROOT, "bin", "gauss")], false],
  ["native", [NATIVE], NATIVE ? false : "clack is not installed, so there is no native binary to test"],
];

function sandbox(file) {
  const dir = mkdtempSync(join(scratch, "case-"));
  const cfgDir = join(dir, "config");
  mkdirSync(cfgDir);
  const setConfig = (value) => writeFileSync(join(cfgDir, "config.json"), typeof value === "string" ? value : JSON.stringify(value));
  if (file !== undefined) setConfig(file);
  const env = {
    PATH: process.env.PATH, HOME: dir, TMPDIR: dir, OPENAI_API_KEY: "test-key",
    GAUSS_CONFIG_DIR: cfgDir, GAUSS_DATA_DIR: join(dir, "data"), GAUSS_SESSIONS_DIR: join(dir, "sessions"),
  };
  return { dir, env, setConfig, path: join(cfgDir, "config.json") };
}

const sse = (delta, finish) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

/** A Chat Completions endpoint. With `tasks`, the session's first step asks for those workers. */
async function mockModel(t, tasks) {
  const bodies = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      bodies.push(body);
      const dispatch = tasks && body.model === "acme/model-lead" && !body.messages.some((m) => m.role === "tool");
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (dispatch) {
        const call = { index: 0, id: "call_1", type: "function", function: { name: "usap_subagents", arguments: JSON.stringify({ goal: "g", tasks }) } };
        res.write(sse({ tool_calls: [call] }, null));
        res.write(sse({}, "tool_calls"));
      } else {
        res.write(sse({ content: "mock answer" }, null));
        res.write(sse({}, "stop"));
      }
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { bodies, url: `http://127.0.0.1:${server.address().port}/v1`, models: () => bodies.map((b) => b.model) };
}

function run([command, ...prefix], args, env, cwd) {
  return new Promise((done, fail) => {
    const child = spawn(command, [...prefix, ...args], { env, cwd, stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => { out += c; });
    child.stderr.on("data", (c) => { err += c; });
    child.on("error", fail);
    child.on("close", (code) => done({ code, out, err }));
  });
}

test("matching: exact, glob, provider-wide, case, model alone, aliases and look-alikes", () => {
  const box = sandbox();
  const why = (match, provider, model) => {
    box.setConfig({ blockedModels: [{ match }] });
    return config.routeRefusal(provider, model, box.env);
  };
  for (const [match, provider, model] of [
    ["acme/model-x", "acme", "model-x"],
    ["acme/*-mini", "acme", "model-mini"],
    ["acme/*", "acme", "anything/at-all"],
    ["acme/*", "acme", ""],
    ["ACME/Model-X", "acme", "model-x"],
    ["acme/model-x", "ACME", "MODEL-X"],
    ["model-x", "acme", "model-x"],
    ["acme/model-x", "openai-chat", "acme/model-x"],
    ["agy/*", "antigravity", "model-x"],
    ["claude-code/*", "claude", "model-x"],
    ["acme/model-x", " acme ", " model-x "],
  ]) assert.match(why(match, provider, model), /is blocked \(blockedModels in /, `${match} should block ${provider}/${model}`);
  for (const [match, provider, model] of [
    ["acme/model-x", "acme", "model-x2"],
    ["acme/model-x", "acme2", "model-x"],
    ["acme/*-mini", "acme", "model-minimal"],
    ["acme/*", "acme-two", "model-x"],
    ["model-x", "acme", "big-model-x"],
    ["acme/model.x", "acme", "model-x"],
  ]) assert.equal(why(match, provider, model), "", `${match} should not block ${provider}/${model}`);

  box.setConfig({ blockedModels: [{ match: "nothing" }, BAN] });
  assert.equal(config.routeRefusal("openai-chat", BLOCKED, box.env),
    `openai-chat/${BLOCKED} is blocked: ${BAN.reason} (blockedModels in ${box.path})`);
});

for (const [name, cli, skip] of CLIS) {
  const flags = (url, model = BLOCKED) => ["--provider", "openai-chat", "--model", model, "--base-url", url];
  const refused = (res, box, model = BLOCKED) => {
    assert.equal(res.code, 1, `exit code; stderr: ${res.err}`);
    assert.ok(res.err.includes(`openai-chat/${model} is blocked: ${BAN.reason} (blockedModels in ${box.path})`), res.err);
  };

  test(`${name}: a blocked route is refused from flags, environment and config, with no request`, { skip }, async (t) => {
    const mock = await mockModel(t);
    const box = sandbox({ blockedModels: [BAN] });
    refused(await run(cli, [...flags(mock.url), "-p", "hi"], box.env, box.dir), box);
    const env = { ...box.env, GAUSS_PROVIDER: "openai-chat", GAUSS_MODEL: BLOCKED, GAUSS_BASE_URL: mock.url };
    refused(await run(cli, ["-p", "hi"], env, box.dir), box);
    box.setConfig({ blockedModels: [BAN], provider: "openai-chat", model: BLOCKED, baseUrl: mock.url });
    refused(await run(cli, ["-p", "hi"], box.env, box.dir), box);
    assert.equal(mock.bodies.length, 0);
    const ok = await run(cli, [...flags(mock.url, "acme/model-minimal"), "-p", "hi"], box.env, box.dir);
    assert.equal(ok.code, 0, ok.err);
    assert.deepEqual(mock.models(), ["acme/model-minimal"]);
  });

  test(`${name}: a saved session cannot be resumed on a route banned since`, { skip }, async (t) => {
    const mock = await mockModel(t);
    const route = { provider: "openai-chat", model: BLOCKED, baseUrl: mock.url };
    const box = sandbox(route);
    const first = await run(cli, ["--session-id", "s1", "-p", "hi"], box.env, box.dir);
    assert.equal(first.code, 0, first.err);
    box.setConfig({ ...route, blockedModels: [BAN] });
    refused(await run(cli, ["--resume", "s1", "-p", "again"], box.env, box.dir), box);
    refused(await run(cli, ["--continue", "-p", "again"], box.env, box.dir), box);
    assert.equal(mock.bodies.length, 1);
  });

  test(`${name}: a provider-wide ban starts no child process`, { skip }, async () => {
    const box = sandbox({ blockedModels: [{ match: "claude-code/*", reason: BAN.reason }] });
    const marker = join(box.dir, "started");
    const fake = join(box.dir, "claude");
    writeFileSync(fake, `#!/bin/sh\n: > '${marker}'\n`, { mode: 0o755 });
    const env = { ...box.env, GAUSS_CLAUDE_BIN: fake, PATH: `${box.dir}:${box.env.PATH}` };
    const res = await run(cli, ["--provider", "claude-code", "--model", "model-x", "-p", "hi"], env, box.dir);
    assert.equal(res.code, 1, res.err);
    assert.ok(res.err.includes(`claude-code/model-x is blocked: ${BAN.reason}`), res.err);
    assert.equal(existsSync(marker), false);
  });

  test(`${name}: a ban holds for every name of the provider`, { skip }, async () => {
    const box = sandbox();
    for (const [match, provider] of [
      ["agy/*", "antigravity"], ["antigravity/*", "antigravity"], ["antigravity/*", "agy"], ["openai/*", "openai-codex"], ["OpenAI-Codex/*", "openai"],
      ["claude/*", "claude-code"], ["openai-compatible/*", "openai-chat"],
    ]) {
      box.setConfig({ blockedModels: [{ match }] });
      const res = await run(cli, ["--provider", provider, "--model", "model-x", "-p", "hi"], box.env, box.dir);
      assert.equal(res.code, 1, `${match}, ${provider}: ${res.err}`);
      assert.match(res.err, /model-x is blocked/, `${match}, ${provider}`);
    }
  });

  test(`${name}: provider/model on the command line wins over a banned default; a gateway gets the whole name`, { skip }, async (t) => {
    const mock = await mockModel(t);
    const box = sandbox({ provider: "anthropic", model: "model-old", blockedModels: [{ match: "anthropic/*" }] });
    const one = await run(cli, ["-m", `openai-chat/${ALLOWED}`, "--base-url", mock.url, "-p", "hi"], box.env, box.dir);
    assert.equal(one.code, 0, one.err);
    const two = await run(cli, ["--provider", "openai-chat", "-m", "openai/model-x", "--base-url", mock.url, "-p", "hi"], box.env, box.dir);
    assert.equal(two.code, 0, two.err);
    // A wrapper names provider and model, and its user another model behind it.
    const three = await run(cli, ["-m", "openai-chat/model-w", "-m", "model-x", "--base-url", mock.url, "-p", "hi"], box.env, box.dir);
    assert.equal(three.code, 0, three.err);
    assert.deepEqual(mock.models(), [ALLOWED, "openai/model-x", "model-x"]);
  });

  test(`${name}: a wrong shape refuses by name, and an absent key changes nothing`, { skip }, async (t) => {
    const mock = await mockModel(t);
    const box = sandbox({});
    const ok = await run(cli, [...flags(mock.url), "-p", "hi"], box.env, box.dir);
    assert.equal(ok.code, 0, ok.err);
    for (const bad of [
      { blockedModels: "acme/*" }, { blockedModels: {} }, { blockedModels: null }, { blockedModels: ["acme/*"] },
      { blockedModels: [{ reason: "r" }] }, { blockedModels: [{ match: 7 }] }, { blockedModels: [{ match: "" }] },
      { blockedModels: [{ match: "a", reason: 7 }] }, { blockedModels: [BAN, {}] },
      `{"blockedModels": [{"match": "acme/*"},]}`,
    ]) {
      box.setConfig(bad);
      const res = await run(cli, [...flags(mock.url, ALLOWED), "-p", "hi"], box.env, box.dir);
      assert.equal(res.code, 1, `${JSON.stringify(bad)}: ${res.err}`);
      assert.ok(res.err.includes(`blockedModels in ${box.path} must be a list`), res.err);
    }
    assert.equal(mock.bodies.length, 1);
  });
}

const PAIR = [{ label: "good", task: "t", model: ALLOWED }, { label: "bad", task: "t", model: BLOCKED }];
const toolText = (mock) => mock.bodies.flatMap((b) => b.messages).filter((m) => m.role === "tool").map((m) => JSON.stringify(m.content)).join("\n");

test("native: one blocked task in a usap call starts no worker", { skip: CLIS[1][2] }, async (t) => {
  const mock = await mockModel(t, PAIR);
  const box = sandbox({ blockedModels: [BAN] });
  const res = await run([NATIVE], ["--provider", "openai-chat", "--model", "acme/model-lead", "--base-url", mock.url, "-p", "go"], box.env, box.dir);
  assert.equal(res.code, 0, res.err);
  assert.deepEqual(mock.models(), ["acme/model-lead", "acme/model-lead"]);
  assert.match(toolText(mock), /worker 'bad': openai-chat\/acme\/model-mini is blocked: No plan left.*No worker was started/);
});

test("native: a worker process refuses its own route", { skip: CLIS[1][2] }, async (t) => {
  const mock = await mockModel(t);
  const box = sandbox({ blockedModels: [BAN] });
  const env = { ...box.env, GAUSS_WORKER: "1", GAUSS_PARENT_PID: String(process.pid) };
  const res = await run([NATIVE], ["--json", "--no-persist", "--provider", "openai-chat", "--model", BLOCKED, "--base-url", mock.url, "--prompt", "t"], env, box.dir);
  assert.equal(res.code, 1);
  assert.ok(res.err.includes(`openai-chat/${BLOCKED} is blocked`), res.err);
  assert.equal(mock.bodies.length, 0);
});

test("node: the terminal session refuses a switch and a usap call with a blocked task", async (t) => {
  const mock = await mockModel(t, PAIR);
  const box = sandbox({ blockedModels: [BAN] });
  const opts = { provider: "openai-chat", baseUrl: mock.url };
  const provider = createProvider("openai-chat", { env: box.env, baseUrl: mock.url });
  const agent = new GaussAgent({ provider, model: "acme/model-lead", cwd: box.dir, persistSession: false, env: box.env });
  const vt = new VirtualTerm(200, 60);
  const { input, output } = makeTtyPair(vt);
  const done = runInteractive({ agent, opts, input, output, env: box.env });
  const shown = () => vt.allLines().join("\n");
  const seen = async (text) => {
    for (let i = 0; i < 250 && !shown().includes(text); i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(shown().includes(text), `never showed ${text}:\n${shown()}`);
  };
  try {
    input.write(`/model openai-chat ${BLOCKED}\r`);
    await seen("is blocked: No plan left");
    assert.equal(agent.model, "acme/model-lead");
    assert.equal(agent.provider, provider);
    input.write("run parallel usap workers\r");
    await seen("mock answer");
    assert.deepEqual(mock.models(), ["acme/model-lead", "acme/model-lead"]);
    assert.match(toolText(mock), /worker .*bad.*is blocked: No plan left.*No worker was started/);
  } finally {
    input.write("\x03\x03\x03");
    await done;
  }
});

// Drives the native full-screen session through a real terminal.
const DRIVER = `
import os, pty, select, sys, time
pid, fd = pty.fork()
if pid == 0:
    os.execv(sys.argv[1], sys.argv[1:])
seen = b""
def wait(text, start):
    end = time.time() + 20
    global seen
    while text.encode() not in seen[start:]:
        if time.time() > end or not select.select([fd], [], [], 0.2)[0]:
            if time.time() > end:
                sys.stdout.buffer.write(seen); sys.exit(3)
            continue
        seen += os.read(fd, 65536)
def send(line, expect):
    start = len(seen)
    os.write(fd, line.encode()); time.sleep(0.3); os.write(fd, b"\\r")
    wait(expect, start)
wait("model-lead", 0)
send("/model openai-chat ${BLOCKED} high", "is blocked: ")
send("/model", "Current route: openai-chat / acme/model-lead")
send("/model ${ALLOWED}", "Switched to openai-chat / ${ALLOWED}")
os.write(fd, b"/quit\\r")
try:
    while os.read(fd, 65536): pass
except OSError:
    pass
sys.stdout.buffer.write(seen)
`;

test("native: a refused switch in the terminal keeps the route", { skip: CLIS[1][2] || (spawnSync("python3", ["--version"]).status !== 0 && "python3 drives the terminal") }, async (t) => {
  const mock = await mockModel(t);
  const box = sandbox({ blockedModels: [BAN] });
  const env = { ...box.env, TERM: "xterm-256color", COLUMNS: "200", LINES: "50", NO_COLOR: "1" };
  const res = await run(["python3", "-I", "-c", DRIVER], [NATIVE, "--provider", "openai-chat", "--model", "acme/model-lead", "--base-url", mock.url], env, box.dir);
  assert.equal(res.code, 0, res.out.slice(-2000) + res.err);
  assert.ok(res.out.includes(BAN.reason));
  assert.equal(mock.bodies.length, 0);
});
