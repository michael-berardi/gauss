import { randomUUID } from "node:crypto";
import { incompleteStreamError, readBody, resolveHeaders } from "./anthropic.js";
import { contentBlocks, toJsonBody, toolText } from "./content.js";
import { fetchRetry, withHostHeaders } from "./http.js";
import { createSseReader } from "./sse.js";
import { redactSecrets } from "../errors.js";

/**
 * Direct Google Gemini REST API provider (generateContent / streamGenerateContent).
 * For Antigravity CLI login, use `--provider agy` instead.
 */

function toGeminiContents(canonicalMessages) {
  const out = [];
  const callNameById = new Map();
  // Images a tool returned follow the run of function responses.
  let pendingImages = [];
  const flushImages = () => {
    if (pendingImages.length) out.push({ role: "user", parts: pendingImages });
    pendingImages = [];
  };

  for (const m of canonicalMessages) {
    if (m.role !== "tool") flushImages();
    if (m.role === "user") {
      const parts = [];
      for (const p of contentBlocks(m.content)) {
        if (p?.type === "text") {
          if (String(p.text ?? "").trim()) parts.push({ text: p.text }); // an image sent without a caption has a blank one
        }
        else if (p?.type === "image" && p.data && p.mime) {
          parts.push({ inlineData: { mimeType: p.mime, data: p.data } });
        }
      }
      out.push({ role: "user", parts: parts.length ? parts : [{ text: " " }] });
    } else if (m.role === "assistant") {
      const parts = [];
      for (const p of contentBlocks(m.content)) {
        if (p.type === "text" && p.text) parts.push({ text: p.text });
        else if (p.type === "tool_use") {
          callNameById.set(p.id, p.name);
          // Newer Gemini models refuse a replayed call without the signature they issued with it.
          parts.push({ functionCall: { name: p.name, args: p.input || {} }, ...(p.thoughtSignature ? { thoughtSignature: p.thoughtSignature } : {}) });
        }
      }
      if (parts.length) out.push({ role: "model", parts });
    } else if (m.role === "tool") {
      const name = m.name || callNameById.get(m.tool_use_id) || "bash";
      const part = { functionResponse: { name, response: { output: toolText(m.content) } } };
      const prev = out[out.length - 1];
      if (prev && prev.role === "user" && prev.parts.every((x) => x.functionResponse)) {
        prev.parts.push(part);
      } else {
        out.push({ role: "user", parts: [part] });
      }
      const images = (Array.isArray(m.images) ? m.images : []).filter((p) => p?.data && p.mime);
      pendingImages.push(...images.map((p) => ({ inlineData: { mimeType: p.mime, data: p.data } })));
    }
  }
  flushImages();
  return out;
}

