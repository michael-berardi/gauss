import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs, {
  cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync,
  realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { packageVersion } from "../src/config.js";

// Versioned direct installs: every release lives in <data>/versions/<version>
// and only the launcher symlinks (plus the `app` compatibility link) move.
// Everything happens in disposable HOME/GAUSS_INSTALL_DIR/GAUSS_BIN_DIR dirs.
const skip = process.platform === "win32";
const repo = fileURLToPath(new URL("..", import.meta.url));
const current = packageVersion();
const latest = `${Number(current.split(".")[0]) + 1}.0.0`;
const launchers = ["gauss", "gauss-claude", "gauss-agy"];

// A complete Gauss package plus a probe whose lazily imported module reports its version.
function release(dir, version) {
  mkdirSync(dir, { recursive: true });
  for (const name of ["bin", "src"]) cpSync(join(repo, name), join(dir, name), { recursive: true });
  const pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ ...pkg, version }));
  writeFileSync(join(dir, "src", "version-probe.js"), `export const VERSION = ${JSON.stringify(version)};\n`);
  writeFileSync(join(dir, "bin", "probe.mjs"), `
    import { existsSync } from "node:fs";
    process.stdout.write("ready\\n");
    while (!existsSync(process.argv[2])) await new Promise(done => setTimeout(done, 20));
    const { VERSION } = await import("../src/version-probe.js");
    process.stdout.write(VERSION + "\\n");
  `);
  return dir;
}

function layout(t, { legacy = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), "gauss-versioned-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const data = join(realpathSync(home), ".local/share/gauss");
  const app = join(data, "app");
  const versions = join(data, "versions");
  const bin = join(home, ".local/bin");
  mkdirSync(bin, { recursive: true });
  let root;
  if (legacy) {
    root = release(app, current);
  } else {
    root = release(join(versions, current), current);
    symlinkSync(join("versions", current), app);
    writeFileSync(join(data, "install.json"), JSON.stringify({ current, previous: null }));
  }
  for (const name of launchers) symlinkSync(join(root, "bin", name), join(bin, name));
  // The published archive for `latest`.
  const build = join(home, "build");
  release(join(build, "gauss"), latest);
  const archive = join(home, `gauss-v${latest}.tar.gz`);
  execFileSync("tar", ["-czf", archive, "-C", build, "gauss"], { env: { PATH: process.env.PATH, COPYFILE_DISABLE: "1" } });
  const env = {
    PATH: process.env.PATH, HOME: home, TMPDIR: home, GAUSS_INSTALL_DIR: app, GAUSS_BIN_DIR: bin,
    GAUSS_CONFIG_DIR: join(home, "config"), GAUSS_CACHE_DIR: join(home, "cache"), GAUSS_DATA_DIR: join(home, "sessions"),
  };
  const target = name => realpathSync(join(bin, name));
  const state = () => JSON.parse(readFileSync(join(data, "install.json"), "utf8"));
  const api = async (dir = root) => import(`${pathToFileURL(join(dir, "src/update-install.js")).href}?${randomUUID()}`);
  return { home, data, app, versions, bin, root, archive, env, target, state, api };
}

// Serve the fixture release to installRelease without any network.
function offline(t, archive) {
  const original = globalThis.fetch;
  globalThis.fetch = async url => {
    const bytes = readFileSync(archive);
    if (url.endsWith("/SHA256SUMS")) return new Response(`${createHash("sha256").update(bytes).digest("hex")}  gauss-v${latest}.tar.gz\n`);
    if (url.endsWith(`/gauss-v${latest}.tar.gz`)) return new Response(bytes);
    throw new Error(`unexpected request ${url}`);
  };
  t.after(() => { globalThis.fetch = original; });
}

// Content, identity and timestamps of every entry: "byte-for-byte untouched".
function snapshot(dir) {
  const out = {};
  for (const rel of readdirSync(dir, { recursive: true }).sort()) {
    const file = join(dir, rel);
    const st = lstatSync(file);
    out[rel] = `${st.ino}:${st.mtimeMs}:${st.isFile() ? createHash("sha256").update(readFileSync(file)).digest("hex") : st.isSymbolicLink() ? readlinkSync(file) : "dir"}`;
  }
  return out;
}

