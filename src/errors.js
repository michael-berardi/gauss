import { headChars } from "./text.js";

/** Provider errors as a person should see them: one clear sentence, no JSON or HTML, and never a key. */

const HIDDEN = "[redacted]";
/** What redacted text shows in place of a secret. */
export const REDACTED = HIDDEN;
const VALUE = "(?!//)[A-Za-z0-9_*./+=~-]{3,}[A-Za-z0-9_*/+=~-]";
const KEY_SHAPES = [
  /\b(?:sk|pk|rk)-[A-Za-z0-9_*.-]{5,}[A-Za-z0-9_*-]/g, // most providers' API keys, also ones shortened with asterisks
  /\bAIza[A-Za-z0-9_-]{20,}/g,
  /\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{16,}/g,
  /\bxox[abeprs]-[A-Za-z0-9-]{8,}/g,
  /\bAKIA[A-Z0-9]{12,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)?/g, // signed tokens
];
/** "Bearer x", "API key provided: x", "access_token=x": the words stay, the value goes. */
const SECRET_VALUE = `(?!//|\\[redacted\\])[^\\s,;'")}\\]]{3,}[^\\s,;'")}\\].]`;
const KEY_LABELS = [
  new RegExp(`\\b(Bearer\\s+)(?!(?:authentication|auth|token|header|scheme|credentials?|authorization|required|missing|invalid|expired)\\b)${VALUE}`, "gi"),
  new RegExp(`((?:\\b|[_-])(?:api|access|auth|secret|refresh|private)[ _-]?(?:key|token)["']?(?:\\s+[a-z]+){0,3}\\s*[:=]\\s*["']?)${VALUE}`, "gi"),
  new RegExp(`((?:\\b|[_-])(?:password|passwd|pwd|secret)["']?\\s*[:=]\\s*["']?)${SECRET_VALUE}`, "gi"),
  new RegExp(`(\\b(?:key|token|secret|password|credentials?)\\s+(?:you\\s+)?(?:provided|given|supplied|used)\\s*(?::|is)?\\s*["'])${SECRET_VALUE}`, "gi"),
  new RegExp(`(\\b(?:key|token|secret|password|credentials?)\\s+(?:provided|given|supplied|used)\\s*:\\s*)${SECRET_VALUE}`, "gi"),
  new RegExp(`([?&](?:key|api_key|token|access_token|password)=)${VALUE}`, "gi"),
];

/** Remove credentials from text: `secrets` known to be in use, and anything that looks like one. */
export function redactSecrets(text, ...secrets) {
  let out = String(text ?? "");
  for (const s of secrets) if (typeof s === "string" && s.length >= 6) out = out.split(s).join(HIDDEN);
  for (const re of KEY_SHAPES) out = out.replace(re, HIDDEN);
  for (const re of KEY_LABELS) out = out.replace(re, (_all, label) => `${label}${HIDDEN}`);
  return out;
}

function fromJsonString(raw) {
  try { return JSON.parse(`"${raw}"`); } catch { return raw; }
}

/** The message and code inside an error body (JSON whole or cut short, or an HTML page), or null when it is plain text. */
function readBody(body) {
  if (/^[[{]/.test(body)) {
    try {
      let doc = JSON.parse(body);
      if (Array.isArray(doc)) doc = doc[0];
      const e = doc?.error ?? doc;
      if (typeof e === "string") return { message: e, code: "" };
      const upstream = e?.metadata?.raw; // a router's "Provider returned error" carries the actual one
      const inner = typeof upstream === "string" ? readBody(upstream.trim())?.message ?? upstream : "";
      const message = [e?.message ?? e?.detail ?? doc?.message ?? doc?.detail, inner].filter((m) => typeof m === "string" && m).join(": ");
      const code = [e?.code, e?.status, e?.type].find((c) => typeof c === "string" && c) || "";
      if (message || code) return { message: message || code, code: message ? code : "" };
    } catch { /* cut short */ }
    const message = /"(?:message|detail)"\s*:\s*"((?:\\.|[^"\\])*)/.exec(body)?.[1];
    if (!message) return null;
    const code = /"code"\s*:\s*"([\w.-]+)"/.exec(body)?.[1] || /"(?:status|type)"\s*:\s*"([\w.-]+)"/.exec(body)?.[1] || "";
    return { message: fromJsonString(message), code };
  }
  if (/^<(?:!doctype|html|head|\?xml)/i.test(body)) {
    const title = /<(title|h1)[^>]*>\s*([^<]+)/i.exec(body)?.[2];
    return { message: title ? title.trim() : "the server answered with a web page", code: "" };
  }
  return null;
}

const MAX_LINES = 6;
const MAX_CHARS = 600;

function tidy(text) {
  const lines = text.split(/[\r\n]+/).map((l) => l.replace(/[ \t]+/g, " ").trim()).filter(Boolean);
  const shown = lines.slice(0, MAX_LINES).join("\n");
  const cut = headChars(shown, MAX_CHARS);
  return cut.length < shown.length || lines.length > MAX_LINES ? `${cut} …` : cut;
}

