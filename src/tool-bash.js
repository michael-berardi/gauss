import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { binDirPath } from "./config.js";
import { headChars, headUtf8Bytes, tailChars, tailUtf8Bytes } from "./text.js";

const DEFAULT_TIMEOUT_S = 120;
const MIN_TIMEOUT_S = 1;
const MAX_TIMEOUT_S = 86400;
const DEFAULT_MAX_OUTPUT_CHARS = 12_000;
const MAX_DISK_READ_BYTES = 2_000_000;
/** Longest command passed as an argument: Linux refuses a single argument of 128 KB, macOS about 1 MB in all. */
const MAX_ARG_BYTES = 100_000;
/** After the shell ends, output still in its pipes arrives at once; a pipe that stays open belongs to a background process. */
const DRAIN_IDLE_MS = 400;
const DRAIN_MAX_MS = 1_500;
const DISK_BUFFER_BYTES = 4 * 1024 * 1024;
/** Most a saved copy of one command's output may grow to; past it the output is still read (pipes never block), not kept. */
export const DEFAULT_MAX_SAVED_BYTES = 32 * 1024 * 1024;
/** Output up to this size stays in memory: a saved copy is written only when the result is shortened or a background process holds the pipes. */
const MEM_BUFFER_MIN_BYTES = 64 * 1024;
/** The end of the output kept in memory once a saved copy is capped, so the result still shows how the command ended. */
const TAIL_KEEP_BYTES = 256 * 1024;

/** The saved-copy byte cap: `maxSavedBytes`, else `GAUSS_MAX_SAVED_BYTES`, else 32 MiB. 0 or invalid values fall back. */
export function resolveMaxSavedBytes(maxSavedBytes, env = process.env) {
  for (const v of [maxSavedBytes, env?.GAUSS_MAX_SAVED_BYTES]) {
    if (v === undefined || v === null || v === "") continue;
    const n = Math.floor(Number(v));
    if (Number.isFinite(n) && n > 0) return n;
  }
  return DEFAULT_MAX_SAVED_BYTES;
}

function bytesLabel(n) {
  if (n % (1024 * 1024) === 0) return `${n / (1024 * 1024)} MiB`;
  if (n % 1024 === 0) return `${n / 1024} KiB`;
  return `${n} B`;
}

/** Whether formatToolOutput would shorten `rawText` (mirrors its rule, footer included). */
function outputWouldTruncate(rawText, { maxChars = DEFAULT_MAX_OUTPUT_CHARS, maxBytes = 0, exitCode = 0, timedOut = false, timeoutS = 0, durationMs = 0 } = {}) {
  const cleaned = String(rawText ?? "").replace(/\r\n/g, "\n").replace(/\n+$/, "");
  if (cleaned.length > maxChars) return true;
  const byteCap = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : 0;
  if (!byteCap) return false;
  const secs = (durationMs / 1000).toFixed(2);
  const footer = timedOut ? `[timeout ${timeoutS}s · killed · ${secs}s]` : exitCode !== 0 ? `[exit ${exitCode} · ${secs}s]` : "";
  const footerBytes = footer ? Buffer.byteLength(footer, "utf8") + 1 : 0;
  return Buffer.byteLength(cleaned, "utf8") > Math.max(0, byteCap - footerBytes);
}
/** A killed command is usually a long job: say once how to run it so the next call does not hit the same wall. */
const TIMEOUT_HINT = "[timeout_s covers the whole command: check partial work before retrying; raise timeout_s, split it, or run it detached (`nohup CMD </dev/null > LOG 2>&1 & echo $!`) and poll LOG/PID]";

let utf8CtypeCache;
/**
 * The UTF-8 character locale for this platform, or "" when none is known to exist. Without one, commands in an agent shell
 * that has no locale (no LANG/LC_*) read UTF-8 as single bytes: macOS `pbcopy` turned "—" into "‚Äî" on the clipboard.
 */
function utf8Ctype(platform = process.platform) {
  if (platform === "darwin") return "en_US.UTF-8"; // shipped with every macOS release
  if (platform !== "linux") return "";
  if (utf8CtypeCache !== undefined) return utf8CtypeCache;
  let ok = existsSync("/usr/lib/locale/C.utf8") || existsSync("/usr/lib/locale/C.UTF-8");
  if (!ok) {
    try {
      const glibc = process.report?.getReport?.()?.header?.glibcVersionRuntime;
      if (!glibc) ok = true; // musl and other libcs understand C.UTF-8 without locale files
      else {
        const [major, minor] = String(glibc).split(".").map(Number);
        ok = major > 2 || (major === 2 && minor >= 35); // glibc 2.35 builds C.UTF-8 in
      }
    } catch { ok = false; }
  }
  utf8CtypeCache = ok ? "C.UTF-8" : "";
  return utf8CtypeCache;
}

/**
 * Environment additions that give a locale-less command shell UTF-8 character handling. Only LC_CTYPE is set, and only
 * when LANG, LC_ALL and LC_CTYPE are all unset, so messages, sorting and any locale the user chose stay as they were.
 */
