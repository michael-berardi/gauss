import { createHash } from "node:crypto";
import {
  cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  renameSync, rmdirSync, rmSync, utimesSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  gaussCacheDir, homeDir, loadConfig, packageVersion, readJsonSafe,
  repoSlug, saveConfigPatch, writeJsonAtomic,
} from "./config.js";

/**
 * Update Contract v1 implementation for Gauss:
 * - Anonymous GET /repos/<owner>/<repo>/releases/latest with fixed User-Agent `gauss-update-check`
 * - At most once per 24 h per machine, 0600 atomic cache file
 * - Strictly silent when non-TTY, CI, print/headless, JSON output, or GAUSS_NO_UPDATE_CHECK=1
 * - Stable semver comparison only (ignores prereleases, drafts, unparseable tags)
 * - SHA256SUMS verification. POSIX direct installs keep one immutable directory per release
 *   (versions/<version>, see update-install.js); the single-directory swap below with one rollback
 *   copy serves Windows and cleans up legacy POSIX `app.previous` leftovers
 * - Bounded update log (256 KB max)
 */

export const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const ROLLBACK_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_LOG_BYTES = 256 * 1024;
export const USER_AGENT = "gauss-update-check";

export function parseStableSemver(raw) {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().replace(/^v/i, "");
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(cleaned);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

export function isStrictlyNewer(candidate, current) {
  const a = parseStableSemver(candidate);
  const b = parseStableSemver(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i] > b[i]) return true;
    if (a[i] < b[i]) return false;
  }
  return false;
}

export function updateCacheFile(env = process.env) {
  return join(gaussCacheDir(env), "update-check.json");
}

export function updateLogFile(env = process.env) {
  return join(gaussCacheDir(env), "update.log");
}

export function appendBoundedLog(line, env = process.env) {
  const file = updateLogFile(env);
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const st = lstatSync(file, { throwIfNoEntry: false });
    if (st && (!st.isFile() || st.nlink !== 1)) throw new Error(`Unexpected update log: ${file}`);
    const prev = st ? readFileSync(file, "utf8") : "";
    const combined = Buffer.from(`${prev}${new Date().toISOString()} ${line}\n`);
    writeFileSync(file, combined.subarray(-MAX_LOG_BYTES), { mode: 0o600 });
  } catch (err) {
    // Logging must not turn a completed activation into an auto-install failure.
    if (process.stderr.isTTY && env.CI === undefined) process.stderr.write(`${line}; cannot write log: ${err.message}\n`);
  }
}

export function shouldCheckAutomatically({ env = process.env, isTty = Boolean(process.stdin.isTTY && process.stderr.isTTY && process.stdout.isTTY), headless = false, jsonOutput = false } = {}) {
  if (!isTty || headless || jsonOutput) return false;
  if (env.CI !== undefined) return false;
  if (env.GAUSS_NO_UPDATE_CHECK === "1") return false;
  const cfg = loadConfig(env);
  if (cfg.updates?.check === false) return false;
  return true;
}

export function formatUpdateNotice({ latest, current, installKind = "direct" }) {
  const action = installKind === "npm" ? `run: npm install -g gauss-harness@${latest}`
    : installKind === "brew" ? "run: brew upgrade gauss"
    : installKind === "direct" ? "run: gauss update" : "update through your original installation method";
  return [
    `gauss ${latest} available (you have ${current}) · ${action}`,
    `${installKind === "direct" ? "turn on automatic updates: gauss update --auto on · " : ""}skip: gauss update --skip`,
  ].join("\n");
}

export function tuiUpdateAction({ latest, installKind = "direct" } = {}) {
  if (["direct", "npm", "brew"].includes(installKind)) return "run /update";
  return latest ? `update to ${latest} via your install method` : "update via your install method";
}

export function isUpdateSkipped({ latest, env = process.env } = {}) {
  if (!latest) return false;
  return loadConfig(env).updates?.skippedVersion === latest;
}