// Markers naming this test process count as its own leftovers, so live markers
// belong to a separate long-lived process (unknown start time: conservatively live).
const holder = spawn("sleep", ["600"], { stdio: "ignore" });
holder.unref();
process.on("exit", () => holder.kill());
const liveMarker = (base, role = "session") => `${base}.${role}-${holder.pid}-0-0-${randomUUID()}`;

function startProbe(script, go) {
  const child = spawn(process.execPath, [script, go], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", chunk => { out += chunk; });
  const ready = new Promise(done => child.stdout.on("data", () => out.includes("ready") && done()));
  const exit = new Promise(done => child.on("close", code => done({ code, out })));
  return { ready, exit, child };
}

test("(a) install while a session is live switches launchers and leaves the old version untouched", { skip }, async t => {
  const f = layout(t);
  offline(t, f.archive);
  const { installRelease, startSession } = await f.api();
  const endSession = await startSession(f.env);
  t.after(endSession);
  assert.ok(readdirSync(f.versions).some(name => name.startsWith(`${current}.session-${process.pid}-`)));
  const before = snapshot(f.root);
  const res = await installRelease({ current, latest }, f.env);
  assert.equal(res.ok, true);
  for (const name of launchers) assert.equal(f.target(name), join(f.versions, latest, "bin", name));
  assert.equal(readlinkSync(f.app), join("versions", latest));
  assert.deepEqual([f.state().current, f.state().previous], [latest, current]);
  assert.deepEqual(snapshot(f.root), before);
  assert.equal(execFileSync(process.execPath, [join(f.bin, "gauss"), "--version"], { encoding: "utf8", env: f.env }).trim(), latest);
  // Idempotent: installing the active version again is a no-op success.
  assert.equal(await installRelease({ current, latest }, f.env), null);
  assert.deepEqual(readdirSync(f.versions).filter(name => !name.includes(".session-")).sort(), [current, latest].sort());
});

test("(b) a running old-version process keeps importing its own modules after the update", { skip }, async t => {
  const f = layout(t);
  offline(t, f.archive);
  const go = join(f.home, "go");
  // Launched through the moving `app` compatibility link, like a launcher would.
  const probe = startProbe(join(f.app, "bin", "probe.mjs"), go);
  t.after(() => probe.child.kill());
  await probe.ready;
  const { installRelease } = await f.api();
  await installRelease({ current, latest }, f.env);
  assert.equal(readlinkSync(f.app), join("versions", latest));
  writeFileSync(go, "");
  const { code, out } = await probe.exit;
  assert.equal(code, 0);
  assert.equal(out.trim().split("\n").at(-1), current, "lazy import resolved against the old version");
  // A fresh launch through the same path gets the new version.
  const fresh = startProbe(join(f.app, "bin", "probe.mjs"), go);
  assert.equal((await fresh.exit).out.trim().split("\n").at(-1), latest);
});

test("(c) prune keeps current, rollback and in-use versions and removes the rest", { skip }, async t => {
  const f = layout(t);
  offline(t, f.archive);
  const { installRelease, pruneRollback } = await f.api();
  await installRelease({ current, latest }, f.env);
  release(join(f.versions, "0.0.1"), "0.0.1");
  release(join(f.versions, "0.0.2"), "0.0.2");
  writeFileSync(liveMarker(join(f.versions, "0.0.2")), "");
  writeFileSync(join(f.versions, `0.0.3.session-999999-0-0-${randomUUID()}`), ""); // Dead owner.
  release(join(f.versions, "0.0.3"), "0.0.3");
  mkdirSync(join(f.versions, "0.0.4"));
  writeFileSync(join(f.versions, "0.0.4", "keep"), "foreign");
  pruneRollback(f.env);
  const left = readdirSync(f.versions).filter(name => !name.includes(".session-")).sort();
  assert.deepEqual(left, ["0.0.2", "0.0.4", current, latest].sort());
  assert.equal(readFileSync(join(f.versions, "0.0.4", "keep"), "utf8"), "foreign");
  assert.ok(!readdirSync(f.versions).some(name => name.startsWith("0.0.3.session-")), "stale marker reaped");
  assert.ok(!readdirSync(f.data).some(name => name.startsWith(".gauss-")), "no staging or trash debris");
});

test("(d) rollback switches launchers back while running sessions are unaffected", { skip }, async t => {
  const f = layout(t);
  offline(t, f.archive);
  const { installRelease } = await f.api();
  await installRelease({ current, latest }, f.env);
  const go = join(f.home, "go");
  const probe = startProbe(join(f.app, "bin", "probe.mjs"), go); // Runs `latest`.
  t.after(() => probe.child.kill());
  await probe.ready;
  const fromLatest = await f.api(join(f.versions, latest));
  const endSession = await fromLatest.startSession(f.env);
  t.after(endSession);
  const before = snapshot(join(f.versions, latest));
  fromLatest.rollback(f.env);
  for (const name of launchers) assert.equal(f.target(name), join(f.versions, current, "bin", name));
  assert.equal(readlinkSync(f.app), join("versions", current));
  assert.deepEqual([f.state().current, f.state().previous], [current, latest]);
  assert.deepEqual(snapshot(join(f.versions, latest)), before);
  writeFileSync(go, "");
  assert.equal((await probe.exit).out.trim().split("\n").at(-1), latest);
  // Rolling back again returns to latest; nothing was pruned in between.
  fromLatest.rollback(f.env);
  assert.equal(f.target("gauss"), join(f.versions, latest, "bin", "gauss"));
});

test("(e) legacy app directory stays while its session lives, then becomes the compatibility link", { skip }, async t => {
  const f = layout(t, { legacy: true });
  offline(t, f.archive);
  const legacyIno = statSync(f.app).ino;
  const leftover = `${f.app}.rollback-1797051854846114000`;
  release(leftover, "0.0.1");
  const marker = liveMarker(f.app);
  writeFileSync(marker, "");
  const legacy = await f.api(f.app);
  assert.equal(legacy.installKind(f.env), "direct");
  const before = snapshot(f.app);
  await legacy.installRelease({ current, latest }, f.env);
  for (const name of launchers) assert.equal(f.target(name), join(f.versions, latest, "bin", name));
  assert.ok(lstatSync(f.app).isDirectory(), "never moved while a legacy session runs from it");
  assert.deepEqual(snapshot(f.app), before);
  assert.equal(legacy.installKind(f.env), "direct", "a pre-migration session still owns the installation");
  const versioned = await f.api(join(f.versions, latest));
  versioned.pruneRollback(f.env);
  assert.ok(lstatSync(f.app).isDirectory());
  assert.ok(existsSync(leftover), "leftovers wait for the migration");
  rmSync(marker); // The last legacy session ends.
  versioned.pruneRollback(f.env);
  assert.equal(readlinkSync(f.app), join("versions", latest));
  assert.equal(statSync(join(f.versions, current)).ino, legacyIno, "legacy content moved, not copied");
  assert.deepEqual(snapshot(join(f.versions, current)), before);
  assert.deepEqual([f.state().current, f.state().previous], [latest, current]);
  assert.equal(existsSync(leftover), false);
  assert.deepEqual(readdirSync(f.data).sort(), ["app", "install.json", "versions"]);
  versioned.rollback(f.env);
  assert.equal(f.target("gauss"), join(f.versions, current, "bin", "gauss"));
});

test("(f) concurrent writers are serialized; sessions never wait for them", { skip }, async t => {
  const f = layout(t);
  offline(t, f.archive);
  const { installRelease, pruneRollback, rollback, startSession } = await f.api();
  release(join(f.versions, "0.0.1"), "0.0.1");
  const writer = liveMarker(join(f.data, "install"), "updating");
  writeFileSync(writer, "");
  await assert.rejects(installRelease({ current, latest }, f.env), /update or cleanup is in progress/);
  assert.throws(() => rollback(f.env), /update or cleanup is in progress/);
  pruneRollback(f.env);
  assert.ok(existsSync(join(f.versions, "0.0.1")), "prune yields to the live writer");
  const started = performance.now();
  (await startSession(f.env))();
  assert.ok(performance.now() - started < 1000, "a versioned session never waits for writers");
  rmSync(writer);

  // A real second writer entering while this one switches the launchers is excluded.
  const rename = fs.renameSync;
  const nested = [];
  const mock = t.mock.method(fs, "renameSync", (from, to) => {
    if (to === join(f.bin, "gauss") && !nested.length) {
      nested.push(spawnSync(process.execPath, [join(f.bin, "gauss"), "update", "--rollback"], { encoding: "utf8", env: f.env, timeout: 8000 }));
    }
    return rename(from, to);
  });
  syncBuiltinESMExports();
  try { await installRelease({ current, latest }, f.env); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(nested.length, 1);
  assert.equal(nested[0].status, 1);
  assert.match(nested[0].stderr, /update or cleanup is in progress/);
  assert.equal(f.target("gauss"), join(f.versions, latest, "bin", "gauss"));
  assert.ok(!readdirSync(f.data).some(name => /\.(updating|pruning)-/.test(name)), "writer markers released");
});

test("(g) install.sh: fresh install produces the versions layout and reinstalls with a live session", { skip }, t => {
  const home = mkdtempSync(join(tmpdir(), "gauss-versioned-sh-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const tools = join(home, "fake");
  const downloads = join(home, "downloads");
  mkdirSync(tools, { recursive: true });
  mkdirSync(downloads, { recursive: true });
  const sums = [];
  for (const version of ["9.8.7", "9.8.8"]) {
    const build = join(home, `build-${version}`);
    release(join(build, "gauss"), version);
    const archive = join(downloads, `gauss-v${version}.tar.gz`);
    execFileSync("tar", ["-czf", archive, "-C", build, "gauss"], { env: { PATH: process.env.PATH, COPYFILE_DISABLE: "1" } });
    sums.push(`${createHash("sha256").update(readFileSync(archive)).digest("hex")}  gauss-v${version}.tar.gz`);
  }
  writeFileSync(join(downloads, "SHA256SUMS"), `${sums.join("\n")}\n`);
  writeFileSync(join(tools, "curl"), '#!/bin/sh\nset -eu\ncp "$FIXTURE_DOWNLOADS/${2##*/}" "$4"\n', { mode: 0o755 });
  const env = {
    ...process.env, HOME: home, PATH: `${tools}${delimiter}${process.env.PATH}`, FIXTURE_DOWNLOADS: downloads, NODE_OPTIONS: "",
    GAUSS_INSTALL_DIR: "", GAUSS_BIN_DIR: "",
  };
  delete env.GAUSS_INSTALL_DIR;
  delete env.GAUSS_BIN_DIR;
  const install = version => spawnSync("sh", [join(repo, "scripts/install.sh")], { env: { ...env, GAUSS_VERSION: `v${version}` }, encoding: "utf8", timeout: 30_000 });
  const data = join(realpathSync(home), ".local/share/gauss");
  const bin = join(home, ".local/bin");

  const first = install("9.8.7");
  assert.equal(first.status, 0, first.stderr);
  for (const name of launchers) assert.equal(readlinkSync(join(bin, name)), join(data, "versions/9.8.7/bin", name));
  assert.equal(readlinkSync(join(data, "app")), "versions/9.8.7");
  assert.equal(JSON.parse(readFileSync(join(data, "install.json"), "utf8")).current, "9.8.7");
  assert.deepEqual(readdirSync(data).sort(), ["app", "install.json", "versions"]);
  assert.equal(execFileSync(process.execPath, [join(bin, "gauss"), "--version"], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: home } }).trim(), "9.8.7");

  const marker = liveMarker(join(data, "versions/9.8.7"));
  writeFileSync(marker, "");
  const before = snapshot(join(data, "versions/9.8.7"));
  const second = install("9.8.8");
  assert.equal(second.status, 0, second.stderr);
  assert.equal(readlinkSync(join(bin, "gauss")), join(data, "versions/9.8.8/bin/gauss"));
  assert.equal(readlinkSync(join(data, "app")), "versions/9.8.8");
  assert.deepEqual(snapshot(join(data, "versions/9.8.7")), before);
  assert.deepEqual(JSON.parse(readFileSync(join(data, "install.json"), "utf8")).previous, "9.8.7");
  const again = install("9.8.8");
  assert.equal(again.status, 0, again.stderr);
  assert.equal(existsSync(marker), true);
  assert.deepEqual(readdirSync(join(data, "versions")).filter(name => !name.includes(".session-")).sort(), ["9.8.7", "9.8.8"]);
});

// install.sh against a disposable HOME with offline fixture releases.
function shellInstaller(t, versions) {
  const home = mkdtempSync(join(tmpdir(), "gauss-versioned-sh-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const tools = join(home, "fake");
  const downloads = join(home, "downloads");
  mkdirSync(tools, { recursive: true });
  mkdirSync(downloads, { recursive: true });
  const sums = [];
  for (const version of versions) {
    const build = join(home, `build-${version}`);
    release(join(build, "gauss"), version);
    const archive = join(downloads, `gauss-v${version}.tar.gz`);
    execFileSync("tar", ["-czf", archive, "-C", build, "gauss"], { env: { PATH: process.env.PATH, COPYFILE_DISABLE: "1" } });
    sums.push(`${createHash("sha256").update(readFileSync(archive)).digest("hex")}  gauss-v${version}.tar.gz`);
  }
  writeFileSync(join(downloads, "SHA256SUMS"), `${sums.join("\n")}\n`);
  writeFileSync(join(tools, "curl"), '#!/bin/sh\nset -eu\ncp "$FIXTURE_DOWNLOADS/${2##*/}" "$4"\n', { mode: 0o755 });
  const base = { ...process.env, HOME: home, PATH: `${tools}${delimiter}${process.env.PATH}`, FIXTURE_DOWNLOADS: downloads, NODE_OPTIONS: "" };
  delete base.GAUSS_INSTALL_DIR;
  delete base.GAUSS_BIN_DIR;
  const install = (version, extra = {}) => spawnSync("sh", [join(repo, "scripts/install.sh")], {
    env: { ...base, GAUSS_VERSION: `v${version}`, ...extra }, encoding: "utf8", timeout: 30_000,
  });
  return { home: realpathSync(home), install };
}

const resolvesAll = bin => launchers.every(name => existsSync(join(bin, name)));
const caseInsensitive = dir => existsSync(dir.toUpperCase()) && existsSync(dir.toLowerCase());

test("(h) rollback and install.sh refuse pre-versioned releases; prune keeps one a launcher uses", { skip }, async t => {
  const f = layout(t);
  release(join(f.versions, "0.11.9"), "0.11.9");
  writeFileSync(join(f.data, "install.json"), JSON.stringify({ current, previous: "0.11.9" }));
  const { rollback, pruneRollback } = await f.api();
  assert.throws(() => rollback(f.env), /0\.11\.9 predates versioned installs \(0\.11\.11\).*plain install/);
  for (const name of launchers) assert.equal(f.target(name), join(f.root, "bin", name));
  assert.equal(f.state().current, current);

  // A pre-versioned release that a launcher resolves to (rolled back before this
  // guard, or relinked by hand) registers no session markers: never prune it.
  writeFileSync(join(f.data, "install.json"), JSON.stringify({ current, previous: null }));
  rmSync(join(f.bin, "gauss-claude"));
  symlinkSync(join(f.versions, "0.11.9", "bin", "gauss-claude"), join(f.bin, "gauss-claude"));
  release(join(f.versions, "0.11.8"), "0.11.8");
  pruneRollback(f.env);
  assert.ok(existsSync(join(f.versions, "0.11.9", "package.json")), "launcher target kept");
  assert.equal(existsSync(join(f.versions, "0.11.8")), false, "unused releases still pruned");

  // The single-directory rollback copy is not adopted (or moved) either.
  const g = layout(t, { legacy: true });
  release(`${g.app}.previous`, "0.11.10");
  const legacy = await g.api(g.app);
  assert.throws(() => legacy.rollback(g.env), /0\.11\.10 predates versioned installs/);
  assert.equal(JSON.parse(readFileSync(join(`${g.app}.previous`, "package.json"), "utf8")).version, "0.11.10");
  assert.equal(existsSync(join(g.versions, "0.11.10")), false);
  for (const name of launchers) assert.equal(g.target(name), join(g.app, "bin", name));

  const sh = shellInstaller(t, ["0.11.10"]);
  const refused = sh.install("0.11.10");
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /0\.11\.10 predates versioned installs/);
  assert.equal(existsSync(join(sh.home, ".local/bin/gauss")), false);
  assert.equal(existsSync(join(sh.home, ".local/share/gauss/versions/0.11.10")), false);
});

test("(i) a case-variant GAUSS_INSTALL_DIR still sees live legacy sessions (API and install.sh)", { skip }, async t => {
  const f = layout(t, { legacy: true });
  if (!caseInsensitive(f.data)) return t.skip("case-sensitive file system");
  offline(t, f.archive);
  const upper = { ...f.env, GAUSS_INSTALL_DIR: join(f.data.toUpperCase(), "APP") };
  const legacy = await f.api(f.app);
  const L = legacy.installLayout(upper);
  assert.equal(L.app, f.app);
  assert.equal(L.versions, f.versions);
  assert.equal(legacy.installKind(upper), "direct");
  const marker = liveMarker(f.app);
  writeFileSync(marker, "");
  const before = snapshot(f.app);
  await legacy.installRelease({ current, latest }, upper);
  for (const name of launchers) assert.equal(f.target(name), join(f.versions, latest, "bin", name));
  const versioned = await f.api(join(f.versions, latest));
  versioned.pruneRollback(upper);
  assert.ok(lstatSync(f.app).isDirectory(), "never replaced while its session lives");
  assert.deepEqual(snapshot(f.app), before);
  // A marker spelled the way a differently cased launch path wrote it counts too.
  rmSync(marker);
  const spelled = liveMarker(join(f.data, "APP"));
  writeFileSync(spelled, "");
  versioned.pruneRollback(f.env);
  assert.ok(lstatSync(f.app).isDirectory(), "case-variant marker honoured");
  rmSync(spelled);
  versioned.pruneRollback(upper);
  assert.equal(readlinkSync(f.app), join("versions", latest));

  // install.sh: same guarantees.
  const sh = shellInstaller(t, ["9.8.7"]);
  const data = join(sh.home, ".local/share/gauss");
  const app = release(join(data, "app"), "9.8.6");
  const bin = join(sh.home, ".local/bin");
  mkdirSync(bin, { recursive: true });
  for (const name of launchers) symlinkSync(join(app, "bin", name), join(bin, name));
  writeFileSync(liveMarker(app), "");
  const appBefore = snapshot(app);
  const result = sh.install("9.8.7", { GAUSS_INSTALL_DIR: join(data.toUpperCase(), "APP"), GAUSS_BIN_DIR: bin });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readlinkSync(join(bin, "gauss")), join(data, "versions/9.8.7/bin/gauss"));
  assert.ok(lstatSync(app).isDirectory(), "install.sh keeps the live legacy directory");
  assert.deepEqual(snapshot(app), appBefore);
  assert.equal(JSON.parse(readFileSync(join(data, "install.json"), "utf8")).current, "9.8.7");
});

test("(j) sibling custom installs keep separate versions, state and markers", { skip }, async t => {
  const sh = shellInstaller(t, ["9.8.7", "9.8.8", "9.8.9"]);
  const opt = join(sh.home, "opt");
  const stable = { GAUSS_INSTALL_DIR: join(opt, "gauss-stable"), GAUSS_BIN_DIR: join(sh.home, "bin-stable") };
  const preview = { GAUSS_INSTALL_DIR: join(opt, "gauss-preview"), GAUSS_BIN_DIR: join(sh.home, "bin-preview") };
  assert.equal(sh.install("9.8.7", preview).status, 0);
  const previewBefore = snapshot(join(opt, "gauss-preview.versions"));
  for (const version of ["9.8.7", "9.8.8", "9.8.9"]) {
    const r = sh.install(version, stable);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`gauss-stable\\.versions/${version.replaceAll(".", "\\.")}`));
  }
  assert.deepEqual(readdirSync(opt).sort(), [
    "gauss-preview", "gauss-preview.install.json", "gauss-preview.versions",
    "gauss-stable", "gauss-stable.install.json", "gauss-stable.versions",
  ]);
  assert.deepEqual(readdirSync(join(opt, "gauss-stable.versions")).sort(), ["9.8.8", "9.8.9"]);
  assert.equal(readlinkSync(join(opt, "gauss-stable")), join("gauss-stable.versions", "9.8.9"));
  assert.deepEqual(snapshot(join(opt, "gauss-preview.versions")), previewBefore);
  assert.ok(resolvesAll(preview.GAUSS_BIN_DIR));
  assert.equal(JSON.parse(readFileSync(join(opt, "gauss-preview.install.json"), "utf8")).current, "9.8.7");

  // Gauss itself (prune, rollback) uses the same namespace.
  const env = { PATH: process.env.PATH, HOME: sh.home, ...stable, GAUSS_CONFIG_DIR: join(sh.home, "config"), GAUSS_CACHE_DIR: join(sh.home, "cache") };
  const api = await import(`${pathToFileURL(join(opt, "gauss-stable.versions/9.8.9/src/update-install.js")).href}?${randomUUID()}`);
  assert.equal(api.installLayout(env).state, join(opt, "gauss-stable.install.json"));
  release(join(opt, "gauss-stable.versions", "9.8.1"), "9.8.1");
  writeFileSync(liveMarker(join(opt, "gauss-preview.install"), "updating"), ""); // The sibling's writer never blocks this one.
  api.pruneRollback(env);
  assert.equal(existsSync(join(opt, "gauss-stable.versions", "9.8.1")), false);
  api.rollback(env);
  assert.equal(realpathSync(join(stable.GAUSS_BIN_DIR, "gauss")), join(opt, "gauss-stable.versions/9.8.8/bin/gauss"));
  assert.deepEqual(snapshot(join(opt, "gauss-preview.versions")), previewBefore);
  assert.equal(realpathSync(join(preview.GAUSS_BIN_DIR, "gauss")), join(opt, "gauss-preview.versions/9.8.7/bin/gauss"));
});

