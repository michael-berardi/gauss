import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { renderContextBar, fmtCount } from "./meter.js";
import { SnapshotManager } from "./snapshot.js";
import { createProvider } from "./providers/index.js";
import { openUiTranscript } from "./ui-transcript.js";

/**
 * Interactive terminal REPL for Gauss (main screen only, so terminal hosts can read it):
 * - Streaming text, one compact line per tool call with exit status and duration
 * - Live one-line status (elapsed, step, thinking/tool state) while a turn runs, cleared before any output
 * - Bracketed paste: a multi-line paste is one message, never one turn per line
 * - Esc or Ctrl-C stops a running turn; Ctrl-C twice on an empty prompt exits
 * - Messages typed while a turn runs are queued, not dropped
 * - Optional UI transcript publication (ultraterm.transcript/1) when the host asks for it
 */

const DIM = "\x1b[2m";
const CYAN = "\x1b[36m";
const YELLOW = "\x1b[33m";
const RED = "\x1b[31m";
const RESET = "\x1b[0m";
const SPIN = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export function fmtSecs(ms) {
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)}s`;
  return `${Math.floor(s / 60)}m${String(Math.floor(s % 60)).padStart(2, "0")}s`;
}

export function oneLine(text, max) {
  const first = String(text || "").replace(/\s+/g, " ").trim();
  return first.length > max ? `${first.slice(0, Math.max(1, max - 1))}…` : first;
}

export async function runInteractive({ agent, opts, input = process.stdin, output = process.stdout, env = process.env }) {
  const tty = Boolean(output.isTTY);
  const paint = (code, text) => (tty ? `${code}${text}${RESET}` : text);
  const cols = () => Math.max(40, output.columns || 100);
  const snapshots = new SnapshotManager(agent.cwd, agent.sessionDir);
  const ui = openUiTranscript({ env, cwd: agent.cwd });

  // ---- status line ---------------------------------------------------------------------------
  let status = null; // { started, step, phase }
  let statusShown = false;
  let spinTimer = null;
  let frame = 0;
  let atLineStart = true;
  let busyRef = () => false;

  let rlRef = null; // set once readline exists; typed-ahead text is redrawn after output
  const typed = () => (rlRef && busyRef() ? rlRef.line || "" : "");
  const clearStatus = () => {
    if (statusShown || typed()) {
      output.write("\r\x1b[2K");
      statusShown = false;
    }
  };
  const drawStatus = () => {
    if (!tty || !status || !atLineStart || typed()) return;
    frame = (frame + 1) % SPIN.length;
    const parts = [fmtSecs(Date.now() - status.started)];
    if (status.step > 1) parts.push(`step ${status.step}`);
    parts.push(status.phase);
    const text = oneLine(`${SPIN[frame]} ${parts.join(" · ")} · esc to stop`, cols() - 1);
    output.write(`\r\x1b[2K${paint(DIM, text)}`);
    statusShown = true;
  };
  const out = (text) => {
    if (!text) return;
    const pending = typed();
    clearStatus();
    output.write(text);
    atLineStart = text.endsWith("\n");
    if (pending && atLineStart) output.write(pending);
  };
  const startStatus = () => {
    status = { started: Date.now(), step: 1, phase: "waiting for model" };
    if (tty) {
      spinTimer = setInterval(drawStatus, 125);
      spinTimer.unref?.();
    }
  };
  const stopStatus = () => {
    clearInterval(spinTimer);
    spinTimer = null;
    clearStatus();
    status = null;
  };
  const setPhase = (phase) => { if (status) status.phase = phase; };

  output.write(
    `${paint(CYAN, "gauss")} ${paint(DIM, `${agent.provider.name}/${agent.model}${agent.effort ? ` · ${agent.effort}` : ""} · ${agent.cwd}`)}\n`
    + `${paint(DIM, "/help for commands · Esc or Ctrl-C stops a turn · /quit exits")}\n\n`,
  );

  // ---- agent events --------------------------------------------------------------------------
  let running = 0;
  let wroteText = false;
  const runningPhase = () => (running ? `running ${running} command${running > 1 ? "s" : ""}` : "waiting for model");
  const prevOnEvent = agent.onEvent;
  agent.onEvent = (ev) => {
    prevOnEvent?.(ev);
    switch (ev.type) {
      case "turn_start":
        if (status) status.step = ev.step;
        setPhase("waiting for model");
        break;
      case "delta":
        if (ev.kind === "text") {
          wroteText = true;
          out(ev.text);
          setPhase("writing");
        } else if (ev.kind === "thinking") {
          setPhase("thinking");
        }
        break;
      case "turn_end":
        ui?.assistant(ev.content);
        if (wroteText && !atLineStart) out("\n");
        wroteText = false;
        break;
      case "tool_start":
        running += 1;
        out(`${paint(DIM, `$ ${oneLine(ev.command, cols() - 3)}`)}\n`);
        setPhase(runningPhase());
        break;
      case "tool_end":
        running = Math.max(0, running - 1);
        ui?.toolResult({ id: ev.id, name: ev.name, text: ev.output, isError: ev.isError });
        if (ev.isError) {
          out(`${paint(RED, `  ✗ exit ${ev.exitCode}`)}${paint(DIM, ` · ${fmtSecs(ev.durationMs)}`)}\n`);
        } else if (ev.durationMs >= 2000) {
          out(`${paint(DIM, `  ✓ ${fmtSecs(ev.durationMs)}`)}\n`);
        }
        setPhase(runningPhase());
        break;
      case "notice":
        out(`${atLineStart ? "" : "\n"}${paint(YELLOW, ev.text)}\n`);
        break;
      case "compaction":
        out(`${paint(DIM, `[compacted ${ev.prunedCount} item(s), saved ~${fmtCount(ev.savedChars)} chars]`)}\n`);
        break;
      default:
        break;
    }
  };

  // ---- input ---------------------------------------------------------------------------------
  const interactiveInput = tty && Boolean(input.isTTY);
  if (interactiveInput) output.write("\x1b[?2004h");
  const restoreTerminal = () => { if (interactiveInput) output.write("\x1b[?2004l"); };
  process.once("exit", restoreTerminal);

  const rl = rlRef = createInterface({ input, output, prompt: paint(CYAN, "› "), terminal: interactiveInput });
  let activeAbort = null;
  let pasting = false;
  let pasteBuf = [];
  let lastIdleInterrupt = 0;
  const queue = [];
  let busy = false;
  let closing = false;
  busyRef = () => busy;

  const interrupt = () => {
    if (activeAbort && !activeAbort.signal.aborted) {
      activeAbort.abort(new Error("Interrupted by user"));
      return true;
    }
    return false;
  };

  const onKey = (_s, key) => {
    if (!key) return;
    if (key.name === "paste-start") { pasting = true; pasteBuf = []; }
    else if (key.name === "paste-end") pasting = false;
    else if (key.name === "escape" && busy) interrupt();
    else if (busy && statusShown && rl.line) {
      // First typed key during a turn: replace the status line with the typed text.
      output.write(`\r\x1b[2K${rl.line}`);
      statusShown = false;
    }
  };
  input.on?.("keypress", onKey);

  rl.on("SIGINT", () => {
    if (interrupt()) return;
    if (rl.line) {
      rl.write(null, { ctrl: true, name: "u" });
      lastIdleInterrupt = 0;
      return;
    }
    const now = Date.now();
    if (now - lastIdleInterrupt < 1500) {
      output.write("\n");
      rl.close();
      return;
    }
    lastIdleInterrupt = now;
    output.write(`\n${paint(DIM, "Press Ctrl-C again to exit")}\n`);
    rl.prompt();
  });
  const onSigInt = () => { if (!interrupt()) rl.close(); };
  process.on("SIGINT", onSigInt);

  const handleSlash = async (line) => {
    const [cmd, ...rest] = line.trim().split(/\s+/);
    switch (cmd) {
      case "/help":
        output.write([
          "Commands:",
          "  /model <provider> <model> [effort]  Switch provider/model mid-session",
          "  /context                            Context bar, token counts, account, transcript path",
          "  /compact                            Deterministic context compaction now (no model call)",
          "  /undo                               Restore workspace to the previous turn snapshot",
          "  /export [file.md]                   Export conversation to Markdown",
          "  /clear                              Clear conversation messages",
          "  /quit                               Exit",
        ].join("\n") + "\n");
        return;
      case "/context": {
        const bar = renderContextBar(agent.lastContextTokens, agent.contextWindow);
        const acct = agent.provider.account?.label ? ` · ${agent.provider.account.label}` : "";
        output.write(
          `${bar} ${fmtCount(agent.lastContextTokens)}/${fmtCount(agent.contextWindow)} tokens `
          + `(${agent.lastCachedPct}% cached · ${agent.transcript.messages.length} msgs${acct})\n`
          + `${paint(DIM, `transcript: ${agent.transcript.file}`)}\n`,
        );
        return;
      }
      case "/compact": {
        const res = agent.compactNow();
        output.write(`compacted ${res.prunedCount} item(s), saved ~${res.savedChars} chars\n`);
        return;
      }
      case "/undo": {
        const res = snapshots.undo();
        if (res.ok) output.write(`restored snapshot #${res.restored.id} (${res.restored.at})\n`);
        else output.write(`${paint(YELLOW, res.reason)}\n`);
        return;
      }
      case "/clear":
        agent.transcript.messages = [];
        agent.transcript.save({ good: true });
        output.write("conversation cleared\n");
        return;
      case "/export": {
        const file = rest[0] || join(agent.cwd, `gauss-${agent.sessionId}.md`);
        const md = agent.transcript.messages.map((m) => {
          const body = typeof m.content === "string"
            ? m.content
            : (m.content || []).map((b) => (b.type === "text" ? b.text : b.type === "tool_use" ? `\`\`\`sh\n${b.input?.command || ""}\n\`\`\`` : "")).filter(Boolean).join("\n");
          return `## ${m.role}\n\n${body}\n`;
        }).join("\n");
        writeFileSync(file, md, "utf8");
        output.write(`exported ${file}\n`);
        return;
      }
      case "/model": {
        if (rest.length < 2) {
          output.write(`current: ${agent.provider.name} / ${agent.model}${agent.effort ? ` (${agent.effort})` : ""}\nUsage: /model <provider> <model> [effort]\n`);
          return;
        }
        const [newProv, newModel, newEffort] = rest;
        const next = createProvider(newProv, {
          env,
          baseUrl: opts.baseUrl || undefined,
          apiKeyEnv: opts.apiKeyEnv || undefined,
        });
        await agent.provider.close?.();
        agent.provider = next;
        agent.model = newModel;
        if (newEffort !== undefined) agent.effort = newEffort;
        output.write(`switched to ${agent.provider.name}/${agent.model}${agent.effort ? ` (${agent.effort})` : ""}\n`);
        return;
      }
      default:
        output.write(`${paint(YELLOW, `Unknown command: ${cmd}. Try /help.`)}\n`);
    }
  };

  const runOne = async (line) => {
    ui?.user(line);
    snapshots.capture(line.slice(0, 60));
    activeAbort = new AbortController();
    atLineStart = true;
    wroteText = false;
    running = 0;
    startStatus();
    const t0 = Date.now();
    try {
      await agent.runTurn(line, { signal: activeAbort.signal });
      stopStatus();
      ui?.end("stop");
      const bar = renderContextBar(agent.lastContextTokens, agent.contextWindow, 14);
      const cost = agent.usage.costUsd > 0 ? ` · $${agent.usage.costUsd.toFixed(3)}` : "";
      out(`${atLineStart ? "" : "\n"}${paint(DIM, `${bar} ${fmtCount(agent.lastContextTokens)} · ${agent.lastCachedPct}% cached · ${fmtSecs(Date.now() - t0)}${cost}`)}\n\n`);
    } catch (err) {
      stopStatus();
      if (activeAbort.signal.aborted) {
        ui?.end("aborted");
        out(`${atLineStart ? "" : "\n"}${paint(YELLOW, "[stopped]")}\n\n`);
      } else {
        ui?.end("error", err.message);
        out(`${atLineStart ? "" : "\n"}${paint(RED, `✗ ${err.message}`)}\n\n`);
      }
    } finally {
      activeAbort = null;
    }
  };

  const pump = async () => {
    if (busy) return;
    busy = true;
    while (queue.length && !closing) {
      const line = queue.shift();
      if (line.startsWith("/")) {
        try { await handleSlash(line); } catch (err) { output.write(`${paint(RED, `✗ ${err.message}`)}\n`); }
      } else {
        await runOne(line);
      }
    }
    busy = false;
    if (!closing) rl.prompt();
  };

  const done = new Promise((resolve) => rl.once("close", resolve));

  rl.on("line", (raw) => {
    if (pasting) { pasteBuf.push(raw); return; }
    let text = raw;
    if (pasteBuf.length) { text = [...pasteBuf, raw].join("\n"); pasteBuf = []; }
    const line = text.trim();
    if (!line) { if (!busy) rl.prompt(); return; }
    if (line === "/quit" || line === "/exit") { rl.close(); return; }
    queue.push(line);
    if (busy) out(`${paint(DIM, `queued (${queue.length})`)}\n`);
    pump();
  });

  rl.prompt();
  await done;
  closing = true;
  interrupt();
  while (busy) await new Promise((r) => setTimeout(r, 20));
  stopStatus();
  input.off?.("keypress", onKey);
  process.off("SIGINT", onSigInt);
  process.off("exit", restoreTerminal);
  restoreTerminal();
  ui?.close();
  await agent.close();
}
