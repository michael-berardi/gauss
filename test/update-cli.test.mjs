import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs, { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { packageVersion } from "../src/config.js";

// Exercise the published entry point from a disposable installer layout. No real
// provider, network, package manager or user configuration participates.
const current = packageVersion();
const latest = `${Number(current.split(".")[0]) + 1}.0.0`;
function fixture(t, location = ".local/share/gauss/app") {
  const home = mkdtempSync(join(tmpdir(), "gauss-update-cli-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const app = join(home, location);
  const bin = join(home, ".local/bin");
  const shim = join(bin, "gauss");
  const preload = join(home, "offline.mjs");
  const config = join(home, ".config/gauss/config.json");
  const log = join(home, ".cache/gauss/update.log");
  const calls = join(home, "calls");
  mkdirSync(bin, { recursive: true });
  mkdirSync(app, { recursive: true });
  for (const entry of ["bin", "src", "package.json"]) cpSync(new URL(`../${entry}`, import.meta.url), join(app, entry), { recursive: true });
  symlinkSync(join(app, "bin/gauss"), shim);
  const release = join(home, "gauss");
  cpSync(app, release, { recursive: true });
  const pkg = JSON.parse(readFileSync(join(app, "package.json")));
  function pack(version = latest) {
    writeFileSync(join(release, "package.json"), JSON.stringify({ ...pkg, version }));
    execFileSync("tar", ["-czf", join(home, "fixture.tgz"), "-C", home, "gauss"], { env: { PATH: process.env.PATH, COPYFILE_DISABLE: "1" } });
  }
  pack();
  writeFileSync(preload, `
    import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
    import { createHash } from 'node:crypto';
    const home = process.env.HOME;
    if (process.env.TTY === '1' && process.argv[1].endsWith('gauss')) {
      for (const stream of [process.stdin, process.stdout, process.stderr]) stream.isTTY = true;
      process.stdin.setRawMode = () => {};
    }
    if (process.argv[1].endsWith('update-worker.js')) process.on('exit', () => writeFileSync(home + '/worker-done', 'done'));
    globalThis.fetch = async (url, options) => {
      appendFileSync(home + '/calls', url + '\\n');
      if (options.headers['user-agent'] !== 'gauss-update-check') throw Error('wrong user agent');
      if (url.endsWith('/releases/latest')) {
        if (process.env.FAIL_CHECK) throw Error('offline fixture failure');
        return Response.json({tag_name:'v' + (process.env.VERSION || '${latest}'), body:'Release notes'});
      }
      if (!url.includes('/releases/download/v${latest}/')) throw Error('unexpected request');
      const archive = readFileSync(home + '/fixture.tgz');
      if (url.endsWith('/SHA256SUMS')) {
        const sum = process.env.BAD_SUM ? '0'.repeat(64) : createHash('sha256').update(archive).digest('hex');
        return new Response(sum + (process.env.MISSING_SUM ? '  unrelated.asset' : '  gauss-v${latest}.tar.gz') + '\\n');
      }
      if (url.endsWith('/gauss-v${latest}.tar.gz')) return new Response(archive);
      throw Error('unexpected asset');
    };
  `);
  function run(args = [], { input = "", ...extra } = {}) {
    const result = spawnSync(process.execPath, [shim, ...args], {
      cwd: home, encoding: "utf8", input, timeout: 8000,
      env: { PATH: `${bin}${delimiter}${process.env.PATH}`, HOME: home, TMPDIR: home, NODE_OPTIONS: `--import="${preload}"`, ...extra },
    });
    assert.ifError(result.error);
    return result;
  }
  const version = (root = app) => JSON.parse(readFileSync(join(root, "package.json"))).version;
  const requests = () => existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [];
  async function workerDone() {
    for (let i = 0; i < 100 && !existsSync(join(home, "worker-done")); i++) await delay(40);
    assert.equal(existsSync(join(home, "worker-done")), true);
  }
  return { home, app, bin, log, config, version, requests, pack, run, workerDone, preload };
}

const session = ["--provider", "openai", "--model", "fixture", "--bare"];
const terminal = { TTY: "1", input: "/exit\r" };

test("explicit non-TTY update installs verified bytes for the next launch and rollback restores the previous CLI", t => {
  const f = fixture(t);
  const result = f.run(["update"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Release notes/);
  assert.doesNotMatch(result.stdout, /curl|\[Y\/n\]/);
  assert.equal(f.run(["--version"]).stdout.trim(), latest);
  assert.equal(f.version(f.app + ".previous"), current);
  assert.equal(existsSync(f.config), false);
  assert.equal(f.run(["update", "--rollback"]).status, 0);
  assert.equal(f.version(), current);
  assert.deepEqual(readdirSync(dirname(f.app)), ["app"]);
});

test("opt-in queues a detached verified update only at interactive exit", async t => {
  const f = fixture(t);
  assert.equal(f.run(["update", "--auto", "on"]).status, 0);
  const result = f.run(session, terminal);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /available/);
  await f.workerDone();
  assert.equal(f.version(), latest);
  assert.match(readFileSync(f.log, "utf8"), /installed/);
  assert.equal(f.requests().length, 3);
  assert.equal(f.run(["update", "--rollback"]).status, 0);
  assert.equal(JSON.parse(readFileSync(f.config)).updates.skippedVersion, latest);
  assert.equal(f.version(), current);
});

test("TTY decline, install confirmation, opt-in and remembered default no", t => {
  const f = fixture(t);
  for (const input of ["n\n", "", "typo\n"]) {
    const result = f.run(["update"], { TTY: "1", input });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Install .* now\? \[Y\/n\]/);
    assert.doesNotMatch(result.stdout, /future updates/);
    assert.equal(f.version(), current);
  }
  assert.ok(f.requests().every(url => url.endsWith("/latest")));
  const install = f.run(["update"], { TTY: "1", input: "\nn\n" });
  assert.equal(install.status, 0, install.stderr);
  assert.match(install.stdout, /Install future updates automatically\? \[y\/N\]/);
  assert.equal(JSON.parse(readFileSync(f.config)).updates.auto, false);
  assert.equal(f.run(["update", "--rollback"]).status, 0);
  const again = f.run(["update"], { TTY: "1", input: "yes\n" });
  assert.equal(again.status, 0, again.stderr);
  assert.doesNotMatch(again.stdout, /future updates/);
  assert.equal(f.version(), latest);
  assert.equal(existsSync(f.app + ".previous"), true);
  assert.equal(f.run(session, terminal).status, 0);
  assert.equal(existsSync(f.app + ".previous"), false);
  const second = fixture(t);
  assert.equal(second.run(["update"], { TTY: "1", input: "y\ny\n" }).status, 0);
  assert.match(second.run(["update", "--auto", "status"]).stdout, /on/);
});

test("report, skip and invalid flags never install; errors are reported with cause", t => {
  const f = fixture(t);
  assert.equal(f.run(["update", "--check"], { VERSION: current }).status, 0);
  assert.equal(f.run(["update", "--check"]).status, 10);
  const failed = f.run(["update", "--check"], { FAIL_CHECK: "1" });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /offline fixture failure/);
  for (const arg of ["--typo", "--auto=on", "--rollback=1"]) assert.notEqual(f.run(["update", arg]).status, 0);
  assert.equal(f.run(["update", "--auto", "on"]).status, 0);
  assert.equal(f.run(["update", "--skip"]).status, 0);
  const skipped = f.run(session, terminal);
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.doesNotMatch(skipped.stderr, /available/);
  assert.ok(f.requests().every(url => url.endsWith("/latest")));
  assert.equal(f.version(), current);
});

test("checksum, missing asset, package mismatch and unsafe archive fail closed without debris", t => {
  const f = fixture(t);
  const refuse = (env, pattern) => {
    const result = f.run(["update"], env);
    assert.equal(result.status, 1);
    assert.match(result.stderr, pattern);
    assert.equal(f.version(), current);
    assert.deepEqual(readdirSync(dirname(f.app)), ["app"]);
    assert.ok(!readdirSync(f.home).some(name => name.startsWith("gauss-download-")));
  };
  refuse({ BAD_SUM: "1" }, /Checksum verification failed/);
  refuse({ MISSING_SUM: "1" }, /missing from SHA256SUMS/);
  f.pack(current);
  refuse({}, /Not a valid Gauss/);
  symlinkSync("../calls", join(f.home, "gauss", "link"));
  f.pack();
  refuse({}, /Unexpected entries/);
});

test("unmanaged, checkout, dependency and foreign rollback directories are never replaced", t => {
  for (const location of ["checkout", "some/app", "project/node_modules/gauss-harness", "Cellar/other/1/libexec"]) {
    const f = fixture(t, location);
    if (location === "checkout") mkdirSync(join(f.app, ".git"));
    const env = location === "some/app" ? { GAUSS_DATA_DIR: dirname(f.app) } : { GAUSS_INSTALL_DIR: f.app };
    assert.equal(f.run(["update"], env).status, 1);
    assert.equal(f.run(["update", "--auto", "on"], env).status, 1);
    assert.equal(f.run(["update", "--rollback"], env).status, 1);
    assert.ok(f.requests().every(url => url.endsWith("/latest")));
    assert.equal(f.version(), current);
  }
  const f = fixture(t);
  mkdirSync(f.app + ".previous");
  writeFileSync(join(f.app + ".previous", "keep"), "untouched");
  assert.equal(f.run(["update"]).status, 1);
  assert.equal(f.run(["update", "--rollback"]).status, 1);
  assert.equal(readFileSync(join(f.app + ".previous", "keep"), "utf8"), "untouched");
  assert.equal(f.version(), current);
});

test("manager installs use only the matching manager, explicitly and without a shell", t => {
  for (const [tool, location, probe, upgrade] of [
    ["npm", "prefix/lib/node_modules/gauss-harness", "root -g", `install -g gauss-harness@${latest}`],
    ["brew", `Cellar/gauss/${current}/libexec`, "--prefix gauss", "upgrade gauss"],
  ]) {
    const f = fixture(t, location);
    const record = join(f.home, "manager-args");
    writeFileSync(join(f.bin, tool), `#!/usr/bin/env node
      const fs = require('node:fs');
      const args = process.argv.slice(2).join(' ');
      fs.appendFileSync(${JSON.stringify(record)}, args + '\\n');
      if (args === '${probe}') console.log(process.env.OWNER);
      if (args === 'upgrade gauss' && process.env.NEXT) {
        fs.unlinkSync(process.env.OWNER);
        fs.symlinkSync(process.env.NEXT, process.env.OWNER);
      }
    `, { mode: 0o755 });
    assert.equal(f.run(["update", "--auto", "on"]).status, 1);
    assert.equal(f.run(["update"], { OWNER: f.home }).status, 1);
    const env = { OWNER: dirname(f.app) };
    if (tool === "brew") {
      env.OWNER = join(f.home, "opt-gauss");
      symlinkSync(dirname(f.app), env.OWNER);
      env.NEXT = join(f.home, "Cellar/gauss", latest);
      cpSync(join(f.home, "gauss"), join(env.NEXT, "libexec"), { recursive: true });
    }
    const result = f.run(["update"], env);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(record, "utf8"), `${probe}\n${probe}\n${upgrade}\n` + (tool === "brew" ? `${probe}\n` : ""));
    assert.ok(f.requests().every(url => url.endsWith("/latest")));
    assert.equal(f.version(), current);
  }
});