/** One error for a person to read, such as "OpenAI Chat API 401 invalid_api_key: Incorrect API key provided: [redacted]". */
export function describeError(err) {
  const text = redactSecrets(err?.message ?? err ?? "").trim();
  if (!text) return "unknown error";
  const http = /^([^\n{<]{0,80}?)\s*\b([1-5]\d\d)\s*:\s*([\s\S]+)$/.exec(text);
  const at = text.search(/[[{]\s*["{]/); // where a JSON body starts, when no status leads to it
  const head = http ? `${http[1]} ${http[2]}`.trim() : at > 0 ? text.slice(0, at).replace(/[\s:]+$/, "") : "";
  const body = http ? http[3].trim() : at >= 0 ? text.slice(at) : "";
  const parsed = body && readBody(body);
  if (!parsed) return tidy(text);
  const message = parsed.message.replace(/\s+/g, " ").trim();
  const code = parsed.code && !message.includes(parsed.code) ? parsed.code : "";
  const lead = [head, code].filter(Boolean).join(" ");
  return tidy(lead ? `${lead}: ${message}` : message);
}

/** Connection-level failure codes: nothing was received, so asking again later is safe. */
const NETWORK_CODES = new Set([
  "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ECONNRESET", "ECONNABORTED", "ETIMEDOUT", "ENETUNREACH", "EHOSTUNREACH",
  "ENETDOWN", "EHOSTDOWN", "EPIPE", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT", "ERR_STREAM_PREMATURE_CLOSE", "ERR_HTTP2_STREAM_ERROR", "ERR_HTTP2_GOAWAY_SESSION",
]);
const NETWORK_TEXT = /\bgetaddrinfo (?:ENOTFOUND|EAI_AGAIN)\b|\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|ENETDOWN)\b|\bsocket hang up\b|\bpremature close\b|\bnetwork (?:is )?(?:down|unreachable)\b/i;
/** Failures that waiting does not fix: certificates, TLS setup, bad URLs, refused credentials. */
const PERMANENT_CODE = /^(?:CERT_|ERR_TLS_|ERR_SSL_|ERR_INVALID_URL|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_(?:GET|VERIFY)_|ERR_OSSL_)/;
const PERMANENT_TEXT = /\bcertificate\b|\bself[- ]signed\b|\b(?:401|403)\b|\bunauthori[sz]ed\b|\bforbidden\b|\binvalid[_ -]?api[_ -]?key\b|\binvalid_grant\b|\binvalid_token\b|\bauthentication\b/i;
const PERMANENT_ERROR_CODE = /^(?:invalid_api_key|invalid_grant|invalid_token|invalid_request_error|authentication_error|permission_error|insufficient_quota)$/i;

/**
 * True for a lost or refused connection (DNS failure, reset, unreachable network) where no reply arrived. Anything in
 * the cause chain with an HTTP status is an answer from the server, and a certificate, TLS or credential failure does
 * not go away by waiting: neither counts. A bare "fetch failed" says nothing about the cause and does not count either.
 */
function errorChain(err) {
  if (!err || typeof err !== "object") return [];
  const chain = [];
  const queue = [err];
  const seen = new Set();
  while (queue.length && seen.size < 8) {
    const e = queue.shift();
    if (!e || typeof e !== "object" || seen.has(e)) continue;
    seen.add(e);
    chain.push(e);
    if (e.cause) queue.push(e.cause);
    if (Array.isArray(e.errors)) queue.push(...e.errors.slice(0, 4));
  }
  return chain;
}

const PERMANENT_HTTP_STATUS = new Set([400, 401, 403, 404, 405, 409, 410, 413, 415, 422]);
const statusOf = (v) => (typeof v === "number" ? v : typeof v === "string" && /^\d{3}$/.test(v.trim()) ? Number(v) : NaN);

/** True when any error in the cause chain is permanent, a provider reply, permanent 4xx status, or explicitly marked noRetry. */
export function isPermanentOrNoRetryError(err) {
  const chain = errorChain(err);
  if (!chain.length) return false;
  if (chain.some((e) => e.providerReply === true || e.noRetry === true)) return true;
  if (chain.some((e) => [e.status, e.statusCode, e.response?.status].some((v) => PERMANENT_HTTP_STATUS.has(statusOf(v))))) return true;
  if (chain.some((e) => typeof e.code === "string" && PERMANENT_ERROR_CODE.test(e.code))) return true;
  if (chain.some((e) => (typeof e.code === "string" && PERMANENT_CODE.test(e.code)) || (typeof e.message === "string" && PERMANENT_TEXT.test(e.message)))) return true;
  return false;
}

export function isTransientNetworkError(err) {
  const chain = errorChain(err);
  if (!chain.length) return false;
  const asStatus = (v) => (typeof v === "number" ? v : typeof v === "string" && /^\d{3}$/.test(v.trim()) ? Number(v) : NaN);
  const hasStatus = (e) => [e.status, e.statusCode, e.response?.status].some((v) => asStatus(v) > 0);
  if (chain.some(hasStatus)) return false;
  // An answer the provider sent (an error event in a 200 stream) and a failure marked not to repeat (an interrupted
  // token renewal) are never connection drops, whatever their text says.
  if (isPermanentOrNoRetryError(err)) return false;
  return chain.some((e) => (typeof e.code === "string" && NETWORK_CODES.has(e.code)) || (typeof e.message === "string" && NETWORK_TEXT.test(e.message)));
}
