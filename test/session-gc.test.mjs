import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GaussAgent } from "../src/agent.js";
import { runBashTool } from "../src/tool-bash.js";
import {
  runSessionGc, sessionGcStampPath, sessionTtlMs, sweepSessions, sweepTempDirs, DEFAULT_SESSION_TTL_DAYS,
} from "../src/session-gc.js";

const DAY = 24 * 60 * 60 * 1000;

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "gauss-gc-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A dead pid: a child that has already exited. */
async function deadPid() {
  const c = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await new Promise((r) => c.on("exit", r));
  return c.pid;
}

function ageTree(path, ms) {
  const when = new Date(ms);
  const walk = (p) => {
    try {
      for (const name of readdirSync(p)) walk(join(p, name));
    } catch { /* a file */ }
    utimesSync(p, when, when);
  };
  walk(path);
}

function makeSession(root, id, { pid, messages = 1, out = true, ageMs = 0, now = Date.now() } = {}) {
  const dir = join(root, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "meta.json"), JSON.stringify({ sessionId: id, ...(pid ? { pid } : {}) }));
  writeFileSync(join(dir, "transcript.json"), JSON.stringify({ version: 1, messages: Array.from({ length: messages }, () => ({ role: "user", content: "hi" })) }));
  if (out) {
    mkdirSync(join(dir, "out"));
    writeFileSync(join(dir, "out", "t001_c0.txt"), "x".repeat(5000));
  }
  if (ageMs) ageTree(dir, now - ageMs);
  return dir;
}

test("GAUSS_SESSION_TTL_DAYS: default 14 days, 0 turns cleanup off", () => {
  assert.equal(sessionTtlMs({}), DEFAULT_SESSION_TTL_DAYS * DAY);
  assert.equal(sessionTtlMs({ GAUSS_SESSION_TTL_DAYS: "3" }), 3 * DAY);
  assert.equal(sessionTtlMs({ GAUSS_SESSION_TTL_DAYS: "0" }), 0);
  assert.equal(sessionTtlMs({ GAUSS_SESSION_TTL_DAYS: "nonsense" }), DEFAULT_SESSION_TTL_DAYS * DAY);
});

test("inactive sessions lose their saved output; live, current and recent sessions are untouched", async (t) => {
  const root = scratch(t);
  const now = Date.now();
  const dead = await deadPid();
  const old = makeSession(root, "old", { pid: dead, ageMs: 20 * DAY, now });
  const live = makeSession(root, "live", { pid: process.pid, ageMs: 20 * DAY, now });
  const current = makeSession(root, "current", { pid: dead, ageMs: 20 * DAY, now });
  const recent = makeSession(root, "recent", { pid: dead, ageMs: 2 * DAY, now });
  const empty = makeSession(root, "empty", { pid: dead, messages: 0, ageMs: 20 * DAY, now });
  const r = await sweepSessions({ root, now, ttlMs: 14 * DAY, currentSessionDir: current });
  assert.equal(existsSync(join(old, "out")), false, "old session's out/ removed");
  assert.equal(existsSync(join(old, "transcript.json")), true, "its conversation is kept");
  assert.equal(existsSync(join(live, "out", "t001_c0.txt")), true, "a session owned by a live process is never touched");
  assert.equal(existsSync(join(current, "out", "t001_c0.txt")), true, "the current session is never touched");
  assert.equal(existsSync(join(recent, "out", "t001_c0.txt")), true, "a recent session is kept");
  assert.equal(existsSync(empty), false, "an old session with no conversation is removed whole");
  assert.equal(r.prunedOut, 1);
  assert.equal(r.removedSessions, 1);
  assert.equal(r.skippedLive, 1);
  assert.ok(r.freedBytes >= 5000);
});

test("no sweep without a kept session, when disabled, or within 6 hours of the last one", async (t) => {
  const dir = scratch(t);
  const env = { GAUSS_DATA_DIR: join(dir, "data"), GAUSS_CACHE_DIR: join(dir, "cache") };
  const root = join(dir, "data", "sessions");
  const now = Date.now();
  const old = makeSession(root, "old", { pid: await deadPid(), ageMs: 30 * DAY, now });
  const tmpRoot = join(dir, "tmp");
  mkdirSync(tmpRoot);

  assert.deepEqual(await runSessionGc({ env, now, persistSession: false, tmpRoot }), { skipped: "no-session" });
  assert.equal(existsSync(join(dir, "cache")), false, "in-memory mode writes nothing");
  assert.deepEqual(await runSessionGc({ env: { ...env, GAUSS_SESSION_TTL_DAYS: "0" }, now, tmpRoot }), { skipped: "disabled" });
  assert.equal(existsSync(join(old, "out")), true);

  const first = await runSessionGc({ env, now, tmpRoot });
  assert.equal(first.sessions.prunedOut, 1);
  assert.equal(existsSync(sessionGcStampPath(env)), true);
  assert.deepEqual(await runSessionGc({ env, now: now + 60_000, tmpRoot }), { skipped: "throttled" });
  assert.ok(!(await runSessionGc({ env, now: now + 7 * 60 * 60 * 1000, tmpRoot })).skipped);
});

