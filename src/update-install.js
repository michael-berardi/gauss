import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync,
  realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { binDirPath, homeDir, loadConfig, packageVersion, readJsonSafe, repoSlug, writeJsonAtomic } from "./config.js";
import {
  USER_AGENT, appendBoundedLog, cleanupStaleRollback, defaultInstallDir, installVerifiedRelease,
  isStrictlyNewer, logCleanupFailure, parseSha256Sums, retiredSlots, retryRetired, rollbackInstall,
  setSkippedVersion, shouldCheckAutomatically, updateCacheFile, verifySha256,
} from "./updates.js";

const bins = ["gauss", "gauss-claude", "gauss-agy"];
const VERSION = /^\d+\.\d+\.\d+$/;
// Releases before this one do not register per-version session markers (they
// see the versioned layout as a checkout), so their sessions cannot be
// protected from cleanup: never activate one in the versioned layout.
export const FIRST_VERSIONED = "0.11.11";
// POSIX direct installs keep every release in its own immutable directory,
// <data>/versions/<version>, and switch versions by atomically repointing the
// launcher symlinks. Node resolves a running session's modules through its real
// path, so open sessions keep their own version while new launches get the new
// one. Windows keeps the single-directory swap below.
const versioned = process.platform !== "win32";
const entry = path => lstatSync(path, { throwIfNoEntry: false });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// On-disk spelling of `path` (case-insensitive file systems accept any case):
// the nearest existing ancestor is resolved natively, an existing leaf keeps
// its own entry name (it may be the `app` link, which must not be followed),
// and components that do not exist yet are appended unchanged.
export function canonicalPath(path) {
  const rest = [];
  let dir = resolve(path);
  while (!entry(dir)) {
    const up = dirname(dir);
    if (up === dir) return resolve(path);
    rest.unshift(basename(dir));
    dir = up;
  }
  try {
    if (rest.length || dirname(dir) === dir) return join(realpathSync.native(dir), ...rest);
    const parent = realpathSync.native(dirname(dir));
    const name = basename(dir);
    let names = [];
    try { names = readdirSync(parent); } catch { /* Unreadable: keep the given name. */ }
    if (names.includes(name)) return join(parent, name);
    const want = entry(dir);
    const same = names.find(other => {
      const st = entry(join(parent, other));
      return st && st.dev === want.dev && st.ino === want.ino;
    });
    return join(parent, same || name);
  } catch {
    return resolve(path);
  }
}

// POSIX compares layout paths in their on-disk spelling. Captured at load, while
// the executing directory is still where this process started.
const root = versioned ? canonicalPath(dirname(binDirPath())) : dirname(binDirPath());

// <data> = dirname(GAUSS_INSTALL_DIR or ~/.local/share/gauss/app) in its on-disk
// spelling, so aliases and case variants share one lock namespace. `app` is the
// compatibility link. An installation named `app` keeps <data>/versions,
// install.json and install.* markers; any other name (sibling custom installs
// such as gauss-stable and gauss-preview) gets <data>/<name>.versions,
// <name>.install.json and <name>.install.* so siblings never share state.
export function installLayout(env = process.env) {
  const app = canonicalPath(defaultInstallDir(env));
  const data = dirname(app);
  const name = basename(app);
  const ns = name === "app" ? "" : `${name}.`;
  return {
    data,
    app,
    versions: join(data, `${ns}versions`),
    state: join(data, `${ns}install.json`),
    lock: join(data, `${ns}install`),
    trash: name === "app" ? ".gauss-trash-" : `.gauss-trash.${name}-`,
    binDir: resolve(env.GAUSS_BIN_DIR || join(homeDir(env), ".local", "bin")),
  };
}

const trashName = L => `${L.trash}${randomUUID()}`;
const isTrash = (L, name) => name.startsWith(L.trash) && UUID.test(name.slice(L.trash.length));

const isVersionRoot = (L, dir = root) => dirname(dir) === L.versions && VERSION.test(basename(dir));

// Where a launcher currently resolves: a versions/<x> directory or the legacy
// real `app` directory. Anything else is not an installation Gauss owns.
function launched(L, name = "gauss") {
  const link = join(L.binDir, name);
  if (!entry(link)?.isSymbolicLink()) return null;
  let real;
  try { real = realpathSync.native(link); } catch { return null; }
  if (basename(real) !== name || basename(dirname(real)) !== "bin") return null;
  const dir = dirname(dirname(real));
  if (isVersionRoot(L, dir)) return { version: basename(dir), dir, legacy: false };
  if (dir === L.app && entry(L.app)?.isDirectory()) {
    const version = readJsonSafe(join(dir, "package.json"), {})?.version;
    return { version: VERSION.test(version || "") ? version : null, dir, legacy: true };
  }
  return null;
}

/** Version the launchers start for new sessions (falls back to the running one). */
export function installedVersion(env = process.env) {
  if (!versioned) return packageVersion();
  try { return launched(installLayout(env))?.version || packageVersion(); } catch { return packageVersion(); }
}

