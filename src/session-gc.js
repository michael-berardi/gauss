import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { lstat, readdir, readFile, rmdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { gaussCacheDir, isValidSessionId, sessionsRoot } from "./config.js";

/**
 * Best-effort disk cleanup for sessions nobody is using any more.
 *
 * - A session whose files have not changed for `GAUSS_SESSION_TTL_DAYS` (default 14; 0 turns all of this off) loses its
 *   `out/` folder (saved copies of long command output). Only empty sessions with no other state are removed whole.
 *   Sessions with archives, snapshots, plans or unrecognized entries are skipped.
 * - Folders a Gauss process left in the temporary directory (`gauss-out-*`, `gauss-agy-*`) are removed once untouched
 *   for 24 hours, only when they identify an owner that is no longer alive.
 *
 * Never touched: the current session, any session whose `meta.json` names a live process, anything while running
 * without a kept session (`persistSession: false`). Every step swallows its own errors; nothing here may end a run.
 */

export const DEFAULT_SESSION_TTL_DAYS = 14;
export const SESSION_GC_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const TEMP_DIR_TTL_MS = 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const TEMP_PREFIX_RE = /^gauss-(?:out|agy)-[A-Za-z0-9]+$/;
/** A transcript larger than this is a real conversation without reading it. */
const SMALL_TRANSCRIPT_BYTES = 4096;

/** The inactivity limit in ms, or 0 when cleanup is off. */
export function sessionTtlMs(env = process.env) {
  const raw = String(env?.GAUSS_SESSION_TTL_DAYS ?? "").trim();
  if (raw === "") return DEFAULT_SESSION_TTL_DAYS * DAY_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_SESSION_TTL_DAYS * DAY_MS;
  return n * DAY_MS;
}

/** True when `pid` is a running process (or one we may not signal: still alive). Our own pid counts as alive. */
export function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  if (n === process.pid) return true;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code !== "ESRCH"; // only a confirmed missing process is dead
  }
}

const OUTPUT_FILE = /^t\d+_c\d+\.txt$/;
const OWNER_FILE = ".gauss-owner.json";
const TRANSCRIPTS = ["transcript.json", "transcript.last_good.json"];
const validPid = (pid) => Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff;

async function readJson(file) {
  const st = await lstat(file);
  if (!st.isFile()) throw new Error("Not a regular file");
  return JSON.parse(await readFile(file, "utf8"));
}

// Only delete inspected, explicitly recognized entries. No symlinks or recursive
// rm: even a file added during the sweep must survive. Any error skips the tree.
async function inspectTree(dir, cutoff, allowed, prefix = "") {
  const st = await lstat(dir);
  if (!st.isDirectory() || !(st.mtimeMs <= cutoff)) return null;
  const files = [];
  for (const name of await readdir(dir)) {
    const path = join(dir, name);
    const key = prefix + name;
    const info = await lstat(path);
    if (!(info.mtimeMs <= cutoff) || !allowed(key, info)) return null;
    if (info.isDirectory()) {
      const children = await inspectTree(path, cutoff, allowed, `${key}/`);
      if (!children) return null;
      for (const child of children) files.push(child);
      continue;
    }
    if (!info.isFile()) return null;
    files.push({ path, key, info });
  }
  files.push({ path: dir, key: prefix.slice(0, -1), info: st });
  return files;
}

async function checkUnchanged({ path, info }) {
  const current = await lstat(path);
  if (current.dev !== info.dev || current.ino !== info.ino || (info.isFile() && current.ctimeMs !== info.ctimeMs)) {
    throw new Error("Entry changed during cleanup");
  }
}

async function removeInspected(entries, active = () => false, owner = null) {
  let bytes = 0;
  for (const entry of entries) {
    const { path, info } = entry;
    await checkUnchanged(entry);
    // A concurrent resume replaces meta.json atomically. Stop even if another
    // process claimed the session partway through a large output directory.
    if (owner && entry !== owner) await checkUnchanged(owner);
    if (active()) throw new Error("Session resumed");
    if (info.isDirectory()) await rmdir(path);
    else {
      await unlink(path);
      bytes += info.size;
    }
    if (entry === owner) owner = null;
  }
  return bytes;
}