test("stale gauss-out-*/gauss-agy-* temp folders go after 24h unless fresh, kept, or named by a live process", async (t) => {
  const dir = scratch(t);
  const now = Date.now();
  const mk = (name, ageMs, files = {}) => {
    const p = join(dir, name);
    mkdirSync(p);
    for (const [f, body] of Object.entries(files)) writeFileSync(join(p, f), body);
    if (ageMs) ageTree(p, now - ageMs);
    return p;
  };
  const marker = ".gauss-owner.json";
  const owned = { [marker]: JSON.stringify({ pid: await deadPid(), createdAt: now - 2 * DAY }), "t001_c0.txt": "x" };
  const staleOut = mk("gauss-out-aaaa1111", 2 * DAY, owned);
  const freshOut = mk("gauss-out-bbbb2222", 60_000, owned);
  const keptOut = mk("gauss-out-cccc3333", 2 * DAY, owned);
  const unrelated = mk("gauss-out-report", 2 * DAY, { "t001_c0.txt": "mine" });
  const live = mk("gauss-out-dddd4444", 2 * DAY, { [marker]: JSON.stringify({ pid: process.pid, createdAt: now - 2 * DAY }) });
  const malformed = mk("gauss-out-eeee5555", 2 * DAY, { [marker]: "{" });
  const unrecognized = mk("gauss-out-ffff6666", 2 * DAY, { ...owned, "important.txt": "keep" });
  const staleAgy = mk("gauss-agy-Dead01", 2 * DAY, { [`acp.log.${await deadPid()}`]: "" });
  const liveAgy = mk("gauss-agy-Live01", 2 * DAY, { [`acp.log.${process.pid}`]: "" });
  const other = mk("gauss-cc-Other1", 2 * DAY);
  const r = await sweepTempDirs({ dir, now, keep: [keptOut] });
  assert.equal(existsSync(staleOut), false);
  assert.equal(existsSync(staleAgy), false);
  for (const p of [unrelated, live, malformed, unrecognized]) assert.equal(existsSync(p), true, p);
  assert.equal(existsSync(freshOut), true);
  assert.equal(existsSync(keptOut), true);
  assert.equal(existsSync(liveAgy), true);
  assert.equal(existsSync(other), true, "only gauss-out-/gauss-agy- folders are swept");
  assert.equal(r.removed, 2);
});

test("GC keeps unverified, malformed, archived and unfamiliar session trees intact", async (t) => {
  const root = scratch(t);
  const now = Date.now();
  const pid = await deadPid();
  const cases = {
    missing: (p) => rmSync(join(p, "meta.json")),
    mismatched: (p) => writeFileSync(join(p, "meta.json"), JSON.stringify({ pid, sessionId: "other" })),
    badPid: (p) => writeFileSync(join(p, "meta.json"), JSON.stringify({ pid: 0, sessionId: "badPid" })),
    malformed: (p) => writeFileSync(join(p, "meta.json"), "{"),
    unreadable: (p) => writeFileSync(join(p, "transcript.json"), "{"),
    malformedBackup: (p) => writeFileSync(join(p, "transcript.last_good.json"), "null"),
    snapshots: (p) => mkdirSync(join(p, "snapshots")),
    snapshot: (p) => writeFileSync(join(p, ".snapshot"), "history"),
    archives: (p) => mkdirSync(join(p, "archives")),
    compressed: (p) => writeFileSync(join(p, "ultracompress-archive.jsonl"), "history"),
    unknown: (p) => writeFileSync(join(p, "notes"), "mine"),
    nested: (p) => mkdirSync(join(p, "out", "subdir")),
    foreign: (p) => writeFileSync(join(p, "out", "report.txt"), "mine"),
    symlink: (p) => symlinkSync("../meta.json", join(p, "out", "t002_c0.txt")),
  };
  for (const [id, setup] of Object.entries(cases)) {
    const p = makeSession(root, id, { pid, messages: 0 });
    setup(p);
    ageTree(p, now - 30 * DAY);
  }
  const report = await sweepSessions({ root, now });
  assert.equal(report.removedSessions, 0);
  assert.equal(report.prunedOut, 0);
  for (const id of Object.keys(cases)) assert.ok(existsSync(join(root, id, "out", "t001_c0.txt")), id);
});

test("an in-memory agent marks its temp directory only when it saves bash output", async (t) => {
  const agent = new GaussAgent({ persistSession: false, cwd: scratch(t), maxOutputChars: 10 });
  try {
    assert.equal(existsSync(agent.outDir), false);
    const result = await runBashTool({ command: "printf 'abcdefghijklmnopqrstuvwxyz'" }, agent._bashOptions());
    assert.ok(result.outPath);
    const owner = JSON.parse(readFileSync(join(agent.outDir, ".gauss-owner.json")));
    assert.equal(owner.pid, process.pid);
    assert.ok(owner.createdAt > 0 && owner.createdAt <= Date.now());
  } finally { await agent.close(); }
  assert.equal(existsSync(agent.outDir), false);
});

test("a scheduled sweep follows session switches and other sweepers see the resumed pid", async (t) => {
  const dir = scratch(t);
  const env = { GAUSS_DATA_DIR: dir, GAUSS_CACHE_DIR: join(dir, "cache") };
  const root = join(dir, "sessions");
  const now = Date.now();
  const dead = await deadPid();
  const target = makeSession(root, "resumed", { pid: dead, ageMs: 30 * DAY, now });
  const agent = new GaussAgent({ sessionId: "startup", env, cwd: dir });
  t.after(() => agent.close());
  const options = { root, now, currentSessionDir: () => agent.sessionDir };
  const inactive = makeSession(root, "inactive", { pid: dead, ageMs: 30 * DAY, now });
  assert.equal((await agent.switchSession("resumed")).ok, true);
  assert.equal(JSON.parse(readFileSync(join(target, "meta.json"))).pid, process.pid);
  ageTree(target, now - 30 * DAY);
  await sweepSessions({ ...options, isAlive: () => false });
  assert.equal(existsSync(join(inactive, "out")), false, "getter does not suppress unrelated cleanup");
  assert.ok(existsSync(join(target, "out", "t001_c0.txt")), "getter protects current directory independent of pid");
  await sweepSessions({ root, now });
  assert.ok(existsSync(join(target, "out", "t001_c0.txt")), "live pid alone protects other processes");
});
