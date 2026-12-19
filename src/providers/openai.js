import { createHash, randomUUID } from "node:crypto";
import { BAD_TOOL_INPUT, incompleteStreamError, readBody, resolveHeaders } from "./anthropic.js";
import { contentBlocks, toJsonBody, toolText } from "./content.js";
import { fetchRetry, withHostHeaders } from "./http.js";
import { REDACTED, redactSecrets } from "../errors.js";
import { assertChatGptStoreReadable, chatGptAccessToken } from "./chatgpt-auth.js";

const CHATGPT_LOGIN_HINT_SHORT = "run /login in Gauss (or `gauss login`) to sign in again";
import { CODEX_RESPONSES_URL, codexAccess } from "./codex-auth.js";
import { createLineReader, createSseReader } from "./sse.js";

/**
 * OpenAI Responses API (`openai`) and OpenAI-compatible Chat Completions API (`openai-chat`).
 * Works with any OpenAI-compatible endpoint via --base-url and --api-key-env (OpenAI, OpenRouter,
 * vLLM, llama.cpp, Ollama, LiteLLM, Azure, etc.).
 */

async function resolveApiKey(apiKeyOpt, apiKeyEnv, env) {
  if (typeof apiKeyOpt === "function") return String((await apiKeyOpt()) || "");
  if (typeof apiKeyOpt === "string" && apiKeyOpt) return apiKeyOpt;
  return apiKeyEnv ? String(env[apiKeyEnv] || "") : "";
}

/**
 * ChatGPT-subscription sign-in for the Responses provider at api.openai.com only (shared with Steak Pi's
 * `openai` entry in its auth.json). Never sent to a custom base URL, never logged. Returns "" when there is no
 * such sign-in and renews an expiring token under the shared lock (see chatgpt-auth.js).
 */
export async function readChatGptOAuthKey(env = process.env, opts = {}) {
  return chatGptAccessToken({ env, ...opts });
}

function httpError(prefix, status, body, key) {
  // Some endpoints quote the key they refused.
  const err = new Error(`${prefix} ${status}: ${redactKnown(String(body || "").slice(0, 2000), key).slice(0, 500)}`);
  err.status = status;
  return err;
}

/** An error event inside a 200 stream, with whatever status or code the provider named. */
/** Removes every known credential from text, whatever its length (longest first), then the usual key shapes. */
function redactKnown(text, secrets) {
  let out = String(text ?? "");
  const list = [].concat(secrets).filter((v) => typeof v === "string" && v.length > 0).sort((a, b) => b.length - a.length);
  for (const v of list) out = out.split(v).join("\u0000");
  // The usual key-shape redaction first, then the placeholder, so the two never run into each other.
  return redactSecrets(out).split("\u0000").join(REDACTED);
}

function streamError(prefix, error, key = "") {
  const code = error?.code ?? error?.type;
  const text = `${prefix}${error?.message || JSON.stringify(error ?? "unknown error")}${code && !/^\d+$/.test(String(code)) ? ` (${code})` : ""}`;
  // Some endpoints quote the credential back inside an error event, as in an HTTP error body.
  const err = new Error(redactKnown(text.slice(0, 2000), key).slice(0, 500));
  err.providerReply = true; // the provider answered: not a lost connection, whatever the text says
  const status = Number(error?.status ?? error?.code);
  if (status >= 400 && status < 600) err.status = status;
  return err;
}

/**
 * POST a streaming request. Some endpoints refuse an output cap, or the name it goes by: such a 400 is tried once more the
 * way the endpoint asks, and `caps` remembers it per model (`undefined` as sent, "" for none).
 */