export function utf8LocaleEnv(env = process.env, platform = process.platform) {
  const has = (k) => typeof env?.[k] === "string" && env[k].trim() !== "";
  if (has("LC_ALL") || has("LC_CTYPE") || has("LANG")) return {};
  const ctype = utf8Ctype(platform);
  return ctype ? { LC_CTYPE: ctype } : {};
}

/**
 * Smart head+tail output truncation:
 * - Zero `$ command` echo waste (the model already wrote the command).
 * - Small output returned verbatim.
 * - Large output shows 60% head + 40% tail + exact total bytes/lines + saved path.
 */
function formatOutputFooter({ outPath = "", exitCode = 0, timedOut = false, timeoutS = 0, durationMs = 0 } = {}) {
  const secs = (durationMs / 1000).toFixed(2);
  if (timedOut) {
    return `[timeout ${timeoutS}s · killed · ${secs}s${outPath ? ` · ${outPath}` : ""}]`;
  }
  if (exitCode !== 0) {
    return `[exit ${exitCode} · ${secs}s]`;
  }
  return "";
}

export function formatToolOutput(rawText, { maxChars = DEFAULT_MAX_OUTPUT_CHARS, maxBytes = 0, outPath = "", cappedAt = 0, totalBytes: explicitTotalBytes = 0, exitCode = 0, timedOut = false, timeoutS = 0, durationMs = 0 } = {}) {
  const cleaned = String(rawText ?? "").replace(/\r\n/g, "\n").replace(/\n+$/, "");
  const textBytes = Buffer.byteLength(cleaned, "utf8");
  const reportedBytes = Number.isFinite(explicitTotalBytes) && explicitTotalBytes > textBytes ? Math.floor(explicitTotalBytes) : textBytes;
  const totalLines = cleaned ? cleaned.split("\n").length : 0;

  const footer = formatOutputFooter({ outPath, exitCode, timedOut, timeoutS, durationMs });

  const byteCap = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : 0;
  const footerBytes = footer ? Buffer.byteLength(footer, "utf8") + 1 : 0;
  const bodyMaxBytes = byteCap > 0 ? Math.max(0, byteCap - footerBytes) : 0;

  let body = cleaned;
  if (cleaned.length > maxChars || (byteCap > 0 && textBytes > bodyMaxBytes)) {
    const saved = !outPath ? "" : cappedAt > 0
      ? ` · saved copy capped at ${bytesLabel(cappedAt)}: ${outPath}`
      : reportedBytes > textBytes
        ? ` · full output (${reportedBytes}B): ${outPath}`
        : ` · full output (${totalLines} lines, ${reportedBytes}B): ${outPath}`;
    const headCharBudget = Math.floor(maxChars * 0.6);
    const tailCharBudget = Math.max(0, maxChars - headCharBudget - 120);
    if (byteCap > 0) {
      const markerMaxBytes = Buffer.byteLength(`\n... [${cleaned.length} chars omitted${saved}] ...\n`, "utf8");
      const availBytes = Math.max(0, bodyMaxBytes - markerMaxBytes);
      if (availBytes > 0) {
        const headByteBudget = Math.floor(availBytes * 0.6);
        const tailByteBudget = Math.max(0, availBytes - headByteBudget);
        const head = headUtf8Bytes(headChars(cleaned, headCharBudget), headByteBudget);
        let tail = tailUtf8Bytes(tailChars(cleaned, tailCharBudget), tailByteBudget);
        if (head.length + tail.length >= cleaned.length) {
          tail = tailChars(tail, Math.max(0, cleaned.length - head.length - 1));
        }
        const omitted = Math.max(0, cleaned.length - head.length - tail.length);
        body = `${head}\n... [${omitted} chars omitted${saved}] ...\n${tail}`;
      } else {
        body = headUtf8Bytes(`... [${cleaned.length} chars omitted${saved}] ...`, bodyMaxBytes);
      }
    } else {
      const head = headChars(cleaned, headCharBudget);
      const tail = tailChars(cleaned, tailCharBudget);
      const omitted = cleaned.length - head.length - tail.length;
      body = `${head}\n... [${omitted} chars omitted${saved}] ...\n${tail}`;
    }
  }

  let finalOut = footer ? (body ? `${body}\n${footer}` : footer) : (body || "[exit 0]");
  if (byteCap > 0 && Buffer.byteLength(finalOut, "utf8") > byteCap) {
    finalOut = headUtf8Bytes(finalOut, byteCap);
  }
  return finalOut;
}