export async function fetchLatestRelease({ slug = repoSlug(), apiBase = "https://api.github.com", timeoutMs = 4000, fetchImpl = fetch } = {}) {
  if (!slug) throw new Error("No GitHub repository configured in package.json");
  const url = `${apiBase.replace(/\/+$/, "")}/repos/${slug}/releases/latest`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      headers: { "user-agent": USER_AGENT, accept: "application/vnd.github+json" },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (data.draft || data.prerelease) return { version: null, notes: "", assets: [] };
    const tag = String(data.tag_name || "").replace(/^v/i, "");
    if (!parseStableSemver(tag)) return { version: null, notes: "", assets: [] };
    return {
      version: tag,
      notes: String(data.body || "").trim(),
      assets: Array.isArray(data.assets) ? data.assets : [],
    };
  } finally {
    clearTimeout(timer);
  }
}

// All cache writers (including the detached installer) use the same short, synchronous
// read-modify-write section. Never hold the lock across a network request or an await.
function tryCacheLock(file) {
  const lock = `${file}.lock`;
  const reap = `${lock}.reap`;
  try {
    // A writer can die after unlinking the lock but before removing its guard.
    const guard = lstatSync(reap, { throwIfNoEntry: false });
    if (guard?.isDirectory() && Date.now() - guard.mtimeMs > 30_000) rmdirSync(reap);
  } catch { /* only remove an empty, stale directory */ }
  try {
    writeFileSync(lock, String(process.pid), { mode: 0o600, flag: "wx" });
    const id = identity(lstatSync(lock));
    return () => {
      // A process suspended past the hard ceiling must not unlock its successor.
      try { if (identity(lstatSync(lock)) === id) rmSync(lock, { force: true }); } catch { /* best effort */ }
    };
  } catch (err) {
    if (err?.code !== "EEXIST") throw err;
  }
  // Only one contender may reap a dead writer; recheck inside the guard so an old
  // observation cannot remove a newer owner's lock. A crashed reaper and a
  // reused writer pid must not block this short synchronous section forever.
  try {
    if (Date.now() - lstatSync(lock).mtimeMs < 5000) return null;
    mkdirSync(reap, { mode: 0o700 });
    try {
      const age = Date.now() - lstatSync(lock).mtimeMs;
      if (age < 5000) return null;
      if (age <= 60_000) {
        const pid = Number(readFileSync(lock, "utf8"));
        if (Number.isSafeInteger(pid) && pid > 0) {
          try { process.kill(pid, 0); return null; }
          catch (err) { if (err.code !== "ESRCH") return null; }
        }
      }
      rmSync(lock, { force: true });
    } finally { rmdirSync(reap); }
  } catch { /* another contender or the owner got there first */ }
  return null;
}

export function mutateUpdateCache(env, mutate, { asyncWait = false } = {}) {
  const file = updateCacheFile(env);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + (asyncWait ? 2000 : 500);
  function attempt() {
    let pause;
    for (;;) {
      const release = tryCacheLock(file);
      if (release) {
        try {
          const next = mutate(readJsonSafe(file, {}));
          if (next) writeJsonAtomic(file, next, 0o600);
          return next;
        } finally { release(); }
      }
      if (Date.now() >= deadline) return null; // never write a stale snapshot without ownership
      if (asyncWait) return new Promise((resolve) => setTimeout(resolve, 15)).then(attempt);
      // Notice and configuration APIs are synchronous. Sleep only on cross-process contention.
      pause ??= new Int32Array(new SharedArrayBuffer(4));
      Atomics.wait(pause, 0, 0, 5);
    }
  }
  return attempt();
}

