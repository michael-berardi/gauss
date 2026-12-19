import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { applyDefaultCacheBreakpoints } from "../cache-control.js";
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

// Also kept from the CLI, silently: they would change what is sent or how hard the model thinks, not who pays.
const QUIET_OVERRIDE_ENV_VARS = ["ANTHROPIC_CUSTOM_HEADERS", "CLAUDE_CODE_EXTRA_BODY", "CLAUDE_CODE_EFFORT_LEVEL"];

/** The context window the CLI reported for `model`: helper models it also ran are listed beside it. */
function reportedContextWindow(modelUsage, model) {
  const seen = Object.entries(modelUsage || {})
    .map(([id, u]) => [id, Math.floor(Number(u?.contextWindow || 0))])
    .filter(([, n]) => Number.isFinite(n) && n > 0);
  const own = seen.find(([id]) => id === model) || seen.find(([id]) => id.includes(model) || model.includes(id));
  return (own || seen[0])?.[1] || 0;
}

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
  extraEnv = null,
  workdir,
  tmpRoot,
  configDirs,
  allowUsageCredits,
  idleTimeoutMs = 180_000,
  startupTimeoutMs = 60_000,
  warmTtlMs = 120_000,
  accountRouter,
  log,
} = {}) {
  const claudeBin = command || env.GAUSS_CLAUDE_CODE_COMMAND || "claude";
  const allowCredits = allowUsageCredits ?? (env.GAUSS_CLAUDE_CODE_ALLOW_USAGE_CREDITS === "1");

  let relay = null;
  let relayStarting = null;
  let tempDir = "";
  let callChain = Promise.resolve();
  let inFlight = 0; // requests submitted and not yet finished
  let closeGeneration = 0; // bumped by close(): requests queued before it never run
  let initialUserPrefix = null;
  let prefixLogin = null; // the login the captured prefix (and a warmed worker) belongs to
  let warmed = null;
  let activeWorker = null;
  let warmTimer = null;
  let lastConfigKey = "";
  const contextWindows = new Map(); // learned per model
  let lastModel = "";
  let closed = false;
  const accounts = createAccountRouting({ env, call: accountRouter });
  let pendingNotice = "";
  let reserveMove = null;
  let activeConfigDir = undefined;
  const dirCooldowns = new Map();
  const PENDING = Symbol("pending");

  async function startRelay() {
    // Loaded on first use: node's HTTP server is most of what importing Gauss used to cost, and few callers need it.
    const { ClaudeTurnRelay } = await import("./relay.js");
    const started = new ClaudeTurnRelay({ upstreamBase, idleTimeoutMs, startupTimeoutMs, allowApiKey: env.GAUSS_CLAUDE_CODE_ALLOW_OVERRIDES === "1" });
    await started.start();
    return started;
  }

  async function ensureRelay() {
    if (!relay) {
      const generation = closeGeneration;
      relayStarting ??= startRelay().finally(() => { relayStarting = null; });
      const started = await relayStarting;
      // close() ran while it started: close() shuts that relay down; this request must not use it.
      if (generation !== closeGeneration) throw new Error("Claude Code provider was closed while this request waited");
      relay = started;
    }
    if (!tempDir) {
      const baseTmp = tmpRoot || tmpdir();
      if (tmpRoot) mkdirSync(tmpRoot, { recursive: true, mode: 0o700 });
      tempDir = mkdtempSync(join(baseTmp, "gauss-cc-"));
    }
  }

  function writeSupportFiles(systemPrompt, tools, effort) {
    const sysFile = join(tempDir, "system.txt");
    const manifestFile = join(tempDir, "tools.json");
    mkdirSync(tempDir, { recursive: true, mode: 0o700 }); // temp folders get swept under a long-lived host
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
    for (const k of QUIET_OVERRIDE_ENV_VARS) delete childEnv[k];
    Object.assign(childEnv, extraEnv || {});
    for (const k of OVERRIDE_ENV_VARS) delete childEnv[k];
    // Never leak the UltraTerm UI-transcript contract or Claude Code session markers into the CLI.
    for (const k of ["ULTRATERM_UI_TRANSCRIPT_FILE", "ULTRATERM_UI_SESSION_ID", "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT"]) delete childEnv[k];
    childEnv.ANTHROPIC_BASE_URL = relay.baseUrl;
    if (activeConfigDir !== undefined) {
      if (activeConfigDir) childEnv.CLAUDE_CONFIG_DIR = activeConfigDir;
      else delete childEnv.CLAUDE_CONFIG_DIR;
    } else {
      Object.assign(childEnv, accounts.envFor());
    }

    if (workdir) mkdirSync(workdir, { recursive: true, mode: 0o700 });
    const child = spawn(claudeBin, args, {
      ...(workdir ? { cwd: workdir } : {}),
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
          if (ev.modelUsage && typeof ev.modelUsage === "object") resultContextWindow = reportedContextWindow(ev.modelUsage, model) || resultContextWindow;
        }
        for (const fn of listeners) fn(ev);
      } catch { /* non-json line */ }
    });

    const gone = (code) => {
      if (exited) return;
      exited = true;
      exitCode = code;
      for (const fn of listeners) fn({ type: "_exit", code });
    };
    child.once("exit", (code) => gone(code));
    // A CLI that cannot start (moved, removed, mid-update) reports "error" and no "exit"; unheard it would end the host.
    child.on("error", (err) => {
      resultError ||= `could not run ${claudeBin}: ${err.message}`;
      gone(err.code ?? -1);
    });
    // Writing to a CLI that has already gone raises EPIPE here; its exit is what fails the turn.
    child.stdin?.on("error", () => {});

    // The routed account this worker runs on: its usage and refusals belong to it, whatever is selected later.
    const launchedAccountId = activeConfigDir === undefined ? accounts.current?.id : undefined;

    return {
      child,
      rl,
      listeners,
      accountId: launchedAccountId,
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

  /** Waits for the previous call to finish, or rejects as soon as this call is stopped. */
  function waitTurn(previous, signal) {
    if (!signal) return previous.then(() => {}, () => {});
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(signal.reason ?? new Error("Turn aborted"));
      signal.addEventListener("abort", onAbort, { once: true });
      previous.then(() => {}, () => {}).then(() => { signal.removeEventListener("abort", onAbort); resolve(); });
    });
  }

  /** A login's native instructions belong to that login: after any switch, they are captured again. */
  function dropPrefixOfOtherLogin() {
    const login = activeConfigDir ?? accounts.current?.configDir ?? accounts.current?.id ?? "";
    if (prefixLogin !== null && prefixLogin !== login) {
      discardWarmed();
      initialUserPrefix = null;
    }
    prefixLogin = login;
  }

  /**
   * What a warmed worker was started with. A provider may serve several conversations in turn, so the whole prompt and tool
   * list count: a length alone let one conversation's worker answer another whose prompt happened to be as long.
   */
  function configKey({ model, effort, systemPrompt, tools }) {
    return createHash("sha256").update(JSON.stringify([
      model, effort || "", systemPrompt || "",
      (tools || []).map((t) => [t.name, t.description || "", t.parameters || { type: "object", properties: {} }]),
      activeConfigDir ?? null, accounts.current?.configDir ?? null,
    ])).digest("hex");
  }

  function discardWarmed() {
    clearTimeout(warmTimer);
    warmTimer = null;
    if (warmed) {
      warmed.kill();
      warmed = null;
    }
  }

  return {
    name: "claude-code",

    prewarm({ model, effort, systemPrompt, tools }) {
      // A worker for the next conversation is never prepared while a request runs: it shares that request's files.
      if (closed || !relay || !tempDir || inFlight > 0) return;
      const key = configKey({ model, effort, systemPrompt, tools });
      if (warmed && !warmed.exited && lastConfigKey === key) return;
      discardWarmed();
      lastConfigKey = key;
      try {
        warmed = spawnWorker({ model, effort, systemPrompt, tools });
      } catch {
        warmed = null;
      }
      // An idle worker is a whole CLI process: it waits a little for the next call, then goes.
      warmTimer = setTimeout(discardWarmed, warmTtlMs);
      warmTimer.unref?.();
    },

    /** One-line notice when the session moved to another Claude account (consumed once). */
    takeNotice() {
      const n = pendingNotice;
      pendingNotice = "";
      return n;
    },

    get account() { return accounts.current; },
    /** The window of the model last asked for, once the CLI has reported it. */
    get contextWindow() { return contextWindows.get(lastModel) || 0; },

    /**
     * One request at a time per provider: the login, the warmed worker, the prompt prefix and the relay are this
     * provider's shared state, so an overlapping call waits for the one before it (or for its own stop) instead of
     * changing them under it.
     */
    async complete(req) {
      // What the caller asked for is fixed now, not when the call's turn comes: the logins it names, and whether the
      // provider is still open.
      const dirs = typeof configDirs === "function" ? configDirs() : Array.isArray(configDirs) ? configDirs : null;
      const explicitDirs = Array.isArray(dirs) ? [...dirs] : null;
      const generation = closeGeneration;
      const before = callChain;
      let release;
      callChain = new Promise((r) => { release = r; });
      inFlight += 1;
      try {
        await waitTurn(before, req.signal);
        if (generation !== closeGeneration) throw new Error("Claude Code provider was closed while this request waited");
        return await this._complete(req, explicitDirs, generation);
      } finally {
        inFlight -= 1;
        before.then(release, release); // the next call starts only after both this one and the one before it
      }
    },

    async _complete(req, explicitDirs, generation = closeGeneration) {
      checkClaudeOverrides(env);
      const stillOpen = () => {
        if (generation !== closeGeneration) throw new Error("Claude Code provider was closed while this request waited");
      };
      if (explicitDirs && explicitDirs.length > 0) {
        await ensureRelay();
        stillOpen();
        const now = Date.now();
        const ordered = explicitDirs.filter((d) => (dirCooldowns.get(d) || 0) <= now);
        const candidates = ordered.length > 0 ? ordered : explicitDirs;
        let lastErr;
        for (let i = 0; i < candidates.length; i++) {
          stillOpen();
          const dir = candidates[i];
          if (activeConfigDir !== dir) {
            activeConfigDir = dir;
            discardWarmed();
            initialUserPrefix = null;
          }
          let wrote = false;
          const onDelta = (d) => { wrote = true; req.onDelta?.(d); };
          try {
            return await this._attempt({ ...req, onDelta });
          } catch (err) {
            lastErr = err;
            const msg = String(err?.message || err || "");
            const isFailover = isAccountAuthError(err)
              || /API (401|402|403|429)\b/i.test(msg)
              || /\b(rate.?limit|usage limit|session limit|weekly limit|limit reached|too many requests|hit your limit|insufficient_quota|credit balance|billing_error)\b/i.test(msg);
            // Another login only before any output: after it, the retry would repeat words already shown.
            if (req.signal?.aborted || wrote || !isFailover || i === candidates.length - 1) {
              const out = new Error(describeClaudeError(err), { cause: err });
              if (err?.status) out.status = err.status;
              throw out;
            }
            dirCooldowns.set(dir, Date.now() + 10 * 60_000);
            log?.("warn", "Claude Code login refused; trying next configured login", { dir, error: msg.slice(0, 200) });
            discardWarmed();
            initialUserPrefix = null;
          }
        }
        throw lastErr;
      }
      // Leaving explicit logins for the account router: the last explicit folder, and a worker or prefix made for it,
      // must not carry on into routed requests.
      if (activeConfigDir !== undefined) {
        activeConfigDir = undefined;
        discardWarmed();
        initialUserPrefix = null;
      }
      await Promise.all([ensureRelay(), accounts.ensure(req.model)]);
      stillOpen(); // closed while a login was being chosen: nothing is sent
      dropPrefixOfOtherLogin();
      // The last reserve check of this login failed: it is made again, on the critical path, before anything is sent.
      if (accounts.reserveUnverified) {
        reserveMove = null;
        const moved = await accounts.checkReserve(req.model);
        if (moved) { pendingNotice = moved; discardWarmed(); initialUserPrefix = null; req.onNotice?.(moved); }
        await accounts.ensure(req.model);
        stillOpen();
        dropPrefixOfOtherLogin();
      }
      // The reserve check runs beside the request (never on the critical path); a move applies to the next request.
      // Once a move away from the current login has started, requests wait for it: none goes out on the account it leaves.
      if (reserveMove) {
        const settled = accounts.moving ? await reserveMove : await Promise.race([reserveMove, Promise.resolve(PENDING)]);
        if (settled !== PENDING) {
          reserveMove = null;
          // A failed move from an account that is no longer the current one (a later selection replaced it) is
          // history, not a reason to refuse this request.
          if (settled.error && (!accounts.current?.id || accounts.current.id === settled.fromId)) throw settled.error;
          if (settled.value) { pendingNotice = settled.value; discardWarmed(); initialUserPrefix = null; req.onNotice?.(settled.value); }
          if (settled.value || settled.error) { await accounts.ensure(req.model); dropPrefixOfOtherLogin(); } // resolve again after a move
        }
      }
      if (!reserveMove) {
        const fromId = accounts.current?.id;
        reserveMove = accounts.checkReserve(req.model).then((value) => ({ value, fromId }), (error) => ({ error, fromId }));
      }
      for (let attempt = 0; ; attempt++) {
        stillOpen();
        let wrote = false;
        const onDelta = (d) => { wrote = true; req.onDelta?.(d); };
        const ranOn = accounts.current?.id;
        try {
          return await this._attempt({ ...req, onDelta });
        } catch (err) {
          if (req.signal?.aborted || wrote || attempt >= 3 || !accounts.enabled || !isAccountAuthError(err)) {
            const out = new Error(describeClaudeError(err), { cause: err });
            if (err?.status) out.status = err.status;
            if (err?.connectionLost) out.connectionLost = true;
            if (err?.providerReply) out.providerReply = true;
            throw out;
          }
          pendingNotice = await accounts.moveAfterFailure(req.model, err, ranOn);
          discardWarmed();
          initialUserPrefix = null; // re-capture the new login's static prefix
          req.onNotice?.(pendingNotice);
        }
      }
    },

    async _attempt({ systemPrompt, messages, tools, model, effort, signal, onDelta }) {
      signal?.throwIfAborted(); // stopped while a login was being chosen: the abort event has already passed
      lastModel = model;
      const key = configKey({ model, effort, systemPrompt, tools });
      let worker;
      if (warmed && !warmed.exited && lastConfigKey === key) {
        worker = warmed;
        warmed = null;
        clearTimeout(warmTimer);
        warmTimer = null;
      } else {
        discardWarmed();
        lastConfigKey = key;
        worker = spawnWorker({ model, effort, systemPrompt, tools });
      }

      let turn;
      try {
        const canonicalAnthropic = toAnthropicMessages(messages, { mapToolName, targetModel: model });
        turn = relay.beginTurn({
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
      } catch (err) {
        worker.kill();
        throw err;
      }

      activeWorker = worker;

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

        // Wait briefly for trailing stdout `result` (modelUsage.contextWindow) and `rate_limit_event` (billing guard).
        if ((!worker.resultSeen || !worker.rateLimitInfo) && !worker.exited) {
          await new Promise((resolve) => {
            const done = () => { clearTimeout(timer); worker.listeners.delete(onEvent); resolve(); };
            const timer = setTimeout(done, 250);
            timer.unref?.();
            const onEvent = (ev) => {
              if (worker.resultSeen && worker.rateLimitInfo) done();
              else if (ev?.type === "result" || ev?.type === "_exit") setTimeout(done, 10);
            };
            worker.listeners.add(onEvent);
            if (worker.exited) setTimeout(done, 5);
          });
        }
        // Only a routed worker has a router account; its usage is never attributed by what is selected now.
        if (worker.accountId) accounts.report(worker.rateLimitInfo, undefined, worker.accountId);
        if (worker.overageDetected && !allowCredits) {
          throw new Error(
            "Claude Code billing guard: account reported usage-credit overage (isUsingOverage=true). "
            + "Set GAUSS_CLAUDE_CODE_ALLOW_USAGE_CREDITS=1 only if you accept overage charges.",
          );
        }
        if (worker.contextWindow > 0) contextWindows.set(model, worker.contextWindow);
        const learned = contextWindows.get(model);
        if (learned) reply.usage = { ...(reply.usage || {}), contextWindow: learned };

        return reply;
      } finally {
        if (activeWorker === worker) {
          activeWorker = null;
          worker.kill();
        }
        // The CLI may die before its request settles; release the relay so the next turn can start.
        if (!turn.settled) relay?.finishTurn();
      }
    },

    async close() {
      closed = true;
      closeGeneration += 1;
      activeWorker?.kill();
      activeWorker = null;
      discardWarmed();
      // A relay still starting is closed too, once it is up: nothing may keep listening after close().
      const starting = relayStarting;
      if (relay) {
        await relay.close();
        relay = null;
      }
      if (starting) {
        const late = await starting.catch(() => null);
        if (late && late !== relay) await late.close().catch(() => {});
      }
      if (tempDir) {
        try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
        tempDir = "";
      }
    },
  };
}
