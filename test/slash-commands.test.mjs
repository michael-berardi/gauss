import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout as wait } from "node:timers/promises";
import { gaussCacheDir, gaussConfigDir, gaussDataDir } from "../src/config.js";
import { GaussAgent } from "../src/agent.js";
import { runInteractive } from "../src/interactive.js";
import { runCli } from "../src/cli.js";
import { authFile, readChatGptCredential } from "../src/providers/chatgpt-auth.js";
import { SLASH_COMMANDS } from "../src/tui/app.js";
import { VirtualTerm, makeTtyPair } from "./vterm.mjs";

function makeEnv(t) {
  const dir = mkdtempSync(join(tmpdir(), "gauss-slash-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = {
    HOME: dir,
    NO_COLOR: "1",
    GAUSS_DATA_DIR: join(dir, "data"),
    GAUSS_CONFIG_DIR: join(dir, "config"),
    PI_CODING_AGENT_DIR: join(dir, "pi-agent"),
  };
  return { dir, env };
}

function makeFakeProvider(replies = ["hello from model"]) {
  let idx = 0;
  let closes = 0;
  return {
    name: "fake",
    stateful: true,
    get closes() { return closes; },
    async close() { closes += 1; },
    async complete({ onDelta }) {
      const text = replies[Math.min(idx++, replies.length - 1)];
      onDelta?.({ kind: "text", text });
      return {
        content: [{ type: "thinking", thinking: "internal" }, { type: "text", text }],
        usage: { input: 120, output: 30, cacheRead: 40, cacheWrite: 0 },
      };
    },
  };
}

async function runCommands({ agent, env, commands, opts = {}, copyClipboard }) {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = "";
  output.on("data", (d) => { text += d; });
  const done = runInteractive({ agent, opts, input, output, env, copyClipboard });
  input.end(commands.join("\n") + "\n");
  await done;
  return text;
}

test("/help lists all essential slash commands including /new, /resume, /thinking, /logout, /session, /copy", async (t) => {
  const { dir, env } = makeEnv(t);
  const agent = new GaussAgent({ provider: makeFakeProvider(), model: "demo", cwd: dir, persistSession: false, env });
  const out = await runCommands({ agent, env, commands: ["/help"] });
  for (const cmd of ["/new", "/resume", "/model", "/thinking", "/login", "/logout", "/session", "/context", "/compact", "/copy", "/undo", "/export", "/clear", "/quit"]) {
    assert.ok(SLASH_COMMANDS.some(([c]) => c === cmd), `${cmd} should be in SLASH_COMMANDS`);
    assert.ok(out.includes(cmd), `/help output should include ${cmd}`);
  }
});

test("/new starts a fresh session, preserves the previous session on disk, and resets usage and stateful provider", async (t) => {
  const { dir, env } = makeEnv(t);
  const provider = makeFakeProvider(["first reply", "second reply"]);
  const agent = new GaussAgent({ provider, model: "demo", cwd: dir, persistSession: true, env });
  const firstId = agent.sessionId;
  const firstDir = agent.sessionDir;

  const out = await runCommands({ agent, env, commands: ["hi there", "/new", "/session"] });
  assert.notEqual(agent.sessionId, firstId, "sessionId should change on /new");
  assert.match(out, new RegExp(`started new session ${agent.sessionId}`));
  assert.equal(agent.transcript.messages.length, 0);
  assert.equal(agent.usage.input, 0);
  assert.equal(agent.lastContextTokens, 0);
  assert.ok(provider.closes >= 1, "stateful provider should close on /new");

  // Previous session remains intact on disk.
  const oldTranscript = JSON.parse(readFileSync(join(firstDir, "transcript.json"), "utf8"));
  const oldMsgs = Array.isArray(oldTranscript) ? oldTranscript : oldTranscript.messages;
  assert.ok(oldMsgs.length >= 2, "previous session transcript must be preserved on disk");
  assert.ok(existsSync(join(firstDir, "meta.json")));
});

test("/resume switches back to a saved session by exact id, unique prefix, or interactive picker", async (t) => {
  const { dir, env } = makeEnv(t);
  const provider = makeFakeProvider(["alpha reply", "beta reply"]);
  const agent = new GaussAgent({ provider, model: "demo", cwd: dir, persistSession: true, env });
  const firstId = agent.sessionId;

  // Create two distinct saved sessions.
  await runCommands({ agent, env, commands: ["first turn", "/new", "second turn"] });
  const secondId = agent.sessionId;
  assert.notEqual(secondId, firstId);
  assert.equal(agent.transcript.messages.length, 2);

  // Resume the first session by exact ID.
  let out = await runCommands({ agent, env, commands: [`/resume ${firstId}`] });
  assert.equal(agent.sessionId, firstId);
  assert.match(out, new RegExp(`resumed ${firstId} \\(2 msgs\\)`));
  assert.equal(agent.transcript.messages.length, 2);

  // Resume the second session via unique prefix.
  const suffix = secondId.slice(-8);
  const prefix = secondId.slice(0, secondId.indexOf("-") + 5);
  const uniqueArg = firstId.startsWith(prefix) ? secondId : prefix;
  out = await runCommands({ agent, env, commands: [`/resume ${uniqueArg}`, `/resume ${secondId}`] });
  assert.equal(agent.sessionId, secondId);
  assert.match(out, new RegExp(`resumed ${secondId}`));
  assert.match(out, new RegExp(`already on session ${secondId}`));
  void suffix;

  // Missing session fails cleanly without altering the current session.
  out = await runCommands({ agent, env, commands: ["/resume 20990101000000-deadbeef"] });
  assert.match(out, /session not found/i);
  assert.equal(agent.sessionId, secondId);

  // Interactive picker with `/resume` (no argument) in a live TTY.
  const vt = new VirtualTerm(120, 30);
  const { input, output } = makeTtyPair(vt);
  const done = runInteractive({ agent, opts: {}, input, output, env });
  try {
    input.write("/resume\r");
    for (let i = 0; i < 100 && !/Resume session/.test(vt.raw); i++) await wait(20);
    assert.match(vt.raw, /Resume session/);
    // Filter to firstId and press Enter.
    input.write(firstId + "\r");
    for (let i = 0; i < 100 && agent.sessionId !== firstId; i++) await wait(20);
    assert.equal(agent.sessionId, firstId);
  } finally {
    input.write("\x03\x03\x03");
    await done;
  }
});

test("/resume warns cleanly when --no-session is active", async (t) => {
  const { dir, env } = makeEnv(t);
  const agent = new GaussAgent({ provider: makeFakeProvider(), model: "demo", cwd: dir, persistSession: false, env });
  const out = await runCommands({ agent, env, commands: ["/resume"] });
  assert.match(out, /persistence is disabled/i);
});

test("/thinking and /effort update effort directly, reject invalid levels, and support the interactive picker", async (t) => {
  const { dir, env } = makeEnv(t);
  const agent = new GaussAgent({ provider: makeFakeProvider(), model: "demo", cwd: dir, persistSession: true, env });

  const out = await runCommands({
    agent,
    env,
    commands: ["/thinking high", "/effort medium", "/thinking off", "/effort none", "/thinking bogus"],
  });
  assert.match(out, /thinking: high/);
  assert.match(out, /thinking: medium/);
  assert.match(out, /thinking: off/);
  assert.match(out, /Unknown thinking level "bogus"/);
  assert.equal(agent.effort, "");

  // Interactive picker via `/thinking` with no argument.
  const vt = new VirtualTerm(100, 30);
  const { input, output } = makeTtyPair(vt);
  const done = runInteractive({ agent, opts: {}, input, output, env });
  try {
    input.write("/thinking\r");
    for (let i = 0; i < 100 && !/Thinking effort/.test(vt.raw); i++) await wait(20);
    assert.match(vt.raw, /Thinking effort/);
    input.write("xhigh\r");
    for (let i = 0; i < 100 && agent.effort !== "xhigh"; i++) await wait(20);
    assert.equal(agent.effort, "xhigh");
    const meta = JSON.parse(readFileSync(agent.metaFile, "utf8"));
    assert.equal(meta.effort, "xhigh");
  } finally {
    input.write("\x03\x03\x03");
    await done;
  }
});

test("/copy copies the last assistant text (excluding thinking blocks) and handles empty or failing clipboard", async (t) => {
  const { dir, env } = makeEnv(t);
  const copied = [];
  const agent = new GaussAgent({ provider: makeFakeProvider(["Final answer line 1\nline 2"]), model: "demo", cwd: dir, persistSession: false, env });

  // Before any reply.
  let out = await runCommands({ agent, env, commands: ["/copy"], copyClipboard: (text) => { copied.push(text); return { ok: true }; } });
  assert.match(out, /No assistant reply to copy/i);
  assert.equal(copied.length, 0);

  // After a reply.
  out = await runCommands({ agent, env, commands: ["say hi", "/copy"], copyClipboard: (text) => { copied.push(text); return { ok: true }; } });
  assert.equal(copied.length, 1);
  assert.equal(copied[0], "Final answer line 1\nline 2");
  assert.match(out, /copied last reply \(26 chars\)/);

  // Clipboard error reported cleanly.
  out = await runCommands({ agent, env, commands: ["/copy"], copyClipboard: () => ({ ok: false, reason: "no clipboard tool found" }) });
  assert.match(out, /Could not copy to clipboard: no clipboard tool found/);
});

test("/session prints session id, cwd, model, messages, context, usage, and transcript path", async (t) => {
  const { dir, env } = makeEnv(t);
  const agent = new GaussAgent({ provider: makeFakeProvider(["ok"]), model: "demo-model", effort: "high", cwd: dir, persistSession: true, env });
  const out = await runCommands({ agent, env, commands: ["ping", "/session"] });
  assert.match(out, new RegExp(`session:\\s+${agent.sessionId}`));
  assert.match(out, /model:\s+fake\/demo-model \(high\)/);
  assert.match(out, /messages:\s+2/);
  assert.match(out, /usage:\s+/);
  assert.match(out, /transcript:/);
});

test("/logout and `gauss logout` remove only the ChatGPT OAuth credential under lock, preserving other providers", async (t) => {
  const { dir, env } = makeEnv(t);
  const file = authFile(env);
  mkdirSync(join(dir, "pi-agent"), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify({
    openai: { type: "oauth", access: "tok-123", refresh: "ref-123", expires: Date.now() + 3600_000 },
    other: { type: "api_key", key: "keep-me" },
  }, null, 2), { mode: 0o600 });

  assert.ok(readChatGptCredential(env));
  const agent = new GaussAgent({ provider: makeFakeProvider(), model: "demo", cwd: dir, persistSession: false, env });
  const out = await runCommands({ agent, env, commands: ["/logout chatgpt", "/logout chatgpt", "/logout claude", "/logout gemini"] });
  assert.match(out, /Signed out of ChatGPT\./);
  assert.match(out, /Not signed in to ChatGPT\./);
  assert.match(out, /Claude Code login/);
  assert.match(out, /Antigravity CLI login/);
  assert.equal(readChatGptCredential(env), null);
  const remaining = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(remaining, { other: { type: "api_key", key: "keep-me" } });

  // Also test `gauss logout` CLI subcommand.
  writeFileSync(file, JSON.stringify({
    openai: { type: "oauth", access: "tok-456", refresh: "ref-456", expires: Date.now() + 3600_000 },
    other: { type: "api_key", key: "still-here" },
  }, null, 2), { mode: 0o600 });
  const code = await runCli(["logout"], { env });
  assert.equal(code, 0);
  assert.equal(readChatGptCredential(env), null);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { other: { type: "api_key", key: "still-here" } });
});