export async function checkForUpdate({
  currentVersion = packageVersion(),
  force = false,
  nowMs = Date.now(),
  env = process.env,
  apiBase,
  slug,
  fetchImpl = fetch,
} = {}) {
  const cachePath = updateCacheFile(env);
  const cached = readJsonSafe(cachePath, {});

  if (!force && cached.checkedAt && (nowMs - cached.checkedAt) < CHECK_INTERVAL_MS) {
    const latest = cached.latest || null;
    const available = Boolean(!cached.error && latest && isStrictlyNewer(latest, currentVersion));
    return {
      ok: !cached.error,
      fromCache: true,
      current: currentVersion,
      latest,
      available,
      notes: cached.notes || "",
      error: cached.error || null,
    };
  }

  try {
    const rel = await fetchLatestRelease({ slug, apiBase, fetchImpl });
    const merge = (onDisk) => {
      const diskHasStable = Boolean(onDisk?.latest && parseStableSemver(onDisk.latest));
      const keepDiskVersion = Boolean(diskHasStable && (!rel.version || isStrictlyNewer(onDisk.latest, rel.version)));
      const effectiveLatest = keepDiskVersion ? onDisk.latest : rel.version;
      const effectiveNotes = keepDiskVersion ? String(onDisk.notes || "") : rel.notes.slice(0, 2000);
      const keepPending = Boolean(onDisk?.autoPendingVersion && effectiveLatest && isStrictlyNewer(effectiveLatest, currentVersion));
      const keepFailed = onDisk?.autoFailedVersion && onDisk.autoFailedVersion === effectiveLatest ? onDisk.autoFailedVersion : undefined;
      return {
        checkedAt: Math.max(nowMs, Number(onDisk?.checkedAt || 0)),
        latest: effectiveLatest,
        notes: effectiveNotes,
        lastNoticeAt: Number(onDisk?.lastNoticeAt || 0),
        lastNoticeVersion: onDisk?.lastNoticeVersion || "",
        ...(keepFailed ? { autoFailedVersion: keepFailed } : {}),
        ...(keepPending ? {
          autoPendingVersion: effectiveLatest,
          autoDeferredAt: onDisk.autoDeferredAt || nowMs,
          autoDeferredReason: onDisk.autoDeferredReason || "",
        } : {}),
        error: null,
      };
    };
    const updated = await mutateUpdateCache(env, merge, { asyncWait: true }) ?? merge(readJsonSafe(cachePath, {}));
    return {
      ok: true,
      fromCache: false,
      current: currentVersion,
      latest: updated.latest,
      available: Boolean(updated.latest && isStrictlyNewer(updated.latest, currentVersion)),
      notes: updated.notes,
      assets: updated.latest === rel.version ? rel.assets : [],
      error: null,
    };
  } catch (err) {
    await mutateUpdateCache(env, (onDisk) => {
      const keepPending = Boolean(onDisk?.autoPendingVersion && onDisk?.latest && isStrictlyNewer(onDisk.latest, currentVersion));
      return {
        checkedAt: Math.max(nowMs, Number(onDisk?.checkedAt || 0)),
        latest: onDisk?.latest || null,
        notes: onDisk?.notes ?? "",
        lastNoticeAt: Number(onDisk?.lastNoticeAt || 0),
        lastNoticeVersion: onDisk?.lastNoticeVersion || "",
        ...(onDisk?.autoFailedVersion ? { autoFailedVersion: onDisk.autoFailedVersion } : {}),
        ...(keepPending ? {
          autoPendingVersion: onDisk.autoPendingVersion,
          autoDeferredAt: onDisk.autoDeferredAt || nowMs,
          autoDeferredReason: onDisk.autoDeferredReason || "",
        } : {}),
        error: err.message || String(err),
      };
    }, { asyncWait: true });
    return {
      ok: false,
      fromCache: false,
      current: currentVersion,
      latest: null,
      available: false,
      notes: "",
      error: err.message || String(err),
    };
  }
}

export function shouldShowNotice({ latest, current = packageVersion(), nowMs = Date.now(), env = process.env } = {}) {
  if (!latest || !isStrictlyNewer(latest, current)) return false;
  const cfg = loadConfig(env);
  if (cfg.updates?.skippedVersion === latest) return false;
  const cached = readJsonSafe(updateCacheFile(env), {});
  if (cached.lastNoticeVersion === latest && cached.lastNoticeAt && (nowMs - cached.lastNoticeAt) < CHECK_INTERVAL_MS) {
    return false;
  }
  return true;
}

export function recordNoticeShown(latest, { nowMs = Date.now(), env = process.env } = {}) {
  mutateUpdateCache(env, (cached) => {
    if (isStrictlyNewer(cached.lastNoticeVersion, latest)) return;
    if (cached.lastNoticeVersion === latest && cached.lastNoticeAt >= nowMs) return;
    return { ...cached, lastNoticeAt: nowMs, lastNoticeVersion: latest };
  });
}

