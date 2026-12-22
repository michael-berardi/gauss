import { GaussAgent } from "./agent.js";
import { createLazyToolset } from "./lazy-tools.js";
import { USAP_DISPATCH_HINT } from "./usap.js";
import { randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { join, resolve } from "node:path";
import { extractAssistantText } from "./agent.js";
import { describeError } from "./errors.js";
import { fmtCount } from "./meter.js";
import { fmtTokens } from "./tui/term.js";
import { SnapshotManager } from "./snapshot.js";
import { DEFAULT_CONTEXT_WINDOW, resolveModelContextWindow } from "./model-context.js";
import { createProvider } from "./providers/index.js";
import { gaussConfigDir, readJsonSafe, routeRefusal, sessionsRoot } from "./config.js";
import { listChatGptModels, loginChatGpt, logoutChatGpt, readChatGptCredential } from "./providers/chatgpt-auth.js";
import { openUiTranscript } from "./ui-transcript.js";
import { GaussTui, SLASH_COMMANDS, THINKING_LEVELS } from "./tui/app.js";

/**
 * Interactive session: wires the agent loop to the Gauss TUI (src/tui/app.js) and the optional
 * UltraTerm UI transcript. Rendering is fire-and-forget, so the agent never waits on the screen.
 */

/** Providers that talk to the same kind of endpoint with the same key. */
function openBrowser(url) {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  try { spawn(cmd, args, { stdio: "ignore", detached: true }).unref(); } catch { /* the URL is printed too */ }
}

function providerFamily(name) {
  const key = String(name || "").toLowerCase();
  return { "openai-codex": "openai", "openai-chat": "openai", "openai-compatible": "openai", claude: "claude-code", antigravity: "agy" }[key] || key;
}

/** The provider itself, aliases folded: unlike the family, Responses (`openai`) and Chat Completions stay apart. */
function providerKind(name) {
  const key = String(name || "").toLowerCase();
  return { "openai-codex": "openai", "openai-compatible": "openai-chat", claude: "claude-code", antigravity: "agy" }[key] || key;
}

function copyToClipboard(text) {
  const candidates = process.platform === "darwin"
    ? [["pbcopy", []]]
    : process.platform === "win32"
      ? [["clip", []]]
      : [["wl-copy", []], ["xclip", ["-selection", "clipboard"]], ["xsel", ["--clipboard", "--input"]]];
  let lastReason = "no clipboard tool found";
  for (const [cmd, args] of candidates) {
    const res = spawnSync(cmd, args, { input: text, encoding: "utf8", timeout: 5000 });
    if (!res.error && res.status === 0) return { ok: true };
    if (res.error?.code !== "ENOENT") {
      lastReason = (res.stderr || res.error?.message || `${cmd} exited ${res.status}`).trim();
    }
  }
  return { ok: false, reason: lastReason };
}

function formatRelTime(ms, now = Date.now()) {
  if (!ms || !Number.isFinite(ms)) return "";
  const sec = Math.max(0, Math.floor((now - ms) / 1000));
  if (sec < 60) return "just now";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 48) return `${hr}h ago`;
  return `${Math.floor(hr / 24)}d ago`;
}

function userMessageText(msg) {
  if (!msg || msg.role !== "user") return "";
  const raw = typeof msg.content === "string"
    ? [msg.content]
    : Array.isArray(msg.content)
      ? msg.content.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text)
      : [];
  const cleaned = raw
    .map((t) => t.replace(/^\[env [^\n]*\]\s*/i, "").trim())
    .filter(Boolean)
    .join(" ");
  return cleaned.replace(/\s+/g, " ").trim();
}

function assistantCopyText(msg) {
  if (!msg || msg.role !== "assistant") return "";
  if (typeof msg.content === "string") return msg.content.trim();
  if (!Array.isArray(msg.content)) return "";
  const parts = msg.content
    .filter((b) => b && b.type === "text" && typeof b.text === "string" && b.text.trim())
    .map((b) => b.text);
  return parts.length > 1 ? parts.join("\n\n").trim() : extractAssistantText(msg.content).trim();
}

function clipOneLine(text, max = 90) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

export function listSavedSessions({ env = process.env, cwd = process.cwd(), currentSessionId = "", limit = 30 } = {}) {
  const root = sessionsRoot(env);
  const absCwd = resolve(cwd);
  let dirs = [];
  try {
    dirs = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return [];
  }
  const rows = [];
  for (const d of dirs) {
    const dir = join(root, d.name);
    const meta = readJsonSafe(join(dir, "meta.json"), null);
    let mtime = 0;
    try { mtime = statSync(dir).mtimeMs; } catch { /* ignore */ }
    const updatedMs = (meta?.updatedAt && Date.parse(meta.updatedAt)) || mtime;
    const sameCwd = Boolean(meta?.cwd && resolve(meta.cwd) === absCwd);
    rows.push({
      id: d.name,
      cwd: meta?.cwd || "",
      sameCwd,
      provider: meta?.provider || "",
      model: meta?.model || "",
      updatedMs,
      current: d.name === currentSessionId,
    });
  }
  rows.sort((a, b) => Number(b.sameCwd) - Number(a.sameCwd) || b.updatedMs - a.updatedMs || b.id.localeCompare(a.id));
  const out = [];
  for (const r of rows) {
    const tr = readJsonSafe(join(root, r.id, "transcript.json"), null)
      || readJsonSafe(join(root, r.id, "transcript.last_good.json"), null);
    const msgs = Array.isArray(tr) ? tr : Array.isArray(tr?.messages) ? tr.messages : [];
    if (msgs.length === 0 && !r.current) continue;
    let preview = "";
    for (const m of msgs) {
      const t = userMessageText(m);
      if (t) { preview = clipOneLine(t, 48); break; }
    }
    out.push({ ...r, messages: msgs.length, preview });
    if (out.length >= limit) break;
  }
  return out;
}

