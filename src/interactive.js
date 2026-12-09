import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { renderContextBar, fmtCount } from "./meter.js";
import { SnapshotManager } from "./snapshot.js";
import { createProvider } from "./providers/index.js";

/**
 * Interactive terminal REPL for Gauss:
 * - Streaming text output + compact tool call activity lines
 * - Live footer with context bar, cache %, and session totals
 * - Slash commands: /help, /model, /context, /compact, /undo, /export, /clear, /quit
 * - Ctrl-C interrupts an active turn without losing the session
 */

const DIM = "\x1b[2m";
const CYAN = "\x1b[36m";
const YELLOW = "\x1b[33m";
const RED = "\x1b[31m";
const RESET = "\x1b[0m";

export async function runInteractive({ agent, opts }) {
  const tty = Boolean(process.stdout.isTTY);
  const paint = (code, text) => (tty ? `${code}${text}${RESET}` : text);
  const snapshots = new SnapshotManager(agent.cwd, agent.sessionDir);

  process.stdout.write(
    `${paint(CYAN, "gauss")} ${paint(DIM, `(${agent.provider.name}/${agent.model}${agent.effort ? ` · ${agent.effort}` : ""} · ${agent.cwd})`)}\n`
    + `${paint(DIM, "Type a request, or /help for commands. Ctrl-C cancels a turn; /quit exits.")}\n\n`,
  );

  let activeAbort = null;
  const onSigInt = () => {
    if (activeAbort) {
      activeAbort.abort(new Error("Interrupted by user"));
      process.stdout.write(`\n${paint(YELLOW, "[interrupted]")}\n`);
    } else {
      process.stdout.write("\n");
      process.exit(0);
    }
  };
  process.on("SIGINT", onSigInt);

  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: paint(CYAN, "gauss> "),
  });

  const handleSlash = async (line) => {
    const [cmd, ...rest] = line.trim().split(/\s+/);
    switch (cmd) {
      case "/help":
        process.stdout.write([
          "Commands:",
          "  /model <provider> <model> [effort]  Switch provider/model mid-session",
          "  /context                            Show context bar, token counts & transcript path",
          "  /compact                            Run zero-cost deterministic context compaction now",
          "  /undo                               Restore workspace to the previous turn snapshot",
          "  /export [file.md]                   Export conversation to Markdown",
          "  /clear                              Clear conversation messages",
          "  /quit                               Exit",
        ].join("\n") + "\n");
        return true;
      case "/quit":
      case "/exit":
        rl.close();
        return true;
      case "/context": {
        const bar = renderContextBar(agent.lastContextTokens, agent.contextWindow);
        process.stdout.write(
          `${bar} ${fmtCount(agent.lastContextTokens)}/${fmtCount(agent.contextWindow)} tokens `
          + `(${agent.lastCachedPct}% cached · ${agent.transcript.messages.length} msgs)\n`
          + `${paint(DIM, `transcript: ${agent.transcript.file}`)}\n`,
        );
        return true;
      }
      case "/compact": {
        const res = agent.compactNow();
        process.stdout.write(`compacted ${res.prunedCount} item(s), saved ~${res.savedChars} chars\n`);
        return true;
      }
      case "/undo": {
        const res = snapshots.undo();
        if (res.ok) process.stdout.write(`restored snapshot #${res.restored.id} (${res.restored.at})\n`);
        else process.stdout.write(`${paint(YELLOW, res.reason)}\n`);
        return true;
      }
      case "/clear":
        agent.transcript.messages = [];
        agent.transcript.save({ good: true });
        process.stdout.write("conversation cleared\n");
        return true;
      case "/export": {
        const out = rest[0] || join(agent.cwd, `gauss-${agent.sessionId}.md`);
        const md = agent.transcript.messages.map((m) => {
          const body = typeof m.content === "string"
            ? m.content
            : (m.content || []).map((b) => (b.type === "text" ? b.text : b.type === "tool_use" ? `\`\`\`sh\n${b.input?.command || ""}\n\`\`\`` : "")).filter(Boolean).join("\n");
          return `## ${m.role}\n\n${body}\n`;
        }).join("\n");
        writeFileSync(out, md, "utf8");
        process.stdout.write(`exported ${out}\n`);
        return true;
      }
      case "/model": {
        if (rest.length < 2) {
          process.stdout.write(`current: ${agent.provider.name} / ${agent.model}${agent.effort ? ` (${agent.effort})` : ""}\nUsage: /model <provider> <model> [effort]\n`);
          return true;
        }
        const [newProv, newModel, newEffort] = rest;
        await agent.provider.close?.();
        agent.provider = createProvider(newProv, {
          baseUrl: opts.baseUrl || undefined,
          apiKeyEnv: opts.apiKeyEnv || undefined,
        });
        agent.model = newModel;
        if (newEffort !== undefined) agent.effort = newEffort;
        process.stdout.write(`switched to ${agent.provider.name}/${agent.model}${agent.effort ? ` (${agent.effort})` : ""}\n`);
        return true;
      }
      default:
        process.stdout.write(`${paint(YELLOW, `Unknown command: ${cmd}. Try /help.`)} \n`);
        return true;
    }
  };

  const prevOnEvent = agent.onEvent;
  agent.onEvent = (ev) => {
    prevOnEvent?.(ev);
    if (ev.type === "delta" && ev.kind === "text") {
      process.stdout.write(ev.text);
    } else if (ev.type === "tool_start") {
      const first = String(ev.command || "").split("\n")[0].slice(0, 90);
      process.stdout.write(`\n${paint(DIM, `$ ${first}`)}\n`);
    } else if (ev.type === "tool_end" && ev.isError) {
      process.stdout.write(`${paint(RED, `[exit ${ev.exitCode}]`)}\n`);
    } else if (ev.type === "compaction") {
      process.stdout.write(`${paint(DIM, `[compacted ${ev.prunedCount} item(s), saved ~${ev.savedChars} chars]`)}\n`);
    }
  };

  rl.prompt();
  for await (const rawLine of rl) {
    const line = rawLine.trim();
    if (!line) {
      rl.prompt();
      continue;
    }
    if (line.startsWith("/")) {
      await handleSlash(line);
      if (line === "/quit" || line === "/exit") break;
      rl.prompt();
      continue;
    }

    snapshots.capture(line.slice(0, 60));
    activeAbort = new AbortController();
    try {
      await agent.runTurn(line, { signal: activeAbort.signal });
      const bar = renderContextBar(agent.lastContextTokens, agent.contextWindow, 14);
      process.stdout.write(`\n${paint(DIM, `${bar} · ${agent.usage.turns}t · ${agent.usage.tools} bash · ${agent.lastCachedPct}% cached`)}\n\n`);
    } catch (err) {
      if (!activeAbort.signal.aborted) {
        process.stdout.write(`\n${paint(RED, `error: ${err.message}`)}\n\n`);
      }
    } finally {
      activeAbort = null;
    }
    rl.prompt();
  }

  process.off("SIGINT", onSigInt);
  await agent.close();
}
