import { createHash } from "node:crypto";
import {
  chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
  renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  gaussCacheDir, gaussDataDir, loadConfig, packageVersion, readJsonSafe,
  repoSlug, saveConfigPatch, writeJsonAtomic,
} from "./config.js";

/**
 * Update Contract v1 implementation for Gauss:
 * - Anonymous GET /repos/<owner>/<repo>/releases/latest with fixed User-Agent `gauss-update-check`
 * - At most once per 24 h per machine, 0600 atomic cache file
 * - Strictly silent when non-TTY, CI, print/headless, JSON output, or GAUSS_NO_UPDATE_CHECK=1
 * - Stable semver comparison only (ignores prereleases, drafts, unparseable tags)
 * - SHA256SUMS verification + atomic swap + single rollback copy cleaned after 7 days / next run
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
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  let prev = "";
  try { prev = readFileSync(file, "utf8"); } catch { prev = ""; }
  const entry = `${new Date().toISOString()} ${line}\n`;
  let combined = prev + entry;
  if (Buffer.byteLength(combined, "utf8") > MAX_LOG_BYTES) {
    combined = combined.slice(-Math.floor(MAX_LOG_BYTES * 0.8));
  }
  writeFileSync(file, combined, { mode: 0o600 });
}

export function shouldCheckAutomatically({ env = process.env, isTty = Boolean(process.stderr.isTTY && process.stdout.isTTY), headless = false, jsonOutput = false } = {}) {
  if (!isTty || headless || jsonOutput) return false;
  if (env.CI && env.CI !== "0" && env.CI !== "false") return false;
  if (env.GAUSS_NO_UPDATE_CHECK === "1") return false;
  const cfg = loadConfig(env);
  if (cfg.updates?.check === false) return false;
  return true;
}

export function formatUpdateNotice({ latest, current, installKind = "direct" }) {
  const cmd = installKind === "npm" ? "npm install -g gauss-harness@latest"
    : installKind === "brew" ? "brew upgrade gauss"
    : "gauss update";
  return [
    `gauss ${latest} available (you have ${current}) · run: ${cmd}`,
    `turn on automatic updates: gauss update --auto on · skip: gauss update --skip`,
  ].join("\n");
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
    const available = Boolean(latest && isStrictlyNewer(latest, currentVersion));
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
    const nextCache = {
      checkedAt: nowMs,
      latest: rel.version,
      notes: rel.notes.slice(0, 2000),
      lastNoticeAt: cached.lastNoticeAt || 0,
      lastNoticeVersion: cached.lastNoticeVersion || "",
      error: null,
    };
    writeJsonAtomic(cachePath, nextCache, 0o600);
    return {
      ok: true,
      fromCache: false,
      current: currentVersion,
      latest: rel.version,
      available: Boolean(rel.version && isStrictlyNewer(rel.version, currentVersion)),
      notes: rel.notes,
      assets: rel.assets,
      error: null,
    };
  } catch (err) {
    const nextCache = {
      checkedAt: nowMs,
      latest: cached.latest || null,
      notes: cached.notes || "",
      lastNoticeAt: cached.lastNoticeAt || 0,
      lastNoticeVersion: cached.lastNoticeVersion || "",
      error: err.message || String(err),
    };
    writeJsonAtomic(cachePath, nextCache, 0o600);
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
  const file = updateCacheFile(env);
  const cached = readJsonSafe(file, {});
  writeJsonAtomic(file, { ...cached, lastNoticeAt: nowMs, lastNoticeVersion: latest }, 0o600);
}

export function setSkippedVersion(version, env = process.env) {
  const cfg = loadConfig(env);
  saveConfigPatch({ updates: { ...cfg.updates, skippedVersion: version } }, env);
}

export function setAutoUpdate(enabled, env = process.env) {
  const cfg = loadConfig(env);
  const next = { ...cfg.updates, auto: Boolean(enabled) };
  saveConfigPatch({ updates: next }, env);
  if (!enabled) {
    try { rmSync(updateLogFile(env), { force: true }); } catch { /* ignore */ }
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

/**
 * Atomic verified installation into `installDir` with single `.previous` rollback copy.
 * Refuses to swap if checksum does not match. Always cleans up temporary staging directory.
 */
export function installVerifiedRelease({ sourceDir, expectedSha256, archivePath, installDir, env = process.env }) {
  if (archivePath && expectedSha256) {
    if (!verifySha256(archivePath, expectedSha256)) {
      throw new Error("Checksum verification failed: downloaded archive SHA-256 does not match SHA256SUMS");
    }
  }
  const stage = mkdtempSync(join(tmpdir(), "gauss-upd-"));
  const rollbackDir = `${installDir}.previous`;
  try {
    const stagedTarget = join(stage, "app");
    cpSync(sourceDir, stagedTarget, { recursive: true });
    mkdirSync(dirname(installDir), { recursive: true, mode: 0o700 });
    if (existsSync(rollbackDir)) rmSync(rollbackDir, { recursive: true, force: true });
    if (existsSync(installDir)) renameSync(installDir, rollbackDir);
    renameSync(stagedTarget, installDir);
    appendBoundedLog(`installed verified release to ${installDir}`, env);
    return { ok: true, installDir, rollbackDir };
  } catch (err) {
    // Restore if swap failed midway
    if (!existsSync(installDir) && existsSync(rollbackDir)) {
      try { renameSync(rollbackDir, installDir); } catch { /* ignore */ }
    }
    throw err;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

export function rollbackInstall(installDir, env = process.env) {
  const rollbackDir = `${installDir}.previous`;
  if (!existsSync(rollbackDir)) {
    throw new Error("No rollback copy available.");
  }
  const failedDir = `${installDir}.failed.${Date.now()}`;
  if (existsSync(installDir)) renameSync(installDir, failedDir);
  renameSync(rollbackDir, installDir);
  rmSync(failedDir, { recursive: true, force: true });
  appendBoundedLog(`rolled back ${installDir}`, env);
  return { ok: true, installDir };
}

export function cleanupStaleRollback(installDir, nowMs = Date.now()) {
  const rollbackDir = `${installDir}.previous`;
  if (!existsSync(rollbackDir)) return false;
  try {
    const st = statSync(rollbackDir);
    if ((nowMs - st.mtimeMs) >= ROLLBACK_MAX_AGE_MS) {
      rmSync(rollbackDir, { recursive: true, force: true });
      return true;
    }
  } catch { /* ignore */ }
  return false;
}

export function defaultInstallDir(env = process.env) {
  return join(gaussDataDir(env), "app");
}
