import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runBashTool, reapProcessGroups, GaussAgent } from "../src/index.js";

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

test("detached background process stays alive during session and is reaped on reapProcessGroups", { skip: process.platform === "win32" }, async () => {
  const cwd = mkdtempSync(join(tmpdir(), "gauss-reap-"));
  const groups = new Set();
  try {
    const res = await runBashTool(
      { command: "nohup node -e \"setTimeout(()=>{},60000)\" </dev/null >/dev/null 2>&1 & echo $!" },
      { cwd, processGroups: groups },
    );
    assert.equal(res.exitCode, 0);
    const bgPid = Number(res.output.trim().split(/\s+/).pop());
    assert.ok(Number.isInteger(bgPid) && bgPid > 1, `expected numeric pid, got: ${res.output}`);
    assert.equal(pidAlive(bgPid), true, "background process should remain alive for follow-up calls during the session");
    assert.equal(groups.size, 1, "live background process group must stay tracked");

    const reaped = await reapProcessGroups(groups, { graceMs: 1000 });
    assert.equal(reaped.reaped, 1);
    assert.equal(groups.size, 0);
    // Allow brief kernel reap
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(pidAlive(bgPid), false, "detached background process must be terminated on reap");
  } finally {
    await reapProcessGroups(groups, { graceMs: 500 });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("normal short-lived bash calls auto-prune from tracked processGroups", { skip: process.platform === "win32" }, async () => {
  const cwd = mkdtempSync(join(tmpdir(), "gauss-prune-"));
  const groups = new Set();
  try {
    const res = await runBashTool({ command: "echo hi" }, { cwd, processGroups: groups });
    assert.equal(res.exitCode, 0);
    assert.equal(groups.size, 0, "exited process group should be pruned immediately");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("GAUSS_KEEP_DETACHED=1 opts out of reaping detached background processes", { skip: process.platform === "win32" }, async () => {
  const cwd = mkdtempSync(join(tmpdir(), "gauss-keep-"));
  const groups = new Set();
  let bgPid = 0;
  try {
    const res = await runBashTool(
      { command: "nohup node -e \"setTimeout(()=>{},60000)\" </dev/null >/dev/null 2>&1 & echo $!" },
      { cwd, processGroups: groups },
    );
    bgPid = Number(res.output.trim().split(/\s+/).pop());
    assert.equal(pidAlive(bgPid), true);

    const reaped = await reapProcessGroups(groups, { graceMs: 500, env: { ...process.env, GAUSS_KEEP_DETACHED: "1" } });
    assert.equal(reaped.skipped, true);
    assert.equal(reaped.reaped, 0);
    assert.equal(pidAlive(bgPid), true, "GAUSS_KEEP_DETACHED=1 must preserve background process");
  } finally {
    if (bgPid > 1) {
      try { process.kill(bgPid, "SIGKILL"); } catch { /* exited */ }
    }
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("GaussAgent.close() reaps its background jobs when the host asks (reapBackgroundJobs), and keeps them otherwise", { skip: process.platform === "win32" }, async () => {
  const cwd = mkdtempSync(join(tmpdir(), "gauss-agent-reap-"));
  try {
    const keeper = new GaussAgent({ provider: { name: "mock", async close() {} }, model: "mock", cwd, persistSession: false });
    const kept = await runBashTool({ command: "nohup node -e \"setTimeout(()=>{},60000)\" </dev/null >/dev/null 2>&1 & echo $!" }, keeper._bashOptions(undefined));
    const keptPid = Number(kept.output.trim().split(/\s+/).pop());
    await keeper.close();
    assert.equal(pidAlive(keptPid), true, "a library host's agent keeps its jobs unless it asks");
    process.kill(keptPid, "SIGKILL");
    const agent = new GaussAgent({
      provider: { name: "mock", async close() {} },
      model: "mock",
      cwd,
      persistSession: false,
      reapBackgroundJobs: true,
    });
    const res = await runBashTool(
      { command: "nohup node -e \"setTimeout(()=>{},60000)\" </dev/null >/dev/null 2>&1 & echo $!" },
      agent._bashOptions(undefined),
    );
    const bgPid = Number(res.output.trim().split(/\s+/).pop());
    assert.equal(pidAlive(bgPid), true);

    await agent.close();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(pidAlive(bgPid), false, "agent.close() must reap detached background processes");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("a reused process id is never signalled: only processes carrying this Gauss process's job marker", { skip: process.platform === "win32" }, async () => {
  const { spawn } = await import("node:child_process");
  // A process group that did not come from the bash tool (no marker), standing in for an unrelated program that got a
  // tracked id back.
  const stranger = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
  stranger.unref();
  try {
    const groups = new Set([stranger.pid]);
    const res = await reapProcessGroups(groups, { graceMs: 200 });
    assert.equal(res.reaped, 0);
    assert.equal(pidAlive(stranger.pid), true, "the unrelated process is left alone");
  } finally {
    try { process.kill(stranger.pid, "SIGKILL"); } catch { /* gone */ }
  }
});

test("with no set given, every job this process started is stopped (what the CLI calls when it exits)", { skip: process.platform === "win32" }, async () => {
  const { readFileSync } = await import("node:fs");
  const cwd = mkdtempSync(join(tmpdir(), "gauss-cli-reap-"));
  const pidFile = join(cwd, "bg.pid");
  try {
    const res = await runBashTool({ command: `nohup node -e "setTimeout(()=>{},60000)" </dev/null >/dev/null 2>&1 & echo $! > ${pidFile}` }, { cwd });
    assert.equal(res.exitCode, 0);
    const pid = Number(readFileSync(pidFile, "utf8"));
    assert.equal(pidAlive(pid), true);
    const out = await reapProcessGroups(undefined, { graceMs: 1000 });
    assert.ok(out.reaped >= 1);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(pidAlive(pid), false);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("a job started with GAUSS_KEEP_JOB=1 outlives the session", { skip: process.platform === "win32" }, async () => {
  const cwd = mkdtempSync(join(tmpdir(), "gauss-keepjob-"));
  const groups = new Set();
  let pid = 0;
  try {
    const res = await runBashTool({ command: "GAUSS_KEEP_JOB=1 nohup node -e \"setTimeout(()=>{},60000)\" </dev/null >/dev/null 2>&1 & echo $!" }, { cwd, processGroups: groups });
    pid = Number(res.output.trim().split(/\s+/).pop());
    const out = await reapProcessGroups(groups, { graceMs: 300 });
    assert.equal(out.reaped, 0);
    assert.equal(pidAlive(pid), true);
  } finally {
    if (pid > 1) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
    rmSync(cwd, { recursive: true, force: true });
  }
});