test("Windows npm probes ownership and upgrades through the same absolute Node and npm paths", t => {
  const f = fixture(t, "prefix/node_modules/gauss-harness");
  const record = join(f.home, "manager-args");
  appendFileSync(f.preload, `
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    Object.defineProperty(process, 'platform', { value: 'win32' });
    import { dirname, join } from 'node:path';
    cp.execFileSync = (cmd, [cli, ...args], options) => {
      const dir = dirname(process.execPath);
      if (cmd !== process.execPath || cli !== join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js') ||
          options.cwd !== dir || options.shell) throw Error('unexpected npm invocation');
      const line = args.join(' ');
      appendFileSync(${JSON.stringify(record)}, line + '\\n');
      if (line === 'root -g') return process.env.OWNER;
      if (line !== 'install -g gauss-harness@${latest}') throw Error('unexpected manager command');
    };
    syncBuiltinESMExports();
  `);
  assert.equal(f.run(["update", "--auto", "on"]).status, 1);
  const foreign = f.run(["update"], { OWNER: f.home });
  assert.equal(foreign.status, 1);
  assert.match(foreign.stderr, /does not belong to npm/);
  const owned = f.run(["update"], { OWNER: dirname(f.app) });
  assert.equal(owned.status, 0, owned.stderr);
  assert.equal(readFileSync(record, "utf8"), "root -g\n".repeat(2) +
    `install -g gauss-harness@${latest}\n`);
  assert.ok(f.requests().every(url => url.endsWith("/latest")));
});