// A data-directory override, an npm dependency, or a checkout must never grant
// permission to replace an installation. Match the actual executing package AND launcher.
export function installKind(env) {
  if (existsSync(join(root, ".git"))) return "source";
  const path = root.replaceAll("\\", "/");
  if (/\/Cellar\/gauss\/[^/]+(?:\/|$)/.test(path)) return "brew";
  if (/\/lib\/node_modules\/gauss-harness$/.test(path) ||
      (process.platform === "win32" && /\/node_modules\/gauss-harness$/.test(path))) return "npm";
  if (/\/(?:node_modules|Cellar|Homebrew)\//.test(path)) return "managed";
  try {
    if (versioned) {
      // Running from versions/<x>, or from the legacy real app directory (a
      // session started before migration); the launcher must resolve into
      // this installation's versions/ or legacy app directory.
      const L = installLayout(env);
      const legacyRoot = root === L.app && entry(L.app)?.isDirectory();
      if ((isVersionRoot(L) || legacyRoot) && launched(L)) return "direct";
      return "source";
    }
    const target = defaultInstallDir(env);
    if (lstatSync(target).isSymbolicLink() || realpathSync(target) !== root) return "source";
    const dir = env.GAUSS_BIN_DIR || join(env.LOCALAPPDATA, "Gauss", "bin");
    const shim = readFileSync(join(dir, "gauss.cmd"), "utf8");
    if (shim.includes(`node "${join(target, "bin", "gauss")}" %*`)) return "direct";
  } catch { /* Missing launcher or unknown layout: never guess ownership. */ }
  return "source";
}

function validateApp(dir, version) {
  const manifest = join(dir, "package.json");
  const pkg = lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() && lstatSync(manifest, { throwIfNoEntry: false })?.isFile()
    ? readJsonSafe(manifest, {}) : {};
  if (existsSync(join(dir, ".git")) || pkg?.name !== "gauss-harness" ||
      !pkg.version || (version && pkg.version !== version) ||
      !["src/cli.js", ...bins.map(b => `bin/${b}`)].every(file => lstatSync(join(dir, file), { throwIfNoEntry: false })?.isFile())) {
    throw new Error(`Not a valid Gauss ${version || "rollback"} package: ${dir}`);
  }
  return pkg.version;
}

// Compare process identities, never marker age: even an old session can be live.
// Where ps is unavailable, signal 0 can prove death but not PID reuse.
function processStart(pid) {
  if (process.platform === "win32") return null;
  try {
    const start = execFileSync("/bin/ps", ["-p", String(pid), "-o", "lstart="], {
      env: { LC_ALL: "C", TZ: "UTC0" }, encoding: "utf8", timeout: 250, stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const time = Date.parse(`${start} UTC`);
    if (Number.isFinite(time)) return String(time);
  } catch { /* Unknown is not evidence of death. */ }
  return null;
}

const origin = String(Math.trunc(performance.timeOrigin));
let ownStart;
function stale(pid, started, instance, conflicting) {
  // A PID-only marker for this process predates this invocation. New markers
  // carry a separate nonce per owner, including overlapping calls in one CLI.
  if (pid === process.pid) return instance !== origin;
  if (!Number.isSafeInteger(pid) || pid > 0x7fffffff) return false;
  try { process.kill(pid, 0); }
  catch (err) { return err.code === "ESRCH"; }
  if (!conflicting || !started || started === "0") return false;
  const actual = processStart(pid);
  return actual !== null && actual !== started;
}

const MARKER = /^(session|updating|pruning)-([1-9]\d*)(?:-(\d+)-(\d+)-[a-f0-9-]+)?$/;

// `name` is a `<base>.<role>-…` marker. The prefix matches without regard to
// case: a session launched through a differently spelled path on a
// case-insensitive file system names its marker that way. On a case-sensitive
// one this only ever makes a writer more careful.
function markerOf(name, base) {
  const prefix = `${basename(base)}.`;
  if (name.length <= prefix.length || name.slice(0, prefix.length).toLowerCase() !== prefix.toLowerCase()) return null;
  return MARKER.exec(name.slice(prefix.length));
}

// First live `${base}.<role>-…` marker whose role is in `blocking`. Markers proven
// stale are removed only by registered owners (`reap`); preflights stay read-only.
function scan(base, blocking, own = new Set(), reap = true) {
  let names;
  try { names = readdirSync(dirname(base)); } catch { return; }
  for (const name of names) {
    const file = join(dirname(base), name);
    if (own.has(file)) continue;
    const match = markerOf(name, base);
    if (!match) continue;
    const [, other, pid, started, instance] = match;
    const busy = blocking.includes(other);
    if (stale(Number(pid), started, instance, busy)) {
      if (!reap) continue;
      try { rmSync(file, { force: true }); } catch { /* Cleanup is best effort. */ }
    } else if (busy) return other;
  }
}

// Legacy single-directory lock (Windows, and sessions of a legacy root).
function findConflict(role, marker) {
  for (const name of readdirSync(dirname(root))) {
    const file = join(dirname(root), name);
    if (file === marker) continue;
    const match = markerOf(name, root);
    if (!match) continue;
    const [, other, pid, started, instance] = match;
    const busy = other === "updating" || role === "updating" || (role === "pruning" && other === "pruning");
    if (stale(Number(pid), started, instance, busy)) {
      if (!marker) continue; // The download preflight is read-only.
      try { rmSync(file, { force: true }); } catch { /* Cleanup is best effort. */ }
    } else if (busy) return other;
  }
}

class UpdateBusy extends Error {}

function assertIdle(busy) {
  if (busy === "session") throw new UpdateBusy("Another Gauss session is running. Close it before updating.");
  if (busy) throw new UpdateBusy("Another Gauss update or cleanup is in progress.");
}

// Publish before scanning: either a new reader sees the writer or the writer
// sees the reader. Unique names also keep concurrent stale cleanup from ever
// unlinking a replacement owner's marker.
function register(role, base = root) {
  ownStart ??= processStart(process.pid) || "0";
  const marker = `${base}.${role}-${process.pid}-${ownStart}-${origin}-${randomUUID()}`;
  writeFileSync(marker, "", { mode: 0o600, flag: "wx" });
  let closed = false;
  function close() {
    if (!closed) rmSync(marker, { force: true });
    closed = true;
  }
  return { conflict: () => findConflict(role, marker), close, marker };
}

// Writers (install, rollback, prune) serialize through <data>/install.<role>-…
// markers, independent of any version root. Session markers never block them.
// While a legacy real `app` directory exists, writers also publish and honour
// `app.<role>-…` markers so older Gauss versions still see a writer.
const WRITERS = ["updating", "pruning"];
function writerConflict(L, own = null) {
  const mine = new Set(own || []);
  return scan(L.lock, WRITERS, mine, Boolean(own)) || scan(L.app, WRITERS, mine, Boolean(own));
}

function registerWriter(L, role) {
  ownStart ??= processStart(process.pid) || "0";
  const suffix = `${role}-${process.pid}-${ownStart}-${origin}-${randomUUID()}`;
  const markers = [`${L.lock}.${suffix}`];
  if (entry(L.app)?.isDirectory()) markers.push(`${L.app}.${suffix}`);
  const written = [];
  function close() {
    for (const marker of written.splice(0)) rmSync(marker, { force: true });
  }
  try {
    for (const marker of markers) {
      writeFileSync(marker, "", { mode: 0o600, flag: "wx" });
      written.push(marker);
    }
  } catch (err) {
    close();
    throw err;
  }
  return { conflict: () => writerConflict(L, markers), close };
}

const liveSessions = base => Boolean(scan(base, ["session"]));

export async function startSession(env) {
  if (versioned && installKind(env) === "direct") {
    const L = installLayout(env);
    // Nothing a versions/<x> session uses ever changes: register and run.
    if (isVersionRoot(L)) return register("session").close;
    return await guardedSession(env, () => writerConflict(L));
  }
  return await guardedSession(env, () => false);
}

// Legacy roots: wait for writers that may move this directory, then re-verify.
async function guardedSession(env, writing) {
  // A swap can temporarily remove the launcher target between renames.
  // Never mistake that gap for an unmanaged checkout and run unprotected.
  const before = lstatSync(root, { throwIfNoEntry: false });
  if (before && installKind(env) !== "direct") {
    const after = lstatSync(root, { throwIfNoEntry: false });
    if (before.dev === after?.dev && before.ino === after.ino && !findConflict("session")) return () => {};
  }
  const { conflict, close } = register("session");
  try {
    const deadline = performance.now() + 2000;
    while (conflict() || writing()) {
      if (performance.now() >= deadline) throw new Error("Another Gauss update is still in progress. Try again shortly.");
      await delay(50);
    }
    const now = lstatSync(root, { throwIfNoEntry: false });
    if (installKind(env) !== "direct" || (before && (before.dev !== now?.dev || before.ino !== now?.ino))) {
      throw new Error("Gauss installation changed during startup. Try again.");
    }
    return close;
  } catch (err) {
    close();
    throw err;
  }
}

function withWriter(env, role, action, automatic = false) {
  if (installKind(env) !== "direct") {
    // An automatic worker already proved direct ownership before download.
    // If a concurrent activation obscures that identity, leave the swap alone
    // even if the other worker has finished and removed its marker by now.
    if (automatic) throw new UpdateBusy("Gauss installation changed during download.");
    // An overlapping writer can be between the two activation renames.
    if (!versioned && role === "updating" && !lstatSync(root, { throwIfNoEntry: false })) assertIdle(findConflict(role));
    throw new Error("Only direct Gauss installations support this operation.");
  }
  if (!versioned) return legacyWithWriter(env, role, action);
  const L = installLayout(env);
  const { conflict, close } = registerWriter(L, role);
  try {
    const busy = conflict();
    if (busy && role === "pruning") return;
    assertIdle(busy);
    if (installKind(env) !== "direct") throw new Error("Gauss installation changed before update.");
    retryRetired(L.app, env);
    if (entry(`${L.app}.previous`)) validateApp(`${L.app}.previous`);
    return action(L);
  } finally {
    close();
  }
}

function legacyWithWriter(env, role, action) {
  const { conflict, close } = register(role);
  try {
    const busy = conflict();
    if (busy && role === "pruning") return;
    assertIdle(busy);
    if (installKind(env) !== "direct") throw new Error("Gauss installation changed before update.");
    retryRetired(root, env);
    if (lstatSync(`${root}.previous`, { throwIfNoEntry: false })) validateApp(`${root}.previous`);
    return action();
  } finally {
    close();
  }
}

// ---- Versioned layout: state, switching, pruning -------------------------

function readState(L) {
  const raw = readJsonSafe(L.state, {}) || {};
  const pick = v => (typeof v === "string" && VERSION.test(v) ? v : null);
  return { current: pick(raw.current), previous: pick(raw.previous) };
}

function writeState(L, current, previous) {
  writeJsonAtomic(L.state, { current, previous: previous && previous !== current ? previous : null, updatedAt: new Date().toISOString() }, 0o644);
}

// Create the new link beside the old one, then rename over it: the path always
// resolves to either the old or the new target, never to nothing.
function linkAtomic(target, link) {
  const tmp = `${link}.gauss-link-${process.pid}-${randomUUID()}`;
  symlinkSync(target, tmp);
  try { renameSync(tmp, link); }
  catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

function pointLaunchers(L, dir) {
  for (const b of bins) {
    const st = entry(join(L.binDir, b));
    if (st && !st.isSymbolicLink()) throw new Error(`Refusing to replace a launcher that is not a symlink: ${join(L.binDir, b)}`);
  }
  const done = [];
  try {
    for (const b of bins) {
      const link = join(L.binDir, b);
      const old = entry(link) ? readlinkSync(link) : null;
      linkAtomic(join(dir, "bin", b), link);
      done.push([link, old]);
    }
  } catch (err) {
    for (const [link, old] of done.reverse()) {
      try {
        if (old === null) rmSync(link, { force: true });
        else linkAtomic(old, link);
      } catch (cause) {
        err.message += `; could not restore ${link}: ${cause.message}`;
        err.restoreFailed = true;
      }
    }
    throw err;
  }
}

// The `app` compatibility link follows the current version. A legacy real
// directory stays put until migration (its sessions resolve app/src/...).
function pointApp(L, version) {
  const st = entry(L.app);
  if (st && !st.isSymbolicLink()) return;
  linkAtomic(join(basename(L.versions), version), L.app);
}

// Switch launchers (then the app link and install.json) to `to`; on any failure
// every launcher and the link point back at `from`.
function activate(L, to, from) {
  pointLaunchers(L, to.dir);
  try {
    if (!to.legacy) pointApp(L, to.version);
    writeState(L, to.version, from?.version);
  } catch (err) {
    try {
      pointLaunchers(L, from.dir);
      if (!from.legacy && from.version) pointApp(L, from.version);
    } catch (cause) {
      err.message += `; could not restore launchers: ${cause.message}`;
      err.restoreFailed = true;
    }
    throw err;
  }
}

// Remove a directory by renaming it out of sight first, so a partial delete
// never leaves a half-valid version visible. Leftover trash is retried later.
function discard(L, dir, env) {
  const trash = join(L.data, trashName(L));
  renameSync(dir, trash);
  try { rmSync(trash, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
  catch (err) { logCleanupFailure(err, env); }
}

// Versions that must survive pruning: current, previous, the running one, and
// whatever any launcher or the `app` link resolves to (including a pre-versioned
// release, whose sessions register no markers).
function keepSet(L, state) {
  const keep = new Set([state.current, state.previous].filter(Boolean));
  if (isVersionRoot(L)) keep.add(basename(root));
  for (const b of bins) {
    const at = launched(L, b);
    if (at?.version) keep.add(at.version);
  }
  try {
    const dir = realpathSync.native(L.app);
    if (isVersionRoot(L, dir)) keep.add(basename(dir));
  } catch { /* No link. */ }
  return keep;
}

// True when a launcher or the `app` link refers into `dir` (by its link text or
// its resolved path): moving or deleting `dir` would leave that link dangling.
function referenced(L, dir) {
  const inside = path => path === dir || path.startsWith(`${dir}/`);
  for (const link of [...bins.map(b => join(L.binDir, b)), L.app]) {
    if (!entry(link)?.isSymbolicLink()) continue;
    try { if (inside(resolve(dirname(link), readlinkSync(link)))) return true; } catch { /* Gone. */ }
    try { if (inside(realpathSync.native(link))) return true; } catch { /* Dangling. */ }
  }
  return false;
}

// Where every launcher resolves now, flagging any that dangle.
function launcherReport(L) {
  return bins.map(b => {
    const link = join(L.binDir, b);
    let target = "(none)";
    try { target = readlinkSync(link); } catch { /* Missing. */ }
    return `${link} -> ${target}${existsSync(link) ? "" : " (MISSING)"}`;
  }).join(", ");
}

function versionDirs(L) {
  try { return readdirSync(L.versions).filter(name => VERSION.test(name)); } catch { return []; }
}

// Under the writer marker. Keeps current, previous, the launcher target, the
// running version and any version with a live session; foreign content stays.
function pruneVersions(L, env) {
  const state = readState(L);
  const at = launched(L);
  const keep = keepSet(L, state);
  for (const name of readdirSync(L.data)) {
    if (!isTrash(L, name)) continue;
    try { rmSync(join(L.data, name), { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
    catch (err) { logCleanupFailure(err, env); }
  }
  for (const name of versionDirs(L)) {
    const dir = join(L.versions, name);
    if (keep.has(name) || !entry(dir)?.isDirectory() || liveSessions(dir)) continue;
    try { validateApp(dir, name); } catch { continue; }
    try { discard(L, dir, env); } catch (err) { logCleanupFailure(err, env); }
  }
  if (at && !at.legacy) {
    migrateLegacy(L, env, state, at);
    cleanLegacyLeftovers(L, env);
  }
}

// Once no session runs from the legacy real `app` directory, move it to
// versions/<its version> (or drop it if that slot already holds a valid copy)
// and put the compatibility link in its place with a minimal gap.
function migrateLegacy(L, env, state, at) {
  // Never move the directory this process (e.g. a detached worker) runs from.
  if (root === L.app || !entry(L.app)?.isDirectory() || liveSessions(L.app)) return;
  let version;
  try { version = validateApp(L.app); } catch { return; } // Unrecognized content is never moved.
  if (!VERSION.test(version)) return;
  const slot = join(L.versions, version);
  if (entry(slot)) {
    try { validateApp(slot, version); } catch { return; }
  }
  mkdirSync(L.versions, { recursive: true, mode: 0o755 });
  const link = `${L.app}.gauss-link-${process.pid}-${randomUUID()}`;
  symlinkSync(join(basename(L.versions), at.version), link);
  const away = entry(slot) ? join(L.data, trashName(L)) : slot;
  try {
    renameSync(L.app, away);
    try { renameSync(link, L.app); }
    catch (err) {
      renameSync(away, L.app);
      throw err;
    }
  } catch (err) {
    rmSync(link, { force: true });
    throw err;
  }
  if (away !== slot) {
    try { rmSync(away, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
    catch (err) { logCleanupFailure(err, env); }
  }
  if (!state.previous && version !== at.version) writeState(L, state.current || at.version, version);
}

// Older single-directory leftovers are unused once launchers point into versions/.
function cleanLegacyLeftovers(L, env) {
  if (entry(L.app)?.isDirectory()) return; // Legacy sessions may still run.
  try {
    if (entry(`${L.app}.previous`)) cleanupStaleRollback(L.app, Date.now(), true, env);
  } catch (err) { logCleanupFailure(err, env); }
  const prefix = `${basename(L.app)}.rollback-`;
  for (const name of readdirSync(L.data)) {
    const dir = join(L.data, name);
    if (!name.startsWith(prefix) || !/^\d+$/.test(name.slice(prefix.length)) || !entry(dir)?.isDirectory() ||
        existsSync(join(dir, ".git")) || readJsonSafe(join(dir, "package.json"), {})?.name !== "gauss-harness") continue;
    try { discard(L, dir, env); } catch (err) { logCleanupFailure(err, env); }
  }
}

// Pre-versioned releases cannot run beside versioned installs (see FIRST_VERSIONED).
function assertVersionedRelease(version, from) {
  if (!isStrictlyNewer(FIRST_VERSIONED, version)) return;
  throw new Error(`Gauss ${version} predates versioned installs (${FIRST_VERSIONED}): its sessions would not be protected ` +
    `from cleanup. Keep Gauss ${from || "the current version"}, or install ${version} with a plain install ` +
    `(that release's own installer, into an empty GAUSS_INSTALL_DIR).`);
}

export function rollback(env) {
  if (!versioned) return legacyRollback(env);
  withWriter(env, "updating", L => {
    const from = launched(L);
    if (!from) throw new Error("Gauss installation changed before rollback.");
    const state = readState(L);
    let to = null;
    let created = null;
    if (state.previous && state.previous !== from.version) {
      const dir = join(L.versions, state.previous);
      if (entry(dir)) to = { version: validateApp(dir, state.previous), dir };
      else if (!from.legacy && entry(L.app)?.isDirectory() && readJsonSafe(join(L.app, "package.json"), {})?.version === state.previous) {
        to = { version: validateApp(L.app, state.previous), dir: L.app, legacy: true };
      }
    }
    const legacyPrevious = `${L.app}.previous`;
    if (!to && entry(legacyPrevious)?.isDirectory()) {
      // Adopt the single-directory rollback copy as an immutable version.
      const version = validateApp(legacyPrevious);
      const dir = join(L.versions, version);
      if (version !== from.version) {
        assertVersionedRelease(version, from.version); // Before anything moves.
        if (entry(dir)) validateApp(dir, version);
        else {
          mkdirSync(L.versions, { recursive: true, mode: 0o755 });
          renameSync(legacyPrevious, dir);
          created = [dir, legacyPrevious];
        }
        to = { version, dir };
      }
    }
    if (!to) throw new Error("No rollback copy available.");
    assertVersionedRelease(to.version, from.version);
    try {
      activate(L, to, from);
      try {
        if (loadConfig(env).updates.auto === true && from.version) setSkippedVersion(from.version, env);
      } catch (err) {
        try { activate(L, from, to); }
        catch (cause) {
          err.message += `; could not switch back to ${from.dir}: ${cause.message}`;
          err.restoreFailed = true;
        }
        throw err;
      }
    } catch (err) {
      // Only move the adopted copy back once nothing resolves into it; a
      // partly reversed switch keeps it in place for the launchers still using it.
      if (created && referenced(L, created[0])) {
        err.message += `; kept ${created[0]} in place because a launcher still uses it`;
        err.restoreFailed = true;
      } else if (created) {
        try { renameSync(...created); }
        catch (cause) {
          err.message += `; could not restore ${created[1]}: ${cause.message}`;
          err.restoreFailed = true;
        }
      }
      if (err.restoreFailed || bins.some(b => !existsSync(join(L.binDir, b)))) {
        err.message += `. Recovery: ${launcherReport(L)}`;
      }
      throw err;
    }
    return { ok: true, installDir: to.dir };
  });
}

function legacyRollback(env) {
  const removed = packageVersion();
  withWriter(env, "updating", () => {
    validateApp(root, removed);
    return rollbackInstall(root, env, () => {
      if (loadConfig(env).updates.auto === true) setSkippedVersion(removed, env);
    });
  });
}

export function pruneRollback(env, successfulVersion) {
  if (installKind(env) !== "direct") return;
  try {
    if (!versioned) {
      if (!existsSync(`${root}.previous`) && !retiredSlots(root).length) return;
      withWriter(env, "pruning", () => {
        const current = packageVersion();
        validateApp(root, current);
        cleanupStaleRollback(root, Date.now(), successfulVersion === current, env);
      });
      return;
    }
    const L = installLayout(env);
    if (!pruneNeeded(L)) return;
    withWriter(env, "pruning", () => pruneVersions(L, env));
  } catch (err) { logCleanupFailure(err, env); }
}

// Cheap read-only check so ordinary session starts skip the writer marker.
function pruneNeeded(L) {
  const at = launched(L);
  const keep = keepSet(L, readState(L));
  if (versionDirs(L).some(name => !keep.has(name))) return true;
  const names = readdirSync(L.data);
  const app = basename(L.app);
  if (names.some(name => isTrash(L, name) || name.startsWith(`${app}.retired-`))) return true;
  if (!at || at.legacy) return false;
  return Boolean(entry(L.app)?.isDirectory() ||
    names.some(name => name === `${app}.previous` || name.startsWith(`${app}.rollback-`)));
}

function extractRelease(archive, stage, latest) {
  const tar = flag => execFileSync("tar", [flag, archive], {
    cwd: stage, encoding: "utf8", timeout: 30_000, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
  });
  // Reject links, special files, and entries outside the installer archive root before extraction.
  const names = tar("-tzf").trimEnd().split(/\r?\n/);
  const listing = tar("-tvzf").trimEnd().split(/\r?\n/);
  if (names.length !== listing.length || listing.some(line => !/^[-d]/.test(line)) ||
      names.some(name => !name.startsWith("gauss/") || /[\\:]/.test(name) || name.split("/").includes(".."))) {
    throw new Error("Unexpected entries in Gauss release archive");
  }
  tar("-xzf");
  const app = join(stage, "gauss");
  validateApp(app, latest);
  for (const bin of bins) chmodSync(join(app, "bin", bin), 0o755);
}

async function download(url, limit) {
  const res = await fetch(url, { headers: { "user-agent": USER_AGENT }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`Download failed for ${basename(url)}: HTTP ${res.status}`);
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    if ((size += chunk.length) > limit) throw new Error(`${basename(url)} exceeds download limit`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function installRelease({ current, latest }, env, automatic = false) {
  if (!isStrictlyNewer(latest, current) || !/^\d+\.\d+\.\d+$/.test(latest)) throw new Error("Expected a newer stable Gauss release");
  const kind = installKind(env);
  if (!automatic && (kind === "brew" || kind === "npm")) {
    const brew = kind === "brew";
    // Run the npm CLI shipped alongside this Node installation on Windows.
    // The ownership probe and upgrade use the same absolute paths, without a shell.
    const windowsNpm = !brew && process.platform === "win32";
    const nodeHome = dirname(process.execPath);
    const npmCli = join(nodeHome, "node_modules", "npm", "bin", "npm-cli.js");
    const run = (args, options) => windowsNpm
      ? execFileSync(process.execPath, [npmCli, ...args], { ...options, cwd: nodeHome })
      : execFileSync(kind, args, options);
    const prefix = () => realpathSync(run(brew ? ["--prefix", "gauss"] : ["root", "-g"], { env, encoding: "utf8" }).trim());
    const base = prefix();
    if (brew ? !/^.*\/Cellar\/gauss\/[^/]+$/.test(base) || !(root === base || root.startsWith(`${base}/`))
      : root !== join(base, "gauss-harness")) throw new Error(`This installation does not belong to ${kind} on PATH`);
    run(brew ? ["upgrade", "gauss"] : ["install", "-g", `gauss-harness@${latest}`], { env, stdio: "inherit" });
    if (brew) {
      // A successful command can mean "already installed". Resolve the new
      // keg and check the actual package at the same keg-relative location.
      const keg = prefix();
      const manifest = join(keg, root.slice(base.length + 1), "package.json");
      if (dirname(keg) !== dirname(base) || !lstatSync(manifest, { throwIfNoEntry: false })?.isFile() ||
          realpathSync(manifest) !== manifest) throw new Error(`Cannot verify Homebrew installation of Gauss ${latest}`);
      const installed = readJsonSafe(manifest, null);
      if (installed?.name !== "gauss-harness" || installed.version !== latest) {
        throw new Error(`Homebrew did not install Gauss ${latest}. Check the formula and try again later.`);
      }
    }
    return;
  }
  if (kind !== "direct") throw new Error("Not a direct Gauss installation. Update using the original installation method.");
  // Avoid downloading while another writer runs. Sessions never block an install.
  assertIdle(versioned ? writerConflict(installLayout(env)) : findConflict("updating"));
  const asset = `gauss-v${latest}.tar.gz`;
  const base = `https://github.com/${repoSlug()}/releases/download/v${latest}`;
  const sums = await download(`${base}/SHA256SUMS`, 1024 * 1024);
  const expectedSha256 = parseSha256Sums(sums.toString()).get(asset);
  if (!expectedSha256) throw new Error(`${asset} missing from SHA256SUMS`);
  const dir = mkdtempSync(join(tmpdir(), "gauss-download-"));
  try {
    const archivePath = join(dir, asset);
    writeFileSync(archivePath, await download(`${base}/${asset}`, 64 * 1024 * 1024), { mode: 0o600 });
    const res = versioned
      ? installVersion({ archivePath, expectedSha256, latest, env, automatic })
      : installVerifiedRelease({ archivePath, expectedSha256, installDir: root, env,
        extract: (file, stage) => extractRelease(file, stage, latest),
        swap: commit => withWriter(env, "updating", () => {
          if (automatic && !autoAllowed(latest, env)) throw new Error("Automatic update cancelled");
          if (automatic && packageVersion() === latest) return validateApp(root, latest);
          validateApp(root, current);
          return commit();
        }, automatic),
      });
    clearAutoDeferred(env);
    return res;
  } finally {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
    catch (err) { logCleanupFailure(err, env); }
  }
}

// Extract into a private stage on the installation filesystem, then under the
// writer marker rename it into versions/<latest> and switch the launchers.
// Running sessions keep resolving their own versions/<x> (or legacy app) files.
function installVersion({ archivePath, expectedSha256, latest, env, automatic }) {
  if (!verifySha256(archivePath, expectedSha256)) {
    throw new Error("Checksum verification failed: downloaded archive SHA-256 does not match SHA256SUMS");
  }
  const L0 = installLayout(env);
  const stage = mkdtempSync(join(L0.data, ".gauss-upd-"));
  try {
    extractRelease(archivePath, stage, latest);
    return withWriter(env, "updating", L => {
      if (automatic && !autoAllowed(latest, env)) throw new Error("Automatic update cancelled");
      const from = launched(L);
      if (!from) throw new UpdateBusy("Gauss installation changed during download.");
      // Already active (another writer won) or a newer one is: succeed without a switch.
      if (from.version && !isStrictlyNewer(latest, from.version)) return null;
      const dest = join(L.versions, latest);
      mkdirSync(L.versions, { recursive: true, mode: 0o755 });
      let created = false;
      if (entry(dest)) validateApp(dest, latest); // Reuse an immutable copy; never replace unknown content.
      else {
        renameSync(join(stage, "gauss"), dest);
        created = true;
      }
      try { activate(L, { version: latest, dir: dest }, from); }
      catch (err) {
        // Keep the new copy while any launcher (or the app link) still uses it.
        if (created && !referenced(L, dest)) {
          try { discard(L, dest, env); } catch (cause) { logCleanupFailure(cause, env); }
        } else if (created) err.message += `; kept ${dest} because a launcher still uses it (launchers: ${launcherReport(L)})`;
        throw err;
      }
      try { pruneVersions(L, env); } catch (err) { logCleanupFailure(err, env); }
      return { ok: true, installDir: dest, previous: from.version };
    }, automatic);
  } finally {
    try { rmSync(stage, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
    catch (err) { logCleanupFailure(err, env); }
  }
}
function autoAllowed(latest, env) {
  const cfg = loadConfig(env).updates;
  const cached = readJsonSafe(updateCacheFile(env), {});
  const failedVersion = cached.autoFailedVersion ?? (cached.autoFailed ? cached.latest : null);
  return cfg.auto === true && cfg.skippedVersion !== latest && cached.latest === latest && !cached.error &&
    failedVersion !== latest && shouldCheckAutomatically({ env, isTty: true }) && installKind(env) === "direct";
}

function clearAutoDeferred(env) {
  const file = updateCacheFile(env);
  const cached = readJsonSafe(file, null);
  if (!cached || (cached.autoPendingVersion === undefined && cached.autoDeferredAt === undefined && cached.autoDeferredReason === undefined)) return;
  const { autoPendingVersion: _p, autoDeferredAt: _a, autoDeferredReason: _r, ...rest } = cached;
  try { writeJsonAtomic(file, rest, 0o600); } catch { /* Best effort; never fail a completed install. */ }
}

function recordAutoDeferred(latest, err, env) {
  if (loadConfig(env).updates.auto !== true) return;
  const file = updateCacheFile(env);
  const cached = readJsonSafe(file, {});
  if (cached.latest !== latest) return;
  const reason = String(err?.message || "Another Gauss update or cleanup is in progress.").slice(0, 200);
  try {
    writeJsonAtomic(file, {
      ...cached,
      autoPendingVersion: latest,
      autoDeferredAt: Date.now(),
      autoDeferredReason: reason,
    }, 0o600);
  } catch { /* Best effort; retry still runs on the next session close. */ }
}

export function pendingAutoUpdate(env = process.env) {
  if (installKind(env) !== "direct") return null;
  const cfg = loadConfig(env).updates;
  if (cfg.auto !== true) return null;
  const cached = readJsonSafe(updateCacheFile(env), {});
  const target = cached.latest || "";
  if (!target || cached.error || !cached.autoPendingVersion) return null;
  const current = installedVersion(env);
  if (!isStrictlyNewer(target, current)) return null;
  if (!autoAllowed(target, env)) return null;
  return {
    current,
    latest: target,
    deferredAt: Number(cached.autoDeferredAt || 0),
    reason: String(cached.autoDeferredReason || "Another Gauss update or cleanup is in progress."),
  };
}

function autoFailure(latest, err, env) {
  if (loadConfig(env).updates.auto !== true) return;
  const file = updateCacheFile(env);
  const cached = readJsonSafe(file, {});
  if (cached.latest === latest) {
    const { autoPendingVersion: _p, autoDeferredAt: _a, autoDeferredReason: _r, ...rest } = cached;
    writeJsonAtomic(file, { ...rest, autoFailedVersion: latest, lastNoticeAt: 0 });
  }
  appendBoundedLog(`Failed to install ${latest}: ${err.message}`, env);
}

// One auto-update worker per installation, whichever version spawned it.
function autoLockPath(env) {
  return versioned ? `${installLayout(env).lock}.auto.lock` : `${root}.auto.lock`;
}

function isAutoLockStale(lockDir) {
  let st;
  try { st = lstatSync(lockDir); } catch { return false; }
  const ownerFile = join(lockDir, "owner");
  if (!existsSync(ownerFile)) {
    // A freshly created lock directory whose owner file is still being written is live, never stale.
    return (Date.now() - st.mtimeMs) > 30_000;
  }
  try {
    const raw = readFileSync(ownerFile, "utf8").trim();
    if (!raw) return (Date.now() - st.mtimeMs) > 30_000;
    const [pidRaw, started, instance] = raw.split(":");
    const pid = Number(pidRaw);
    if (!pid) return (Date.now() - st.mtimeMs) > 30_000;
    return stale(pid, started, instance, true);
  } catch {
    return false;
  }
}

function isAutoLockHeld(env) {
  const lockDir = autoLockPath(env);
  if (!existsSync(lockDir)) return false;
  return !isAutoLockStale(lockDir);
}

function acquireAutoLock(env) {
  const lockDir = autoLockPath(env);
  const reapDir = `${lockDir}.reap`;
  ownStart ??= processStart(process.pid) || "0";
  const token = `${process.pid}:${ownStart}:${origin}:${randomUUID()}`;

  const makeRelease = () => {
    let closed = false;
    return () => {
      if (closed) return;
      closed = true;
      try {
        if (readFileSync(join(lockDir, "owner"), "utf8").trim() === token) {
          rmSync(lockDir, { recursive: true, force: true });
        }
      } catch { /* best effort */ }
    };
  };

  try {
    mkdirSync(lockDir, { mode: 0o700 });
    writeFileSync(join(lockDir, "owner"), token, { mode: 0o600 });
    return makeRelease();
  } catch (err) {
    if (err?.code !== "EEXIST") return null;
  }

  // Serialize stale takeover under an exclusive .reap directory mutex and re-verify staleness inside it,
  // preventing a delayed contender from ever evicting a freshly acquired lock.
  let gotReap = false;
  try {
    mkdirSync(reapDir, { mode: 0o700 });
    gotReap = true;
  } catch (err) {
    if (err?.code === "EEXIST") {
      try {
        const rst = lstatSync(reapDir);
        if ((Date.now() - rst.mtimeMs) > 30_000) {
          rmSync(reapDir, { recursive: true, force: true });
          mkdirSync(reapDir, { mode: 0o700 });
          gotReap = true;
        }
      } catch { /* another contender won .reap */ }
    }
  }
  if (!gotReap) return null;

  try {
    if (!isAutoLockStale(lockDir)) return null;
    const doomed = `${lockDir}.stale-${randomUUID()}`;
    try {
      renameSync(lockDir, doomed);
      rmSync(doomed, { recursive: true, force: true });
    } catch {
      return null;
    }
    try {
      mkdirSync(lockDir, { mode: 0o700 });
      writeFileSync(join(lockDir, "owner"), token, { mode: 0o600 });
      return makeRelease();
    } catch {
      return null;
    }
  } finally {
    try { rmSync(reapDir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

export async function queueAutoUpdate({ latest }, env) {
  if (!autoAllowed(latest, env)) return false;
  // A newer session or worker already installed it: nothing to queue or announce.
  if (versioned && !isStrictlyNewer(latest, installedVersion(env))) return true;
  if (isAutoLockHeld(env)) return true; // Another auto-update worker already owns this run.
  const worker = fileURLToPath(new URL("./update-worker.js", import.meta.url));
  try {
    const child = spawn(process.execPath, [worker, latest], { detached: true, stdio: "ignore", windowsHide: true, env });
    await new Promise((done, fail) => child.once("spawn", done).once("error", fail));
    child.unref();
    return true;
  } catch (err) {
    autoFailure(latest, err, env);
    return false;
  }
}

export async function retryPendingAutoUpdate(env = process.env) {
  const pending = pendingAutoUpdate(env);
  if (!pending) return false;
  if (writerBusy(env) || isAutoLockHeld(env)) return false;
  return await queueAutoUpdate({ latest: pending.latest }, env);
}

export async function runAutoUpdate(latest, env) {
  if (!autoAllowed(latest, env)) return;
  const releaseAuto = acquireAutoLock(env);
  if (!releaseAuto) return; // Single-winner atomic lock: another worker already owns this run.
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!autoAllowed(latest, env)) return;
      try {
        const current = packageVersion();
        if (current === latest || (versioned && !isStrictlyNewer(latest, installedVersion(env)))) {
          clearAutoDeferred(env);
          return versioned ? undefined : validateApp(root, latest);
        }
        const installed = await installRelease({ latest, current }, env, true);
        if (installed) {
          clearAutoDeferred(env);
          appendBoundedLog(`installed Gauss ${latest}`, env);
        }
        return;
      } catch (err) {
        if (err instanceof UpdateBusy) {
          // Only a concurrent writer defers an install; sessions never do.
          recordAutoDeferred(latest, err, env);
          // If that writer finished before recordAutoDeferred completed, retry once now.
          if (attempt === 0 && !writerBusy(env) && autoAllowed(latest, env)) continue;
          return;
        }
        autoFailure(latest, err, env);
        return;
      }
    }
  } finally {
    releaseAuto();
  }
}

function writerBusy(env) {
  return versioned ? writerConflict(installLayout(env)) : findConflict("updating");
}
