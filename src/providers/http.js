import { createHash } from "node:crypto";

/** Shared HTTP behaviour of the direct API providers. */

const RETRY_STATUS = new Set([408, 429, 500, 502, 503, 504, 529]);
const RETRY_CODE = new Set([
  "ECONNRESET", "ECONNREFUSED", "ECONNABORTED", "ETIMEDOUT", "EPIPE", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH",
  "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT",
]);
const BASE_DELAY_MS = 500;
const MAX_WAIT_MS = 30_000;

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** How long a refused response asks to wait, or -1 when it says nothing. */
export function retryAfterMs(headers, now = Date.now()) {
  const ms = Number(headers.get("retry-after-ms"));
  if (headers.get("retry-after-ms") && ms >= 0) return ms;
  const raw = headers.get("retry-after");
  if (!raw) return -1;
  const s = Number(raw);
  if (Number.isFinite(s)) return Math.max(0, s * 1000);
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.max(0, at - now) : -1;
}

/**
 * `fetch`, with up to `maxRetries` further attempts while nothing has been received: for a lost connection or a status that
 * means "later". A wait longer than half a minute is the caller's decision, so such a response is returned as it is.
 */
export async function fetchRetry(url, init, { maxRetries = 0, label = "API", delayMs = BASE_DELAY_MS, onNotice } = {}) {
  const { signal } = init;
  for (let attempt = 0; ; attempt++) {
    const last = attempt >= maxRetries;
    let wait = delayMs * 2 ** attempt * (0.75 + Math.random() / 2);
    let why;
    try {
      const res = await fetch(url, init);
      if (res.ok || last || !RETRY_STATUS.has(res.status) || res.headers.get("x-should-retry") === "false") return res;
      const asked = retryAfterMs(res.headers);
      if (asked > MAX_WAIT_MS) return res;
      wait = Math.max(wait, asked);
      why = `HTTP ${res.status}`;
      await res.body?.cancel().catch(() => {});
    } catch (err) {
      if (signal?.aborted) throw err;
      const cause = err?.cause;
      const code = cause?.code || cause?.errors?.[0]?.code || "";
      if (last || !RETRY_CODE.has(code)) {
        // "fetch failed" alone tells nobody what to fix.
        const detail = cause?.message || cause?.errors?.[0]?.message || code;
        throw err?.message === "fetch failed" && detail ? new Error(`${label}: fetch failed (${detail})`, { cause }) : err;
      }
      why = code;
    }
    onNotice?.(`${label}: ${why}, trying again`);
    await sleep(wait, signal);
  }
}

/** Preserve caller headers in any casing. Only OpenCode uses a provider-wide fallback for unnamed sessions. */
export function withHostHeaders(endpoint, headers, sessionId, fallbackSessionId) {
  const set = new Set(Object.keys(headers).map((k) => k.toLowerCase()));
  if (endpoint === "https://api.openai.com/v1/responses") {
    // On direct ChatGPT-plan Responses requests, session_id alone enabled reuse across tool turns.
    // A host may use private or non-ASCII conversation names. Keep those out of the header.
    if (typeof sessionId !== "string" || !sessionId || set.has("session_id")) return headers;
    return { ...headers, session_id: createHash("sha256").update(sessionId).digest("hex") };
  }
  let host = "";
  try { host = new URL(endpoint).hostname.toLowerCase(); } catch { return headers; }
  if (host !== "opencode.ai" && !host.endsWith(".opencode.ai")) return headers;
  const out = { ...headers };
  if (!set.has("x-opencode-session")) out["x-opencode-session"] = sessionId || fallbackSessionId;
  if (!set.has("x-opencode-client")) out["x-opencode-client"] = "gauss";
  return out;
}
