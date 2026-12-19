import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

/**
 * Headless Antigravity CLI fallback (`agy --output-format stream-json -p=<prompt>`).
 * Used when `GAUSS_AGY_TRANSPORT=headless` or when ACP is unavailable.
 * Never passes `--dangerously-skip-permissions`.
 */

function killGroup(child) {
  if (!child?.pid) return;
  try {
    if (process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
    else child.kill("SIGKILL");
  } catch {
    try { child.kill("SIGKILL"); } catch { /* ignore */ }
  }
}

export async function runAgyHeadless({ command = "agy", model, effort, prompt, conversationId, cwd, env = process.env, signal, onDelta }) {
  const args = [
    "--output-format", "stream-json",
  ];
  if (model) args.push("--model", model);
  if (effort && effort !== "off" && effort !== "none") args.push("--effort", effort);
  if (conversationId) args.push("--conversation", conversationId);
  // Attach the prompt directly to `-p=` so flags are never misparsed as the prompt
  // and prompts starting with `-` are never misparsed as flags.
  args.push(`-p=${String(prompt ?? "")}`);

  signal?.throwIfAborted();
  const child = spawn(command, args, {
    cwd,
    env: { ...env },
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
    windowsHide: true,
  });

  let stderr = "";
  let text = "";
  let resultError = "";
  let resultSeen = false;
  let nextConversationId = conversationId || "";
  const usage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 };

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (d) => { stderr = (stderr + d).slice(-8192); });

  const onAbort = () => killGroup(child);
  signal?.addEventListener("abort", onAbort, { once: true });

  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    let ev;
    try { ev = JSON.parse(line); } catch { return; }
    if (ev.conversation_id) nextConversationId = ev.conversation_id;
    if (ev.session_id) nextConversationId = ev.session_id;

    // Native `agy --output-format stream-json` events (`event`: init | step_update | result)
    if (ev.event === "init") {
      if (ev.init?.conversation_id) nextConversationId = ev.init.conversation_id;
    } else if (ev.event === "step_update" && ev.step_update) {
      const su = ev.step_update;
      if (su.conversation_id) nextConversationId = su.conversation_id;
      if (typeof su.thinking_delta === "string" && su.thinking_delta) {
        onDelta?.({ kind: "thinking", text: su.thinking_delta });
      }
      if (su.step_type === "agent_response" && typeof su.text_delta === "string" && su.text_delta) {
        text += su.text_delta;
        onDelta?.({ kind: "text", text: su.text_delta });
      }
    } else if (ev.event === "result" && ev.result) {
      resultSeen = true;
      const r = ev.result;
      if (r.conversation_id) nextConversationId = r.conversation_id;
      if (["ERROR", "FAILED", "CANCELLED", "CANCELED", "INTERRUPTED"].includes(r.status) || r.error) {
        resultError = String(r.error || `agy headless returned ${r.status}`);
      }
      if (typeof r.response === "string" && !text) text = r.response;
      const u = r.usage || {};
      usage.input = u.input_tokens ?? u.inputTokens ?? usage.input;
      usage.cacheRead = u.cache_read_tokens ?? u.cache_read_input_tokens ?? u.cachedTokens ?? usage.cacheRead;
      usage.output = u.output_tokens ?? u.outputTokens ?? usage.output;
      usage.reasoning = u.thinking_tokens ?? u.reasoning_tokens ?? usage.reasoning;
    } else if (ev.type === "assistant" && ev.message?.content) {
      // Legacy Claude-style stream-json frames (kept for compatibility with older fixtures)
      const blocks = Array.isArray(ev.message.content) ? ev.message.content : [{ type: "text", text: String(ev.message.content) }];
      for (const b of blocks) {
        if (b?.type === "text" && b.text) {
          text += b.text;
          onDelta?.({ kind: "text", text: b.text });
        }
      }
    } else if (ev.type === "content_block_delta" && ev.delta?.text) {
      text += ev.delta.text;
      onDelta?.({ kind: "text", text: ev.delta.text });
    } else if (ev.type === "result") {
      resultSeen = true;
      if (ev.is_error) resultError = String(ev.result || "agy headless returned ERROR");
      if (typeof ev.result === "string" && !text) text = ev.result;
      const u = ev.usage || {};
      usage.input = u.input_tokens ?? u.inputTokens ?? usage.input;
      usage.cacheRead = u.cache_read_input_tokens ?? u.cachedTokens ?? usage.cacheRead;
      usage.output = u.output_tokens ?? u.outputTokens ?? usage.output;
    }
  });

  let exitCode;
  try {
    exitCode = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
  } finally {
    signal?.removeEventListener("abort", onAbort);
    rl.close();
  }
  signal?.throwIfAborted();

  if (resultError && !text) {
    throw new Error(`agy headless error: ${resultError}`);
  }
  if (exitCode !== 0 && !text) {
    throw new Error(`agy headless exited (${exitCode})${stderr.trim() ? `: ${stderr.trim().slice(-400)}` : ""}`);
  }

  return {
    content: text ? [{ type: "text", text }] : [],
    stopReason: resultError || exitCode !== 0 || !resultSeen ? "incomplete" : "end_turn",
    usage,
    conversationId: nextConversationId,
  };
}