export function clearPendingAutoInCache(env, version) {
  mutateUpdateCache(env, (cached) => {
    if (version && cached.autoPendingVersion && cached.autoPendingVersion !== version) return;
    if (cached.autoPendingVersion === undefined && cached.autoDeferredAt === undefined && cached.autoDeferredReason === undefined) return;
    const { autoPendingVersion: _p, autoDeferredAt: _a, autoDeferredReason: _r, ...rest } = cached;
    return rest;
  });
}

export function setSkippedVersion(version, env = process.env) {
  const cfg = loadConfig(env);
  saveConfigPatch({ updates: { ...cfg.updates, skippedVersion: version } }, env);
  clearPendingAutoInCache(env, version);
}

export function setAutoUpdate(enabled, env = process.env) {
  const cfg = loadConfig(env);
  const next = { ...cfg.updates, auto: Boolean(enabled) };
  saveConfigPatch({ updates: next }, env);
  if (!enabled) {
    clearPendingAutoInCache(env);
    rmSync(updateLogFile(env), { force: true });
  }
  return next;
}

export function verifySha256(filePath, expectedHex) {
  const hash = createHash("sha256").update(readFileSync(filePath)).digest("hex");
  return hash.toLowerCase() === String(expectedHex || "").trim().toLowerCase();
}

export function parseSha256Sums(text) {
  const map = new Map();
  for (const line of String(text || "").split(/\r?\n/)) {
    const m = /^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$/.exec(line.trim());
    if (m) map.set(m[2], m[1].toLowerCase());
  }
  return map;
}

const entry = path => lstatSync(path, { throwIfNoEntry: false });
const removeTree = path => rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });

export function logCleanupFailure(err, env) {
  appendBoundedLog(`Gauss update cleanup deferred: ${err.message}`, env);
}

// A partial delete can remove package.json first. Record filesystem identities
// outside the payload, so a retry can recognize a subset but never a replacement.
function identity(st) {
  return `${st.dev}:${st.ino}:${st.birthtimeMs}`;
}

function inventory(dir, expected) {
  const files = Object.create(null);
  function visit(path) {
    const file = join(dir, path);
    const st = lstatSync(file);
    if (!st.isDirectory() && (!path || !st.isFile())) throw new Error(`Unexpected update entry: ${file}`);
    files[path] = identity(st);
    if (expected && expected[path] !== files[path]) throw new Error(`Unrecognized update entry: ${file}`);
    if (st.isDirectory()) for (const name of readdirSync(file)) visit(join(path, name));
  }
  visit("");
  return files;
}

function cleanRetired(slot) {
  const st = entry(slot);
  if (!st?.isDirectory() || (process.getuid && (st.uid !== process.getuid() || (st.mode & 0o077)))) return;
  const receipt = join(slot, "owner.json");
  const payload = join(slot, "app");
  if (!entry(receipt)?.isFile()) return;
  const owner = readJsonSafe(receipt, null);
  if (owner?.slot !== slot || owner.id !== identity(st) || !owner.files?.[""]) return;
  // `hold` may be the only surviving copy after a failed restore. Never reap it.
  if (readdirSync(slot).some(name => name !== "owner.json" && name !== "app")) return;
  if (entry(payload)) {
    inventory(payload, owner.files);
    removeTree(payload);
  }
  rmSync(receipt);
  rmdirSync(slot);
}

export function retiredSlots(installDir) {
  const prefix = `${basename(installDir)}.retired-`;
  return readdirSync(dirname(installDir)).filter(name => name.startsWith(prefix) && /^[a-zA-Z0-9]{6}$/.test(name.slice(prefix.length)))
    .map(name => join(dirname(installDir), name));
}

export function retryRetired(installDir, env) {
  for (const slot of retiredSlots(installDir)) {
    try { cleanRetired(slot); }
    catch (err) { logCleanupFailure(err, env); }
  }
}

