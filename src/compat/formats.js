/**
 * Drop-in output formatters for interoperability with:
 * - Claude Code (`--output-format json`, `--output-format stream-json`)
 * - Antigravity (`--output-format json`, `--output-format stream-json`)
 * - Pi / ParetoBench (`--mode json` emitting `agent_end` NDJSON events)
 * - Plain text (`--output-format text`)
 */

export function formatClaudeJson(result) {
  const u = result.usage || {};
  return JSON.stringify({
    type: "result",
    subtype: result.maxTurnsReached ? "error_max_turns" : "success",
    is_error: false,
    result: result.text || "",
    session_id: result.sessionId || "",
    num_turns: result.turns || u.turns || 1,
    total_cost_usd: Number((u.costUsd || 0).toFixed(6)),
    usage: {
      input_tokens: u.input || 0,
      cache_read_input_tokens: u.cacheRead || 0,
      cache_creation_input_tokens: u.cacheWrite || 0,
      output_tokens: u.output || 0,
    },
  });
}

export function formatPiAgentEnd(result) {
  // Emit a Pi-compatible `agent_end` JSONL event so ParetoBench and Pi consumers
  // can parse Gauss runs with zero adapter friction.
  const u = result.usage || {};
  const assistants = (result.messages || []).filter((m) => m.role === "assistant");
  const totalAssistantTurns = Math.max(1, assistants.length);

  const piMessages = assistants.map((m, idx) => {
    const content = (Array.isArray(m.content) ? m.content : []).map((b) => {
      if (b.type === "tool_use") {
        return { type: "toolCall", id: b.id, name: b.name, arguments: b.input || {} };
      }
      return b;
    });
    // Attach total usage cleanly on the last assistant message so Pi's parser sums exact totals
    const isLast = idx === totalAssistantTurns - 1;
    return {
      role: "assistant",
      stopReason: "stop",
      content,
      usage: isLast
        ? {
            input: u.input || 0,
            cacheRead: u.cacheRead || 0,
            cacheWrite: u.cacheWrite || 0,
            output: u.output || 0,
            reasoning: u.reasoning || 0,
          }
        : { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 },
    };
  });

  if (piMessages.length === 0) {
    piMessages.push({
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: result.text || "" }],
      usage: {
        input: u.input || 0,
        cacheRead: u.cacheRead || 0,
        cacheWrite: u.cacheWrite || 0,
        output: u.output || 0,
        reasoning: u.reasoning || 0,
      },
    });
  }

  return JSON.stringify({ type: "agent_end", messages: piMessages });
}

export function emitStreamJsonEvent(write, ev) {
  switch (ev.type) {
    case "delta":
      if (ev.kind === "text") {
        write(`${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: ev.text } })}\n`);
      }
      break;
    case "tool_start":
      write(`${JSON.stringify({ type: "tool_start", name: ev.name, command: ev.command })}\n`);
      break;
    case "tool_end":
      write(`${JSON.stringify({ type: "tool_end", id: ev.id, name: ev.name, exit_code: ev.exitCode, duration_ms: Math.round(ev.durationMs) })}\n`);
      break;
    case "compaction":
      write(`${JSON.stringify({ type: "compaction", stage: ev.stage, pruned: ev.prunedCount, saved_chars: ev.savedChars })}\n`);
      break;
    default:
      break;
  }
}
