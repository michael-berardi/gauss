import { applyDefaultCacheBreakpoints } from "./cache-control.js";

/**
 * Direct Anthropic Messages API provider (SSE streaming, prompt caching, adaptive/extended thinking).
 */

export function toAnthropicMessages(canonicalMessages, { mapToolName = (n) => n } = {}) {
  const out = [];
  let i = 0;
  while (i < canonicalMessages.length) {
    const m = canonicalMessages[i];
    if (m.role === "user") {
      const blocks = [];
      for (const p of Array.isArray(m.content) ? m.content : [{ type: "text", text: String(m.content ?? "") }]) {
        if (p?.type === "text") {
          blocks.push({ type: "text", text: String(p.text ?? "") });
        } else if (p?.type === "image" && p.data && p.mime) {
          blocks.push({
            type: "image",
            source: { type: "base64", media_type: p.mime, data: p.data },
          });
        }
      }
      if (blocks.length === 0) blocks.push({ type: "text", text: " " });
      mergeAnthropicMessage(out, "user", blocks);
      i += 1;
    } else if (m.role === "assistant") {
      const blocks = [];
      for (const p of Array.isArray(m.content) ? m.content : []) {
        if (p?.type === "thinking" && p.signature) {
          blocks.push({ type: "thinking", thinking: String(p.thinking ?? ""), signature: p.signature });
        } else if (p?.type === "text" && p.text) {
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
        blocks.push({
          type: "tool_result",
          tool_use_id: t.tool_use_id,
          content: String(t.content ?? ""),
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
  state.buf += chunk;
  for (;;) {
    const match = /\r?\n\r?\n/.exec(state.buf);
    if (!match) break;
    const frame = state.buf.slice(0, match.index);
    state.buf = state.buf.slice(match.index + match[0].length);
    const data = frame
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trimStart())
      .join("\n");
    if (!data || data === "[DONE]") continue;
    let ev;
    try { ev = JSON.parse(data); } catch { continue; }
    applyAnthropicEvent(state, ev, onDelta, unmapToolName);
  }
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
      } else if (b?.type === "tool_use") {
        state.blocks[ev.index] = { type: "tool_use", id: b.id, name: unmapToolName(b.name), input: {} };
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
          b.input = raw ? JSON.parse(raw) : {};
        } catch {
          b.input = {};
        }
        state.toolJson.delete(ev.index);
      }
      break;
    }
    case "message_delta":
      if (ev.delta?.stop_reason) state.stopReason = ev.delta.stop_reason;
      if (ev.usage) {
        if (ev.usage.output_tokens != null) state.usage.output = ev.usage.output_tokens;
        if (ev.usage.input_tokens != null) state.usage.input = ev.usage.input_tokens;
        if (ev.usage.cache_read_input_tokens != null) state.usage.cacheRead = ev.usage.cache_read_input_tokens;
        if (ev.usage.cache_creation_input_tokens != null) state.usage.cacheWrite = ev.usage.cache_creation_input_tokens;
      }
      break;
    case "error":
      state.error = ev.error?.message || JSON.stringify(ev.error || ev);
      break;
  }
}

export function createAnthropicProvider({ baseUrl = "https://api.anthropic.com", apiKeyEnv = "ANTHROPIC_API_KEY", env = process.env } = {}) {
  const endpoint = `${baseUrl.replace(/\/+$/, "")}/v1/messages`;

  return {
    name: "anthropic",
    async complete({ systemPrompt, messages, tools, model, effort, maxOutputTokens, signal, onDelta }) {
      const apiKey = env[apiKeyEnv];
      if (!apiKey) {
        throw new Error(`Anthropic API key missing: set ${apiKeyEnv} (or use --provider claude-code for subscription login).`);
      }
      const payload = {
        model,
        max_tokens: maxOutputTokens || 16384,
        stream: true,
        system: [{ type: "text", text: systemPrompt }],
        tools: toAnthropicTools(tools),
        messages: toAnthropicMessages(messages),
      };
      if (effort && ["low", "medium", "high", "max"].includes(effort)) {
        payload.output_config = { effort };
      }
      applyDefaultCacheBreakpoints(payload);

      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify(payload),
        signal,
      });

      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`Anthropic API ${res.status}: ${text.slice(0, 500)}`);
      }

      const state = {
        buf: "",
        blocks: [],
        toolJson: new Map(),
        stopReason: "end_turn",
        usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 },
        error: null,
      };
      const decoder = new TextDecoder();
      for await (const chunk of res.body) {
        parseAnthropicSseChunk(state, decoder.decode(chunk, { stream: true }), onDelta);
      }
      parseAnthropicSseChunk(state, decoder.decode(), onDelta);
      if (state.error) throw new Error(`Anthropic stream error: ${state.error}`);

      return {
        content: state.blocks.filter(Boolean),
        stopReason: state.stopReason,
        usage: state.usage,
      };
    },
  };
}
