/**
 * OpenAI Responses API (`openai`) and OpenAI-compatible Chat Completions API (`openai-chat`).
 * Works with any OpenAI-compatible endpoint via --base-url and --api-key-env (OpenAI, OpenRouter,
 * vLLM, llama.cpp, Ollama, LiteLLM, Azure, etc.).
 */

function toChatMessages(systemPrompt, canonicalMessages) {
  const out = [{ role: "system", content: systemPrompt }];
  for (const m of canonicalMessages) {
    if (m.role === "user") {
      const parts = Array.isArray(m.content) ? m.content : [{ type: "text", text: String(m.content ?? "") }];
      const hasImages = parts.some((p) => p?.type === "image");
      if (!hasImages) {
        out.push({ role: "user", content: parts.map((p) => p.text || "").join("\n") });
      } else {
        out.push({
          role: "user",
          content: parts.map((p) => {
            if (p.type === "image" && p.data && p.mime) {
              return { type: "image_url", image_url: { url: `data:${p.mime};base64,${p.data}` } };
            }
            return { type: "text", text: p.text || "" };
          }),
        });
      }
    } else if (m.role === "assistant") {
      const parts = Array.isArray(m.content) ? m.content : [];
      const text = parts.filter((p) => p.type === "text").map((p) => p.text).join("");
      const reasoning = parts.filter((p) => p.type === "thinking").map((p) => p.thinking).join("");
      const toolCalls = parts
        .filter((p) => p.type === "tool_use")
        .map((p) => ({
          id: p.id,
          type: "function",
          function: { name: p.name, arguments: JSON.stringify(p.input || {}) },
        }));
      const msg = { role: "assistant", content: text || (toolCalls.length ? null : "") };
      if (reasoning) msg.reasoning_content = reasoning;
      if (toolCalls.length) msg.tool_calls = toolCalls;
      out.push(msg);
    } else if (m.role === "tool") {
      out.push({
        role: "tool",
        tool_call_id: m.tool_use_id,
        content: String(m.content ?? ""),
      });
    }
  }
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
  apiKeyEnv = "OPENAI_API_KEY",
  env = process.env,
} = {}) {
  const endpoint = `${baseUrl.replace(/\/+$/, "")}/chat/completions`;

  return {
    name: "openai-chat",
    async complete({ systemPrompt, messages, tools, model, effort, maxOutputTokens, signal, onDelta }) {
      const apiKey = apiKeyEnv ? env[apiKeyEnv] : "";
      const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\b/i.test(endpoint);
      if (!apiKey && !isLocal) {
        throw new Error(`API key missing: set ${apiKeyEnv || "OPENAI_API_KEY"} (or pass --api-key-env).`);
      }

      const payload = {
        model,
        stream: true,
        stream_options: { include_usage: true },
        max_tokens: maxOutputTokens || 16384,
        messages: toChatMessages(systemPrompt, messages),
        tools: toChatTools(tools),
      };
      if (effort && effort !== "off" && effort !== "none") {
        payload.reasoning_effort = effort;
      }

      const headers = { "content-type": "application/json" };
      if (apiKey) headers.authorization = `Bearer ${apiKey}`;

      const res = await fetch(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal,
      });

      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`OpenAI Chat API ${res.status}: ${text.slice(0, 500)}`);
      }

      let buf = "";
      let text = "";
      let reasoning = "";
      let finishReason = "stop";
      const toolCalls = new Map();
      const usage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 };
      const decoder = new TextDecoder();

      const processLine = (line) => {
        if (!line.startsWith("data:")) return;
        const data = line.slice(5).trim();
        if (!data || data === "[DONE]") return;
        let ev;
        try { ev = JSON.parse(data); } catch { return; }
        if (ev.usage) {
          const cached = ev.usage.prompt_tokens_details?.cached_tokens || 0;
          usage.input = Math.max(0, (ev.usage.prompt_tokens || 0) - cached);
          usage.cacheRead = cached;
          usage.output = ev.usage.completion_tokens || 0;
          usage.reasoning = ev.usage.completion_tokens_details?.reasoning_tokens || 0;
        }
        const choice = ev.choices?.[0];
        if (!choice) return;
        if (choice.finish_reason) finishReason = choice.finish_reason;
        const d = choice.delta || {};
        if (typeof d.content === "string" && d.content) {
          text += d.content;
          onDelta?.({ kind: "text", text: d.content });
        }
        const r = d.reasoning_content || d.reasoning;
        if (typeof r === "string" && r) {
          reasoning += r;
          onDelta?.({ kind: "thinking", text: r });
        }
        if (Array.isArray(d.tool_calls)) {
          for (const tc of d.tool_calls) {
            const idx = tc.index ?? 0;
            const cur = toolCalls.get(idx) || { id: "", name: "", args: "" };
            if (tc.id) cur.id = tc.id;
            if (tc.function?.name) cur.name += tc.function.name;
            if (tc.function?.arguments) cur.args += tc.function.arguments;
            toolCalls.set(idx, cur);
          }
        }
      };

      for await (const chunk of res.body) {
        buf += decoder.decode(chunk, { stream: true });
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() ?? "";
        for (const line of lines) processLine(line);
      }
      if (buf) processLine(buf);

      const content = [];
      if (reasoning) content.push({ type: "thinking", thinking: reasoning });
      if (text) content.push({ type: "text", text });
      for (const [, tc] of [...toolCalls.entries()].sort((a, b) => a[0] - b[0])) {
        let input = {};
        try { input = tc.args.trim() ? JSON.parse(tc.args) : {}; } catch { input = {}; }
        content.push({ type: "tool_use", id: tc.id || `call_${Math.random().toString(36).slice(2, 10)}`, name: tc.name, input });
      }

      return {
        content,
        stopReason: toolCalls.size > 0 ? "tool_use" : finishReason,
        usage,
      };
    },
  };
}