test("/resume picker shows prompt previews (stripping [env] header), skips empty sessions, never collides label into detail, and shows last exchange on resume", async (t) => {
  const { dir, env } = makeEnv(t);
  const provider = makeFakeProvider(["Calculator answer here", "Auth answer here"]);
  const agent = new GaussAgent({ provider, model: "demo", cwd: dir, persistSession: true, env });
  const firstId = agent.sessionId;

  // Turn 1 in session 1, /new (session 2 with a turn), /new (session 3 left empty).
  await runCommands({ agent, env, commands: ["Build a calculator app", "/new", "Refactor auth flow", "/new"] });
  const emptyId = agent.sessionId;
  assert.equal(agent.transcript.messages.length, 0);

  const vt = new VirtualTerm(120, 30);
  const { input, output } = makeTtyPair(vt);
  const done = runInteractive({ agent, opts: {}, input, output, env });
  try {
    input.write("/resume\r");
    for (let i = 0; i < 100 && !/Resume session/.test(vt.raw); i++) await wait(20);
    assert.match(vt.raw, /Build a calculator app/);
    assert.match(vt.raw, /Refactor auth flow/);
    assert.doesNotMatch(vt.raw, /\[env cwd=/, "workspace header must not leak into /resume preview");
    assert.doesNotMatch(vt.raw, new RegExp(emptyId), "empty 0-msg session should be hidden from /resume picker when non-empty sessions exist");
    // Filter by prompt text ("calculator") and press Enter!
    input.write("calculator\r");
    for (let i = 0; i < 100 && agent.sessionId !== firstId; i++) await wait(20);
    assert.equal(agent.sessionId, firstId);
    for (let i = 0; i < 50 && !/last reply:/.test(vt.raw); i++) await wait(20);
    assert.match(vt.raw, /last prompt: Build a calculator app/);
    assert.match(vt.raw, /last reply:\s+Calculator answer here/);
    assert.ok(agent.lastCachedPct > 0, "lastCachedPct should be restored from meta.json on /resume");
  } finally {
    input.write("\x03\x03\x03");
    await done;
  }
});

test("slash commands accept mixed/uppercase input and '/' suggestions note hidden commands", async (t) => {
  const { dir, env } = makeEnv(t);
  const agent = new GaussAgent({ provider: makeFakeProvider(["ok"]), model: "demo", cwd: dir, persistSession: false, env });
  const out = await runCommands({ agent, env, commands: ["/Thinking HIGH", "/NEW", "/Session"] });
  assert.match(out, /thinking: high/);
  assert.match(out, /started new session/);
  assert.match(out, /model:\s+fake\/demo \(high\)/);

  const vt = new VirtualTerm(100, 30);
  const { input, output } = makeTtyPair(vt);
  const done = runInteractive({ agent, opts: {}, input, output, env });
  try {
    input.write("/");
    for (let i = 0; i < 50 && !/more \(type to filter/.test(vt.raw); i++) await wait(20);
    assert.match(vt.raw, /… \d+ more \(type to filter or \/help\)/);
  } finally {
    input.write("\x03\x03\x03");
    await done;
  }
});

test("config directories respect env.HOME and /thinking respects live provider.offeredEfforts", async (t) => {
  const fakeHome = mkdtempSync(join(tmpdir(), "gauss-home-"));
  t.after(() => rmSync(fakeHome, { recursive: true, force: true }));
  const minimalEnv = { HOME: fakeHome };
  assert.equal(gaussConfigDir(minimalEnv), join(fakeHome, ".config", "gauss"));
  assert.equal(gaussCacheDir(minimalEnv), join(fakeHome, ".cache", "gauss"));
  assert.equal(gaussDataDir(minimalEnv), join(fakeHome, ".local", "share", "gauss"));

  const provider = { ...makeFakeProvider(["ok"]), offeredEfforts: ["low", "medium", "high"] };
  const agent = new GaussAgent({ provider, model: "demo", effort: "medium", cwd: fakeHome, persistSession: false, env: minimalEnv });
  const out = await runCommands({ agent, env: minimalEnv, commands: ["/thinking max", "/thinking high"] });
  assert.match(out, /not offered by demo.*off, low, medium, high/i);
  assert.match(out, /thinking: high/);
  assert.equal(agent.effort, "high");
});

test("TUI renders update banner above the prompt band and /update skip dismisses it cleanly", async (t) => {
  const { dir, env } = makeEnv(t);
  const agent = new GaussAgent({ provider: makeFakeProvider(["ok"]), model: "demo", cwd: dir, persistSession: false, env });
  const vt = new VirtualTerm(110, 30);
  const { input, output } = makeTtyPair(vt);
  const updateCheck = Promise.resolve({
    ok: true,
    current: "0.7.0",
    latest: "9.9.9",
    available: true,
    notes: "Bug fixes",
  });
  const done = runInteractive({ agent, opts: {}, input, output, env, updateCheck });
  try {
    for (let i = 0; i < 100 && !/Update available: Gauss 9\.9\.9/.test(vt.screenLines().join("\n")); i++) await wait(20);
    const frame = vt.screenLines().join("\n");
    const bannerIdx = frame.indexOf("Update available: Gauss 9.9.9");
    const composerIdx = frame.indexOf("╰─");
    assert.ok(bannerIdx >= 0, `expected update banner in TUI frame:\n${frame}`);
    assert.ok(composerIdx > bannerIdx, "update banner must appear above the prompt composer");
    assert.match(frame, /you have 0\.7\.0/);

    input.write("/update skip\r");
    for (let i = 0; i < 100 && !/Skipped Gauss 9\.9\.9/.test(vt.allLines().join("\n")); i++) await wait(20);
    const afterSkip = vt.screenLines().join("\n");
    assert.doesNotMatch(afterSkip, /Update available: Gauss 9\.9\.9/, "banner clears after /update skip");
    const cfg = JSON.parse(readFileSync(join(dir, "config", "config.json"), "utf8"));
    assert.equal(cfg.updates.skippedVersion, "9.9.9");
  } finally {
    input.write("\x03\x03\x03");
    const outcome = await done;
    assert.equal(outcome.suppressExitNotice, true);
  }
});

test("live TTY /new and /clear wipe previous conversation from viewport, reset usage/context, and redraw fresh header", async (t) => {
  const { dir, env } = makeEnv(t);
  const provider = makeFakeProvider(["UNIQUE_OLD_ASSISTANT_MARKER_8812", "SECOND_SESSION_REPLY_4421"]);
  const agent = new GaussAgent({ provider, model: "demo", cwd: dir, persistSession: true, env });
  const firstId = agent.sessionId;
  const vt = new VirtualTerm(100, 28);
  const { input, output } = makeTtyPair(vt);
  const done = runInteractive({ agent, opts: {}, input, output, env });
  try {
    input.write("UNIQUE_OLD_USER_PROMPT_7711\r");
    for (let i = 0; i < 100 && !/UNIQUE_OLD_ASSISTANT_MARKER_8812/.test(vt.screenLines().join("\n")); i++) await wait(20);
    assert.match(vt.screenLines().join("\n"), /UNIQUE_OLD_ASSISTANT_MARKER_8812/);
    assert.ok(agent.usage.input > 0);
    assert.ok(agent.lastContextTokens > 0);

    // /new must clear viewport & scrollback, show fresh GAUSS header, and reset usage/context
    input.write("/new\r");
    for (let i = 0; i < 100 && agent.sessionId === firstId; i++) await wait(20);
    for (let i = 0; i < 100 && !new RegExp(`started new session ${agent.sessionId}`).test(vt.screenLines().join("\n")); i++) await wait(20);
    const afterNew = vt.screenLines().join("\n");
    assert.doesNotMatch(afterNew, /UNIQUE_OLD_USER_PROMPT_7711/, "/new must clear prior user message from screen");
    assert.doesNotMatch(afterNew, /UNIQUE_OLD_ASSISTANT_MARKER_8812/, "/new must clear prior assistant reply from screen");
    assert.match(afterNew, /GAUSS/, "/new must redraw fresh GAUSS header");
    assert.match(afterNew, /◫ 0%/, "/new must reset context bar to 0%");
    assert.match(vt.raw, /\x1b\[3J/, "/new must clear terminal scrollback");
    assert.equal(agent.usage.input, 0);
    assert.equal(agent.usage.cacheRead, 0);
    assert.equal(agent.lastContextTokens, 0);

    // Send a turn in the new session, then run /clear
    input.write("TEMP_MSG_BEFORE_CLEAR_9911\r");
    for (let i = 0; i < 100 && !/SECOND_SESSION_REPLY_4421/.test(vt.screenLines().join("\n")); i++) await wait(20);
    assert.ok(agent.usage.input > 0);

    input.write("/clear\r");
    for (let i = 0; i < 100 && !/conversation cleared/.test(vt.screenLines().join("\n")); i++) await wait(20);
    const afterClear = vt.screenLines().join("\n");
    assert.doesNotMatch(afterClear, /TEMP_MSG_BEFORE_CLEAR_9911/, "/clear must clear prior user message from screen");
    assert.doesNotMatch(afterClear, /SECOND_SESSION_REPLY_4421/, "/clear must clear prior assistant reply from screen");
    assert.match(afterClear, /GAUSS/, "/clear must redraw fresh GAUSS header");
    assert.equal(agent.transcript.messages.length, 0);
    assert.equal(agent.usage.input, 0, "/clear must reset usage.input");
    assert.equal(agent.usage.cacheRead, 0, "/clear must reset usage.cacheRead");
    assert.equal(agent.lastContextTokens, 0, "/clear must reset lastContextTokens");
  } finally {
    input.write("\x03\x03\x03");
    await done;
  }
});

test("/compact works on text-heavy stateful sessions, updates context tokens, and /export, /context, /copy, /model provider/model, unknown cmd work", async (t) => {
  const { dir, env } = makeEnv(t);
  const longBlock = "OAuth2 token refresh lock detail ".repeat(80);
  const provider = makeFakeProvider([longBlock, longBlock, longBlock, "FINAL_COPY_TARGET"]);
  const agent = new GaussAgent({ provider, model: "demo", cwd: dir, persistSession: true, env });
  let copied = "";
  const exportWithSpace = join(dir, "my chat export.md");
  const badExport = join(dir, "no-such-subdir-999", "out.md");

  const out = await runCommands({
    agent,
    env,
    copyClipboard: (txt) => { copied = txt; return { ok: true }; },
    commands: [
      "turn one " + longBlock,
      "turn two " + longBlock,
      "turn three " + longBlock,
      "turn four short",
      "/copy",
      "/context",
      "/session",
      "/compact",
      `/export ${exportWithSpace}`,
      `/export ${badExport}`,
      "/undo",
      "/boguscmd",
    ],
  });

  assert.equal(copied, "FINAL_COPY_TARGET", "/copy should copy last assistant text");
  assert.match(out, /copied last reply/);
  assert.match(out, /% cached/);
  assert.match(out, /compacted \d+ item\(s\)/, "/compact should fold text-heavy multi-turn session via Stage 2 UltraCompress");
  assert.ok(agent.lastContextTokens > 0 && agent.lastContextTokens < 4000, `/compact should update lastContextTokens on stateful provider, got ${agent.lastContextTokens}`);
  assert.equal(agent.lastCachedPct, 0, "/compact should reset lastCachedPct after stateful provider reset");
  assert.ok(existsSync(exportWithSpace), "/export should handle paths with spaces");
  assert.match(out, /Could not export to/, "/export should warn gracefully on unwritable path");
  assert.match(out, /Unknown command: \/boguscmd/);
});
