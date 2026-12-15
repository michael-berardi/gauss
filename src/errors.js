import { headChars } from "./text.js";

/** Provider errors as a person should see them: one clear sentence, no JSON or HTML, and never a key. */

const HIDDEN = "[redacted]";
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