test("missing launchers identify the invalid release or rollback package", t => {
  const f = fixture(t);
  rmSync(join(f.home, "gauss/bin/gauss-agy"));
  f.pack();
  const release = f.run(["update"]);
  assert.equal(release.status, 1);
  assert.ok(release.stderr.includes(`Not a valid Gauss ${latest} package:`), release.stderr);
  const previous = f.app + ".previous";
  cpSync(f.app, previous, { recursive: true });
  rmSync(join(previous, "bin/gauss-claude"));
  const rollback = f.run(["update", "--rollback"]);
  assert.equal(rollback.status, 1);
  assert.match(rollback.stderr, /Not a valid Gauss rollback package: .*app\.previous/);
  assert.equal(f.version(), current);
  assert.equal(f.version(previous), current);
});

test("Homebrew exit zero cannot substitute for the installed package version", t => {
  const f = fixture(t, `Cellar/gauss/${latest}/libexec`);
  writeFileSync(join(f.bin, "brew"), `#!/bin/sh
    case "$*" in
      '--prefix gauss') echo "$OWNER" ;;
      'upgrade gauss') echo 'already installed' ;;
      *) exit 2 ;;
    esac
  `, { mode: 0o755 });
  const result = f.run(["update"], { OWNER: dirname(f.app) });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Homebrew/);
  assert.ok(result.stderr.includes(latest));
  assert.doesNotMatch(result.stdout, /updated for the next launch/);
  assert.equal(f.version(), current);
});

