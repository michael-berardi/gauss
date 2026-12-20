import { randomUUID } from "node:crypto";
import { applyDefaultCacheBreakpoints } from "./cache-control.js";
import { contentBlocks, toJsonBody, toolText } from "./content.js";
import { fetchRetry, withHostHeaders } from "./http.js";
import { createSseReader } from "./sse.js";
import { redactSecrets } from "../errors.js";

/**
 * Direct Anthropic Messages API provider (SSE streaming, prompt caching, adaptive/extended thinking).
 */

/** Marks a tool call whose arguments did not parse (cut off by the output limit, say): the agent answers it without running it. */
export const BAD_TOOL_INPUT = "the arguments were not valid JSON; send the call again";

/** The HTTP status each error type stands for: inside a 200 stream the type is all there is. */
const ERROR_TYPE_STATUS = {
  invalid_request_error: 400, authentication_error: 401, billing_error: 402, permission_error: 403, not_found_error: 404,
  request_too_large: 413, rate_limit_error: 429, api_error: 500, timeout_error: 504, overloaded_error: 529,
};

/** The error an event inside the stream reported, with the status it would have had as a response. */
export function streamEventError(prefix, state, key = "") {
  // Some endpoints quote the credential back inside an error event, as in an HTTP error body.
  const err = new Error(redactSecrets(`${prefix}: ${state.error}`.slice(0, 2000), key).slice(0, 500));
  if (state.errorStatus) err.status = state.errorStatus;
  err.providerReply = true; // reported by the provider inside its reply: not a lost connection
  return err;
}

/** Thinking written by an OpenAI-compatible model: its "signature" is a field name or a JSON blob, which Anthropic refuses. */
function isForeignThinking(p) {
  const sig = String(p.signature || "").trim();
  return Boolean(p.thinkingField || p.reasoningDetails) || sig.startsWith("[") || ["reasoning_content", "reasoning", "reasoning_text"].includes(sig);
}

function imageBlock(p) {
  return { type: "image", source: { type: "base64", media_type: p.mime, data: p.data } };
}

/**
 * Canonical messages -> Anthropic Messages. With `targetModel`, thinking is replayed only to the model that wrote it:
 * signatures are model-specific, and one a fallback cannot verify fails every later request of that conversation.
 */
export function toAnthropicMessages(canonicalMessages, { mapToolName = (n) => n, targetModel } = {}) {
  const out = [];
  let i = 0;
  while (i < canonicalMessages.length) {
    const m = canonicalMessages[i];
    if (m.role === "user") {
      const blocks = [];
      for (const p of contentBlocks(m.content)) {
        if (p?.type === "text") {
          // The API refuses blank text blocks (an image sent without a caption has one).
          if (String(p.text ?? "").trim()) blocks.push({ type: "text", text: String(p.text) });
        } else if (p?.type === "image" && p.data && p.mime) {
          blocks.push(imageBlock(p));
        }
      }
      if (blocks.length === 0) blocks.push({ type: "text", text: "(empty message)" });
      mergeAnthropicMessage(out, "user", blocks);
      i += 1;
    } else if (m.role === "assistant") {
      const blocks = [];
      const sameModel = !targetModel || !m.model || m.model === targetModel;
      for (const p of contentBlocks(m.content)) {
        if (p?.type === "thinking" && p.signature) {
          if (sameModel && !isForeignThinking(p)) blocks.push({ type: "thinking", thinking: String(p.thinking ?? ""), signature: p.signature });
        } else if (p?.type === "redacted_thinking" && p.data) {
          if (sameModel) blocks.push({ type: "redacted_thinking", data: p.data });
        } else if (p?.type === "text" && String(p.text ?? "").trim()) {
          blocks.push({ type: "text", text: p.text });
        } else if (p?.type === "tool_use") {
          blocks.push({ type: "tool_use", id: p.id, name: mapToolName(p.name), input: p.input || {} });
        }
      }
      if (blocks.length > 0) mergeAnthropicMessage(out, "assistant", blocks);
      i += 1;
    } else if (m.role === "tool") {
      // Group consecutive canonical tool messages into one Anthropic user message of tool_result blocks
      const blocks = [];
      while (i < canonicalMessages.length && canonicalMessages[i].role === "tool") {
        const t = canonicalMessages[i];
        const images = (Array.isArray(t.images) ? t.images : []).filter((p) => p?.data && p.mime);
        const text = toolText(t.content);
        blocks.push({
          type: "tool_result",
          tool_use_id: t.tool_use_id,
          content: images.length
            ? [...(text.trim() ? [{ type: "text", text }] : []), ...images.map(imageBlock)]
            : text,
          ...(t.is_error ? { is_error: true } : {}),
        });
        i += 1;
      }
      mergeAnthropicMessage(out, "user", blocks);
    } else {
      i += 1;
    }
  }
  return out;
}