for (const failAt of ["gauss", "gauss-claude"]) {
  test(`(k) failed rollback reversal (at ${failAt}) never moves a directory a launcher still uses`, { skip }, async t => {
    const f = layout(t, { legacy: true });
    // The legacy app runs `latest`; app.previous holds `current` (adopted on rollback).
    const pkg = JSON.parse(readFileSync(join(f.app, "package.json"), "utf8"));
    writeFileSync(join(f.app, "package.json"), JSON.stringify({ ...pkg, version: latest }));
    release(`${f.app}.previous`, current);
    mkdirSync(f.env.GAUSS_CONFIG_DIR, { recursive: true });
    writeFileSync(join(f.env.GAUSS_CONFIG_DIR, "config.json"), JSON.stringify({ updates: { auto: true } }));
    const legacy = await f.api(f.app);
    const write = fs.writeFileSync;
    const rename = fs.renameSync;
    let reversing = false;
    let failed = false;
    const enospc = () => Object.assign(new Error("ENOSPC: fixture no space left"), { code: "ENOSPC" });
    const w = t.mock.method(fs, "writeFileSync", (path, ...rest) => {
      if (String(path).startsWith(join(f.env.GAUSS_CONFIG_DIR, "config.json"))) { reversing = true; throw enospc(); }
      return write(path, ...rest);
    });
    const r = t.mock.method(fs, "renameSync", (from, to) => {
      // Reversal fails at `failAt`, and so does restoring any launcher already switched back.
      if (reversing && to === join(f.bin, failAt)) { failed = true; throw enospc(); }
      if (failed && to === join(f.bin, "gauss")) throw enospc();
      return rename(from, to);
    });
    syncBuiltinESMExports();
    let error;
    try { legacy.rollback(f.env); } catch (err) { error = err; }
    finally { w.mock.restore(); r.mock.restore(); syncBuiltinESMExports(); }
    assert.ok(error);
    assert.match(error.message, /ENOSPC/);
    assert.match(error.message, /kept .*versions.* in place because a launcher still uses it/);
    assert.match(error.message, /Recovery: .*gauss-agy -> /);
    assert.ok(resolvesAll(f.bin), "no launcher dangles");
    if (failAt !== "gauss") assert.equal(f.target("gauss"), join(f.app, "bin", "gauss"), "mixed: gauss was switched back");
    assert.equal(JSON.parse(readFileSync(join(f.versions, current, "package.json"), "utf8")).version, current);
    assert.equal(JSON.parse(readFileSync(join(f.app, "package.json"), "utf8")).version, latest);
  });
}
