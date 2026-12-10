import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { ClaudeTurnRelay, applyDefaultCacheBreakpoints } from "./relay.js";
import { toAnthropicMessages } from "../anthropic.js";
import { createAccountRouting, describeClaudeError, isAccountAuthError } from "./accounts.js";

/**
 * Claude Code Compatibility Shim (Model Provider).
 *
 * Uses the user's installed `claude` CLI login (Claude subscription) through a
 * loopback Anthropic Messages turn-relay + inert MCP tool inventory.
 * - Gauss owns the minimal prompt, single `bash` tool, editable transcript, and meter.
 * - Never reads Claude credentials or persists tokens.
 * - Refuses silent API-key / Bedrock / Vertex / Foundry overrides unless opted in.
 * - Fails closed on `isUsingOverage` usage-credit billing unless GAUSS_CLAUDE_CODE_ALLOW_USAGE_CREDITS=1.
 * - Pre-warms the next `claude` process while `bash` runs so multi-turn spawn latency is near zero.
 */

const MCP_SERVER_NAME = "gauss";
const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const TOOL_PREFIX = `mcp__${MCP_SERVER_NAME}__`;
const INERT_MCP_PATH = fileURLToPath(new URL("./inert-mcp.mjs", import.meta.url));
const OVERRIDE_ENV_VARS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
];

