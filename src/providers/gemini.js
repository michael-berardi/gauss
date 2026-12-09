/**
 * Direct Google Gemini REST API provider (generateContent / streamGenerateContent).
 * For Antigravity CLI login, use `--provider agy` instead.
 */

function toGeminiContents(canonicalMessages) {
  const out = [];
  const callNameById = new Map();

  for (const m of canonicalMessages) {
    if (m.role === "user") {
      const parts = [];
      for (const p of Array.isArray(m.content) ? m.content : [{ type: "text", text: String(m.content ?? "") }]) {
        if (p?.type === "text") parts.push({ text: p.text || "" });
        else if (p?.type === "image" && p.data && p.mime) {
          parts.push({ inlineData: { mimeType: p.mime, data: p.data } });
        }
      }
      out.push({ role: "user", parts: parts.length ? parts : [{ text: " " }] });
    } else if (m.role === "assistant") {
      const parts = [];
      for (const p of Array.isArray(m.content) ? m.content : []) {
        if (p.type === "text" && p.text) parts.push({ text: p.text });
        else if (p.type === "tool_use") {
          callNameById.set(p.id, p.name);
          parts.push({ functionCall: { name: p.name, args: p.input || {} } });
        }
      }
      if (parts.length) out.push({ role: "model", parts });
    } else if (m.role === "tool") {
      const name = m.name || callNameById.get(m.tool_use_id) || "bash";
      const part = { functionResponse: { name, response: { output: String(m.content ?? "") } } };
      const prev = out[out.length - 1];
      if (prev && prev.role === "user" && prev.parts.every((x) => x.functionResponse)) {
        prev.parts.push(part);
      } else {
        out.push({ role: "user", parts: [part] });
      }
    }
  }
  return out;
}

export function createGeminiProvider({
  baseUrl = "https://generativelanguage.googleapis.com/v1beta",
  apiKeyEnv = "GEMINI_API_KEY",
  env = process.env,
} = {}) {
  return {
    name: "gemini",
    async complete({ systemPrompt, messages, tools, model, maxOutputTokens, signal, onDelta }) {
      const apiKey = env[apiKeyEnv];
      if (!apiKey) {
        throw new Error(`Gemini API key missing: set ${apiKeyEnv} (or use --provider agy for Antigravity CLI login).`);
      }

      const endpoint = `${baseUrl.replace(/\/+$/, "")}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
      const payload = {
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: toGeminiContents(messages),
        tools: [{
          functionDeclarations: (tools || []).map((t) => ({
            name: t.name,
            description: t.description || "",
            parameters: t.parameters || { type: "OBJECT", properties: {} },
          })),
        }],
        generationConfig: { maxOutputTokens: maxOutputTokens || 16384 },
      };

      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify(payload),
        signal,
      });

      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`Gemini API ${res.status}: ${text.slice(0, 500)}`);
      }

      let buf = "";
      let text = "";
      const calls = [];
      const usage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 };
      const decoder = new TextDecoder();

      const processFrame = (frame) => {
        const data = frame.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
        if (!data || data === "[DONE]") return;
        let ev;
        try { ev = JSON.parse(data); } catch { return; }
        const u = ev.usageMetadata;
        if (u) {
          const cached = u.cachedContentTokenCount || 0;
          usage.input = Math.max(0, (u.promptTokenCount || 0) - cached);
          usage.cacheRead = cached;
          usage.output = u.candidatesTokenCount || 0;
          usage.reasoning = u.thoughtsTokenCount || 0;
        }
        const parts = ev.candidates?.[0]?.content?.parts || [];
        for (const p of parts) {
          if (typeof p.text === "string" && p.text) {
            text += p.text;
            onDelta?.({ kind: "text", text: p.text });
          } else if (p.functionCall) {
            calls.push({
              type: "tool_use",
              id: `gem_${calls.length + 1}_${Math.random().toString(36).slice(2, 8)}`,
              name: p.functionCall.name,
              input: p.functionCall.args || {},
            });
          }
        }
      };

      for await (const chunk of res.body) {
        buf += decoder.decode(chunk, { stream: true });
        for (;;) {
          const match = /\r?\n\r?\n/.exec(buf);
          if (!match) break;
          processFrame(buf.slice(0, match.index));
          buf = buf.slice(match.index + match[0].length);
        }
      }
      if (buf.trim()) processFrame(buf);

      const content = [];
      if (text) content.push({ type: "text", text });
      content.push(...calls);
      return { content, stopReason: calls.length > 0 ? "tool_use" : "end_turn", usage };
    },
  };
}