function sessionEntry(key, info) {
  if (info.isDirectory()) return key === "out";
  return key === "meta.json" || TRANSCRIPTS.includes(key) || (key.startsWith("out/") && OUTPUT_FILE.test(key.slice(4)));
}

/** Prunes inactive sessions under `root`. `currentSessionDir` may follow an interactive session switch. */
export async function sweepSessions({
  env = process.env,
  root = sessionsRoot(env),
  now = Date.now(),
  ttlMs = sessionTtlMs(env),
  currentSessionDir = "",
  persistSession = true,
  isAlive = pidAlive,
} = {}) {
  const report = { scanned: 0, prunedOut: 0, removedSessions: 0, skippedLive: 0, freedBytes: 0 };
  if (!persistSession || !(ttlMs > 0)) return report;
  let entries;
  try { entries = await readdir(root, { withFileTypes: true }); } catch { return report; }
  for (const d of entries) {
    if (!d.isDirectory() || !isValidSessionId(d.name)) continue;
    const dir = join(root, d.name);
    const active = () => {
      const current = typeof currentSessionDir === "function" ? currentSessionDir() : currentSessionDir;
      return Boolean(current) && resolve(dir) === resolve(current);
    };
    try {
      if (active()) continue;
      report.scanned += 1;
      const metaFile = join(dir, "meta.json");
      const meta = await readJson(metaFile);
      if (meta?.sessionId !== d.name || !validPid(meta.pid)) continue;
      if (isAlive(meta.pid)) { report.skippedLive += 1; continue; }
      const tree = await inspectTree(dir, now - ttlMs, sessionEntry);
      const owner = tree?.find(({ key }) => key === "meta.json");
      if (!owner) continue;
      let empty = !meta.todos?.length;
      for (const { key, info, path } of tree) {
        if (!TRANSCRIPTS.includes(key)) continue;
        if (info.size > SMALL_TRANSCRIPT_BYTES) { empty = false; continue; }
        const data = await readJson(path);
        const messages = Array.isArray(data) ? data : data?.messages;
        if (!Array.isArray(messages)) throw new Error("Invalid transcript");
        if (messages.length) empty = false;
      }
      // Keep the ownership proof until all other files have been removed.
      const targets = tree.filter(({ key }) => key === "out" || key.startsWith("out/"));
      if (empty) {
        targets.push(...tree.filter(({ key }) => TRANSCRIPTS.includes(key)));
        targets.push(owner, tree.at(-1));
      }
      if (!targets.length) continue;
      // A different process might have resumed this session during inspection.
      const latest = await readJson(metaFile);
      if (latest?.sessionId !== d.name || latest.pid !== meta.pid || isAlive(latest.pid) || active()) continue;
      report.freedBytes += await removeInspected(targets, active, owner);
      if (empty) report.removedSessions += 1;
      else report.prunedOut += 1;
    } catch { /* one session's trouble never stops the sweep */ }
  }
  return report;
}

const AGY_DIRS = new Set([".agents", ".agents/agents", ".agents/agents/gauss-bridge"]);
function agyEntry(key, info) {
  return info.isDirectory() ? AGY_DIRS.has(key)
    : key === OWNER_FILE || key === ".agents/agents/gauss-bridge/agent.md" || /^acp\.log(?:\.\d+)?$/.test(key);
}

