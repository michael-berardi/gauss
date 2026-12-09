import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

/**
 * Headless Antigravity CLI fallback (`agy --input-format stream-json --output-format stream-json`).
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
    "-p",
    "--input-format", "stream-json",
    "--output-format", "stream-json",
  ];
  if (model) args.push("--model", model);
  if (effort && effort !== "off" && effort !== "none") args.push("--effort", effort);
  if (conversationId) args.push("--conversation", conversationId);

  const child = spawn(command, args, {
    cwd,
    env: { ...env },
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
    windowsHide: true,
  });

  let stderr = "";
  let text = "";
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
    if (ev.type === "assistant" && ev.message?.content) {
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
      if (typeof ev.result === "string" && !text) text = ev.result;
      const u = ev.usage || {};
      usage.input = u.input_tokens ?? u.inputTokens ?? usage.input;
      usage.cacheRead = u.cache_read_input_tokens ?? u.cachedTokens ?? usage.cacheRead;
      usage.output = u.output_tokens ?? u.outputTokens ?? usage.output;
    }
  });

  const frame = `${JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: prompt }] } })}\n`;
  child.stdin.write(frame);
  child.stdin.end();

  const exitCode = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  signal?.removeEventListener("abort", onAbort);
  rl.close();

  if (exitCode !== 0 && !text) {
    throw new Error(`agy headless exited (${exitCode})${stderr.trim() ? `: ${stderr.trim().slice(-400)}` : ""}`);
  }

  return {
    content: text ? [{ type: "text", text }] : [],
    stopReason: "end_turn",
    usage,
    conversationId: nextConversationId,
  };
}