async function postStream({ endpoint, headers, key, payload, capField, caps, signal, label, onPayload, maxRetries, onNotice }) {
  const withCap = (field) => {
    if (field === capField) return payload;
    const { [capField]: cap, ...rest } = payload;
    return field ? { ...rest, [field]: cap } : rest;
  };
  // What one endpoint refused says nothing about another (the Codex backend and an API key share this provider).
  const capKey = `${endpoint}\u0000${payload.model}`;
  let field = caps.get(capKey) ?? capField;
  for (let attempt = 0; ; attempt++) {
    const sent = withCap(field);
    onPayload?.(sent);
    const res = await fetchRetry(endpoint, { method: "POST", headers, body: toJsonBody(sent), signal }, { maxRetries, label, onNotice });
    if (res.ok) return res;
    const body = await res.text().catch(() => "");
    const refused = field && res.status === 400 && new RegExp(`\\b${field}\\b`).test(body) && /unsupported|not supported|unrecognized|unknown/i.test(body);
    if (!refused || attempt > 0) throw httpError(label, res.status, body, key);
    field = field === "max_tokens" && /\bmax_completion_tokens\b/.test(body) ? "max_completion_tokens" : "";
    caps.set(capKey, field);
  }
}

/** A call's arguments, or a mark that they never parsed. */
function parseToolInput(raw, truncated = false) {
  // Some compatible servers omit arguments for a no-argument call. At a token limit,
  // absence is ambiguous: require a complete object (including an explicit {}).
  if (!truncated && !String(raw || "").trim()) return { input: {} };
  try {
    const input = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (input && typeof input === "object" && !Array.isArray(input)) return { input };
  } catch { /* not a complete JSON object */ }
  return { input: {}, inputError: BAD_TOOL_INPUT };
}

function isJson(text) {
  try { JSON.parse(text); return true; } catch { return false; }
}

/** Some servers stream every parallel call under one index (or none): a new id and name after complete arguments is another call. */
function startsAnotherCall(cur, tc) {
  return Boolean(tc.id && cur.id && tc.id !== cur.id && tc.function?.name) && (tc.index == null || isJson(cur.args));
}

/** Streamed reasoning_details come in pieces of one entry; the endpoint expects the entry back whole. */
function appendReasoningDetails(list, pieces) {
  for (const piece of pieces) {
    const last = list.at(-1);
    const body = piece?.type === "reasoning.text" ? "text" : piece?.type === "reasoning.summary" ? "summary" : "";
    const same = body && last?.type === piece.type && last.index === piece.index && !(last.id && piece.id && last.id !== piece.id);
    if (!same) { list.push(piece); continue; }
    const given = Object.fromEntries(Object.entries(piece).filter(([, v]) => v !== null && v !== undefined));
    list[list.length - 1] = { ...last, ...given, [body]: `${last[body] ?? ""}${piece[body] ?? ""}` };
  }
  return list;
}

function imagePart(p) {
  return { type: "image_url", image_url: { url: `data:${p.mime};base64,${p.data}` } };
}

export function toChatMessages(systemPrompt, canonicalMessages, { targetModel } = {}) {
  const out = [];
  if (systemPrompt) out.push({ role: "system", content: systemPrompt });
  // A chat "tool" message holds text only: images a tool returned follow the run of tool results as a user message.
  let toolImages = [];
  const flushToolImages = () => {
    if (toolImages.length) out.push({ role: "user", content: [{ type: "text", text: "Image(s) returned by the tool:" }, ...toolImages] });
    toolImages = [];
  };
  for (const m of canonicalMessages) {
    if (m.role !== "tool") flushToolImages();
    if (m.role === "user") {
      const parts = contentBlocks(m.content);
      const hasImages = parts.some((p) => p?.type === "image");
      if (!hasImages) {
        out.push({ role: "user", content: parts.map((p) => p.text || "").join("\n") });
      } else {
        out.push({
          role: "user",
          content: parts.map((p) => {
            if (p.type === "image" && p.data && p.mime) return imagePart(p);
            return { type: "text", text: p.text || "" };
          }),
        });
      }
    } else if (m.role === "assistant") {
      const parts = contentBlocks(m.content);
      const text = parts.filter((p) => p.type === "text").map((p) => p.text).join("");
      const thinkingParts = parts.filter((p) => p.type === "thinking");
      const sameModel = !targetModel || !m.model || m.model === targetModel;
      const toolCalls = parts
        .filter((p) => p.type === "tool_use")
        .map((p) => ({
          id: p.id,
          type: "function",
          function: { name: p.name, arguments: JSON.stringify(p.input || {}) },
        }));
      const msg = { role: "assistant", content: text || (toolCalls.length ? null : "") };
      if (sameModel && thinkingParts.length > 0) {
        const first = thinkingParts[0];
        if (first.reasoningDetails) {
          msg.reasoning_details = first.reasoningDetails;
        } else if (first.signature && first.signature.trim().startsWith("[")) {
          try {
            msg.reasoning_details = JSON.parse(first.signature);
          } catch {
            const combined = thinkingParts.map((p) => p.thinking || "").join("");
            if (combined) msg.reasoning_content = combined;
          }
        } else {
          const field = first.thinkingField
            || (["reasoning_content", "reasoning", "reasoning_text"].includes(first.signature) ? first.signature : "reasoning_content");
          const combined = thinkingParts.map((p) => p.thinking || "").join("");
          if (combined) msg[field] = combined;
        }
      }
      if (toolCalls.length) msg.tool_calls = toolCalls;
      out.push(msg);
    } else if (m.role === "tool") {
      out.push({
        role: "tool",
        tool_call_id: m.tool_use_id,
        content: toolText(m.content),
      });
      for (const p of Array.isArray(m.images) ? m.images : []) if (p?.data && p.mime) toolImages.push(imagePart(p));
    }
  }
  flushToolImages();
  return out;
}