function mergeAnthropicMessage(list, role, blocks) {
  const prev = list[list.length - 1];
  if (prev && prev.role === role && Array.isArray(prev.content)) {
    prev.content.push(...blocks);
  } else {
    list.push({ role, content: blocks });
  }
}

export function toAnthropicTools(tools, { mapToolName = (n) => n } = {}) {
  return (tools || []).map((t) => ({
    name: mapToolName(t.name),
    description: t.description || "",
    input_schema: t.parameters || { type: "object", properties: {} },
  }));
}

export function parseAnthropicSseChunk(state, chunk, onDelta, unmapToolName = (n) => n) {
  state.sse ??= createSseReader((data) => state.onData(data));
  state.onData = (data) => {
    if (!data || data === "[DONE]") return;
    let ev;
    try { ev = JSON.parse(data); } catch { return; }
    applyAnthropicEvent(state, ev, onDelta, unmapToolName);
  };
  state.sse.push(chunk);
}

export function applyAnthropicEvent(state, ev, onDelta, unmapToolName = (n) => n) {
  switch (ev.type) {
    case "message_start":
      if (ev.message?.usage) {
        state.usage.input = ev.message.usage.input_tokens || 0;
        state.usage.cacheRead = ev.message.usage.cache_read_input_tokens || 0;
        state.usage.cacheWrite = ev.message.usage.cache_creation_input_tokens || 0;
        state.usage.output = ev.message.usage.output_tokens || 0;
      }
      break;
    case "content_block_start": {
      const b = ev.content_block;
      if (b?.type === "text") {
        state.blocks[ev.index] = { type: "text", text: b.text || "" };
      } else if (b?.type === "thinking") {
        state.blocks[ev.index] = { type: "thinking", thinking: b.thinking || "", signature: b.signature || "" };
      } else if (b?.type === "redacted_thinking") {
        state.blocks[ev.index] = { type: "redacted_thinking", data: b.data || "" };
      } else if (b?.type === "tool_use") {
        state.blocks[ev.index] = { type: "tool_use", id: b.id, name: unmapToolName(b.name), input: b.input && typeof b.input === "object" ? b.input : {} };
        state.toolJson.set(ev.index, "");
      }
      break;
    }
    case "content_block_delta": {
      const b = state.blocks[ev.index];
      const d = ev.delta;
      if (!b || !d) break;
      if (d.type === "text_delta" && b.type === "text") {
        b.text += d.text || "";
        if (d.text) onDelta?.({ kind: "text", text: d.text });
      } else if (d.type === "thinking_delta" && b.type === "thinking") {
        b.thinking += d.thinking || "";
        if (d.thinking) onDelta?.({ kind: "thinking", text: d.thinking });
      } else if (d.type === "signature_delta" && b.type === "thinking") {
        b.signature += d.signature || "";
      } else if (d.type === "input_json_delta" && b.type === "tool_use") {
        state.toolJson.set(ev.index, (state.toolJson.get(ev.index) || "") + (d.partial_json || ""));
      }
      break;
    }
    case "content_block_stop": {
      const b = state.blocks[ev.index];
      if (b?.type === "tool_use" && state.toolJson.has(ev.index)) {
        const raw = (state.toolJson.get(ev.index) || "").trim();
        try {
          if (raw) b.input = JSON.parse(raw); // none streamed: a compatible server may have sent it whole with the block
        } catch {
          b.input = {};
          b.inputError = BAD_TOOL_INPUT;
        }
        state.toolJson.delete(ev.index);
      }
      break;
    }
    case "message_delta":
      if (ev.delta?.stop_reason) {
        state.stopReason = ev.delta.stop_reason;
        state.complete = true;
      }
      if (ev.usage) {
        if (ev.usage.output_tokens != null) state.usage.output = ev.usage.output_tokens;
        if (ev.usage.input_tokens != null) state.usage.input = ev.usage.input_tokens;
        if (ev.usage.cache_read_input_tokens != null) state.usage.cacheRead = ev.usage.cache_read_input_tokens;
        if (ev.usage.cache_creation_input_tokens != null) state.usage.cacheWrite = ev.usage.cache_creation_input_tokens;
      }
      break;
    case "message_stop":
      state.complete = true;
      break;
    case "error":
      state.error = ev.error?.message
        ? `${ev.error.message}${ev.error.type ? ` (${ev.error.type})` : ""}`
        : JSON.stringify(ev.error || ev);
      state.errorStatus = ERROR_TYPE_STATUS[ev.error?.type];
      break;
  }
}