/** Removes owned `gauss-out-*` / `gauss-agy-*` folders in `dir` untouched for `ttlMs`. */
export async function sweepTempDirs({ dir = tmpdir(), now = Date.now(), ttlMs = TEMP_DIR_TTL_MS, keep = [], isAlive = pidAlive } = {}) {
  const report = { scanned: 0, removed: 0 };
  const kept = new Set(keep.filter(Boolean).map((p) => resolve(p)));
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return report; }
  for (const d of entries) {
    if (!d.isDirectory() || !TEMP_PREFIX_RE.test(d.name)) continue;
    const p = join(dir, d.name);
    if (kept.has(resolve(p))) continue;
    report.scanned += 1;
    try {
      const output = d.name.startsWith("gauss-out-");
      const tree = await inspectTree(p, now - ttlMs, output
        ? (key, info) => info.isFile() && (key === OWNER_FILE || OUTPUT_FILE.test(key))
        : agyEntry);
      if (!tree) continue;
      if (output) {
        const owner = await readJson(join(p, OWNER_FILE));
        if (!validPid(owner?.pid) || isAlive(owner.pid) || !Number.isFinite(owner.createdAt)
          || owner.createdAt <= 0 || owner.createdAt > now - ttlMs) continue;
      } else {
        const pids = tree.filter(({ key }) => key.startsWith("acp.log.")).map(({ key }) => Number(key.slice(8)));
        if (pids.some((pid) => !validPid(pid) || isAlive(pid))) continue;
        const hasOwner = tree.some(({ key }) => key === OWNER_FILE);
        if (hasOwner) {
          const owner = await readJson(join(p, OWNER_FILE));
          if (!validPid(owner?.pid) || isAlive(owner.pid) || !Number.isFinite(owner.createdAt)
            || owner.createdAt <= 0 || owner.createdAt > now - ttlMs) continue;
        } else if (!pids.length) {
          continue;
        }
      }
      await removeInspected(tree);
      report.removed += 1;
    } catch { /* ignore */ }
  }
  return report;
}

export function sessionGcStampPath(env = process.env) {
  return join(gaussCacheDir(env), "session-gc.json");
}

/** True when the last sweep was under `intervalMs` ago. */
export function sessionGcThrottled(env = process.env, now = Date.now(), intervalMs = SESSION_GC_INTERVAL_MS) {
  try {
    const at = Number(JSON.parse(readFileSync(sessionGcStampPath(env), "utf8"))?.at);
    return Number.isFinite(at) && now - at >= 0 && now - at < intervalMs;
  } catch {
    return false;
  }
}

/**
 * One throttled sweep (at most every 6 hours): sessions, then temporary folders. Never throws. Returns the reports, or
 * { skipped } with the reason.
 */
export async function runSessionGc({
  env = process.env,
  now = Date.now(),
  currentSessionDir = "",
  persistSession = true,
  force = false,
  tmpRoot = tmpdir(),
  keepTemp = [],
} = {}) {
  try {
    if (!persistSession) return { skipped: "no-session" };
    const ttlMs = sessionTtlMs(env);
    if (!(ttlMs > 0)) return { skipped: "disabled" };
    if (!force && sessionGcThrottled(env, now)) return { skipped: "throttled" };
    try {
      const stamp = sessionGcStampPath(env);
      mkdirSync(dirname(stamp), { recursive: true, mode: 0o700 });
      writeFileSync(stamp, JSON.stringify({ at: now, pid: process.pid }) + "\n", { mode: 0o600 });
    } catch { /* unthrottled next time; still sweep */ }
    const sessions = await sweepSessions({ env, now, ttlMs, currentSessionDir, persistSession });
    const temp = await sweepTempDirs({ dir: tmpRoot, now, keep: keepTemp });
    return { sessions, temp };
  } catch (err) {
    return { skipped: "error", error: String(err?.message || err) };
  }
}

/** Runs runSessionGc shortly after start-up, off the start-up path; the timer never keeps the process alive. */
export function scheduleSessionGc(opts = {}, delayMs = 3000) {
  if (opts.persistSession === false) return null;
  const timer = setTimeout(() => { runSessionGc(opts).catch(() => {}); }, Math.max(0, delayMs));
  timer.unref?.();
  return timer;
}
