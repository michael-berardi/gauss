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
  for (const name of ["gauss", "gauss-claude", "gauss-agy"]) symlinkSync(join(app, "bin", name), join(bin, name));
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
  const version = (root) => JSON.parse(readFileSync(join(root ?? dirname(dirname(fs.realpathSync(shim))), "package.json"))).version;
  const versions = join(dirname(app), "versions");
  const state = () => JSON.parse(readFileSync(join(dirname(app), "install.json"), "utf8"));
  const requests = () => existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [];
  async function workerDone() {
    for (let i = 0; i < 100 && !existsSync(join(home, "worker-done")); i++) await delay(40);
    assert.equal(existsSync(join(home, "worker-done")), true);
  }
  return { home, app, bin, log, config, version, versions, state, requests, pack, run, workerDone, preload };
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
  assert.equal(f.version(join(f.versions, latest)), latest);
  assert.deepEqual(f.state(), { ...f.state(), current: latest, previous: current });
  assert.equal(existsSync(f.config), false);
  // The CLI that installed ran from the legacy directory, so it stays until a
  // versioned launch migrates it into versions/<current>.
  assert.equal(f.version(f.app), current);
  assert.equal(f.run([...session, "--no-session"], terminal).status, 0);
  assert.ok(fs.lstatSync(f.app).isSymbolicLink());
  assert.equal(f.version(join(f.versions, current)), current);
  assert.equal(f.run(["update", "--rollback"]).status, 0);
  assert.equal(f.version(), current);
  assert.equal(f.version(f.app), current);
  assert.deepEqual(readdirSync(dirname(f.app)).sort(), ["app", "install.json", "versions"]);
  assert.deepEqual(readdirSync(f.versions).sort(), [current, latest].sort());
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
  assert.equal(f.state().previous, current);
  assert.equal(f.run(session, terminal).status, 0);
  // The rollback version stays available after a successful versioned launch.
  assert.deepEqual(readdirSync(f.versions).sort(), [current, latest].sort());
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
  // A quick answer also shows in the session itself, as its own line with /update.
  assert.doesNotMatch(notice.stdout, /available .*gauss update/);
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