/** The error for a stream that closed before the model finished: a cut-off reply is an outage, never a complete answer. */
export function incompleteStreamError(label) {
  const err = new Error(`${label} stream ended before the message was complete (upstream_error)`);
  err.status = 502;
  err.incompleteStream = true;
  return err;
}

/** The chunks of a response body. A connection lost on the way is an outage like any other cut-off reply, whatever its wording. */
export async function* readBody(body, label, signal) {
  try {
    for await (const chunk of body) yield chunk;
  } catch (err) {
    if (signal?.aborted) throw err;
    // `connectionLost`: the connection itself dropped (classified as network loss, never double-counted as clean EOF).
    throw Object.assign(incompleteStreamError(label), { cause: err, connectionLost: true, incompleteStream: false });
  }
}

/** Custom headers: an object, or a function of the key in use (an account id carried inside a sign-in token, say). */
export async function resolveHeaders(headers, key) {
  return (typeof headers === "function" ? await headers(key) : headers) || {};
}

export function createAnthropicProvider({
  baseUrl = "https://api.anthropic.com",
  apiKey,
  apiKeyEnv = "ANTHROPIC_API_KEY",
  headers: extraHeaders = {},
  env = process.env,
  maxRetries = 0,
} = {}) {
  const endpoint = `${baseUrl.replace(/\/+$/, "")}/v1/messages`;
  const clientSession = randomUUID();

  return {
    name: "anthropic",
    async complete({ systemPrompt, messages, tools, model, effort, maxOutputTokens, sessionId, signal, onDelta, onNotice }) {
      const resolvedKey = typeof apiKey === "function" ? String((await apiKey()) || "") : (apiKey || env[apiKeyEnv] || "");
      if (!resolvedKey) {
        throw new Error(`Anthropic API key missing: set ${apiKeyEnv} (or use --provider claude-code for subscription login).`);
      }
      const mappedEffort = effort === "xhigh" ? "max" : effort === "minimal" ? "low" : effort;
      const payload = {
        model,
        max_tokens: maxOutputTokens || 16384,
        stream: true,
        ...(systemPrompt ? { system: [{ type: "text", text: systemPrompt }] } : {}), // a blank block is refused
        tools: toAnthropicTools(tools),
        messages: toAnthropicMessages(messages, { targetModel: model }),
      };
      if (mappedEffort && ["low", "medium", "high", "max"].includes(mappedEffort)) {
        payload.output_config = { effort: mappedEffort };
      }
      applyDefaultCacheBreakpoints(payload);

      const res = await fetchRetry(endpoint, {
        method: "POST",
        headers: withHostHeaders(endpoint, {
          "content-type": "application/json",
          "x-api-key": resolvedKey,
          "anthropic-version": "2023-06-01",
          ...await resolveHeaders(extraHeaders, resolvedKey),
        }, sessionId || clientSession),
        body: toJsonBody(payload),
        signal,
      }, { maxRetries, label: "Anthropic API", onNotice });

      if (!res.ok) {
        const text = await res.text().catch(() => "");
        const err = new Error(`Anthropic API ${res.status}: ${redactSecrets(text.slice(0, 2000), resolvedKey).slice(0, 500)}`);
        err.status = res.status;
        throw err;
      }

      const state = {
        blocks: [],
        toolJson: new Map(),
        stopReason: "end_turn",
        usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 },
        error: null,
      };
      const decoder = new TextDecoder();
      try {
        for await (const chunk of readBody(res.body, "Anthropic", signal)) {
          parseAnthropicSseChunk(state, decoder.decode(chunk, { stream: true }), onDelta);
        }
      } catch (err) {
        // The provider already said why it refused: that is the answer, not the connection dropping after it.
        if (state.error && !signal?.aborted) throw streamEventError("Anthropic stream error", state, resolvedKey);
        throw err;
      }
      parseAnthropicSseChunk(state, `${decoder.decode()}\n\n`, onDelta); // the last event may lack its closing blank line
      if (state.error) throw streamEventError("Anthropic stream error", state, resolvedKey);
      if (!state.complete) throw incompleteStreamError("Anthropic");

      return {
        content: state.blocks.filter(Boolean),
        stopReason: state.stopReason,
        usage: state.usage,
      };
    },
  };
}