/** Output too large to load: its two ends, read straight from the file, within `maxChars` / `maxBytes`. */
function readEnds(file, size, maxChars, maxBytes = 0, { tailText = null, cappedAt = 0 } = {}) {
  let marker = cappedAt > 0
    ? `\n... [${size} bytes total, middle omitted · saved copy capped at ${bytesLabel(cappedAt)}: ${file}] ...\n`
    : `\n... [${size} bytes total, middle omitted · full output: ${file}] ...\n`;
  const byteCap = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : 0;
  if (byteCap > 0 && Buffer.byteLength(marker, "utf8") > byteCap) {
    marker = `... [${size}B: ${file}] ...`;
    if (Buffer.byteLength(marker, "utf8") > byteCap) {
      return headUtf8Bytes(marker, byteCap);
    }
  }
  const headBudget = Math.floor(maxChars * 0.6);
  const tailBudget = Math.max(0, maxChars - headBudget - marker.length);
  const availBytes = byteCap > 0 ? Math.max(0, byteCap - Buffer.byteLength(marker, "utf8")) : 0;
  const headByteBudget = byteCap > 0 ? Math.floor(availBytes * 0.6) : 0;
  const tailByteBudget = byteCap > 0 ? Math.max(0, availBytes - headByteBudget) : 0;
  const fd = openSync(file, "r");
  try {
    const read = (bytes, at) => {
      const buf = Buffer.alloc(Math.min(bytes, size));
      return buf.subarray(0, readSync(fd, buf, 0, buf.length, at)).toString("utf8");
    };
    const rawHead = read(Math.min(headBudget * 4, cappedAt || size), 0);
    const rawTail = tailBudget <= 0 ? ""
      : (tailText !== null ? tailText : read(tailBudget * 4, Math.max(0, size - tailBudget * 4))).replace(/\n+$/, "");
    const head = byteCap > 0 ? headUtf8Bytes(headChars(rawHead, headBudget), headByteBudget) : headChars(rawHead, headBudget);
    const tail = byteCap > 0 ? tailUtf8Bytes(tailChars(rawTail, tailBudget), tailByteBudget) : tailChars(rawTail, tailBudget);
    return `${head}${marker}${tail}`;
  } finally {
    closeSync(fd);
  }
}

const globalTrackedProcessGroups = new Set();
/** Saved-output writers still open for a background process that holds a finished command's pipes: { stream, child }. */
const heldStreams = new Set();

/** How many saved-output writers are still held open by background processes. */
export function heldStreamCount() {
  return heldStreams.size;
}

/**
 * Stops collecting output from background processes that outlived their command: closes the saved-output writers and
 * the pipes they read from. Safe to call any number of times; returns how many were closed.
 */
export function closeHeldStreams(ownerPgids = null, owner = null) {
  let filter = null;
  if (ownerPgids != null) {
    filter = ownerPgids instanceof Set ? ownerPgids : new Set(ownerPgids);
  }
  let n = 0;
  for (const h of [...heldStreams]) {
    // A detached descendant can hold the pipe after the original group is gone.
    // Prefer the stable token when both sides have one (a pgid can be reused).
    if (owner != null && h.owner != null) {
      if (h.owner !== owner) continue;
    } else if (filter ? !filter.has(h.pid) : owner != null) continue;
    heldStreams.delete(h);
    n += 1;
    try { h.child?.stdout?.destroy(); } catch { /* ignore */ }
    try { h.child?.stderr?.destroy(); } catch { /* ignore */ }
    try { h.stream?.end(); } catch { /* ignore */ }
  }
  return n;
}
/**
 * Marks every command this Gauss process runs (an environment variable its descendants inherit), so cleanup can tell
 * its own background jobs from an unrelated process that later reuses one of their ids.
 */
const JOB_OWNER = `${process.pid}-${randomUUID()}`;
export const JOB_OWNER_ENV = "GAUSS_JOB_OWNER";

function killProcessGroup(pid, sig = "SIGKILL") {
  if (!pid || pid <= 0) return;
  try {
    if (process.platform !== "win32") process.kill(-pid, sig);
    else process.kill(pid, sig);
  } catch {
    try { process.kill(pid, sig); } catch { /* already exited */ }
  }
}

function isProcessGroupAlive(pgid) {
  if (process.platform === "win32" || !Number.isInteger(pgid) || pgid <= 1 || pgid === process.pid) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function keepDetachedEnabled(env = process.env) {
  return /^(?:1|true|yes|on)$/i.test(String(env?.GAUSS_KEEP_DETACHED ?? "").trim());
}

/** Live members of the given process groups: Map pgid -> [pid]. */
function groupMembers(pgids) {
  const want = new Set(pgids);
  const out = new Map();
  let listing = "";
  try {
    listing = execFileSync("/bin/ps", ["-A", "-o", "pid=,pgid="], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] });
  } catch { return out; }
  for (const line of listing.split("\n")) {
    const [pid, pgid] = line.trim().split(/\s+/).map(Number);
    if (!want.has(pgid) || !(pid > 1) || pid === process.pid) continue;
    if (!out.has(pgid)) out.set(pgid, []);
    out.get(pgid).push(pid);
  }
  return out;
}