test("automatic check is silent outside interactive text, and off by default installs nothing", t => {
  const f = fixture(t);
  for (const [args, env] of [[session, { input: "/exit\n" }], [session, { ...terminal, CI: "1" }],
    [session, { ...terminal, GAUSS_NO_UPDATE_CHECK: "1" }], [[...session, "--output-format", "json"], terminal]]) {
    const run = f.run(args, env);
    assert.equal(run.status, 0, run.stderr);
    assert.doesNotMatch(run.stderr + run.stdout, /available/);
  }
  assert.deepEqual(f.requests(), []);
  const notice = f.run(session, terminal);
  assert.match(notice.stderr, /available .*gauss update/);
  assert.doesNotMatch(notice.stdout, /available/);
  assert.doesNotMatch(f.run(session, terminal).stderr, /available/);
  assert.equal(f.requests().length, 1);
  assert.equal(f.version(), current);
});

test("failed auto-update leaves the CLI intact, logs the cause and falls back to a notice without retrying", async t => {
  const f = fixture(t);
  assert.equal(f.run(["update", "--auto", "on"]).status, 0);
  assert.equal(f.run(session, { ...terminal, BAD_SUM: "1" }).status, 0);
  await f.workerDone();
  assert.equal(f.version(), current);
  assert.match(readFileSync(f.log, "utf8"), /Checksum verification failed/);
  const file = join(dirname(f.log), "update-check.json");
  const cache = JSON.parse(readFileSync(file));
  assert.equal(cache.autoFailedVersion, latest);
  assert.match(f.run(session, terminal).stderr, /available/);
  assert.equal(f.requests().length, 3);
  writeFileSync(file, JSON.stringify({ ...cache, autoFailedVersion: current }));
  rmSync(join(f.home, "worker-done"));
  assert.equal(f.run(session, terminal).status, 0);
  await f.workerDone();
  assert.equal(f.version(), latest);
  assert.equal(f.run(["update", "--auto", "off"]).status, 0);
  assert.equal(existsSync(f.log), false);
});

test("active session blocks replacement and rollback; custom install path follows the executing CLI", t => {
  const f = fixture(t, "custom/app");
  const env = { GAUSS_INSTALL_DIR: f.app };
  const busy = `${f.app}.session-${process.pid}`;
  writeFileSync(busy, "");
  assert.match(f.run(["update"], env).stderr, /session is running/);
  assert.ok(f.requests().every(url => url.endsWith("/latest")));
  assert.equal(f.version(), current);
  rmSync(busy);
  assert.equal(f.run(["update"], env).status, 0);
  writeFileSync(busy, "");
  assert.match(f.run(["update", "--rollback"], env).stderr, /session is running/);
  assert.equal(f.version(), latest);
});

// Hold the real critical section open while another CLI enters it. Only the
// disposable installation and this test process's PID participate.
async function locks(f) {
  const api = await import(pathToFileURL(join(f.app, "src/update-install.js")));
  return { ...api, env: { GAUSS_INSTALL_DIR: f.app, GAUSS_BIN_DIR: f.bin, GAUSS_CACHE_DIR: dirname(f.log), GAUSS_CONFIG_DIR: dirname(f.config) } };
}

function assertNoAutoFailure(f) {
  const cache = JSON.parse(readFileSync(join(dirname(f.log), "update-check.json")));
  assert.notEqual(cache.autoFailed, true);
  assert.notEqual(cache.autoFailedVersion, latest);
  if (existsSync(f.log)) assert.doesNotMatch(readFileSync(f.log, "utf8"), /Failed to install/);
}

for (const late of [false, true]) {
  test(`automatic update defers a session ${late ? "during" : "before"} download and retries on exit`, async t => {
    const f = fixture(t);
    assert.equal(f.run(["update", "--auto", "on"]).status, 0);
    const marker = `${f.app}.session-${process.pid}`;
    if (late) {
      appendFileSync(f.preload, `
        const offline = globalThis.fetch;
        globalThis.fetch = async (url, opts) => {
          if (process.env.BUSY && url.endsWith('.tar.gz')) writeFileSync(${JSON.stringify(marker)}, '');
          return offline(url, opts);
        };
      `);
    } else writeFileSync(marker, "");
    assert.equal(f.run(session, { ...terminal, BUSY: "1" }).status, 0);
    await f.workerDone();
    assert.equal(f.version(), current);
    assertNoAutoFailure(f);
    assert.equal(f.requests().length, late ? 3 : 1);
    rmSync(marker);
    rmSync(join(f.home, "worker-done"));
    const retry = f.run(session, terminal);
    assert.doesNotMatch(retry.stderr, /available/);
    await f.workerDone();
    assert.equal(f.version(), latest);
    assertNoAutoFailure(f);
  });
}