function restore(from, to, cause) {
  try {
    if (entry(to)) throw new Error(`destination occupied: ${to}`);
    renameSync(from, to);
  } catch (err) {
    throw new Error(`${cause.message}; could not restore ${from} to ${to}: ${err.message}`, { cause });
  }
}

// Under the writer lock: prepare all metadata first, keep the displaced copy
// recoverable until activation commits, then publish it for retryable deletion.
function retire(installDir, source, env, activate) {
  const files = inventory(source);
  const slot = mkdtempSync(`${installDir}.retired-`);
  const receipt = join(slot, "owner.json");
  const payload = join(slot, "app");
  const hold = activate ? join(slot, "hold") : payload;
  try {
    writeFileSync(receipt, JSON.stringify({ slot, id: identity(lstatSync(slot)), files }), { flag: "wx", mode: 0o600 });
    renameSync(source, hold);
    if (activate) {
      try { activate(); }
      catch (err) {
        restore(hold, source, err);
        throw err;
      }
    }
  } catch (err) {
    // Never recursively remove a recovery directory, even on a second failure.
    try {
      if (!entry(hold)) {
        if (err.code !== "EEXIST") rmSync(receipt, { force: true });
        rmdirSync(slot);
      }
    } catch (cleanup) { logCleanupFailure(cleanup, env); }
    throw err;
  }
  try {
    if (activate) renameSync(hold, payload);
    cleanRetired(slot);
  } catch (err) { logCleanupFailure(err, env); }
}

/**
 * Atomic verified installation into `installDir` with single `.previous` rollback copy.
 * Refuses to swap if checksum does not match. Always cleans up temporary staging directory.
 */
export function installVerifiedRelease({ sourceDir, extract, expectedSha256, archivePath, installDir, env, swap = commit => commit() }) {
  if (!archivePath || !expectedSha256 || !verifySha256(archivePath, expectedSha256)) {
    throw new Error("Checksum verification failed: downloaded archive SHA-256 does not match SHA256SUMS");
  }
  // Both renames must stay on the installation filesystem, even when TMPDIR does not.
  const stage = mkdtempSync(join(dirname(installDir), ".gauss-upd-"));
  const rollbackDir = `${installDir}.previous`;
  try {
    const stagedTarget = join(stage, "gauss");
    if (extract) extract(archivePath, stage);
    else cpSync(sourceDir, stagedTarget, { recursive: true });
    return swap(() => {
      const activate = () => {
        renameSync(installDir, rollbackDir);
        try {
          const now = new Date();
          utimesSync(rollbackDir, now, now);
          renameSync(stagedTarget, installDir);
        } catch (err) {
          restore(rollbackDir, installDir, err);
          throw err;
        }
      };
      if (entry(rollbackDir)) retire(installDir, rollbackDir, env, activate);
      else activate();
      return { ok: true, installDir, rollbackDir };
    });
  } finally {
    try { removeTree(stage); } catch (err) { logCleanupFailure(err, env); }
  }
}

export function rollbackInstall(installDir, env, onRestore) {
  const rollbackDir = `${installDir}.previous`;
  if (!entry(rollbackDir)?.isDirectory()) throw new Error("No rollback copy available.");
  retire(installDir, installDir, env, () => {
    renameSync(rollbackDir, installDir);
    try { onRestore?.(); }
    catch (err) {
      restore(installDir, rollbackDir, err);
      throw err;
    }
  });
  return { ok: true, installDir };
}

export function cleanupStaleRollback(installDir, nowMs = Date.now(), ranSuccessfully = false, env) {
  const rollbackDir = `${installDir}.previous`;
  const st = entry(rollbackDir);
  if (!st || (!ranSuccessfully && nowMs - st.mtimeMs < ROLLBACK_MAX_AGE_MS)) return false;
  retire(installDir, rollbackDir, env);
  return true;
}

export function defaultInstallDir(env = process.env) {
  // Match scripts/install.sh and install.ps1. Session data overrides are not install paths.
  if (env.GAUSS_INSTALL_DIR) return resolve(env.GAUSS_INSTALL_DIR);
  return process.platform === "win32" ? join(env.LOCALAPPDATA, "Gauss", "app")
    : join(homeDir(env), ".local", "share", "gauss", "app");
}
