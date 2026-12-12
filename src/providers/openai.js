import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { BAD_TOOL_INPUT, incompleteStreamError, readBody, resolveHeaders } from "./anthropic.js";
import { contentBlocks, toJsonBody, toolText } from "./content.js";
import { fetchRetry, withHostHeaders } from "./http.js";
import { redactSecrets } from "../errors.js";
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
 * ChatGPT-subscription sign-in (Steak Pi's `/login` -> OpenAI) for the Responses provider at
 * api.openai.com only: the OAuth access token Steak Pi stores under `openai` in its auth.json.
 * Read-only, owner-only file, never sent to a custom base URL, never logged. Returns "" when
 * there is no such sign-in; throws a named error when the sign-in exists but has expired.
 */
export function readChatGptOAuthKey(env = process.env, now = Date.now()) {
  const dir = env.PI_CODING_AGENT_DIR?.trim() || join(env.HOME || homedir(), ".pi", "agent");
  const file = join(dir, "auth.json");
  let entry;
  try {
    const st = statSync(file);
    if (!st.isFile() || (st.mode & 0o077) !== 0 || (typeof process.getuid === "function" && st.uid !== process.getuid())) return "";
    entry = JSON.parse(readFileSync(file, "utf8"))?.openai;
  } catch {
    return "";
  }
  if (!entry || entry.type !== "oauth" || typeof entry.access !== "string" || !entry.access) return "";
  if (typeof entry.expires === "number" && entry.expires <= now + 30_000) {
    throw new Error("ChatGPT sign-in expired: run `steak-pi`, then /login and choose OpenAI, or set OPENAI_API_KEY.");
  }
  return entry.access;
}

function httpError(prefix, status, body, key) {
  // Some endpoints quote the key they refused.
  const err = new Error(`${prefix} ${status}: ${redactSecrets(String(body || "").slice(0, 2000), key).slice(0, 500)}`);
  err.status = status;
  return err;
}

/** An error event inside a 200 stream, with whatever status or code the provider named. */
function streamError(prefix, error) {
  const code = error?.code ?? error?.type;
  const err = new Error(`${prefix}${error?.message || JSON.stringify(error ?? "unknown error")}${code && !/^\d+$/.test(String(code)) ? ` (${code})` : ""}`);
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
  let field = caps.get(payload.model) ?? capField;
  for (let attempt = 0; ; attempt++) {
    const sent = withCap(field);
    onPayload?.(sent);
    const res = await fetchRetry(endpoint, { method: "POST", headers, body: toJsonBody(sent), signal }, { maxRetries, label, onNotice });
    if (res.ok) return res;
    const body = await res.text().catch(() => "");
    const refused = field && res.status === 400 && new RegExp(`\\b${field}\\b`).test(body) && /unsupported|not supported|unrecognized|unknown/i.test(body);
    if (!refused || attempt > 0) throw httpError(label, res.status, body, key);
    field = field === "max_tokens" && /\bmax_completion_tokens\b/.test(body) ? "max_completion_tokens" : "";
    caps.set(payload.model, field);
  }
}

/** A call's arguments, or a mark that they never parsed. */
function parseToolInput(raw) {
  if (!String(raw || "").trim()) return { input: {} };
  try { return { input: JSON.parse(raw) }; } catch { return { input: {}, inputError: BAD_TOOL_INPUT }; }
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

      const headers = withHostHeaders(endpoint, { "content-type": "application/json", ...await resolveHeaders(extraHeaders, resolvedKey) }, sessionId || clientSession);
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
        if (ev.error) throw streamError("", typeof ev.error === "string" ? { message: ev.error } : ev.error);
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
        content.push({ type: "tool_use", id: tc.id || `call_${Math.random().toString(36).slice(2, 10)}`, name: tc.name, ...parseToolInput(tc.args) });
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

  return {
    name: "openai",
    async complete({ systemPrompt, messages, tools, model, effort, maxOutputTokens, sessionId, signal, onDelta, onNotice }) {
      let resolvedKey = await resolveApiKey(apiKey, apiKeyEnv, env);
      if (!resolvedKey && endpoint.startsWith("https://api.openai.com/")) resolvedKey = readChatGptOAuthKey(env);
      const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\b/i.test(endpoint);
      if (!resolvedKey && !isLocal) {
        throw new Error(`OpenAI API key missing: set ${apiKeyEnv || "OPENAI_API_KEY"} (or pass --api-key-env).`);
      }

      const payload = {
        model,
        instructions: systemPrompt,
        input: toResponsesInput(messages),
        tools: (tools || []).map((t) => ({
          type: "function",
          name: t.name,
          description: t.description || "",
          parameters: t.parameters || { type: "object", properties: {} },
        })),
        max_output_tokens: maxOutputTokens || 16384,
        stream: true,
        store: false,
      };
      if (effort && effort !== "off" && effort !== "none") {
        payload.reasoning = { effort };
      }

      const headers = withHostHeaders(endpoint, { "content-type": "application/json", ...await resolveHeaders(extraHeaders, resolvedKey) }, sessionId || clientSession);
      if (resolvedKey && !headers.authorization && !headers.Authorization) {
        headers.authorization = `Bearer ${resolvedKey}`;
      }

      const res = await postStream({ endpoint, headers, key: resolvedKey, payload, capField: "max_output_tokens", caps, signal, label: "OpenAI Responses API", onPayload, maxRetries, onNotice });

      let text = "";
      const calls = [];
      let stopReason = "end_turn";
      let finished = false;
      const usage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 };
      const decoder = new TextDecoder();

      const handleEvent = (ev) => {
        if (ev.type === "response.output_text.delta" && ev.delta) {
          text += ev.delta;
          onDelta?.({ kind: "text", text: ev.delta });
        } else if (ev.type === "response.output_item.done" && ev.item?.type === "function_call") {
          calls.push({ type: "tool_use", id: ev.item.call_id || ev.item.id, name: ev.item.name, ...parseToolInput(ev.item.arguments) });
        } else if ((ev.type === "response.completed" || ev.type === "response.incomplete" || ev.type === "response.done") && ev.response) {
          finished = true;
          const u = ev.response.usage || {};
          const cached = u.input_tokens_details?.cached_tokens || 0;
          usage.input = Math.max(0, (u.input_tokens || 0) - cached);
          usage.cacheRead = cached;
          usage.output = u.output_tokens || 0;
          usage.reasoning = u.output_tokens_details?.reasoning_tokens || 0;
          stopReason = ev.response.incomplete_details?.reason === "max_output_tokens" ? "max_tokens" : (ev.response.status || "end_turn");
        } else if (ev.type === "response.failed") {
          throw streamError("OpenAI response failed: ", ev.response?.error ?? { message: "unknown error" });
        } else if (ev.type === "error") {
          throw streamError("OpenAI response failed: ", ev.error ?? { message: ev.message, code: ev.code });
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
      content.push(...calls);
      return { content, stopReason: calls.length > 0 ? "tool_use" : stopReason, usage, model };
    },
  };
}
