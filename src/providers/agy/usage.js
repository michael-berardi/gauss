import { execFile, execFileSync } from "node:child_process";
import { agyBucketSlug } from "./models.js";

/**
 * `agy usage` subscription meters.
 *
 * `agy usage` prints tab-separated buckets, each with a window, the percentage still *remaining* and
 * the reset time (a disabled window has no reset):
 *
 *   Gemini Models	Weekly Limit Remaining	0%	2026-12-12T21:51:55Z
 *   Gemini Models	Five Hour Limit Remaining	disabled	
 *   Claude and GPT models	Weekly Limit Remaining	100%	2026-12-19T00:41:57Z
 *
 * Both buckets are quota of the one Google/Antigravity subscription, so they are reported as a single
 * meter named "Gemini" (kept apart from any Claude Code subscription meter), with the provider's own
 * bucket labels preserved inside it. Reading is offline and spends no quota.
 */

export const AGY_METER_ID = "gemini";
export const AGY_METER_LABEL = "Gemini";

const WINDOW_LABELS = [
  [/weekly/i, { id: "weekly", label: "weekly" }],
  [/five\s*hour|5\s*hour/i, { id: "five-hour", label: "5h" }],
];

function windowIdentity(label) {
  for (const [re, identity] of WINDOW_LABELS) if (re.test(label)) return identity;
  const clean = String(label || "").replace(/\s*limit\s*remaining\s*/i, "").trim();
  return { id: agyBucketSlug(clean), label: clean || "window" };
}

function parseValue(raw) {
  const value = String(raw || "").trim();
  if (/^disabled$/i.test(value)) return { disabled: true, remainingPct: null, usedPct: null };
  const m = /^(\d+(?:\.\d+)?)\s*%$/.exec(value);
  if (!m) return null;
  const remainingPct = Math.max(0, Math.min(100, Number(m[1])));
  return { disabled: false, remainingPct, usedPct: Math.max(0, Math.min(100, 100 - remainingPct)) };
}

/**
 * Parse `agy usage` text into one "Gemini" meter with a bucket per quota pool.
 * Returns `{ meters: [{ id, label, source, buckets: [{ id, label, windows: [{ id, label, remainingPct, usedPct, resetsAt, disabled }] }] }] }`.
 */
export function parseAgyUsage(text) {
  const buckets = new Map();
  let unparsed = 0;
  for (const line of String(text || "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split("\t").map((p) => p.trim());
    if (parts.length < 3) { unparsed += 1; continue; }
    const [bucketLabel, windowLabel, rawValue, resetsAt = ""] = parts;
    const value = parseValue(rawValue);
    if (!bucketLabel || !value) { unparsed += 1; continue; }
    const bucketId = agyBucketSlug(bucketLabel);
    if (!buckets.has(bucketId)) buckets.set(bucketId, { id: bucketId, label: bucketLabel, windows: [] });
    const win = windowIdentity(windowLabel);
    const windows = buckets.get(bucketId).windows;
    if (windows.some((w) => w.id === win.id)) continue;
    windows.push({ ...win, ...value, resetsAt: value.disabled ? "" : resetsAt });
  }
  return {
    meters: [{
      id: AGY_METER_ID,
      label: AGY_METER_LABEL,
      source: "agy",
      buckets: [...buckets.values()],
    }],
    unparsed,
  };
}

/** Run `agy usage` and parse it. Never throws on unparseable extra lines; only a failed command does. */
export function readAgyUsage({ command = "agy", env = process.env, timeoutMs = 20_000 } = {}) {
  const out = execFileSync(command, ["usage"], {
    env,
    encoding: "utf8",
    timeout: timeoutMs,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return parseAgyUsage(out);
}

/** Run `agy usage` asynchronously so interactive UIs never block the event loop. */
export function readAgyUsageAsync({ command = "agy", env = process.env, timeoutMs = 20_000, signal } = {}) {
  return new Promise((resolve, reject) => {
    execFile(command, ["usage"], {
      env,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      signal,
    }, (err, stdout) => {
      if (err) reject(err);
      else resolve(parseAgyUsage(stdout));
    });
  });
}

function meterBar(usedPct, width = 10) {
  if (usedPct === null || usedPct === undefined) return "";
  const used = Math.max(0, Math.min(width, Math.round((width * usedPct) / 100)));
  return `${"━".repeat(used)}${"─".repeat(width - used)}`;
}

function fmtClock(resetsAt) {
  const t = Date.parse(resetsAt || "");
  return Number.isFinite(t) ? new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z") : String(resetsAt || "");
}

/** One readable line per bucket/window, e.g. `Gemini · Gemini Models · weekly ━━━━━━━━━━ 100% used (0% left), resets …`. */
export function formatAgyUsageMeters(meters, { bar = true } = {}) {
  const lines = [];
  for (const meter of meters || []) {
    for (const bucket of meter.buckets || []) {
      for (const win of bucket.windows || []) {
        const head = `${meter.label} · ${bucket.label} · ${win.label}`;
        if (win.disabled) {
          lines.push(`${head} disabled`);
          continue;
        }
        const barText = bar ? ` ${meterBar(win.usedPct)}` : "";
        const reset = win.resetsAt ? `, resets ${fmtClock(win.resetsAt)}` : "";
        lines.push(`${head}${barText} ${Math.round(win.usedPct)}% used (${Math.round(win.remainingPct)}% left)${reset}`);
      }
    }
  }
  return lines;
}