function killGroup(child) {
  if (!child?.pid) return;
  try {
    if (process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
    else child.kill("SIGKILL");
  } catch {
    try { child.kill("SIGKILL"); } catch { /* ignore */ }
  }
}

export function checkClaudeOverrides(env = process.env) {
  if (env.GAUSS_CLAUDE_CODE_ALLOW_OVERRIDES === "1") return;
  for (const key of OVERRIDE_ENV_VARS) {
    if (env[key] && String(env[key]).trim()) {
      throw new Error(
        `Claude Code shim refused because ${key} is set in the environment `
        + "(would alter subscription auth/billing). Unset it, use --provider anthropic, "
        + "or set GAUSS_CLAUDE_CODE_ALLOW_OVERRIDES=1.",
      );
    }
  }
}

export function checkClaudeAuth({ command = "claude", env = process.env } = {}) {
  try {
    const out = execFileSync(command, ["auth", "status"], {
      env,
      encoding: "utf8",
      timeout: 15_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, detail: out.trim() };
  } catch (err) {
    return { ok: false, detail: err.stderr?.toString?.() || err.message };
  }
}

export function mapToolName(name) {
  return name.startsWith(TOOL_PREFIX) ? name : `${TOOL_PREFIX}${name}`;
}

export function unmapToolName(name) {
  return name.startsWith(TOOL_PREFIX) ? name.slice(TOOL_PREFIX.length) : name;
}

export function createClaudeCodeProvider({
  command,
  upstreamBase = "https://api.anthropic.com",
  env = process.env,
  allowUsageCredits,
  idleTimeoutMs = 180_000,
  accountRouter,
} = {}) {
  const claudeBin = command || env.GAUSS_CLAUDE_CODE_COMMAND || "claude";
  const allowCredits = allowUsageCredits ?? (env.GAUSS_CLAUDE_CODE_ALLOW_USAGE_CREDITS === "1");

  let relay = null;
  let tempDir = "";
  let initialUserPrefix = null;
  let warmed = null;
  let lastConfigKey = "";
  let learnedContextWindow = 0;
  let closed = false;
  const accounts = createAccountRouting({ env, call: accountRouter });
  let pendingNotice = "";
  let reserveMove = null;
  const PENDING = Symbol("pending");

  async function ensureRelay() {
    if (!relay) {
      relay = new ClaudeTurnRelay({ upstreamBase, idleTimeoutMs });
      await relay.start();
    }
    if (!tempDir) {
      tempDir = mkdtempSync(join(tmpdir(), "gauss-cc-"));
    }
  }

  function writeSupportFiles(systemPrompt, tools, effort) {
    const sysFile = join(tempDir, "system.txt");
    const manifestFile = join(tempDir, "tools.json");
    const settingsFile = join(tempDir, "settings.json");

    writeFileSync(sysFile, systemPrompt || "", { mode: 0o600 });
    const mcpTools = (tools || []).map((t) => ({
      name: t.name,
      description: t.description || "",
      inputSchema: t.parameters || { type: "object", properties: {} },
    }));
    writeFileSync(manifestFile, JSON.stringify(mcpTools), { mode: 0o600 });

    const settings = {
      disableAllHooks: true,
      ...(effort && CLAUDE_EFFORTS.includes(effort) ? { effortLevel: effort } : {}),
    };
    writeFileSync(settingsFile, JSON.stringify(settings), { mode: 0o600 });

    const mcpConfig = {
      mcpServers: {
        [MCP_SERVER_NAME]: {
          command: process.execPath,
          args: [INERT_MCP_PATH, manifestFile],
        },
      },
    };
    return { sysFile, settingsFile, mcpConfig };
  }

  function spawnWorker({ model, effort, systemPrompt, tools }) {
    const { sysFile, settingsFile, mcpConfig } = writeSupportFiles(systemPrompt, tools, effort);
    const args = [
      "-p",
      "--model", model,
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--tools", "",
      "--system-prompt-file", sysFile,
      "--settings", settingsFile,
      "--setting-sources", "",
      "--strict-mcp-config",
      "--disable-slash-commands",
      "--max-turns", "1",
      "--permission-mode", "dontAsk",
      "--no-session-persistence",
      "--mcp-config", JSON.stringify(mcpConfig),
    ];
    if (effort && CLAUDE_EFFORTS.includes(effort)) {
      args.push("--effort", effort);
    }

    const childEnv = { ...env };
    for (const k of OVERRIDE_ENV_VARS) delete childEnv[k];
    // Never leak the UltraTerm UI-transcript contract or Claude Code session markers into the CLI.
    for (const k of ["ULTRATERM_UI_TRANSCRIPT_FILE", "ULTRATERM_UI_SESSION_ID", "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT"]) delete childEnv[k];
    childEnv.ANTHROPIC_BASE_URL = relay.baseUrl;
    Object.assign(childEnv, accounts.envFor());

    const child = spawn(claudeBin, args, {
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });

    let stderr = "";
    let exited = false;
    let exitCode = null;
    let overageDetected = false;
    let rateLimitInfo = null;
    let resultError = "";
    let resultContextWindow = 0;
    let resultSeen = false;
    const listeners = new Set();

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (d) => { stderr = (stderr + d).slice(-8192); });

    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      try {
        const ev = JSON.parse(line);
        if (ev?.type === "rate_limit_event" && ev.rate_limit_info) {
          rateLimitInfo = ev.rate_limit_info;
          if (ev.rate_limit_info.isUsingOverage === true) overageDetected = true;
        }
        if (ev?.type === "result") {
          resultSeen = true;
          if (ev.is_error && typeof ev.result === "string") resultError = ev.result;
          if (ev.modelUsage && typeof ev.modelUsage === "object") {
            for (const entry of Object.values(ev.modelUsage)) {
              const cw = Number(entry?.contextWindow || 0);
              if (Number.isFinite(cw) && cw > 0) { resultContextWindow = Math.floor(cw); break; }
            }
          }
        }
        for (const fn of listeners) fn(ev);
      } catch { /* non-json line */ }
    });

    child.once("exit", (code) => {
      exited = true;
      exitCode = code;
      for (const fn of listeners) fn({ type: "_exit", code });
    });

    return {
      child,
      rl,
      listeners,
      get stderr() { return stderr; },
      get exited() { return exited; },
      get exitCode() { return exitCode; },
      get overageDetected() { return overageDetected; },
      get rateLimitInfo() { return rateLimitInfo; },
      get resultError() { return resultError; },
      get contextWindow() { return resultContextWindow; },
      get resultSeen() { return resultSeen; },
      kill() {
        try { rl.close(); } catch { /* ignore */ }
        killGroup(child);
      },
    };
  }

  function discardWarmed() {
    if (warmed) {
      warmed.kill();
      warmed = null;
    }
  }

  return {
    name: "claude-code",

    prewarm({ model, effort, systemPrompt, tools }) {
      if (closed || !relay || !tempDir) return;
      const key = `${model}|${effort || ""}|${systemPrompt.length}`;
      if (warmed && !warmed.exited && lastConfigKey === key) return;
      discardWarmed();
      lastConfigKey = key;
      try {
        warmed = spawnWorker({ model, effort, systemPrompt, tools });
      } catch {
        warmed = null;
      }
    },

    /** One-line notice when the session moved to another Claude account (consumed once). */
    takeNotice() {
      const n = pendingNotice;
      pendingNotice = "";
      return n;
    },

    get account() { return accounts.current; },
    get contextWindow() { return learnedContextWindow; },

    async complete(req) {
      checkClaudeOverrides(env);
      await Promise.all([ensureRelay(), accounts.ensure(req.model)]);
      // The reserve check runs beside the request (never on the critical path); a move applies to the next request.
      if (reserveMove) {
        const settled = await Promise.race([reserveMove, Promise.resolve(PENDING)]);
        if (settled !== PENDING) {
          reserveMove = null;
          if (settled instanceof Error) throw settled;
          if (settled) { pendingNotice = settled; discardWarmed(); initialUserPrefix = null; req.onNotice?.(settled); }
        }
      }
      if (!reserveMove) reserveMove = accounts.checkReserve(req.model).catch((err) => err);
      for (let attempt = 0; ; attempt++) {
        try {
          return await this._attempt(req);
        } catch (err) {
          if (req.signal?.aborted || attempt >= 3 || !accounts.enabled || !isAccountAuthError(err)) {
            throw new Error(describeClaudeError(err), { cause: err });
          }
          pendingNotice = await accounts.moveAfterFailure(req.model, err);
          discardWarmed();
          initialUserPrefix = null; // re-capture the new login's static prefix
          req.onNotice?.(pendingNotice);
        }
      }
    },

    async _attempt({ systemPrompt, messages, tools, model, effort, signal, onDelta }) {

      const key = `${model}|${effort || ""}|${systemPrompt.length}`;
      let worker;
      if (warmed && !warmed.exited && lastConfigKey === key) {
        worker = warmed;
        warmed = null;
      } else {
        discardWarmed();
        lastConfigKey = key;
        worker = spawnWorker({ model, effort, systemPrompt, tools });
      }

      const canonicalAnthropic = toAnthropicMessages(messages, { mapToolName });
      const turn = relay.beginTurn({
        unmapToolName,
        onDelta,
        signal,
        transformPayload(payload) {
          // Capture Claude Code's leading native reminder blocks once on turn 1 so every turn keeps an identical cache prefix
          if (initialUserPrefix === null) {
            const firstContent = payload.messages?.[0]?.content;
            if (Array.isArray(firstContent)) {
              initialUserPrefix = firstContent
                .filter((b) => !(b?.type === "text" && b.text === "."))
                .map((b) => structuredClone(b));
            } else {
              initialUserPrefix = [];
            }
          }
          const rewritten = structuredClone(canonicalAnthropic);
          if (initialUserPrefix.length > 0 && rewritten[0]?.role === "user" && Array.isArray(rewritten[0].content)) {
            rewritten[0].content = [...structuredClone(initialUserPrefix), ...rewritten[0].content];
          }
          payload.messages = rewritten;
          applyDefaultCacheBreakpoints(payload);
        },
      });

      const onAbort = () => {
        relay.finishTurn();
        worker.kill();
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      const exitFail = new Promise((_, reject) => {
        const handler = (ev) => {
          if (ev.type === "_exit" && !turn.settled) {
            const detail = (worker.resultError || worker.stderr).trim().slice(-400);
            reject(new Error(`claude CLI exited (${ev.code}) before completing turn${detail ? `: ${detail}` : ""}`));
          }
        };
        worker.listeners.add(handler);
      });

      try {
        const trigger = `${JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: "." }] } })}\n`;
        worker.child.stdin.write(trigger);
        worker.child.stdin.end();

        const reply = await Promise.race([turn.done, exitFail]);

        // Wait briefly for trailing stdout `result` (modelUsage.contextWindow) and `rate_limit_event`
        if (!worker.resultSeen && !worker.exited) {
          await new Promise((resolve) => {
            const done = () => { clearTimeout(t); worker.listeners.delete(onEv); resolve(); };
            const onEv = (ev) => { if (ev?.type === "result" || ev?.type === "_exit") done(); };
            const t = setTimeout(done, 150);
            t.unref?.();
            worker.listeners.add(onEv);
          });
        }
        accounts.report(worker.rateLimitInfo);
        if (worker.overageDetected && !allowCredits) {
          throw new Error(
            "Claude Code billing guard: account reported usage-credit overage (isUsingOverage=true). "
            + "Set GAUSS_CLAUDE_CODE_ALLOW_USAGE_CREDITS=1 only if you accept overage charges.",
          );
        }
        if (worker.contextWindow > 0) {
          learnedContextWindow = worker.contextWindow;
          reply.usage = { ...(reply.usage || {}), contextWindow: worker.contextWindow };
        } else if (learnedContextWindow > 0) {
          reply.usage = { ...(reply.usage || {}), contextWindow: learnedContextWindow };
        }

        return reply;
      } finally {
        signal?.removeEventListener("abort", onAbort);
        worker.kill();
      }
    },

    async close() {
      closed = true;
      discardWarmed();
      if (relay) {
        await relay.close();
        relay = null;
      }
      if (tempDir) {
        try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
        tempDir = "";
      }
    },
  };
}