test("live sessions never block install or rollback; custom install path follows the executing CLI", t => {
  const f = fixture(t, "custom/app");
  const env = { GAUSS_INSTALL_DIR: f.app };
  const busy = `${f.app}.session-${process.pid}`;
  writeFileSync(busy, "");
  const before = fs.statSync(join(f.app, "src/cli.js")).ino;
  const result = f.run(["update"], env);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.run(["--version"], env).stdout.trim(), latest);
  assert.equal(fs.realpathSync(join(f.bin, "gauss")), join(fs.realpathSync(f.versions), latest, "bin/gauss"));
  // The legacy directory a live session runs from is left exactly as it was.
  assert.equal(f.version(f.app), current);
  assert.equal(fs.statSync(join(f.app, "src/cli.js")).ino, before);
  assert.equal(f.run(["update", "--rollback"], env).status, 0);
  assert.equal(f.run(["--version"], env).stdout.trim(), current);
  assert.equal(f.version(f.app), current);
  rmSync(busy);
  assert.equal(f.run(["update"], env).status, 0);
  assert.equal(f.version(), latest);
  assert.equal(f.run([...session, "--no-session"], { ...terminal, ...env }).status, 0);
  assert.ok(fs.lstatSync(f.app).isSymbolicLink(), "migrated once the legacy session ended");
  assert.equal(f.version(join(f.versions, current)), current);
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
  test(`automatic update installs while a session is live ${late ? "during" : "before"} download`, async t => {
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
    assert.equal(f.version(), latest);
    assert.equal(f.version(f.app), current, "the live legacy session keeps its files");
    assertNoAutoFailure(f);
    assert.equal(JSON.parse(readFileSync(join(dirname(f.log), "update-check.json"))).autoPendingVersion, undefined);
    assert.equal(f.requests().length, 3);
    rmSync(marker);
    rmSync(join(f.home, "worker-done"));
    const after = f.run(session, terminal);
    assert.equal(after.status, 0, after.stderr);
    assert.doesNotMatch(after.stderr, /available/);
    assert.equal(f.requests().length, 3, "nothing left to install");
    assert.ok(fs.lstatSync(f.app).isSymbolicLink());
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
  assert.equal(f.version(f.app), current);
  assert.ok(!existsSync(f.app + ".previous"));
  assert.equal(existsSync(f.versions), false);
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
  assert.equal(f.state().previous, current);
  assertNoAutoFailure(f);
  const { runAutoUpdate, env } = await locks(f);
  await runAutoUpdate(latest, env); // Another worker starting after activation.
  assertNoAutoFailure(f);
  assert.equal(readFileSync(f.log, "utf8").match(/installed Gauss/g)?.length, 1);
  assert.deepEqual(readdirSync(f.versions), [latest]);
  // A versioned launch migrates the untouched legacy copy into versions/<current>.
  assert.equal(f.run([...session, "--no-session"], terminal).status, 0);
  assert.equal(fs.statSync(join(f.versions, current)).ino, original);
  assert.deepEqual(readdirSync(dirname(f.app)).sort(), ["app", "install.json", "versions"]);
});

test("locking: a live prune through an alias allows a session but excludes rollback and installation", async t => {
  const f = fixture(t);
  assert.equal(f.run(["update"]).status, 0);
  assert.equal(f.run([...session, "--no-session"], terminal).status, 0); // Migrates the legacy app.
  assert.equal(f.run(["update", "--rollback"]).status, 0);
  assert.equal(f.version(), current);
  const alias = join(f.home, "alias");
  symlinkSync(dirname(f.app), alias);
  const extra = join(f.versions, "0.0.1");
  cpSync(join(f.versions, latest), extra, { recursive: true });
  writeFileSync(join(extra, "package.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(extra, "package.json"))), version: "0.0.1" }));
  const { startSession, pruneRollback, env } = await locks({ ...f, app: join(alias, "app") });
  const rename = fs.renameSync;
  const nested = [];
  const mock = t.mock.method(fs, "renameSync", (from, to) => {
    if (from === fs.realpathSync(extra)) {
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
  assert.equal(existsSync(extra), false);
  const close = await startSession(env);
  try {
    assert.ok(readdirSync(f.versions).some(name => name.startsWith(`${current}.session-${process.pid}-`)));
    assert.equal(f.run(["update"]).status, 0, "an open session never blocks an update");
    assert.equal(f.version(), latest);
    pruneRollback(env, current);
    assert.deepEqual(readdirSync(f.versions).filter(name => !name.includes(".session-")).sort(), [current, latest].sort());
  } finally { close(); }
  assert.deepEqual(readdirSync(dirname(f.app)).sort(), ["app", "install.json", "versions"]);
  assert.deepEqual(readdirSync(f.versions).sort(), [current, latest].sort());
});

// Interrupt every recursive delete of a retired payload after it has already
// destroyed package.json. Only an atomically retired copy may ever be exposed to this.
function interruptCleanup(f) {
  appendFileSync(f.preload, `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const remove = fs.rmSync;
    fs.rmSync = (path, options) => {
      if (process.env.INTERRUPT && options?.recursive && /\\.retired-[^/]+\\/app$/.test(String(path))) {
        fs.rmSync(path + '/package.json', { force: true });
        writeFileSync(home + '/interrupted', path);
        throw Object.assign(Error('fixture cleanup busy'), { code: 'EBUSY' });
      }
      return remove(path, options);
    };
    syncBuiltinESMExports();
  `);
}

test("retirement: interrupted legacy cleanup is logged, retried, and leaves unexpected content alone", t => {
  const f = fixture(t);
  const previous = f.app + ".previous";
  cpSync(f.app, previous, { recursive: true });
  const foreign = f.app + ".retired-abcdef";
  mkdirSync(foreign);
  writeFileSync(join(foreign, "keep"), "untouched");
  symlinkSync(foreign, f.app + ".retired-123456");
  assert.equal(f.run(["update"]).status, 0);
  // Leftovers are only cleaned once the launchers point into versions/ and the
  // legacy directory has been migrated by a versioned launch.
  assert.equal(f.version(previous), current);
  interruptCleanup(f);
  const args = [...session, "--no-session"];
  const result = f.run(args, { ...terminal, INTERRUPT: "1" });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(fs.lstatSync(f.app).isSymbolicLink());
  const interrupted = readFileSync(join(f.home, "interrupted"), "utf8");
  assert.notEqual(interrupted, fs.realpathSync(dirname(f.app)) + "/app.previous");
  assert.equal(existsSync(previous), false);
  assert.match(readFileSync(f.log, "utf8"), /fixture cleanup busy/);
  assert.equal(existsSync(interrupted), true);
  const unknown = join(interrupted, "keep");
  writeFileSync(unknown, "not owned");
  assert.equal(f.run(args, terminal).status, 0);
  assert.equal(readFileSync(unknown, "utf8"), "not owned");
  rmSync(unknown);
  const retry = f.run(["update", "--rollback"]);
  assert.equal(retry.status, 0, retry.stderr);
  assert.equal(existsSync(interrupted), false);
  assert.equal(f.version(), current);
  assert.equal(readFileSync(join(foreign, "keep"), "utf8"), "untouched");
  assert.ok(fs.lstatSync(f.app + ".retired-123456").isSymbolicLink());
  assert.deepEqual(readdirSync(dirname(f.app)).sort(), ["app", "app.retired-123456", "app.retired-abcdef", "install.json", "versions"]);
});

test("activation: a failed launcher switch restores every launcher and keeps both versions intact", t => {
  const f = fixture(t);
  const activeId = fs.statSync(f.app).ino;
  const target = join(f.bin, "gauss-agy");
  appendFileSync(f.preload, `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const rename = fs.renameSync;
    let failed = false;
    let restoring = false;
    fs.renameSync = (from, to) => {
      if (to === ${JSON.stringify(target)} && process.env.FAIL && !failed) {
        failed = true;
        throw Error('fixture activation failed');
      }
      if (failed && to === ${JSON.stringify(join(f.bin, "gauss"))} && process.env.FAIL_RESTORE) throw Error('fixture restore failed');
      return rename(from, to);
    };
    syncBuiltinESMExports();
  `);
  const launchers = () => ["gauss", "gauss-claude", "gauss-agy"].map(b => fs.realpathSync(join(f.bin, b)));
  const before = launchers();
  const failed = f.run(["update"], { FAIL: "1" });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /fixture activation failed/);
  assert.deepEqual(launchers(), before);
  assert.equal(f.version(), current);
  assert.equal(fs.statSync(f.app).ino, activeId);
  assert.deepEqual(readdirSync(f.versions), [], "the unactivated copy is discarded");
  assert.equal(existsSync(join(dirname(f.app), "install.json")), false);

  assert.equal(f.run(["update"]).status, 0);
  const installed = launchers();
  const rollback = f.run(["update", "--rollback"], { FAIL: "1" });
  assert.equal(rollback.status, 1);
  assert.match(rollback.stderr, /fixture activation failed/);
  assert.deepEqual(launchers(), installed);
  assert.equal(f.version(), latest);
  assert.equal(f.state().current, latest);

  const broken = f.run(["update", "--rollback"], { FAIL: "1", FAIL_RESTORE: "1" });
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, /fixture activation failed/);
  assert.match(broken.stderr, /fixture restore failed/);
  // Every launcher still resolves to a complete version kept for recovery.
  for (const path of launchers()) assert.ok(existsSync(path));
  assert.equal(f.version(join(f.versions, latest)), latest);
  assert.equal(f.version(f.app), current);
});

test("retirement: failed receipt write during legacy cleanup keeps app.previous and the update intact", t => {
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
  assert.equal(f.run(["update"]).status, 0);
  assert.equal(f.run([...session, "--no-session"], terminal).status, 0);
  assert.equal(f.version(), latest);
  assert.match(readFileSync(f.log, "utf8"), /fixture receipt write failed/);
  assert.equal(f.version(f.app + ".previous"), current);
  assert.equal(f.version(join(f.versions, current)), current);
  assert.deepEqual(readdirSync(dirname(f.app)).sort(), ["app", "app.previous", "install.json", "versions"]);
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
  assert.deepEqual([f.state().current, f.state().previous], [latest, current]);
  assert.equal(f.version(f.app), current);
  assert.deepEqual(readdirSync(dirname(f.app)).sort(), ["app", "install.json", "versions"]);
});

test("retirement: an unwritable log cannot mark a completed automatic install failed", async t => {
  const f = fixture(t);
  assert.equal(f.run(["update", "--auto", "on"]).status, 0);
  mkdirSync(f.log, { recursive: true });
  assert.equal(f.run(session, terminal).status, 0);
  await f.workerDone();
  assert.equal(f.version(), latest);
  assert.equal(f.state().previous, current);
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
  test(`locking: ${code} on an unrelated session allows startup and an update but keeps its directory`, t => {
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
    const update = f.run(["update"]);
    assert.equal(update.status, 0, update.stderr);
    assert.equal(f.run([...session, "--no-session"], terminal).status, 0);
    assert.equal(existsSync(marker), true);
    assert.equal(f.version(), latest);
    assert.ok(fs.lstatSync(f.app).isDirectory(), "an unproven session keeps the legacy directory");
    assert.equal(f.version(f.app), current);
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
    const update = f.run(["update"]);
    assert.equal(update.status, 0, update.stderr);
    assert.ok(readdirSync(dirname(f.app)).some(name => name.startsWith(`app.session-${process.pid}-`)));
  } finally { second(); }
  assert.deepEqual(readdirSync(dirname(f.app)).sort(), ["app", "install.json", "versions"]);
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
  assert.equal(f.run([...session, "--no-session"], terminal).status, 0); // Migrate into versions/.
  const { rollback, pruneRollback, env } = await locks(f);
  const launcher = join(f.bin, "gauss");
  let entered = false;
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, "renameSync", (from, to) => {
    if (to === launcher && !entered) {
      entered = true;
      assert.match(f.run(["update", "--rollback"]).stderr, /update.*in progress/);
      pruneRollback(env, latest);
      assert.equal(f.version(join(f.versions, current)), current);
    }
    return rename(from, to);
  });
  syncBuiltinESMExports();
  try { rollback(env); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(entered, true, "observed the protected rollback switch");
  assert.equal(f.version(), current);
  assert.deepEqual([f.state().current, f.state().previous], [current, latest]);
  assert.deepEqual(readdirSync(dirname(f.app)).sort(), ["app", "install.json", "versions"]);
  assert.deepEqual(readdirSync(f.versions).sort(), [current, latest].sort());
});

test("locking: ambiguous PID reuse blocks a writer until the owner is proven gone", t => {
  const f = fixture(t);
  const owner = `${f.app}.updating-${process.pid}-1000-1000-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee`;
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
  assert.match(f.run(["update"]).stderr, /update or cleanup is in progress/);
  assert.equal(f.version(), current);
  assert.equal(existsSync(owner), true);
  const result = f.run(["update"], process.platform === "win32" ? { GONE: "1" } : { REUSED: "1" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(owner), false);
  writeFileSync(join(dirname(f.app), `install.updating-${process.pid}`), "");
  assert.equal(f.run(["update", "--rollback"], { GONE: "1" }).status, 0);
  assert.equal(f.version(), current);
  assert.deepEqual(readdirSync(dirname(f.app)).sort(), ["app", "install.json", "versions"]);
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

test("automatic update installs while another session is open; only a concurrent writer defers it durably", async t => {
  const f = fixture(t);
  assert.equal(f.run(["update", "--auto", "on"]).status, 0);
  const { startSession, env } = await locks(f);
  const cacheFile = join(dirname(f.log), "update-check.json");

  // A concurrent writer (live PID, unknown start) appearing mid-download defers the worker durably.
  const writer = join(dirname(f.app), `install.updating-${process.pid}-0-0-11111111-2222-3333-4444-555555555555`);
  appendFileSync(f.preload, `
    const offline = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      if (process.env.WRITER && url.endsWith('.tar.gz')) writeFileSync(${JSON.stringify(writer)}, '');
      return offline(url, opts);
    };
  `);
  assert.equal(f.run(session, { ...terminal, WRITER: "1" }).status, 0);
  await f.workerDone();
  assert.equal(f.version(), current);
  const cache = JSON.parse(readFileSync(cacheFile, "utf8"));
  assert.equal(cache.autoPendingVersion, latest);
  assert.match(cache.autoDeferredReason, /update or cleanup is in progress/i);
  const statusBusy = f.run(["update", "--auto", "status"]);
  assert.equal(statusBusy.status, 0);
  assert.match(statusBusy.stdout, new RegExp(`automatic updates: on \\(pending ${latest.replaceAll(".", "\\.")}`));
  rmSync(writer);

  // An open session never blocks: the next exit installs right away.
  const closeOther = await startSession(env);
  try {
    rmSync(join(f.home, "worker-done"), { force: true });
    const finalRun = f.run([...session, "--no-session"]);
    assert.equal(finalRun.status, 0, finalRun.stderr);
    await f.workerDone();
    assert.equal(f.version(), latest);
    assert.equal(f.version(f.app), current, "the open legacy session keeps its directory");
  } finally {
    closeOther();
  }
  const cacheAfter = JSON.parse(readFileSync(cacheFile, "utf8"));
  assert.equal(cacheAfter.autoPendingVersion, undefined);
  const statusAfter = f.run(["update", "--auto", "status"]);
  assert.equal(statusAfter.stdout.trim(), "automatic updates: on");
});