function toResponsesInput(canonicalMessages) {
  const items = [];
  for (const m of canonicalMessages) {
    if (m.role === "user") {
      const parts = Array.isArray(m.content) ? m.content : [{ type: "text", text: String(m.content ?? "") }];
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
      for (const p of Array.isArray(m.content) ? m.content : []) {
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
        output: String(m.content ?? ""),
      });
    }
  }
  return items;
}

export function createOpenAiResponsesProvider({
  baseUrl = "https://api.openai.com/v1",
  apiKeyEnv = "OPENAI_API_KEY",
  env = process.env,
} = {}) {
  const endpoint = `${baseUrl.replace(/\/+$/, "")}/responses`;

  return {
    name: "openai",
    async complete({ systemPrompt, messages, tools, model, effort, maxOutputTokens, signal, onDelta }) {
      const apiKey = apiKeyEnv ? env[apiKeyEnv] : "";
      const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\b/i.test(endpoint);
      if (!apiKey && !isLocal) {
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

      const headers = { "content-type": "application/json" };
      if (apiKey) headers.authorization = `Bearer ${apiKey}`;

      const res = await fetch(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal,
      });

      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`OpenAI Responses API ${res.status}: ${text.slice(0, 500)}`);
      }

      let buf = "";
      let text = "";
      const calls = [];
      let stopReason = "end_turn";
      const usage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 };
      const decoder = new TextDecoder();

      const handleEvent = (ev) => {
        if (ev.type === "response.output_text.delta" && ev.delta) {
          text += ev.delta;
          onDelta?.({ kind: "text", text: ev.delta });
        } else if (ev.type === "response.output_item.done" && ev.item?.type === "function_call") {
          let input = {};
          try { input = ev.item.arguments ? JSON.parse(ev.item.arguments) : {}; } catch { input = {}; }
          calls.push({ type: "tool_use", id: ev.item.call_id || ev.item.id, name: ev.item.name, input });
        } else if (ev.type === "response.completed" && ev.response) {
          const u = ev.response.usage || {};
          const cached = u.input_tokens_details?.cached_tokens || 0;
          usage.input = Math.max(0, (u.input_tokens || 0) - cached);
          usage.cacheRead = cached;
          usage.output = u.output_tokens || 0;
          usage.reasoning = u.output_tokens_details?.reasoning_tokens || 0;
          stopReason = calls.length > 0 ? "tool_use" : (ev.response.status || "end_turn");
        } else if (ev.type === "response.failed") {
          throw new Error(`OpenAI response failed: ${ev.response?.error?.message || "unknown error"}`);
        }
      };

      for await (const chunk of res.body) {
        buf += decoder.decode(chunk, { stream: true });
        for (;;) {
          const match = /\r?\n\r?\n/.exec(buf);
          if (!match) break;
          const frame = buf.slice(0, match.index);
          buf = buf.slice(match.index + match[0].length);
          const data = frame.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
          if (!data || data === "[DONE]") continue;
          let ev;
          try { ev = JSON.parse(data); } catch { continue; }
          handleEvent(ev);
        }
      }

      const content = [];
      if (text) content.push({ type: "text", text });
      content.push(...calls);
      return { content, stopReason: calls.length > 0 ? "tool_use" : stopReason, usage };
    },
  };
}