function toChatTools(tools) {
  return (tools || []).map((t) => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description || "",
      parameters: t.parameters || { type: "object", properties: {} },
    },
  }));
}

export function createOpenAiChatProvider({
  baseUrl = "https://api.openai.com/v1",
  apiKey,
  apiKeyEnv = "OPENAI_API_KEY",
  headers: extraHeaders = {},
  env = process.env,
  onPayload,
  maxRetries = 0,
} = {}) {
  const endpoint = `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const caps = new Map();
  const clientSession = randomUUID();

  return {
    name: "openai-chat",
    async complete({ systemPrompt, messages, tools, model, effort, maxOutputTokens, sessionId, signal, onDelta, onNotice }) {
      const resolvedKey = await resolveApiKey(apiKey, apiKeyEnv, env);
      const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\b/i.test(endpoint);
      if (!resolvedKey && !isLocal) {
        throw new Error(`API key missing: set ${apiKeyEnv || "OPENAI_API_KEY"} (or pass --api-key-env).`);
      }

      const payload = {
        model,
        stream: true,
        stream_options: { include_usage: true },
        max_tokens: maxOutputTokens || 16384,
        messages: toChatMessages(systemPrompt, messages, { targetModel: model }),
      };
      const chatTools = toChatTools(tools);
      if (chatTools.length > 0) payload.tools = chatTools;
      if (effort && effort !== "off" && effort !== "none") {
        payload.reasoning_effort = effort;
      }

      const headers = withHostHeaders(endpoint, { "content-type": "application/json", ...await resolveHeaders(extraHeaders, resolvedKey) }, sessionId, clientSession);
      if (resolvedKey && !headers.authorization && !headers.Authorization) {
        headers.authorization = `Bearer ${resolvedKey}`;
      }

      const res = await postStream({ endpoint, headers, key: resolvedKey, payload, capField: "max_tokens", caps, signal, label: "OpenAI Chat API", onPayload, maxRetries, onNotice });

      let text = "";
      let reasoning = "";
      let reasoningField = "";
      let reasoningDetails = null;
      let finishReason = "stop";
      let finished = false;
      const toolCalls = []; // in order of appearance
      const callAt = new Map(); // the call each stream index is on
      const usage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, cost: 0 };
      const decoder = new TextDecoder();

      const processLine = (line) => {
        if (!line.startsWith("data:")) return;
        const data = line.slice(5).trim();
        if (data === "[DONE]") finished = true;
        if (!data || data === "[DONE]") return;
        let ev;
        try { ev = JSON.parse(data); } catch { return; }
        if (ev.error) throw streamError("", typeof ev.error === "string" ? { message: ev.error } : ev.error, resolvedKey);
        if (ev.usage) {
          const cached = ev.usage.prompt_tokens_details?.cached_tokens || 0;
          usage.input = Math.max(0, (ev.usage.prompt_tokens || 0) - cached);
          usage.cacheRead = cached;
          usage.output = ev.usage.completion_tokens || 0;
          usage.reasoning = ev.usage.completion_tokens_details?.reasoning_tokens || 0;
          if (typeof ev.usage.cost === "number") usage.cost = ev.usage.cost;
        }
        const choice = ev.choices?.[0];
        if (!choice) return;
        if (choice.finish_reason) {
          finishReason = choice.finish_reason;
          finished = true;
        }
        const d = choice.delta || {};
        if (typeof d.content === "string" && d.content) {
          text += d.content;
          onDelta?.({ kind: "text", text: d.content });
        }
        for (const f of ["reasoning_content", "reasoning", "reasoning_text"]) {
          if (typeof d[f] === "string" && d[f]) {
            if (!reasoningField) reasoningField = f;
            reasoning += d[f];
            onDelta?.({ kind: "thinking", text: d[f] });
            break;
          }
        }
        if (Array.isArray(d.reasoning_details) && d.reasoning_details.length > 0) {
          reasoningDetails = appendReasoningDetails(reasoningDetails || [], d.reasoning_details);
        }
        if (Array.isArray(d.tool_calls)) {
          for (const tc of d.tool_calls) {
            const idx = tc.index ?? 0;
            let cur = callAt.get(idx);
            if (!cur || startsAnotherCall(cur, tc)) {
              cur = { idx, id: "", name: "", args: "" };
              callAt.set(idx, cur);
              toolCalls.push(cur);
            }
            if (tc.id) cur.id = tc.id;
            // Some servers repeat the whole name in every chunk; appending it would invent a tool.
            if (tc.function?.name && cur.name !== tc.function.name) cur.name += tc.function.name;
            const args = tc.function?.arguments;
            if (args) cur.args += typeof args === "string" ? args : JSON.stringify(args);
          }
        }
      };

      const lines = createLineReader(processLine);
      for await (const chunk of readBody(res.body, "OpenAI Chat", signal)) lines.push(decoder.decode(chunk, { stream: true }));
      lines.push(decoder.decode());
      lines.end();
      // A cut-off call must not run on half its arguments. Text is kept: a few servers announce no end, and it was already shown.
      if (!finished && (!text || toolCalls.length > 0)) throw incompleteStreamError("OpenAI Chat");
      if (!finished) {
        finishReason = "incomplete";
        onNotice?.("The stream ended without saying the reply was complete; it may be cut off.");
      }

      const content = [];
      if (reasoning || reasoningDetails) {
        const block = { type: "thinking", thinking: reasoning };
        if (reasoningDetails) {
          block.reasoningDetails = reasoningDetails;
          block.signature = JSON.stringify(reasoningDetails);
        } else if (reasoningField) {
          block.thinkingField = reasoningField;
          block.signature = reasoningField;
        }
        content.push(block);
      }
      if (text) content.push({ type: "text", text });
      for (const tc of toolCalls.sort((a, b) => a.idx - b.idx)) {
        content.push({ type: "tool_use", id: tc.id || `call_${Math.random().toString(36).slice(2, 10)}`, name: tc.name, ...parseToolInput(tc.args, finishReason === "length") });
      }

      return {
        content,
        stopReason: toolCalls.length > 0 ? "tool_use" : finishReason,
        usage,
        model,
      };
    },
  };
}

function toolOutput(m) {
  const images = (Array.isArray(m.images) ? m.images : []).filter((p) => p?.data && p.mime);
  const text = toolText(m.content);
  if (!images.length) return text;
  return [{ type: "input_text", text }, ...images.map((p) => ({ type: "input_image", image_url: `data:${p.mime};base64,${p.data}` }))];
}

function toResponsesInput(canonicalMessages) {
  const items = [];
  for (const m of canonicalMessages) {
    if (m.role === "user") {
      const parts = contentBlocks(m.content);
      if (!parts.length) parts.push({ type: "text", text: "" });
      items.push({
        type: "message",
        role: "user",
        content: parts.map((p) => {
          if (p.type === "image" && p.data && p.mime) {
            return { type: "input_image", image_url: `data:${p.mime};base64,${p.data}` };
          }
          return { type: "input_text", text: p.text || "" };
        }),
      });
    } else if (m.role === "assistant") {
      for (const p of contentBlocks(m.content)) {
        if (p.type === "text" && p.text) {
          items.push({
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: p.text }],
          });
        } else if (p.type === "tool_use") {
          items.push({
            type: "function_call",
            call_id: p.id,
            name: p.name,
            arguments: JSON.stringify(p.input || {}),
          });
        }
      }
    } else if (m.role === "tool") {
      items.push({
        type: "function_call_output",
        call_id: m.tool_use_id,
        output: toolOutput(m),
      });
    }
  }
  return items;
}

const DEFAULT_RESPONSES_ENDPOINT = "https://api.openai.com/v1/responses";
/** Session -> the kind of credential ("key" | "chatgpt" | "codex") its first request used, for this process. */
const SESSION_CREDENTIAL_KIND = new Map();

export function createOpenAiResponsesProvider({
  baseUrl = "https://api.openai.com/v1",
  apiKey,
  apiKeyEnv = "OPENAI_API_KEY",
  headers: extraHeaders = {},
  env = process.env,
  onPayload,
  maxRetries = 0,
} = {}) {
  const endpoint = `${baseUrl.replace(/\/+$/, "")}/responses`;
  const caps = new Map();
  const clientSession = randomUUID();
  const codexCache = {}; // this provider's own account-router answer: its environment never changes
  const officialEndpoint = /^https:\/\/api\.openai\.com\//i.test(endpoint);
  const defaultEndpoint = endpoint.toLowerCase().replace(/\/+$/, "") === DEFAULT_RESPONSES_ENDPOINT;
  // Only absent headers or a genuinely empty plain record count as "no headers of its own": any other container
  // (Headers from any library, a function, a non-empty object) keeps the caller in charge of authentication.
  const proto = extraHeaders && typeof extraHeaders === "object" ? Object.getPrototypeOf(extraHeaders) : undefined;
  const callerSetsHeaders = !(extraHeaders === undefined || extraHeaders === null
    || ((proto === Object.prototype || proto === null) && Reflect.ownKeys(extraHeaders).length === 0));

  return {
    name: "openai",
    async complete({ systemPrompt, messages, tools, model, effort, maxOutputTokens, sessionId, signal, onDelta, onNotice, credentialKind, onCredentialKind }) {
      // A session stays with the KIND of credential it started on (an API key, the ChatGPT sign-in, or the Codex
      // sign-in): later requests of that session, also after /model replaced this provider, never fall back to another
      // kind (a sign-out mid-session, or a key callback returning nothing once, is an error, not a silent switch).
      // Which of the operator's Codex accounts serves a request stays the account router's choice, as with Claude
      // logins. A new session starts unbound.
      const bindKey = String(sessionId || clientSession);
      // A host that keeps the conversation's kind itself (the agent, in meta.json) passes it: that record is the only
      // one used, so two conversations that share a session id never share a binding. Without it, this process keeps
      // one per session id.
      const hostManaged = typeof credentialKind === "string";
      const recorded = hostManaged
        ? (/^(?:key|chatgpt|codex|legacy)$/.test(credentialKind) ? credentialKind : "")
        : SESSION_CREDENTIAL_KIND.get(bindKey) || "";
      // "legacy": a conversation from before kinds were kept may use what it could then (a key, the ChatGPT sign-in),
      // never the Codex sign-in.
      const legacy = recorded === "legacy";
      const bound = legacy ? "" : recorded;
      let resolvedKey = bound === "chatgpt" || bound === "codex" ? "" : await resolveApiKey(apiKey, apiKeyEnv, env);
      let source = resolvedKey ? "key" : "";
      // Static caller headers are read once up front: an Authorization in them is the caller's own credential (a key)
      // at any endpoint, used instead of any sign-in. A header function is called once, later, with the key chosen
      // (as before), and its Authorization counts the same way.
      const staticHeaders = typeof extraHeaders === "function" ? null : plainHeaders(extraHeaders);
      let callerToken = staticHeaders ? authorizationToken(staticHeaders) : "";
      if (callerToken) source = "key";
      if (!resolvedKey && !callerToken && bound === "key" && !(typeof extraHeaders === "function")) {
        throw new Error(`OpenAI API key missing: this conversation uses an API key (set ${apiKeyEnv || "OPENAI_API_KEY"}); it is not continued on a sign-in.`);
      }
      let signInError = null;
      if (!resolvedKey && !callerToken && bound !== "codex" && bound !== "key" && officialEndpoint) {
        try {
          resolvedKey = await readChatGptOAuthKey(env, { signal });
        } catch (err) {
          // A header function may still authenticate the request itself: only without that is this the answer.
          if (typeof extraHeaders !== "function" || err?.noRetry) throw err;
          signInError = err;
          resolvedKey = "";
        }
        if (resolvedKey) source = "chatgpt";
      }
      if (!resolvedKey && !callerToken && bound === "chatgpt") {
        throw new Error(`The ChatGPT sign-in this conversation uses is gone: ${CHATGPT_LOGIN_HINT_SHORT}. It is not continued on another sign-in.`);
      }
      // No key and no ChatGPT sign-in: the Codex sign-in Steak Pi keeps, for the default endpoint only (so the token
      // never reaches a custom --base-url), and only for callers that set no headers of their own: a caller that
      // configures headers keeps full control of authentication, as before.
      let codex = null;
      if (!resolvedKey && defaultEndpoint && !callerSetsHeaders && !legacy && (!bound || bound === "codex")) {
        assertChatGptStoreReadable(env); // a damaged ChatGPT sign-in is reported, never replaced by another account
        codex = await codexAccess({ env, signal, cache: codexCache });
        if (!codex && bound === "codex") throw new Error("The Codex sign-in this conversation uses is gone: sign in again with Steak Pi. It is not continued on another sign-in.");
      }
      if (codex) { resolvedKey = codex.token; source = "codex"; }

      // The request's own headers, resolved once (a header function sees the key chosen, as before).
      let headers;
      let callerSecrets = staticHeaders ? authorizationSecrets(staticHeaders) : [];
      if (!codex) {
        const callerHeaders = staticHeaders ?? plainHeaders(await resolveHeaders(extraHeaders, resolvedKey));
        headers = withHostHeaders(endpoint, { "content-type": "application/json", ...callerHeaders }, sessionId, clientSession);
        const fromCaller = authorizationToken(callerHeaders);
        if (fromCaller && fromCaller !== resolvedKey) { callerToken = fromCaller; source = "key"; callerSecrets = authorizationSecrets(callerHeaders); }
        if (resolvedKey && !hasAuthorization(headers)) headers.authorization = `Bearer ${resolvedKey}`;
      }
      if (signInError && !callerToken) throw signInError;
      // A conversation bound to a sign-in that this route cannot use (another endpoint, or the caller's own headers)
      // is refused, never sent there without its credential.
      if (!resolvedKey && !callerToken && (bound === "codex" || bound === "chatgpt")) {
        throw new Error(`This conversation uses the ${bound === "codex" ? "Codex" : "ChatGPT"} sign-in, which this route (${endpoint}) cannot use; it is not continued without it.`);
      }
      if (!resolvedKey && !callerToken && bound === "key") {
        throw new Error(`OpenAI API key missing: this conversation uses an API key (set ${apiKeyEnv || "OPENAI_API_KEY"}); it is not continued on a sign-in.`);
      }
      const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\b/i.test(endpoint);
      if (!resolvedKey && !callerToken && !isLocal) {
        const loginHint = endpoint.startsWith("https://api.openai.com/")
          ? ", or run /login in Gauss (`gauss login`) to sign in with ChatGPT (a Codex sign-in kept by Steak Pi also works)"
          : "";
        throw new Error(`OpenAI API key missing: set ${apiKeyEnv || "OPENAI_API_KEY"} (or pass --api-key-env)${loginHint}.`);
      }
      // Whatever authenticates the request is what error messages must never repeat.
      // Everything that authenticates the request, collected from what is actually sent (whoever chose it).
      const secret = [...callerSecrets, ...authorizationSecrets(headers || {}), resolvedKey].filter(Boolean);
      const target = codex ? CODEX_RESPONSES_URL : endpoint;
      const cacheKey = codex ? createHash("sha256").update(String(sessionId || clientSession)).digest("hex") : "";

      const input = toResponsesInput(messages);
      const payload = {
        model,
        // The Codex backend places top-level instructions after the input, which breaks prompt caching across turns:
        // there the system prompt leads the input as a developer message instead.
        ...(codex ? {} : { instructions: systemPrompt }),
        input: codex && systemPrompt
          ? [{ type: "message", role: "developer", content: [{ type: "input_text", text: systemPrompt }] }, ...input]
          : input,
        tools: (tools || []).map((t) => ({
          type: "function",
          name: t.name,
          description: t.description || "",
          parameters: t.parameters || { type: "object", properties: {} },
        })),
        max_output_tokens: maxOutputTokens || 16384,
        stream: true,
        store: false,
        ...(codex ? { prompt_cache_key: cacheKey } : {}),
      };
      if (effort && effort !== "off" && effort !== "none") {
        payload.reasoning = { effort };
      }

      if (codex) {
        // Host headers are for the endpoint they were written for: a Codex request carries only its own.
        headers = {
          "content-type": "application/json",
          accept: "text/event-stream",
          authorization: `Bearer ${codex.token}`,
          "chatgpt-account-id": codex.accountId,
          "OpenAI-Beta": "responses=experimental",
          originator: "gauss",
          "session-id": cacheKey,
        };
      }
      if (bound && source && bound !== source) {
        throw new Error(`This conversation uses its ${kindLabel(bound)}, but this request would use its ${kindLabel(source)}; it is not continued on another kind of credential.`);
      }
      if (!bound && source && !hostManaged) {
        // Another request of this session may have chosen first while this one waited for its credential.
        const chosen = SESSION_CREDENTIAL_KIND.get(bindKey);
        if (chosen && chosen !== "legacy" && chosen !== source) throw new Error(`This conversation already uses its ${kindLabel(chosen)}; it is not continued on another kind of credential.`);
        SESSION_CREDENTIAL_KIND.set(bindKey, source);
      }
      // The host records the kind before anything is sent: a request that fails or is stopped still bound the session.
      if (source && typeof onCredentialKind === "function") onCredentialKind(source);

      const res = await postStream({ endpoint: target, headers, key: secret, payload, capField: "max_output_tokens", caps, signal, label: codex ? "OpenAI Codex Responses API" : "OpenAI Responses API", onPayload, maxRetries, onNotice });

      let text = "";
      const calls = [];
      let stopReason = "end_turn";
      let finished = false;
      let refused = false;
      let incomplete = false;
      const usage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 };
      const decoder = new TextDecoder();

      const handleEvent = (ev) => {
        if (ev.type === "response.output_text.delta" && ev.delta) {
          text += ev.delta;
          onDelta?.({ kind: "text", text: ev.delta });
        } else if (ev.type === "response.refusal.delta" && ev.delta) {
          // A refusal is the model's answer, but not a result: kept as text and reported as a refusal.
          refused = true;
          text += ev.delta;
          onDelta?.({ kind: "text", text: ev.delta });
        } else if (ev.type === "response.refusal.done") {
          refused = true;
          if (!text && typeof ev.refusal === "string") text = ev.refusal;
        } else if (ev.type === "response.output_item.done" && ev.item?.type === "function_call") {
          calls.push(ev.item); // the terminal event tells us whether missing arguments are safe
        } else if ((ev.type === "response.completed" || ev.type === "response.incomplete" || ev.type === "response.done") && ev.response) {
          finished = true;
          incomplete = ev.type === "response.incomplete" || ev.response.status === "incomplete";
          const u = ev.response.usage || {};
          const cached = u.input_tokens_details?.cached_tokens || 0;
          usage.input = Math.max(0, (u.input_tokens || 0) - cached);
          usage.cacheRead = cached;
          usage.output = u.output_tokens || 0;
          usage.reasoning = u.output_tokens_details?.reasoning_tokens || 0;
          stopReason = ev.response.incomplete_details?.reason === "max_output_tokens" ? "max_tokens" : (ev.response.status || "end_turn");
        } else if (ev.type === "response.failed") {
          throw streamError("OpenAI response failed: ", ev.response?.error ?? { message: "unknown error" }, secret);
        } else if (ev.type === "error") {
          throw streamError("OpenAI response failed: ", ev.error ?? { message: ev.message, code: ev.code }, secret);
        }
      };

      const sse = createSseReader((data) => {
        if (!data || data === "[DONE]") return;
        let ev;
        try { ev = JSON.parse(data); } catch { return; }
        handleEvent(ev);
      });
      for await (const chunk of readBody(res.body, "OpenAI Responses", signal)) sse.push(decoder.decode(chunk, { stream: true }));
      sse.push(decoder.decode());
      sse.end();

      if (!finished) throw incompleteStreamError("OpenAI Responses");

      const content = [];
      if (text) content.push({ type: "text", text });
      for (const item of calls) {
        const args = item.status === "incomplete" ? { input: {}, inputError: BAD_TOOL_INPUT } : parseToolInput(item.arguments, incomplete);
        content.push({ type: "tool_use", id: item.call_id || item.id, name: item.name, ...args });
      }
      return { content, stopReason: calls.length > 0 ? "tool_use" : refused ? "refusal" : stopReason, usage, model, credentialKind: source || bound || undefined };
    },
  };
}

/** Headers as a plain record, whatever container the caller used (a plain object, `Headers`, or entry pairs). */
function plainHeaders(h) {
  if (!h) return {};
  if (typeof h.entries === "function" && typeof h.get === "function") return Object.fromEntries(h.entries());
  if (Array.isArray(h)) return Object.fromEntries(h);
  return typeof h === "object" ? { ...h } : {};
}

/** The credential an Authorization header carries ("Bearer x", "Basic x", "Token x" -> "x"), or "" (none). */
function authorizationToken(headers) {
  for (const [k, v] of Object.entries(headers || {})) {
    if (k.toLowerCase() !== "authorization") continue;
    const value = String(v ?? "").trim();
    const scheme = /^([A-Za-z][\w.+-]*)\s+(\S[\s\S]*)$/.exec(value);
    const token = (scheme ? scheme[2] : /^bearer$/i.test(value) ? "" : value).trim();
    if (token) return token;
  }
  return "";
}

/** What error messages must never repeat for these headers: the whole Authorization value and its credential. */
function authorizationSecrets(headers) {
  const out = [];
  for (const [k, v] of Object.entries(headers || {})) {
    if (k.toLowerCase() !== "authorization") continue;
    const value = String(v ?? "").trim();
    if (value) out.push(value);
  }
  const token = authorizationToken(headers);
  if (token) {
    out.push(token);
    // A Basic credential decodes to "user:password": neither half may be repeated either (the password may hold ":").
    if (/^basic\s/i.test(out[0] || "")) {
      try {
        const decoded = Buffer.from(token, "base64").toString("utf8");
        const at = decoded.indexOf(":");
        if (at >= 0) out.push(decoded, decoded.slice(0, at), decoded.slice(at + 1));
      } catch { /* not base64 */ }
    }
  }
  return out;
}

function hasAuthorization(headers) {
  return Boolean(authorizationToken(headers));
}

function kindLabel(kind) {
  return kind === "key" ? "API key" : kind === "chatgpt" ? "ChatGPT sign-in" : kind === "codex" ? "Codex sign-in" : String(kind);
}

/** The kind of credential ("key" | "chatgpt" | "codex") a session's OpenAI requests are bound to in this process, or "". */
export function sessionCredentialKind(sessionId) {
  const kind = SESSION_CREDENTIAL_KIND.get(String(sessionId || "")) || "";
  return kind === "legacy" ? "" : kind;
}