/** The environment entries of a process of this user ("KEY=value"), or null when they cannot be read. */
function environOf(pid) {
  try {
    if (process.platform === "linux") return readFileSync(`/proc/${pid}/environ`, "latin1").split("\0");
    // macOS and BSD: `ps -E` appends the environment (system binaries hide theirs).
    const line = execFileSync("/bin/ps", ["-E", "-p", String(pid), "-o", "command="], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] });
    return line.split(/\s+/);
  } catch {
    return null;
  }
}

/** True when the process carries this Gauss process's job marker in its environment. */
function ownedByThisProcess(pid) {
  return Boolean(environOf(pid)?.includes(`${JOB_OWNER_ENV}=${JOB_OWNER}`));
}

/** A job started as `GAUSS_KEEP_JOB=1 nohup CMD &` asked to outlive the session. */
function keepRequested(pid) {
  return Boolean(environOf(pid)?.some((e) => /^GAUSS_KEEP_JOB=(?:1|true|yes|on)$/i.test(e)));
}

/** When each tracked group's leader (the bash shell) was started, to recognise it later. */
const groupSpawnedAt = new Map();

function processStartMs(pid) {
  try {
    const start = execFileSync("/bin/ps", ["-p", String(pid), "-o", "lstart="], {
      env: { LC_ALL: "C", TZ: "UTC0" }, encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const ms = Date.parse(`${start} UTC`);
    return Number.isFinite(ms) ? ms : null;
  } catch {
    return null;
  }
}

/**
 * Whether a live group is still the one the bash tool started. While any member of a process group lives, its id
 * cannot be given to another process, so: a group whose leader is still there is ours when the leader started when
 * ours did; a group whose leader is gone is ours when a member carries this process's job marker (programs such as
 * node and browsers show it; system binaries hide their environment, and such a group is left alone).
 */
function groupOwned(pgid, pids) {
  if (pids.includes(pgid)) {
    const spawned = groupSpawnedAt.get(pgid);
    const started = processStartMs(pgid);
    return spawned !== undefined && started !== null && Math.abs(started - spawned) < 3000;
  }
  return pids.some(ownedByThisProcess);
}

/** Sends `sig` to every tracked group that is still ours (see groupOwned). */
function signalOwned(pgids, sig) {
  let hit = 0;
  for (const [pgid, pids] of groupMembers(pgids)) {
    if (!groupOwned(pgid, pids)) continue; // the id now belongs to someone else: never touched
    if (pids.some(keepRequested)) continue; // the job asked to be kept
    hit += 1;
    killProcessGroup(pgid, sig);
  }
  return hit;
}

/**
 * Stops background jobs this Gauss process started through the bash tool and left running (`nohup wrangler dev &`,
 * preview servers, headless browsers), so a closed session leaves no orphans holding CPU, memory or files. Only
 * processes that carry this process's job marker are signalled: an unrelated process that reused an id is never
 * touched. `GAUSS_KEEP_DETACHED=1` keeps them.
 */
export async function reapProcessGroups(groups = globalTrackedProcessGroups, { graceMs = 1500, env = process.env } = {}) {
  const snapshot = [...(groups || [])];
  const clearAll = () => {
    for (const pgid of snapshot) {
      groups?.delete?.(pgid);
      globalTrackedProcessGroups.delete(pgid);
      groupSpawnedAt.delete(pgid);
    }
  };
  if (snapshot.length === 0) return { reaped: 0, skipped: false };
  if (process.platform === "win32" || keepDetachedEnabled(env)) {
    clearAll();
    return { reaped: 0, skipped: true };
  }
  const live = snapshot.filter(isProcessGroupAlive);
  const reaped = live.length ? signalOwned(live, "SIGTERM") : 0;
  if (reaped > 0) {
    const deadline = performance.now() + Math.max(0, graceMs);
    while (performance.now() < deadline && live.some(isProcessGroupAlive)) await new Promise((r) => setTimeout(r, 50));
    const stubborn = live.filter(isProcessGroupAlive);
    if (stubborn.length) signalOwned(stubborn, "SIGKILL");
  }
  clearAll();
  return { reaped, skipped: false };
}

/** Synchronous variant for a forced exit (a second stop): SIGTERM only, same ownership rule. */
export function reapProcessGroupsSync(groups = globalTrackedProcessGroups, { env = process.env } = {}) {
  const snapshot = [...(groups || [])];
  if (process.platform === "win32" || keepDetachedEnabled(env)) {
    for (const pgid of snapshot) { groups?.delete?.(pgid); globalTrackedProcessGroups.delete(pgid); groupSpawnedAt.delete(pgid); }
    return 0;
  }
  const live = snapshot.filter(isProcessGroupAlive);
  const hit = live.length ? signalOwned(live, "SIGTERM") : 0;
  for (const pgid of snapshot) { groups?.delete?.(pgid); globalTrackedProcessGroups.delete(pgid); groupSpawnedAt.delete(pgid); }
  return hit;
}

export function validateBashArgs(args, defaultTimeoutS = DEFAULT_TIMEOUT_S) {
  if (!args || typeof args !== "object") {
    return { error: "bash: arguments must be a JSON object with `command`" };
  }
  const command = args.command;
  if (typeof command !== "string" || !command.trim()) {
    return { error: "bash: `command` must be a non-empty string" };
  }
  if (command.includes("\0")) return { error: "bash: `command` must not contain NUL characters" };
  let timeoutS = defaultTimeoutS;
  if (args.timeout_s !== undefined && args.timeout_s !== null) {
    const n = Number(args.timeout_s);
    if (!Number.isFinite(n) || n < MIN_TIMEOUT_S || n > MAX_TIMEOUT_S) {
      return { error: `bash: timeout_s must be between ${MIN_TIMEOUT_S} and ${MAX_TIMEOUT_S}, got ${JSON.stringify(args.timeout_s)}` };
    }
    timeoutS = Math.floor(n);
  }
  return { command, timeoutS };
}

/**
 * Execute a single bash command using fast non-login bash (`--noprofile --norc`).
 * Writes raw stdout+stderr directly to `outPath` so huge outputs never OOM Node.
 */
export async function runBashTool(args, opts = {}) {
  try {
    return await runBash(args, opts);
  } catch (err) {
    // A command that cannot even be started is that call's result; it must not end the turn.
    const cap = Number.isFinite(opts?.maxOutputBytes) && opts.maxOutputBytes > 0 ? Math.floor(opts.maxOutputBytes) : 0;
    const msg = `bash: could not run the command: ${err.message}`;
    return { output: cap > 0 ? headUtf8Bytes(msg, cap) : msg, exitCode: 127, timedOut: false, durationMs: 0, outPath: "", isError: true };
  }
}

function formatTimeoutSeconds(seconds) {
  return String(Math.round(seconds * 100) / 100);
}

function formatToolDeadlineNote({ maxTimeoutS, effectiveTimeoutS, requestedTimeoutS, expiredBeforeStart = false }) {
  const limitLabel = maxTimeoutS > 0 ? `${formatTimeoutSeconds(maxTimeoutS)}s` : `${formatTimeoutSeconds(effectiveTimeoutS)}s`;
  const reqNote = requestedTimeoutS > effectiveTimeoutS ? ` (requested ${requestedTimeoutS}s)` : "";
  if (expiredBeforeStart) {
    return `[tool deadline ${limitLabel}${reqNote}: single-call tool deadline was already reached before this command started. Launch long work detached in its own fast call (\`nohup CMD </dev/null > LOG 2>&1 & echo $!\`) and poll LOG/PID in short follow-up calls (<=60s) instead of waiting in one bash call.]`;
  }
  return `[tool deadline ${limitLabel}${reqNote}: command exceeded the single-call tool deadline and was stopped to avoid wedging the tool bridge. Launch long work detached in its own fast call (\`nohup CMD </dev/null > LOG 2>&1 & echo $!\`) and poll LOG/PID in short follow-up calls (<=60s) instead of waiting in one bash call.]`;
}

async function runBash(args, {
  cwd,
  outDir,
  turn = 1,
  callIndex = 0,
  defaultTimeoutS = DEFAULT_TIMEOUT_S,
  maxTimeoutS = 0,
  deadlineAt = 0,
  maxOutputChars = DEFAULT_MAX_OUTPUT_CHARS,
  maxOutputBytes = 0,
  sessionDir = "",
  transcriptPath = "",
  env = process.env,
  signal,
  onStart,
  processGroups = null,
  heldOwner = null,
  tempOut = false,
  maxSavedBytes,
  keepOutput = false,
} = {}) {
  const strictOutputCap = Number.isFinite(maxOutputBytes) && maxOutputBytes > 0 ? Math.floor(maxOutputBytes) : 0;
  const clampCap = (text) => (strictOutputCap > 0 && Buffer.byteLength(String(text), "utf8") > strictOutputCap ? headUtf8Bytes(String(text), strictOutputCap) : String(text));
  const savedCap = resolveMaxSavedBytes(maxSavedBytes, env);
  const checked = validateBashArgs(args, defaultTimeoutS);
  if (checked.error) {
    return { output: clampCap(checked.error), exitCode: 2, timedOut: false, durationMs: 0, outPath: "", isError: true };
  }
  const { command, timeoutS: requestedTimeoutS } = checked;
  // Already stopped: a command that is started and then killed may still have done its work.
  if (signal?.aborted) {
    return { output: clampCap("[cancelled]"), exitCode: 130, timedOut: false, durationMs: 0, outPath: "", isError: true, cancelled: true, aborted: true, timeoutS: requestedTimeoutS };
  }

  const capMsFromMax = Number.isFinite(maxTimeoutS) && maxTimeoutS > 0 ? maxTimeoutS * 1000 : Infinity;
  const capMsFromDeadline = Number.isFinite(deadlineAt) && deadlineAt > 0 ? deadlineAt - Date.now() : Infinity;
  const capMs = Math.min(capMsFromMax, capMsFromDeadline);
  const hasCap = capMs < Infinity;
  if (hasCap && capMs <= 0) {
    const expiredNote = formatToolDeadlineNote({ maxTimeoutS, effectiveTimeoutS: 0, requestedTimeoutS, expiredBeforeStart: true });
    return {
      output: clampCap(expiredNote),
      exitCode: 124,
      timedOut: true,
      durationMs: 0,
      outPath: "",
      isError: true,
      aborted: false,
      timeoutS: 0,
    };
  }
  const requestedMs = requestedTimeoutS * 1000;
  const effectiveMs = hasCap ? Math.min(requestedMs, capMs) : requestedMs;
  const clampedByCap = hasCap && capMs <= requestedMs;
  const timeoutS = Number(formatTimeoutSeconds(effectiveMs / 1000));

  mkdirSync(cwd, { recursive: true });
  // The saved copy is created only when needed (output too long to return whole, or still arriving from a background
  // process); short output never leaves a file behind.
  let outPath = "";
  if (outDir) outPath = join(outDir, `t${String(turn).padStart(3, "0")}_c${callIndex}.txt`);
  // In-memory agents touch disk only on the first spill, never on construction.
  const ensureOutDir = () => {
    const created = mkdirSync(outDir, { recursive: true, mode: 0o700 });
    if (tempOut && created) {
      writeFileSync(join(outDir, ".gauss-owner.json"), JSON.stringify({ pid: process.pid, createdAt: Date.now() }), { mode: 0o600, flag: "wx" });
    }
  };
  const memLimit = Math.max(MEM_BUFFER_MIN_BYTES, Math.min(MAX_DISK_READ_BYTES, Math.floor(maxOutputChars * 4) || 0));

  const binPath = binDirPath();
  const childEnv = {
    ...env,
    ...utf8LocaleEnv(env),
    [JOB_OWNER_ENV]: JOB_OWNER,
    PATH: env.PATH ? `${binPath}:${env.PATH}` : binPath,
  };
  // The pane's UI transcript belongs to Gauss itself; a tool must never write into it.
  delete childEnv.ULTRATERM_UI_TRANSCRIPT_FILE;
  delete childEnv.ULTRATERM_UI_SESSION_ID;
  delete childEnv.ULTRATERM_MAIN_SCREEN;
  // In-memory agents (e.g. USAP workers) must not inherit a parent session's transcript path.
  delete childEnv.GAUSS_SESSION;
  delete childEnv.GAUSS_TRANSCRIPT;
  if (sessionDir) childEnv.GAUSS_SESSION = sessionDir;
  if (transcriptPath) childEnv.GAUSS_TRANSCRIPT = transcriptPath;

  const shell = process.platform === "win32" ? (env.COMSPEC || "cmd.exe") : "/bin/bash";
  let scriptDir = "";
  let argv = ["--noprofile", "--norc", "-c", command];
  if (process.platform === "win32") {
    argv = ["/c", command];
  } else if (Buffer.byteLength(command) > MAX_ARG_BYTES) {
    scriptDir = mkdtempSync(join(tmpdir(), "gauss-cmd-"));
    const script = join(scriptDir, "command.sh");
    writeFileSync(script, command, { mode: 0o600 });
    argv = ["--noprofile", "--norc", script];
  }
  try {
    return await spawnBash();
  } finally {
    if (scriptDir) rmSync(scriptDir, { recursive: true, force: true });
  }

  async function spawnBash() {

  const t0 = performance.now();
  onStart?.(command, callIndex);

  return await new Promise((resolve) => {
    let stream = null;
    let chunks = [];
    let memBytes = 0;
    let paused = false;
    let written = 0; // bytes in the saved copy
    let capped = false; // the saved copy reached savedCap
    let totalBytes = 0; // bytes the command printed
    let tailChunks = [];
    let tailBytes = 0;
    let heldEntry = null;

    const child = spawn(shell, argv, {
      cwd,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    if (process.platform !== "win32" && child.pid > 1) {
      globalTrackedProcessGroups.add(child.pid);
      groupSpawnedAt.set(child.pid, Date.now());
      processGroups?.add?.(child.pid);
    }

    const resume = () => {
      paused = false;
      child.stdout?.resume();
      child.stderr?.resume();
    };
    const pushTail = (buf) => {
      tailChunks.push(buf);
      tailBytes += buf.length;
      while (tailChunks.length > 1 && tailBytes - tailChunks[0].length >= TAIL_KEEP_BYTES) tailBytes -= tailChunks.shift().length;
    };
    const writeOut = (buf) => {
      if (!stream || capped) return true;
      const room = savedCap - written;
      if (buf.length <= room) {
        written += buf.length;
        return stream.write(buf);
      }
      if (room > 0) stream.write(buf.subarray(0, room));
      written = savedCap;
      capped = true;
      return stream.write(`\n[saved copy capped at ${bytesLabel(savedCap)}]\n`);
    };
    const discardCopy = () => {
      stream = null;
      outPath = "";
      capped = false;
      written = 0;
    };
    const openFile = () => {
      if (stream || !outPath) return;
      try {
        ensureOutDir();
        stream = createWriteStream(outPath, { mode: 0o600, highWaterMark: DISK_BUFFER_BYTES });
      } catch {
        outPath = "";
        return;
      }
      const own = stream;
      // A full disk or a removed folder loses the saved copy, not the host process; what follows is kept in memory.
      own.on("error", () => {
        if (stream === own) discardCopy();
        if (heldEntry?.stream === own) heldStreams.delete(heldEntry);
        resume();
      });
      own.on("drain", resume);
      own.on("close", () => { if (heldEntry?.stream === own) heldStreams.delete(heldEntry); });
      // Opening a WriteStream is asynchronous. Retain a bounded fallback until
      // the writer has actually succeeded, including on late write errors.
      for (const b of chunks) { pushTail(b); writeOut(b); }
    };
    if (outPath && keepOutput) openFile();

    let timedOut = false;
    let aborted = false;
    let settled = false;
    let shellExit = null; // set once the shell itself has ended
    let drainTimer = null;
    let drainUntil = 0;
    let arrivals = 0;

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessGroup(child.pid, "SIGKILL");
    }, Math.max(1, Math.floor(effectiveMs)));
    timer.unref?.();

    const onAbort = () => {
      aborted = true;
      killProcessGroup(child.pid, "SIGKILL");
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });

    // The shell has ended but its pipes are open: wait while output still arrives, then leave the rest to the background
    // process that holds them. Waiting for it would hang the call until the timeout, which then killed that process.
    const armDrain = () => {
      clearTimeout(drainTimer);
      const seen = arrivals;
      drainTimer = setTimeout(() => {
        // A busy host runs timers before it reads: look at the pipes once more before deciding they are idle.
        setImmediate(() => setImmediate(() => {
          if (settled) return;
          if ((arrivals !== seen || paused) && performance.now() < drainUntil) armDrain();
          else finish(shellExit.code, "", { held: true });
        }));
      }, Math.max(0, Math.min(DRAIN_IDLE_MS, drainUntil - performance.now())));
    };

    const onData = (buf) => {
      arrivals += 1;
      totalBytes += buf.length;
      if (!stream && outPath && !settled && memBytes + buf.length > memLimit) {
        openFile(); // flush earlier chunks; the crossing chunk is handled once below
      }
      if (stream) {
        pushTail(buf);
        // Output faster than the disk waits in the pipe, not in memory. Past the cap nothing is written: keep draining.
        if (!writeOut(buf) && !paused && !capped) {
          paused = true;
          child.stdout?.pause();
          child.stderr?.pause();
        }
      }
      if (!settled && memBytes < MAX_DISK_READ_BYTES) {
        chunks.push(buf);
        memBytes += buf.length;
      }
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);

    const finish = (code, errMsg, { held = false } = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(drainTimer);
      signal?.removeEventListener("abort", onAbort);
      if (process.platform !== "win32" && child.pid > 1 && !isProcessGroupAlive(child.pid)) {
        globalTrackedProcessGroups.delete(child.pid);
        groupSpawnedAt.delete(child.pid);
        processGroups?.delete?.(child.pid);
      }
      const durationMs = performance.now() - t0;

      const finalize = (writeError) => {
        // The write/end callback can precede the stream's error event.
        if (writeError) discardCopy();
        if (aborted) {
          resolve({ output: clampCap("[cancelled]"), exitCode: 130, timedOut: false, durationMs, outPath: stream || held ? outPath : "", isError: true, cancelled: true, aborted: true, timeoutS });
          return;
        }
        let raw = "";
        const exitCode = code ?? (timedOut ? 124 : 1);
        const extraLines = [];
        if (timedOut && clampedByCap) {
          extraLines.push(formatToolDeadlineNote({ maxTimeoutS, effectiveTimeoutS: timeoutS, requestedTimeoutS }));
        } else if (timedOut) {
          extraLines.push(TIMEOUT_HINT);
        }
        if (held && !timedOut) {
          extraLines.push(`[a background process is still running${stream && outPath ? `; its further output goes to ${outPath}` : ""}]`);
        }
        let extraSuffix = extraLines.length ? `\n${extraLines.join("\n")}` : "";
        const totalCap = Number.isFinite(maxOutputBytes) && maxOutputBytes > 0 ? Math.floor(maxOutputBytes) : 0;
        if (totalCap > 0 && extraSuffix && Buffer.byteLength(extraSuffix, "utf8") > totalCap) {
          extraSuffix = headUtf8Bytes(extraSuffix, totalCap);
        }
        const byteCap = totalCap > 0
          ? Math.max(0, totalCap - Buffer.byteLength(extraSuffix, "utf8"))
          : 0;
        let resultPath = outPath;
        let knownTotalBytes = 0;
        const previewFooter = formatOutputFooter({ outPath, exitCode, timedOut, timeoutS, durationMs });
        const previewFooterBytes = previewFooter ? Buffer.byteLength(previewFooter, "utf8") + 1 : 0;
        const previewByteCap = byteCap > 0 ? Math.max(0, byteCap - previewFooterBytes) : 0;
        const previewCharCap = previewFooter ? Math.max(256, maxOutputChars - previewFooter.length - 1) : maxOutputChars;
        if (errMsg) {
          raw = errMsg;
          if (!stream) resultPath = "";
        } else if (stream && outPath) {
          try {
            if (capped) {
              knownTotalBytes = totalBytes;
              const tailText = Buffer.concat(tailChunks).toString("utf8");
              raw = readEnds(outPath, totalBytes, previewCharCap, previewByteCap, { tailText, cappedAt: savedCap });
            } else {
              const st = statSync(outPath);
              knownTotalBytes = st.size;
              raw = st.size <= MAX_DISK_READ_BYTES ? readFileSync(outPath, "utf8") : readEnds(outPath, st.size, previewCharCap, previewByteCap);
            }
          } catch (err) {
            raw = `[the output could not be read back: ${err.message}]`;
          }
        } else {
          raw = Buffer.concat(chunks).toString("utf8");
          resultPath = "";
          // Short output is returned whole and leaves no file; a shortened result keeps its full copy on disk.
          if (outPath && outputWouldTruncate(raw, { maxChars: maxOutputChars, maxBytes: byteCap, exitCode, timedOut, timeoutS, durationMs })) {
            try {
              ensureOutDir();
              const bytes = Buffer.concat(chunks);
              writeFileSync(outPath, bytes.length > savedCap
                ? Buffer.concat([bytes.subarray(0, savedCap), Buffer.from(`\n[saved copy capped at ${bytesLabel(savedCap)}]\n`)])
                : bytes, { mode: 0o600 });
              if (bytes.length > savedCap) { capped = true; written = savedCap; } else written = bytes.length;
              resultPath = outPath;
            } catch { /* no saved copy: the shortened result still stands */ }
          }
        }
        chunks = []; // a background descendant may keep this closure alive
        let output = byteCap === 0 && totalCap > 0
          ? ""
          : formatToolOutput(raw, { maxChars: maxOutputChars, maxBytes: byteCap, outPath: resultPath, cappedAt: capped ? written : 0, totalBytes: knownTotalBytes, exitCode, timedOut, timeoutS, durationMs });
        if (extraSuffix) output = output ? `${output}${extraSuffix}` : extraSuffix.replace(/^\n/, "");
        if (totalCap > 0 && Buffer.byteLength(output, "utf8") > totalCap) {
          output = headUtf8Bytes(output, totalCap);
        }
        resolve({
          output, exitCode, timedOut, durationMs, outPath: resultPath, isError: exitCode !== 0 || timedOut,
          ...(timedOut ? { aborted: false, timeoutS } : {}),
          ...(capped ? { savedCapped: true, savedBytes: written, totalBytes } : {}),
        });
      };

      if (held && !stream && outPath) openFile(); // what the background process prints next needs somewhere to go
      if (!stream) finalize();
      else if (held) {
        // The writer stays open for the background process, without keeping the host alive for it.
        heldStreams.add(heldEntry = { stream, child, pid: child.pid, owner: heldOwner });
        child.unref?.();
        child.stdout?.unref?.();
        child.stderr?.unref?.();
        stream.write("", finalize);
      } else stream.end(finalize);
    };

    child.once("error", (err) => finish(127, `bash spawn error: ${err.message}`));
    child.once("exit", (code) => {
      shellExit = { code };
      drainUntil = performance.now() + (timedOut ? Math.min(DRAIN_MAX_MS, 250) : DRAIN_MAX_MS);
      armDrain();
    });
    child.once("close", (code) => {
      clearTimeout(drainTimer);
      if (settled) {
        if (heldEntry) heldStreams.delete(heldEntry);
        stream?.end();
      } else finish(code);
    });
  });
  }
}

/**
 * Execute multiple bash tool calls concurrently (up to `maxConcurrency`),
 * returning results in the exact order of `calls`.
 */
export async function runBashBatch(calls, opts = {}) {
  const maxConcurrency = Math.max(1, Number(opts.maxConcurrency || 6));
  const callOpts = (c, idx) => ({
    ...opts,
    ...(c?.deadlineAt ? { deadlineAt: c.deadlineAt } : {}),
    ...(c?.maxTimeoutS ? { maxTimeoutS: c.maxTimeoutS } : {}),
    callIndex: idx,
  });
  if (calls.length <= 1) {
    if (!calls.length) return [];
    const c = calls[0];
    return [await runBashTool(c.args, callOpts(c, 0))];
  }
  const results = new Array(calls.length);
  let cursor = 0;
  async function worker() {
    while (cursor < calls.length) {
      const idx = cursor++;
      results[idx] = await runBashTool(calls[idx].args, callOpts(calls[idx], idx));
    }
  }
  const workers = Array.from({ length: Math.min(maxConcurrency, calls.length) }, () => worker());
  await Promise.all(workers);
  return results;
}