export function createGeminiProvider({
  baseUrl = "https://generativelanguage.googleapis.com/v1beta",
  apiKey,
  apiKeyEnv = "GEMINI_API_KEY",
  headers: extraHeaders = {},
  env = process.env,
  maxRetries = 0,
} = {}) {
  const clientSession = randomUUID();
  return {
    name: "gemini",
    async complete({ systemPrompt, messages, tools, model, maxOutputTokens, sessionId, signal, onDelta, onNotice }) {
      const resolvedKey = typeof apiKey === "function" ? String((await apiKey()) || "") : (apiKey || env[apiKeyEnv] || "");
      if (!resolvedKey) {
        throw new Error(`Gemini API key missing: set ${apiKeyEnv} (or use --provider agy for Antigravity CLI login).`);
      }

      const endpoint = `${baseUrl.replace(/\/+$/, "")}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
      const payload = {
        ...(systemPrompt ? { systemInstruction: { parts: [{ text: systemPrompt }] } } : {}), // a blank part is refused
        contents: toGeminiContents(messages),
        ...(tools && tools.length > 0 ? {
          tools: [{
            functionDeclarations: tools.map((t) => ({
              name: t.name,
              description: t.description || "",
              // Tool schemas are JSON Schema; the older `parameters` field refuses keywords such as additionalProperties.
              parametersJsonSchema: t.parameters || { type: "object", properties: {} },
            })),
          }],
        } : {}),
        generationConfig: { maxOutputTokens: maxOutputTokens || 16384 },
      };

      const res = await fetchRetry(endpoint, {
        method: "POST",
        headers: withHostHeaders(endpoint, {
          "content-type": "application/json",
          "x-goog-api-key": resolvedKey,
          ...await resolveHeaders(extraHeaders, resolvedKey),
        }, sessionId || clientSession),
        body: toJsonBody(payload),
        signal,
      }, { maxRetries, label: "Gemini API", onNotice });

      if (!res.ok) {
        const text = await res.text().catch(() => "");
        const err = new Error(`Gemini API ${res.status}: ${redactSecrets(text.slice(0, 2000), resolvedKey).slice(0, 500)}`);
        err.status = res.status;
        throw err;
      }

      let text = "";
      const calls = [];
      let finishReason = "";
      let blockReason = "";
      const usage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 };
      const decoder = new TextDecoder();

      const sse = createSseReader((data) => {
        if (!data || data === "[DONE]") return;
        let ev;
        try { ev = JSON.parse(data); } catch { return; }
        if (ev.error) {
          const err = new Error(redactSecrets(`Gemini API ${ev.error.code || ""}: ${ev.error.message || JSON.stringify(ev.error)}${ev.error.status ? ` (${ev.error.status})` : ""}`.slice(0, 2000), resolvedKey).slice(0, 500));
          if (Number(ev.error.code)) err.status = Number(ev.error.code);
          err.providerReply = true; // reported inside the reply: not a lost connection, whatever the text says
          throw err;
        }
        const u = ev.usageMetadata;
        const finish = ev.candidates?.[0]?.finishReason;
        if (finish) finishReason = finish;
        if (ev.promptFeedback?.blockReason) blockReason = ev.promptFeedback.blockReason;
        if (u) {
          const cached = u.cachedContentTokenCount || 0;
          usage.input = Math.max(0, (u.promptTokenCount || 0) - cached);
          usage.cacheRead = cached;
          // Thoughts are billed as output and reported apart from it; elsewhere in Gauss `output` includes `reasoning`.
          usage.reasoning = u.thoughtsTokenCount || 0;
          usage.output = (u.candidatesTokenCount || 0) + usage.reasoning;
        }
        const parts = ev.candidates?.[0]?.content?.parts || [];
        for (const p of parts) {
          if (p.thought === true) continue; // reasoning summary, not the reply
          if (typeof p.text === "string" && p.text) {
            text += p.text;
            onDelta?.({ kind: "text", text: p.text });
          } else if (p.functionCall) {
            calls.push({
              type: "tool_use",
              id: `gem_${calls.length + 1}_${Math.random().toString(36).slice(2, 8)}`,
              name: p.functionCall.name,
              input: p.functionCall.args || {},
              ...(p.thoughtSignature ? { thoughtSignature: p.thoughtSignature } : {}),
            });
          }
        }
      });

      for await (const chunk of readBody(res.body, "Gemini", signal)) sse.push(decoder.decode(chunk, { stream: true }));
      sse.push(decoder.decode());
      sse.end();
      // Nothing at all is never an answer: the stream was cut off, or the model was stopped for a reason it names.
      if (!text && calls.length === 0) {
        if (blockReason) throw new Error(`Gemini API refused the prompt (${blockReason})`);
        if (!finishReason) throw incompleteStreamError("Gemini");
        if (!["STOP", "MAX_TOKENS"].includes(finishReason)) throw new Error(`Gemini API returned no reply (${finishReason})`);
      }

      // Text alone with no (or an unspecified) finish reason: the stream was cut off, not finished.
      if ((!finishReason || finishReason === "FINISH_REASON_UNSPECIFIED") && calls.length === 0) throw incompleteStreamError("Gemini");
      const content = [];
      if (text) content.push({ type: "text", text });
      content.push(...calls);
      // Text stopped by a filter (SAFETY, RECITATION, ...) is not a finished answer.
      const filtered = finishReason && !["STOP", "MAX_TOKENS", "FINISH_REASON_UNSPECIFIED"].includes(finishReason);
      return { content, stopReason: calls.length > 0 ? "tool_use" : finishReason === "MAX_TOKENS" ? "max_tokens" : filtered ? "content_filter" : "end_turn", usage };
    },
  };
}