export async function runInteractive({ agent, opts, input = process.stdin, output = process.stdout, env = process.env, copyClipboard = copyToClipboard, updateCheck = null }) {
  // A session that is not kept leaves nothing behind: its undo snapshots go when it ends.
  const tempSnapshots = agent.persistSession ? "" : join(tmpdir(), `gauss-undo-${randomBytes(8).toString("hex")}`);
  let snapshots = new SnapshotManager(agent.cwd, tempSnapshots || agent.sessionDir);
  const chat = () => ({ conversationId: agent.persistSession ? agent.sessionId : "", messages: agent.transcript.messages });
  const ui = openUiTranscript({ env, cwd: agent.cwd, ...chat() });
  let activeAbort = null;
  let draining = false;
  let exiting = false;
  let pendingUpdateRun = null;
  let suppressExitNotice = false;
  let latestUpdate = null;
  const sessionAbort = new AbortController();
  let resolveExit;
  const exited = new Promise((r) => { resolveExit = r; });

  const sessionCachePct = () => {
    const inp = Number(agent.usage.input || 0);
    const rd = Number(agent.usage.cacheRead || 0);
    const wr = Number(agent.usage.cacheWrite || 0);
    const scale = Math.max(inp, rd, wr);
    if (scale > 0 && (rd > 0 || wr > 0)) {
      return Math.round(100 * (rd / scale) / (inp / scale + rd / scale + wr / scale));
    }
    return agent.lastCachedPct;
  };
  const usage = () => ({
    contextTokens: agent.lastContextTokens,
    contextWindow: agent.contextWindow,
    cachedPct: sessionCachePct(),
    input: agent.usage.input,
    output: agent.usage.output,
    cacheRead: agent.usage.cacheRead,
    cacheWrite: agent.usage.cacheWrite,
    occupancyFallback: agent.usage.occupancyFallback || 0,
    costUsd: agent.usage.costUsd,
  });
  const model = { name: agent.model, effort: agent.effort, usage };

  const interrupt = () => {
    agent.steeredQueue.length = 0;
    if (activeAbort && !activeAbort.signal.aborted) activeAbort.abort(new Error("Interrupted by user"));
  };
  const exit = () => {
    exiting = true;
    sessionAbort.abort();
    interrupt();
    tui.queue.length = 0;
    void lazyTools?.close?.();
    resolveExit();
  };

  const tui = new GaussTui({
    input, output, env, model,
    onSubmit: () => { steerOrDrain(); },
    onInterrupt: interrupt,
    onExit: exit,
  });

  const isDefaultBashOnly = Array.isArray(agent.tools) && agent.tools.length === 1 && agent.tools[0]?.name === "bash";
  // Todo/lazy plan tools belong strictly to the interactive TUI (with head), never headless/piped runs.
  const lazyDisabled = !tui.live || !isDefaultBashOnly || /^(0|false|off|no)$/i.test(String(env?.GAUSS_LAZY_TOOLS || "").trim());
  const lazyTools = !lazyDisabled ? createLazyToolset({
    getSessionDir: () => agent.sessionDir,
    persistSession: agent.persistSession,
    preload: Boolean(opts.long),
    getWorkerDefaults: () => ({ provider: agent.provider?.name || "", cwd: agent.cwd, model: agent.model, effort: agent.effort }),
    createWorkerAgent: async ({ cwd, provider: workerProviderName, model: workerModel, effort: workerEffort, tools: workerTools, systemPrompt, workspaceHeader, maxTurns, persistSession, finishGuard, meter, onEvent: workerOnEvent }) => {
      const targetProv = workerProviderName || agent.provider.name;
      // Only the session's exact provider inherits its endpoint and key (a Responses worker never gets a Chat gateway's).
      const ownEndpoint = providerKind(targetProv) === providerKind(opts.provider);
      const targetModel = workerModel || agent.model;
      const refusal = routeRefusal(targetProv, targetModel, env);
      if (refusal) throw new Error(refusal);
      const targetEffort = workerEffort !== undefined ? workerEffort : (providerFamily(targetProv) === providerFamily(agent.provider.name) ? agent.effort : "");
      const workerProvider = createProvider(targetProv, {
        cwd,
        model: targetModel,
        effort: targetEffort,
        env,
        maxRetries: opts.maxRetries,
        baseUrl: (ownEndpoint && opts.baseUrl) || undefined,
        apiKeyEnv: (ownEndpoint && opts.apiKeyEnv) || undefined,
      });
      return new GaussAgent({
        provider: workerProvider,
        model: targetModel,
        effort: targetEffort,
        cwd,
        tools: workerTools,
        systemPrompt,
        workspaceHeader,
        maxTurns,
        bashTimeoutS: agent.bashTimeoutS,
        maxOutputChars: agent.maxOutputChars,
        maxParallelTools: agent.maxParallelTools,
        workspaceSnapshot: agent.workspaceSnapshot,
        persistSession,
        finishGuard,
        meter,
        onEvent: workerOnEvent,
        env,
      });
    },
    checkRoute: (provider, model) => routeRefusal(provider, model, env),
    onTodoChange: (state) => tui.setTodoState(state),
    onUsapChange: (runs) => tui.setUsapRuns(runs),
    onAutoActivate: () => {
      if (Array.isArray(agent.pendingNotes)) {
        agent.pendingNotes.push(
          `[gauss] Loaded tools: todo, usap_subagents, usap_hub. Always prefer usap_subagents (and usap_hub) for parallel/delegated subagents instead of spawning raw CLI subagents via bash. ${USAP_DISPATCH_HINT}`,
        );
      }
    },
  }) : null;

  const origResolveTurn = agent.resolveTurn;
  if (lazyTools) {
    agent.resolveTurn = async (info) => {
      const base = origResolveTurn ? await origResolveTurn(info) : null;
      return { ...(base || {}), tools: base?.tools || lazyTools.getTools() };
    };
    lazyTools.syncSession();
  }

  const prevOnEvent = agent.onEvent;
  agent.onEvent = (ev) => {
    prevOnEvent?.(ev);
    switch (ev.type) {
      case "turn_start": tui.step(ev.step); break;
      case "delta":
        if (ev.kind === "text") tui.text(ev.text);
        else if (ev.kind === "thinking") tui.thinking();
        break;
      case "turn_end":
        ui?.assistant(ev.content);
        break;
      case "tool_start": tui.toolStart(ev); break;
      case "tool_end":
        ui?.toolResult({ id: ev.id, name: ev.name, text: ev.output, isError: ev.isError });
        lazyTools?.onToolCompleted(ev.name);
        tui.toolEnd(ev);
        break;
      case "notice": tui.note(ev.text, "warning"); break;
      case "compaction": {
      const label = ev.autoCompress || ev.reason === "topic_shift" || ev.reason === "explicit_topic_switch" || ev.reason === "project_switch" || ev.reason === "unrelated_task"
        ? `auto-compressed unrelated prior context (${fmtCount(ev.tokensBefore)} → ${fmtCount(ev.tokensAfter)} tok, saved ~${fmtCount(ev.savedChars)} chars)`
        : `compacted ${ev.prunedCount} item(s), saved ~${fmtCount(ev.savedChars)} chars`;
      tui.note(label, "dim");
      break;
    }
      default: break;
    }
  };

  const slash = async (line) => {
    const [rawCmd, ...rest] = line.trim().split(/\s+/);
    const cmd = rawCmd.toLowerCase();
    switch (cmd) {
      case "/help":
        tui.plain([
          ...SLASH_COMMANDS.map(([c, d]) => `${c.padEnd(10)} ${d}`),
          "",
          "Enter sends · Shift/Alt-Enter or \\ then Enter adds a line · ↑/↓ history",
          "Esc or Ctrl-C stops a turn · Ctrl-C twice exits · Tab completes · Ctrl-O steps · Ctrl-T plan",
        ].join("\n"));
        return;
      case "/quit":
      case "/exit":
        exit();
        return;
      case "/context": {
        const pct = agent.contextWindow ? Math.round((agent.lastContextTokens / agent.contextWindow) * 100) : 0;
        const acct = agent.provider.account?.label ? ` · ${agent.provider.account.label}` : "";
        tui.plain(`${pct}% · ${fmtTokens(agent.lastContextTokens)}/${fmtTokens(agent.contextWindow)} tokens · ${sessionCachePct()}% cached · ${agent.transcript.messages.length} ${agent.transcript.messages.length === 1 ? "msg" : "msgs"}${acct}\ntranscript: ${agent.transcript.file}`);
        return;
      }
      case "/compact": {
        // What was compacted is announced by the agent's own event.
        if (agent.compactNow().prunedCount === 0) tui.plain("nothing to compact");
        return;
      }
      case "/undo": {
        const res = snapshots.undo();
        if (res.ok) tui.plain(`restored snapshot #${res.restored.id} (${res.restored.at})\nto take that back: git restore --source=${res.undone} :/`);
        else tui.note(res.reason, "warning");
        return;
      }
      case "/new": {
        if (agent.busy) {
          tui.note("a turn is still running: stop it (Esc) or wait, then /new", "warning");
          return;
        }
        await lazyTools?.resetSession?.({ clearTodo: !agent.persistSession, resetLoaded: true });
        const nextId = await agent.newSession();
        snapshots = new SnapshotManager(agent.cwd, tempSnapshots || agent.sessionDir);
        tui.reset({ provider: `${agent.provider.name}/${agent.model}`, cwd: agent.cwd, account: agent.provider.account?.label });
        ui?.restart(chat());
        lazyTools?.syncSession?.();
        tui.plain(agent.persistSession ? `started new session ${nextId}` : "started new session");
        return;
      }
      case "/resume": {
        if (!agent.persistSession) {
          tui.note("Session persistence is disabled (--no-session).", "warning");
          return;
        }
        const sessions = listSavedSessions({ env, cwd: agent.cwd, currentSessionId: agent.sessionId });
        const resumeById = async (targetId) => {
          if (targetId === agent.sessionId) {
            tui.plain(`already on session ${targetId}`);
            return;
          }
          const res = await agent.switchSession(targetId);
          if (!res.ok) { tui.note(res.reason, "warning"); return; }
          await lazyTools?.resetSession?.({ resetLoaded: true });
          snapshots = new SnapshotManager(agent.cwd, agent.sessionDir);
          tui.reset({ provider: `${agent.provider.name}/${agent.model}`, cwd: agent.cwd, account: agent.provider.account?.label });
          lazyTools?.syncSession?.();
          ui?.restart(chat());
          const msgLabel = `${res.messages} ${res.messages === 1 ? "msg" : "msgs"}`;
          const lines = [`resumed ${res.sessionId} (${msgLabel})`];
          let lastUser = "";
          let lastAssistant = "";
          for (let i = agent.transcript.messages.length - 1; i >= 0 && (!lastUser || !lastAssistant); i--) {
            const m = agent.transcript.messages[i];
            if (!lastAssistant && m?.role === "assistant") lastAssistant = clipOneLine(assistantCopyText(m), 96);
            if (!lastUser && m?.role === "user") lastUser = clipOneLine(userMessageText(m), 96);
          }
          if (lastUser) lines.push(`last prompt: ${lastUser}`);
          if (lastAssistant) lines.push(`last reply:  ${lastAssistant}`);
          tui.plain(lines.join("\n"));
        };
        if (rest.length === 0) {
          const nonEmpty = sessions.filter((s) => s.messages > 0);
          const list = nonEmpty.length ? nonEmpty : sessions;
          if (!list.length) { tui.note("No saved sessions found.", "warning"); return; }
          const currentIdx = list.findIndex((s) => s.current);
          const picked = await tui.pick({
            title: "Resume session",
            initial: currentIdx >= 0 ? currentIdx : 0,
            items: list.map((s) => {
              const route = s.provider && s.model ? `${s.provider}/${s.model}` : s.model || s.provider || "";
              const parts = [
                formatRelTime(s.updatedMs),
                `${s.messages} ${s.messages === 1 ? "msg" : "msgs"}`,
                route,
                s.preview ? s.id : "",
                !s.sameCwd && s.cwd ? s.cwd : "",
                s.current ? "current" : "",
              ].filter(Boolean);
              return { label: s.preview || s.id, detail: parts.join(" · "), value: s.id };
            }),
          });
          if (!picked) return;
          return resumeById(picked);
        }
        const want = rest[0];
        const exact = sessions.find((s) => s.id === want);
        if (exact) return resumeById(exact.id);
        const prefixHits = sessions.filter((s) => s.id.toLowerCase().startsWith(want.toLowerCase()));
        if (prefixHits.length > 1) {
          tui.note(`Multiple sessions match "${want}"; type /resume to pick one.`, "warning");
          return;
        }
        return resumeById(prefixHits.length === 1 ? prefixHits[0].id : want);
      }
      case "/thinking":
      case "/effort": {
        const providerOffered = Array.isArray(agent.provider?.offeredEfforts) && agent.provider.offeredEfforts.length
          ? agent.provider.offeredEfforts.map((e) => String(e).toLowerCase())
          : null;
        const currentModel = Array.isArray(tui.modelChoices)
          ? tui.modelChoices.find((c) => c.provider === providerFamily(agent.provider.name) && c.id === agent.model)
          : null;
        const knownEfforts = providerOffered || (currentModel?.efforts?.length ? currentModel.efforts : null);
        const offered = knownEfforts
          ? ["off", ...knownEfforts.map((e) => (e === "none" ? "off" : e))].filter((v, i, a) => a.indexOf(v) === i)
          : [...THINKING_LEVELS];
        const applyThinking = (raw) => {
          const norm = String(raw || "").trim().toLowerCase();
          if (norm !== "none" && !THINKING_LEVELS.includes(norm)) {
            tui.note(`Unknown thinking level "${raw}". Valid: ${THINKING_LEVELS.join(", ")}`, "warning");
            return;
          }
          if (providerOffered && norm !== "off" && norm !== "none" && !providerOffered.includes(norm)) {
            tui.note(`Thinking level "${raw}" is not offered by ${agent.model}. Offered: ${offered.join(", ")}`, "warning");
            return;
          }
          agent.effort = norm === "off" || norm === "none" ? "" : norm;
          model.effort = agent.effort;
          agent.saveMeta();
          tui.plain(`thinking: ${agent.effort || "off"}`);
        };
        if (rest.length > 0) {
          applyThinking(rest[0]);
          return;
        }
        const cur = agent.effort || "off";
        const picked = await tui.pick({
          title: "Thinking effort",
          initial: Math.max(0, offered.indexOf(cur)),
          items: offered.map((l) => ({ label: l, detail: l === cur ? "current" : "", value: l })),
        });
        if (picked !== null) applyThinking(picked);
        return;
      }
      case "/session": {
        const pct = agent.contextWindow ? Math.round((agent.lastContextTokens / agent.contextWindow) * 100) : 0;
        const msgs = agent.transcript.messages.length;
        const acct = agent.provider.account?.label ? ` · ${agent.provider.account.label}` : "";
        tui.plain([
          `session:    ${agent.sessionId}${agent.persistSession ? "" : " (ephemeral)"}`,
          `cwd:        ${agent.cwd}`,
          `model:      ${agent.provider.name}/${agent.model}${agent.effort ? ` (${agent.effort})` : ""}${acct}`,
          `messages:   ${msgs}`,
          `context:    ${pct}% (${fmtTokens(agent.lastContextTokens)}/${fmtTokens(agent.contextWindow)}, ${sessionCachePct()}% cached)`,
          `usage:      ${fmtTokens(agent.usage.input)} in${agent.usage.cacheRead ? ` · ${fmtTokens(agent.usage.cacheRead)} cache` : ""} · ${fmtTokens(agent.usage.output)} out · $${agent.usage.costUsd.toFixed(4)}`,
          `transcript: ${agent.transcript.file}`,
        ].join("\n"));
        return;
      }
      case "/copy": {
        let lastText = "";
        for (let i = agent.transcript.messages.length - 1; i >= 0; i--) {
          const text = assistantCopyText(agent.transcript.messages[i]);
          if (text) { lastText = text; break; }
        }
        if (!lastText) { tui.note("No assistant reply to copy yet.", "warning"); return; }
        const res = copyClipboard(lastText);
        if (res.ok) tui.plain(`copied last reply (${lastText.length} chars)`);
        else tui.note(`Could not copy to clipboard: ${res.reason}`, "warning");
        return;
      }
      case "/logout": {
        let choice = rest[0]?.toLowerCase() || null;
        if (!choice) {
          choice = await tui.pick({
            title: "Sign out",
            items: [
              { label: "ChatGPT", detail: readChatGptCredential(env) ? "signed in · remove saved credential" : "not signed in", value: "chatgpt" },
              { label: "Claude", detail: "uses your Claude Code login (run `claude` then /logout)", value: "claude" },
              { label: "Gemini", detail: "uses your Antigravity login (sign out through `agy`)", value: "agy" },
            ],
          });
        }
        if (choice === "claude") { tui.plain("Claude uses your Claude Code login: run `claude`, then /logout there."); return; }
        if (choice === "agy" || choice === "gemini") { tui.plain("Gemini uses your Antigravity CLI login: sign out through `agy`."); return; }
        if (choice !== "chatgpt") return;
        const removed = await logoutChatGpt({ env });
        tui.modelChoices = null;
        tui.plain(removed ? "Signed out of ChatGPT." : "Not signed in to ChatGPT.");
        return;
      }
      case "/clear":
        if (agent.busy) {
          tui.note("a turn is still running: stop it (Esc) or wait, then /clear", "warning");
          return;
        }
        await lazyTools?.resetSession?.({ clearTodo: true });
        await agent.clearSession();
        ui?.restart(chat());
        tui.reset({ provider: `${agent.provider.name}/${agent.model}`, cwd: agent.cwd, account: agent.provider.account?.label });
        tui.plain("conversation cleared");
        return;
      case "/export": {
        const file = rest.join(" ").trim() || join(agent.cwd, `gauss-${agent.sessionId}.md`);
        const md = agent.transcript.messages.map((m) => {
          const body = typeof m.content === "string"
            ? m.content
            : (m.content || []).map((b) => (b.type === "text" ? b.text : b.type === "tool_use" ? `\`\`\`sh\n${b.input?.command || ""}\n\`\`\`` : "")).filter(Boolean).join("\n");
          return `## ${m.role}\n\n${body}\n`;
        }).join("\n");
        try {
          writeFileSync(file, md, "utf8");
          tui.plain(`exported ${file}`);
        } catch (err) {
          tui.note(`Could not export to ${file}: ${describeError(err)}`, "warning");
        }
        return;
      }
      case "/update": {
        const { checkForUpdate, isStrictlyNewer, isUpdateSkipped, recordNoticeShown, setAutoUpdate, setSkippedVersion, tuiUpdateAction, updateCacheFile } = await import("./updates.js");
        const { installKind } = await import("./update-install.js");
        const kind = installKind(env);
        const sub = (rest[0] || "").toLowerCase();
        if (sub === "auto") {
          const mode = (rest[1] || "status").toLowerCase();
          if (!["on", "off", "status"].includes(mode)) {
            tui.note("Usage: /update auto [on|off|status]", "warning");
            return;
          }
          if (mode === "status") {
            const { loadConfig } = await import("./config.js");
            const cfg = loadConfig(env);
            tui.plain(`automatic updates: ${cfg.updates?.auto === true && kind === "direct" ? "on" : "off"}`);
            return;
          }
          if (mode === "on" && kind !== "direct") {
            tui.note("Automatic updates require a direct Gauss installation.", "warning");
            return;
          }
          setAutoUpdate(mode === "on", env);
          tui.plain(`automatic updates: ${mode}`);
          return;
        }

        const prevHint = tui.hint;
        if (tui.live) {
          tui.hint = "Checking for updates…";
          tui.schedule();
        }
        let res;
        try {
          if ((sub === "" || sub === "now" || sub === "install" || sub === "skip") && latestUpdate?.ok) {
            const { readJsonSafe } = await import("./config.js");
            const cached = readJsonSafe(updateCacheFile(env), {});
            if (cached?.error) {
              res = await checkForUpdate({ force: true, env });
            } else if (cached?.latest && isStrictlyNewer(cached.latest, latestUpdate.latest)) {
              res = { ...latestUpdate, latest: cached.latest, notes: cached.notes || latestUpdate.notes, available: isStrictlyNewer(cached.latest, latestUpdate.current) };
            } else {
              res = latestUpdate;
            }
          } else {
            res = await checkForUpdate({ force: true, env });
          }
        } finally {
          if (tui.live && tui.hint === "Checking for updates…") {
            tui.hint = prevHint;
            tui.schedule();
          }
        }
        if (exiting) return;
        if (!res?.ok) {
          tui.note(`Update check failed: ${res?.error || "unknown error"}`, "warning");
          return;
        }
        latestUpdate = res;
        if (!res.available) {
          tui.setUpdateNotice(null);
          tui.plain(`Gauss ${res.current} is already up to date.`);
          return;
        }
        if (!isUpdateSkipped({ latest: res.latest, env })) {
          tui.setUpdateNotice({ current: res.current, latest: res.latest, installKind: kind, action: tuiUpdateAction({ latest: res.latest, installKind: kind }) });
        }
        if (sub === "check") {
          tui.plain(`Update available: Gauss ${res.current} -> ${res.latest} (${tuiUpdateAction({ latest: res.latest, installKind: kind })})`);
          return;
        }
        if (sub === "skip") {
          setSkippedVersion(res.latest, env);
          suppressExitNotice = true;
          tui.setUpdateNotice(null);
          tui.plain(`Skipped Gauss ${res.latest}.`);
          return;
        }
        const canInstall = ["direct", "npm", "brew"].includes(kind);
        const startInstall = () => {
          if (!canInstall) {
            tui.note(`Update this checkout or managed package using its original installation method (Gauss ${res.latest}).`, "warning");
            return;
          }
          suppressExitNotice = true;
          pendingUpdateRun = { updateArgs: [] };
          tui.plain(`Updating Gauss ${res.current} -> ${res.latest}…`);
          exit();
        };
        if (sub === "now" || sub === "install") {
          startInstall();
          return;
        }
        if (sub) {
          tui.note("Usage: /update [now|check|skip|auto on|off|status]", "warning");
          return;
        }
        const installDetail = kind === "npm" ? `npm install -g gauss-harness@${res.latest}`
          : kind === "brew" ? "brew upgrade gauss"
          : kind === "direct" ? "verify & install now"
          : "manual install required";
        const picked = await tui.pick({
          title: `Update available: Gauss ${res.latest} (you have ${res.current})`,
          items: [
            ...(canInstall ? [{ label: `Update now to Gauss ${res.latest}`, detail: installDetail, value: "now" }] : []),
            { label: `Skip Gauss ${res.latest}`, detail: "hide until a newer release", value: "skip" },
            { label: "Remind me later", detail: "dismiss for this session", value: "later" },
          ],
        });
        if (picked === "now") {
          startInstall();
        } else if (picked === "skip") {
          setSkippedVersion(res.latest, env);
          suppressExitNotice = true;
          tui.setUpdateNotice(null);
          tui.plain(`Skipped Gauss ${res.latest}.`);
        } else if (picked === "later") {
          recordNoticeShown(res.latest, { env });
          suppressExitNotice = true;
          tui.setUpdateNotice(null);
        }
        return;
      }
      case "/login": {
        const choice = await tui.pick({
          title: "Sign in",
          items: [
            { label: "ChatGPT", detail: readChatGptCredential(env) ? "signed in · sign in again" : "GPT models on your ChatGPT plan", value: "chatgpt" },
            { label: "Claude", detail: "uses your Claude Code login (run `claude` then /login)", value: "claude" },
            { label: "Gemini", detail: "uses your Antigravity login (run `agy`)", value: "agy" },
          ],
        });
        if (choice === "claude") { tui.plain("Claude runs through your Claude Code login: run `claude`, then /login there."); return; }
        if (choice === "agy") { tui.plain("Gemini runs through your Antigravity CLI login: run `agy` and sign in there."); return; }
        if (choice !== "chatgpt") return;
        tui.plain("Opening your browser to sign in with ChatGPT…");
        await loginChatGpt({
          env,
          configDir: gaussConfigDir(env),
          notify: (url) => {
            openBrowser(url);
            tui.plain(`If the browser did not open, visit:\n${url}`);
          },
        });
        tui.modelChoices = null;
        tui.plain("Signed in with ChatGPT. Type /model to pick a GPT model.");
        return;
      }
      case "/model": {
        if (rest.length === 0) {
          const choices = await loadModelChoices();
          if (exiting) return;
          if (!choices.length) {
            tui.note("No models found for your sign-ins. Use /login or enter /model <provider> <model> [effort] manually.", "warning");
            return;
          }
          // "Current" means this exact provider (Responses and Chat Completions are different routes) and model.
          const isCurrent = (c) => providerKind(c.provider) === providerKind(agent.provider.name) && c.id === agent.model;
          const current = choices.findIndex(isCurrent);
          const picked = await tui.pick({
            title: "Select model",
            initial: current >= 0 ? current : 0,
            items: choices.map((c) => ({ label: c.name, detail: `${c.provider} · ${c.id}${isCurrent(c) ? " · current" : ""}`, value: c })),
          });
          if (!picked) return;
          let effort = agent.effort;
          if (picked.efforts?.length) {
            const start = picked.efforts.indexOf(agent.effort);
            effort = await tui.pick({
              title: `${picked.name} effort`,
              initial: start >= 0 ? start : Math.max(0, picked.efforts.indexOf(picked.defaultEffort || "")),
              items: picked.efforts.map((e) => ({ label: e, detail: e === picked.defaultEffort ? "default" : "", value: e })),
            });
            if (effort === null) return;
          }
          return switchModel(picked.provider, picked.id, effort);
        }
        if (rest[0].includes("/")) {
          const slashIdx = rest[0].indexOf("/");
          const newProv = rest[0].slice(0, slashIdx).trim();
          const newModel = rest[0].slice(slashIdx + 1).trim();
          if (newProv && newModel) return switchModel(newProv, newModel, rest[1]);
        }
        if (rest.length === 1) {
          // `/model <id>`: the provider is the one whose catalog lists it.
          const choices = await loadModelChoices();
          const [hit, other] = choices.filter((c) => c.id.toLowerCase() === rest[0].toLowerCase());
          if (other) { tui.note(`Multiple providers offer ${rest[0]}; type /model to choose one.`, "warning"); return; }
          if (!hit) { tui.note(`No signed-in provider offers ${rest[0]}; type /model to pick from the list.`, "warning"); return; }
          return switchModel(hit.provider, hit.id, undefined);
        }
        const [newProv, newModel, newEffort] = rest;
        return switchModel(newProv, newModel, newEffort);
      }
      default:
        tui.note(`Unknown command: ${cmd}. Try /help.`, "warning");
    }
  };

  /** Recheck on every lookup: another CLI can sign out while this session is open. */
  async function loadModelChoices() {
    tui.modelChoices = null;
    const prevHint = tui.hint;
    if (tui.live) {
      tui.hint = "Loading models…";
      tui.schedule();
    }
    const list = [];
    try {
      // Sign-in models are served at OpenAI's own endpoint: a session whose openai route points at a custom endpoint
      // would send them there instead, so they are not offered.
      const defaultBase = (u) => !u || String(u).trim().replace(/\/+$/, "").toLowerCase() === "https://api.openai.com/v1";
      const openaiAtCustomEndpoint = providerKind(opts.provider) === "openai" && !defaultBase(opts.baseUrl);
      // A session already bound to one sign-in is offered only that sign-in's models (the other one would not serve it).
      // The session's recorded kind (restored on resume) wins over what the environment offers now.
      const { sessionCredentialKind } = await import("./providers/openai.js");
      const boundKind = /^(?:key|chatgpt|codex|legacy)$/.test(agent.credentialKind || "") ? agent.credentialKind : sessionCredentialKind(agent.sessionId);
      const keyOnRoute = Boolean(env[(providerKind(opts.provider) === "openai" && opts.apiKeyEnv) || "OPENAI_API_KEY"]);
      if (openaiAtCustomEndpoint || boundKind === "key") {
        /* the session's own endpoint or key governs the openai route */
      } else if ((boundKind === "" || boundKind === "legacy") && keyOnRoute) {
        /* an API key takes precedence on this route: sign-in models would go to the paid API */
      } else if (boundKind !== "codex" && readChatGptCredential(env)) {
        try {
          for (const m of await listChatGptModels({ env })) list.push({ provider: "openai", ...m });
        } catch (err) {
          if (!exiting) tui.note(`ChatGPT models unavailable: ${describeError(err)}`, "warning");
        }
      } else {
        // A Codex sign-in (kept by Steak Pi) also serves the openai route: offer the models the shared catalogue lists
        // for it, and the current model.
        try {
          const { codexCatalogModels, hasCodexSignIn } = await import("./providers/codex-auth.js");
          // An API key wins over the sign-in on this route: then these models would go to the paid API instead.
          const keyEnv = (providerKind(opts.provider) === "openai" && opts.apiKeyEnv) || "OPENAI_API_KEY";
          if ((boundKind === "codex" || (!env[keyEnv] && !boundKind)) && await hasCodexSignIn({ env })) {
            for (const m of codexCatalogModels(env)) list.push({ provider: "openai", ...m });
            // The current model counts only on the Responses route at its default endpoint, where the Codex sign-in serves it.
            if (agent.model && providerKind(agent.provider.name) === "openai" && defaultBase(opts.baseUrl)
              && !list.some((m) => m.provider === "openai" && m.id === agent.model)) {
              list.push({ provider: "openai", id: agent.model, name: agent.model, efforts: [], defaultEffort: null });
            }
          }
        } catch { /* no usable Codex sign-in */ }
      }
      if (!exiting) {
        try {
          const { listAgyModelCatalogAsync, groupAgyModels, readAgyUsageAsync } = await import("./providers/agy/index.js");
          const probe = { command: env.GAUSS_AGY_BIN || "agy", env, timeoutMs: 20_000, signal: sessionAbort.signal };
          // Run usage and catalog probes in parallel asynchronously so the TUI never freezes.
          // A catalog alone can be stale; a parsed subscription window counts even at zero remaining.
          const [usageRes, catalogRes] = await Promise.allSettled([
            readAgyUsageAsync(probe),
            listAgyModelCatalogAsync(probe),
          ]);
          if (usageRes.status === "rejected") throw usageRes.reason;
          if (usageRes.value.meters.some((m) => m.buckets.length)) {
            if (catalogRes.status === "rejected") throw catalogRes.reason;
            for (const g of groupAgyModels(catalogRes.value)) {
              list.push({ provider: "agy", id: g.baseId, name: g.name, efforts: g.efforts, defaultEffort: null });
            }
          }
        } catch (err) {
          if (!exiting && err?.code !== "ENOENT" && err?.name !== "AbortError") {
            tui.note("Cannot verify Antigravity models. Check `agy usage` and `agy models`.", "warning");
          }
        }
      }
      // Claude Code has no catalog. Only retain its current model on a positive subscription probe.
      if (!exiting && agent.model && providerFamily(agent.provider.name) === "claude-code") {
        const { checkClaudeAuth } = await import("./providers/claude-code/index.js");
        const probe = checkClaudeAuth({ command: env.GAUSS_CLAUDE_CODE_COMMAND || "claude", env });
        if (probe.ok) {
          try {
            const status = JSON.parse(probe.detail);
            if (status.loggedIn === true && status.authMethod === "claude.ai") {
              list.unshift({ provider: "claude-code", id: agent.model, name: agent.model, efforts: [], defaultEffort: null });
            }
          } catch { tui.note("Cannot verify Claude Code login. Check `claude auth status`.", "warning"); }
        }
      }
    } finally {
      if (tui.live && tui.hint === "Loading models…") {
        tui.hint = prevHint;
        tui.schedule();
      }
    }
    tui.modelChoices = list;
    return list;
  }

  async function switchModel(newProv, newModel, newEffort) {
        const refusal = routeRefusal(newProv, newModel, env);
        if (refusal) { tui.note(refusal, "warning"); return; }
        // The configured endpoint and key belong to the configured provider: another one must not get them.
        // The configured endpoint and key belong to that exact provider: a Responses model picked from a sign-in's
        // list never inherits a Chat Completions gateway, nor the other way round.
        const own = providerKind(newProv) === providerKind(opts.provider);
        const next = createProvider(newProv, {
          cwd: agent.cwd,
          model: newModel,
          effort: newEffort !== undefined ? newEffort : agent.effort,
          env,
          maxRetries: opts.maxRetries,
          baseUrl: (own && opts.baseUrl) || undefined,
          apiKeyEnv: (own && opts.apiKeyEnv) || undefined,
        });
        await agent.provider.close?.();
        agent.provider = next;
        agent.model = newModel;
        if (newEffort !== undefined) agent.effort = newEffort;
        const nextWindow = resolveModelContextWindow({
          provider: newProv,
          model: newModel,
          effort: agent.effort,
          baseUrl: (own && opts.baseUrl) || undefined,
          explicit: opts.explicitContextWindow ? opts.contextWindow : null,
          config: opts.config,
          fallback: opts.contextWindow > 0 ? opts.contextWindow : DEFAULT_CONTEXT_WINDOW,
          env,
        });
        agent.contextWindow = nextWindow.contextWindow;
        agent.explicitContextWindow = nextWindow.explicit;
        model.name = newModel;
        model.effort = agent.effort;
        agent.saveMeta();
        tui.plain(`switched to ${agent.provider.name}/${agent.model}${agent.effort ? ` (${agent.effort})` : ""}`);
  }

  const runTurn = async (line, { showUser = true } = {}) => {
    if (showUser) {
      ui?.user(line);
      tui.user(line);
    }
    snapshots.capture(line.slice(0, 60));
    activeAbort = new AbortController();
    tui.turnStart();
    let wasAborted = false;
    try {
      lazyTools?.maybeActivateFromPrompt(line);
      const res = await agent.runTurn(line, { signal: activeAbort.signal });
      if (res?.maxTurnsReached) {
        const error = `Stopped after max turns (${agent.maxTurns}). Send a message to continue or raise --max-turns.`;
        ui?.end("error", error);
        tui.turnEnd({ ok: false, error });
      } else if (res?.aborted) {
        wasAborted = true;
        ui?.end("aborted");
        tui.turnEnd({ aborted: true });
      } else {
        ui?.end("stop");
        tui.turnEnd({ ok: true });
      }
    } catch (err) {
      if (activeAbort.signal.aborted) {
        wasAborted = true;
        ui?.end("aborted");
        tui.turnEnd({ aborted: true });
      } else {
        const error = describeError(err);
        ui?.end("error", error);
        tui.turnEnd({ ok: false, error });
      }
    } finally {
      activeAbort = null;
    }
    // If a steered message landed right as the turn returned, run it immediately (already shown in UI).
    if (!exiting && !wasAborted && agent.steeredQueue.length > 0) {
      const late = agent.steeredQueue.splice(0)
        .flatMap((parts) => parts.filter((p) => p?.type === "text" && p.text).map((p) => p.text))
        .join("\n")
        .trim();
      if (late) await runTurn(late, { showUser: false });
    }
  };

  function steerOrDrain() {
    // While a turn is running, inject user messages straight into the active turn via agent.steer()
    // instead of letting them sit queued until the turn ends.
    if (activeAbort && !activeAbort.signal.aborted) {
      while (tui.queue.length) {
        const head = tui.queue[0];
        const lower = head.trim().toLowerCase();
        if (lower === "/quit" || lower === "/exit") {
          tui.queue.shift();
          exit();
          return;
        }
        // Commands that would discard the conversation are refused now, not run later on a conversation that has moved on.
        if (/^\/(?:clear|new)\b/.test(lower)) {
          tui.queue.shift();
          tui.note(`a turn is still running: stop it (Esc) or wait, then ${lower.split(/\s+/)[0]}`, "warning");
          continue;
        }
        if (head.startsWith("/")) {
          // Slash commands run once the active turn settles, but one that would discard the conversation is refused
          // now wherever it sits in the queue.
          for (let i = tui.queue.length - 1; i >= 1; i--) {
            const cmd = tui.queue[i].trim().toLowerCase();
            if (/^\/(?:clear|new)\b/.test(cmd)) {
              tui.queue.splice(i, 1);
              tui.note(`a turn is still running: stop it (Esc) or wait, then ${cmd.split(/\s+/)[0]}`, "warning");
            }
          }
          break;
        }
        tui.queue.shift();
        ui?.user(head);
        tui.user(head);
        agent.steer(head);
      }
      return;
    }
    drain();
  }

  async function drain() {
    if (draining) return;
    draining = true;
    try {
      while (tui.queue.length) {
        const line = tui.queue.shift();
        const lowerLine = line.trim().toLowerCase();
        if (lowerLine === "/quit" || lowerLine === "/exit") { exit(); break; }
        if (line.startsWith("/")) {
          try { await slash(line); } catch (err) { tui.note(describeError(err), "error", "!"); }
        } else {
          await runTurn(line);
        }
      }
    } finally {
      draining = false;
    }
  }

  const onSigInt = () => { if (activeAbort) interrupt(); else exit(); };
  const onSigTerm = () => exit();
  process.on("SIGINT", onSigInt);
  process.on("SIGTERM", onSigTerm);
  process.on("SIGHUP", onSigTerm); // the window was closed: stop running commands too, they would outlive it

  const account = agent.provider.account?.label;
  tui.start({ provider: `${agent.provider.name}/${agent.model}`, cwd: agent.cwd, account });

  if (updateCheck && tui.live) {
    Promise.resolve(updateCheck).then(async (upd) => {
      if (exiting || !upd?.ok || !upd.available) return;
      latestUpdate = upd;
      const { isUpdateSkipped, tuiUpdateAction, updateCacheFile } = await import("./updates.js");
      if (exiting || isUpdateSkipped({ latest: upd.latest, env })) return;
      const { installKind } = await import("./update-install.js");
      const { loadConfig, readJsonSafe } = await import("./config.js");
      const kind = installKind(env);
      const cfg = loadConfig(env);
      const cached = readJsonSafe(updateCacheFile(env), {});
      // When automatic updates are enabled and have not failed for this release, exit handles it silently.
      if (cfg.updates?.auto === true && kind === "direct" && cached.autoFailedVersion !== upd.latest) return;
      if (exiting) return;
      tui.setUpdateNotice({
        current: upd.current,
        latest: upd.latest,
        installKind: kind,
        action: tuiUpdateAction({ latest: upd.latest, installKind: kind }),
      });
    }).catch(() => {});
  }

  if (!tui.live) {
    // Piped input: one message per line, then exit at end of input.
    const rl = createInterface({ input, crlfDelay: Infinity });
    rl.on("line", (l) => { if (l.trim()) { tui.queue.push(l.trim()); drain(); } });
    rl.on("close", async () => { while (draining || tui.queue.length) await new Promise((r) => setTimeout(r, 20)); resolveExit(); });
  }

  await exited;
  while (draining) await new Promise((r) => setTimeout(r, 20));
  await lazyTools?.close?.();
  if (lazyTools) agent.resolveTurn = origResolveTurn;
  agent.onEvent = prevOnEvent;
  tui.close();
  process.off("SIGINT", onSigInt);
  process.off("SIGTERM", onSigTerm);
  process.off("SIGHUP", onSigTerm);
  ui?.close();
  if (tempSnapshots) rmSync(tempSnapshots, { recursive: true, force: true });
  await agent.close();
  return {
    runUpdate: Boolean(pendingUpdateRun),
    updateArgs: pendingUpdateRun?.updateArgs || [],
    suppressExitNotice,
  };
}