test("an automatic writer defers if the launcher changes during download", async t => {
  const f = fixture(t);
  assert.equal(f.run(["update", "--auto", "on"]).status, 0);
  const shim = join(f.bin, "gauss");
  appendFileSync(f.preload, `
    import { renameSync } from "node:fs";
    const offline = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      if (url.endsWith(".tar.gz")) renameSync(${JSON.stringify(shim)}, ${JSON.stringify(shim + ".held")});
      return offline(url, opts);
    };
  `);
  assert.equal(f.run(session, terminal).status, 0);
  await f.workerDone();
  assert.equal(f.requests().length, 3);
  assert.equal(f.version(), current);
  assert.ok(!existsSync(f.app + ".previous"));
  assertNoAutoFailure(f);
});

test("overlapping automatic updates activate once and keep the original rollback", async t => {
  const f = fixture(t);
  assert.equal(f.run(["update", "--auto", "on"]).status, 0);
  const original = fs.statSync(f.app).ino;
  // Finish a second worker while the first one is still downloading.
  appendFileSync(f.preload, `
    const offline = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      if (url.endsWith('.tar.gz')) {
        globalThis.fetch = offline;
        const { runAutoUpdate } = await import(${JSON.stringify(pathToFileURL(join(f.app, "src/update-install.js")).href)});
        await runAutoUpdate('${latest}', process.env);
      }
      return offline(url, opts);
    };
  `);
  assert.equal(f.run([...session, "--no-session"], terminal).status, 0);
  await f.workerDone();
  assert.equal(f.requests().length, 3, "atomic auto-worker claim prevents duplicate downloads");
  assert.equal(f.version(), latest);
  assert.equal(fs.statSync(f.app + ".previous").ino, original);
  assertNoAutoFailure(f);
  const { runAutoUpdate, env } = await locks(f);
  await runAutoUpdate(latest, env); // Another worker starting after activation.
  assertNoAutoFailure(f);
  assert.equal(readFileSync(f.log, "utf8").match(/installed Gauss/g)?.length, 1);
  assert.deepEqual(readdirSync(dirname(f.app)).sort(), ["app", "app.previous"]);
});

test("locking: a live prune through an alias allows a session but excludes rollback and installation", async t => {
  const f = fixture(t);
  const alias = join(f.home, "alias");
  symlinkSync(dirname(f.app), alias);
  cpSync(f.app, f.app + ".previous", { recursive: true });
  const { startSession, pruneRollback, env } = await locks({ ...f, app: join(alias, "app") });
  const previous = fs.realpathSync(f.app + ".previous");
  const rename = fs.renameSync;
  const nested = [];
  const mock = t.mock.method(fs, "renameSync", (from, to) => {
    if (from === previous) {
      nested.push(f.run([...session, "--no-session"], terminal), f.run(["update", "--rollback"]), f.run(["update"]));
    }
    return rename(from, to);
  });
  syncBuiltinESMExports();
  try { pruneRollback(env, current); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(nested.length, 3);
  assert.equal(nested[0].status, 0, nested[0].stderr);
  for (const writer of nested.slice(1)) {
    assert.equal(writer.status, 1);
    assert.match(writer.stderr, /in progress/);
  }
  assert.equal(f.version(), current);
  const close = await startSession(env);
  try {
    cpSync(f.app, f.app + ".previous", { recursive: true });
    pruneRollback(env, current);
    assert.equal(existsSync(f.app + ".previous"), false);
    assert.match(f.run(["update"]).stderr, /session is running/);
  } finally { close(); }
  assert.deepEqual(readdirSync(dirname(f.app)), ["app"]);
});

// Interrupt the recursive delete after it has already destroyed package.json.
// Only an atomically retired copy may ever be exposed to this operation.
function interruptCleanup(f) {
  appendFileSync(f.preload, `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const remove = fs.rmSync;
    fs.rmSync = (path, options) => {
      if (process.env.INTERRUPT && options?.recursive && fs.existsSync(path + '/package.json')) {
        fs.unlinkSync(path + '/package.json');
        writeFileSync(home + '/interrupted', path);
        throw Object.assign(Error('fixture cleanup busy'), { code: 'EBUSY' });
      }
      return remove(path, options);
    };
    syncBuiltinESMExports();
  `);
}

for (const operation of ["prune", "install", "rollback"]) {
  test(`retirement: interrupted ${operation} cleanup is logged and retried outside .previous`, t => {
    const f = fixture(t);
    const previous = f.app + ".previous";
    cpSync(f.app, previous, { recursive: true });
    const foreign = f.app + ".retired-abcdef";
    mkdirSync(foreign);
    writeFileSync(join(foreign, "keep"), "untouched");
    symlinkSync(foreign, f.app + ".retired-123456");
    interruptCleanup(f);
    const args = operation === "prune" ? [...session, "--no-session"] : operation === "install" ? ["update"] : ["update", "--rollback"];
    const result = f.run(args, { ...(operation === "prune" ? terminal : {}), INTERRUPT: "1" });
    assert.equal(result.status, 0, result.stderr);
    const interrupted = readFileSync(join(f.home, "interrupted"), "utf8");
    assert.notEqual(interrupted, fs.realpathSync(f.app) + ".previous");
    assert.equal(f.version(), operation === "install" ? latest : current);
    if (operation === "install") assert.equal(f.version(previous), current);
    else assert.equal(existsSync(previous), false);
    assert.match(readFileSync(f.log, "utf8"), /fixture cleanup busy/);
    assert.equal(existsSync(interrupted), true);
    const retry = f.run(operation === "install" ? ["update", "--rollback"] : ["update"]);
    assert.equal(retry.status, 0, retry.stderr);
    assert.equal(existsSync(interrupted), false);
    assert.equal(readFileSync(join(foreign, "keep"), "utf8"), "untouched");
    assert.ok(fs.lstatSync(f.app + ".retired-123456").isSymbolicLink());
  });
}

test("retirement: a session retries an interrupted prune but leaves unexpected content alone", t => {
  const f = fixture(t);
  cpSync(f.app, f.app + ".previous", { recursive: true });
  interruptCleanup(f);
  const args = [...session, "--no-session"];
  assert.equal(f.run(args, { ...terminal, INTERRUPT: "1" }).status, 0);
  const interrupted = readFileSync(join(f.home, "interrupted"), "utf8");
  const unknown = join(interrupted, "keep");
  writeFileSync(unknown, "not owned");
  assert.equal(f.run(args, terminal).status, 0);
  assert.equal(readFileSync(unknown, "utf8"), "not owned");
  rmSync(unknown);
  assert.equal(f.run(args, terminal).status, 0);
  assert.deepEqual(readdirSync(dirname(f.app)), ["app"]);
});

test("retirement: failed install and rollback restore both directories, including their identities", t => {
  const f = fixture(t);
  const previous = f.app + ".previous";
  cpSync(f.app, previous, { recursive: true });
  const activeId = fs.statSync(f.app).ino;
  const previousId = fs.statSync(previous).ino;
  appendFileSync(f.preload, `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const root = fs.realpathSync(${JSON.stringify(f.app)});
    const rename = fs.renameSync;
    let failed = false;
    fs.renameSync = (from, to) => {
      if (to === root && !failed) {
        failed = true;
        throw Error('fixture activation failed');
      }
      if (to === root && process.env.FAIL_RESTORE) throw Error('fixture restore failed');
      return rename(from, to);
    };
    syncBuiltinESMExports();
  `);
  for (const args of [["update"], ["update", "--rollback"]]) {
    const result = f.run(args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /fixture activation failed/);
    assert.equal(fs.statSync(f.app).ino, activeId);
    assert.equal(fs.statSync(previous).ino, previousId);
    assert.deepEqual(readdirSync(dirname(f.app)).sort(), ["app", "app.previous"]);
  }
  const result = f.run(["update"], { FAIL_RESTORE: "1" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /fixture activation failed/);
  assert.match(result.stderr, /fixture restore failed/);
  assert.equal(fs.statSync(previous).ino, activeId);
  const base = dirname(f.app);
  const saved = readdirSync(base, { recursive: true }).find(path => fs.lstatSync(join(base, path)).ino === previousId);
  assert.ok(saved, "kept the older rollback copy for recovery");
  assert.equal(f.version(join(base, saved)), current);
});

test("retirement: failed receipt write leaves both installed copies intact", t => {
  const f = fixture(t);
  cpSync(f.app, f.app + ".previous", { recursive: true });
  appendFileSync(f.preload, `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const write = fs.writeFileSync;
    fs.writeFileSync = (path, ...rest) => {
      if (String(path).includes('.retired-')) {
        write(path, '{', { flag: 'wx' });
        throw Error('fixture receipt write failed');
      }
      return write(path, ...rest);
    };
    syncBuiltinESMExports();
  `);
  for (const args of [["update"], ["update", "--rollback"]]) {
    const result = f.run(args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /fixture receipt write failed/);
    assert.equal(f.version(), current);
    assert.equal(f.version(f.app + ".previous"), current);
    assert.deepEqual(readdirSync(dirname(f.app)).sort(), ["app", "app.previous"]);
  }
});

test("retirement: rollback reverses the swap if the auto-update skip cannot be saved", t => {
  const f = fixture(t);
  assert.equal(f.run(["update", "--auto", "on"]).status, 0);
  assert.equal(f.run(["update"]).status, 0);
  appendFileSync(f.preload, `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const write = fs.writeFileSync;
    fs.writeFileSync = (path, ...rest) => {
      if (String(path).includes('/config.json.')) throw Error('fixture skip write failed');
      return write(path, ...rest);
    };
    syncBuiltinESMExports();
  `);
  const result = f.run(["update", "--rollback"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /fixture skip write failed/);
  assert.equal(f.version(), latest);
  assert.equal(f.version(f.app + ".previous"), current);
  assert.deepEqual(readdirSync(dirname(f.app)).sort(), ["app", "app.previous"]);
});

test("retirement: an unwritable log cannot mark a completed automatic install failed", async t => {
  const f = fixture(t);
  assert.equal(f.run(["update", "--auto", "on"]).status, 0);
  mkdirSync(f.log, { recursive: true });
  assert.equal(f.run(session, terminal).status, 0);
  await f.workerDone();
  assert.equal(f.version(), latest);
  assert.equal(f.version(f.app + ".previous"), current);
  const cache = JSON.parse(readFileSync(join(dirname(f.log), "update-check.json")));
  assert.notEqual(cache.autoFailed, true);
  assert.notEqual(cache.autoFailedVersion, latest);
});

test("retirement: unmarked partial .previous and lookalike receipts are never erased", t => {
  const f = fixture(t);
  const previous = f.app + ".previous";
  cpSync(f.app, previous, { recursive: true });
  rmSync(join(previous, "package.json"));
  const fake = f.app + ".retired-ABC123";
  mkdirSync(fake, { mode: 0o700 });
  writeFileSync(join(fake, "owner.json"), "{}");
  symlinkSync(previous, join(fake, "app"));
  assert.equal(f.run([...session, "--no-session"], terminal).status, 0);
  for (const args of [["update"], ["update", "--rollback"]]) {
    const result = f.run(args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Not a valid Gauss rollback/);
  }
  assert.equal(f.version(), current);
  assert.equal(readFileSync(join(fake, "owner.json"), "utf8"), "{}");
  assert.ok(fs.lstatSync(join(fake, "app")).isSymbolicLink());
  assert.ok(existsSync(join(previous, "src/cli.js")));
});

for (const code of ["EPERM", "EIO"]) {
  test(`locking: ${code} on an unrelated session allows startup but never authorizes a swap`, t => {
    const f = fixture(t);
    const marker = `${f.app}.session-${process.pid}`;
    writeFileSync(marker, "");
    appendFileSync(f.preload, `
      process.kill = (pid, signal) => {
        if (pid !== ${process.pid} || signal !== 0) throw Error('unexpected probe');
        throw Object.assign(Error('fixture probe'), { code: '${code}' });
      };
    `);
    const result = f.run(session, terminal);
    assert.equal(result.status, 0, result.stderr);
    assert.match(f.run(["update"]).stderr, /session is running|cannot verify/i);
    assert.equal(existsSync(marker), true);
    assert.equal(f.version(), current);
  });
}

test("locking: same-PID leftovers do not collide, overlapping owners release only their own markers", async t => {
  const f = fixture(t);
  const { startSession, env } = await locks(f);
  for (const role of ["session", "updating"]) writeFileSync(`${f.app}.${role}-${process.pid}`, "");
  const first = await startSession(env);
  const second = await startSession(env);
  try {
    first();
    first();
    assert.match(f.run(["update"]).stderr, /session is running/);
  } finally { second(); }
  assert.deepEqual(readdirSync(dirname(f.app)), ["app"]);
});

test("locking: startup waits for a real writer to finish and times out on a persistent one", t => {
  const f = fixture(t);
  const marker = `${f.app}.updating-${process.pid}`;
  writeFileSync(marker, "");
  appendFileSync(f.preload, `
    import { rmSync } from 'node:fs';
    const probe = process.kill;
    process.kill = (pid, signal) => {
      if (pid !== ${process.pid} || signal !== 0) throw Error('unexpected probe');
      if (process.env.RELEASE) setTimeout(() => rmSync(${JSON.stringify(marker)}, { force: true }), 60);
      return probe(pid, signal);
    };
  `);
  const started = Date.now();
  const busy = f.run(session, terminal);
  assert.equal(busy.status, 1);
  assert.match(busy.stderr, /update.*in progress/i);
  assert.ok(Date.now() - started >= 1000, "expected bounded wait");
  assert.deepEqual(readdirSync(dirname(f.app)).sort(), ["app", `app.updating-${process.pid}`]);
  assert.match(f.run(["update"]).stderr, /update.*in progress/i);
  const released = f.run([...session, "--no-session"], { ...terminal, RELEASE: "1" });
  assert.equal(released.status, 0, released.stderr);
  assert.deepEqual(readdirSync(dirname(f.app)), ["app"]);
});

test("locking: a real rollback excludes a second writer and protects its source from pruning", async t => {
  const f = fixture(t);
  assert.equal(f.run(["update"]).status, 0);
  const { rollback, pruneRollback, env } = await locks(f);
  const root = fs.realpathSync(f.app);
  let entered = false;
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, "renameSync", (from, to) => {
    if (from === root) {
      entered = true;
      assert.match(f.run(["update", "--rollback"]).stderr, /update.*in progress/);
      pruneRollback(env, latest);
      assert.equal(f.version(f.app + ".previous"), current);
    }
    return rename(from, to);
  });
  syncBuiltinESMExports();
  try { rollback(env); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(entered, true, "observed the protected rollback rename");
  assert.equal(f.version(), current);
  assert.deepEqual(readdirSync(dirname(f.app)), ["app"]);
});

test("locking: ambiguous PID reuse blocks replacement until the owner is proven gone", t => {
  const f = fixture(t);
  const owner = `${f.app}.session-${process.pid}-1000-1000-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee`;
  writeFileSync(owner, "");
  appendFileSync(f.preload, `
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const exec = cp.execFileSync;
    cp.execFileSync = (cmd, args, opts) => {
      if (cmd !== '/bin/ps') return exec(cmd, args, opts);
      if (args[1] === '${process.pid}' && process.env.REUSED) return 'Thu Jan  1 00:00:02 1970';
      throw Error('no start time available');
    };
    syncBuiltinESMExports();
    if (process.env.GONE) process.kill = () => { throw Object.assign(Error('gone'), {code:'ESRCH'}); };
  `);
  assert.match(f.run(["update"]).stderr, /session is running/);
  assert.equal(f.version(), current);
  assert.equal(existsSync(owner), true);
  const result = f.run(["update"], process.platform === "win32" ? { GONE: "1" } : { REUSED: "1" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(owner), false);
  writeFileSync(`${f.app}.updating-${process.pid}`, "");
  assert.equal(f.run(["update", "--rollback"], { GONE: "1" }).status, 0);
  assert.deepEqual(readdirSync(dirname(f.app)), ["app"]);
});

test("locking: session is protected before provider imports and released even on initialization failure", t => {
  const f = fixture(t);
  appendFileSync(join(f.app, "src/providers/index.js"), `
    const entries = (await import('node:fs')).readdirSync(${JSON.stringify(dirname(f.app))});
    if (!entries.some(name => name.startsWith('app.session-' + process.pid + '-'))) throw Error('unprotected import');
    throw Error('fixture initialization failure');
  `);
  const result = f.run(session, terminal);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /fixture initialization failure/);
  assert.deepEqual(readdirSync(dirname(f.app)), ["app"]);
});

test("in-session /update now releases the session lock and installs the verified release seamlessly", t => {
  const f = fixture(t);
  const result = f.run(session, { input: "/update now\n" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Gauss updated for the next launch/);
  assert.equal(f.version(), latest);
});

test("automatic update records durable pending deferral on busy session, surfaces it in status, and installs once the last blocker closes", async t => {
  const f = fixture(t);
  assert.equal(f.run(["update", "--auto", "on"]).status, 0);
  const { startSession, env } = await locks(f);

  // Hold a live session marker while another interactive session exits -> worker defers durably instead of disappearing silently.
  const closeOther = await startSession(env);
  try {
    assert.equal(f.run(session, terminal).status, 0);
    await f.workerDone();
    assert.equal(f.version(), current);
    const cache = JSON.parse(readFileSync(join(dirname(f.log), "update-check.json"), "utf8"));
    assert.equal(cache.autoPendingVersion, latest);
    assert.match(cache.autoDeferredReason, /session is running/i);

    const statusBusy = f.run(["update", "--auto", "status"]);
    assert.equal(statusBusy.status, 0);
    assert.match(statusBusy.stdout, new RegExp(`automatic updates: on \\(pending ${latest.replaceAll(".", "\\.")}`));
  } finally {
    closeOther();
  }

  // Now the final session (even a non-interactive headless run) exits with no remaining blockers -> pending auto-update installs once and clears deferral.
  rmSync(join(f.home, "worker-done"), { force: true });
  const finalRun = f.run([...session, "--no-session"]);
  assert.equal(finalRun.status, 0, finalRun.stderr);
  await f.workerDone();
  assert.equal(f.version(), latest);
  const cacheAfter = JSON.parse(readFileSync(join(dirname(f.log), "update-check.json"), "utf8"));
  assert.equal(cacheAfter.autoPendingVersion, undefined);
  const statusAfter = f.run(["update", "--auto", "status"]);
  assert.equal(statusAfter.stdout.trim(), "automatic updates: on");
});
