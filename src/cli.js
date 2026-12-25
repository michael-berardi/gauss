import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  configPath, isValidSessionId, loadConfig, packageVersion, readJsonSafe,
  requireRoute, routeRefusal, saveConfigPatch, sessionsRoot, trustDir,
} from "./config.js";
import { describeError } from "./errors.js";
import { FINISH_GUARD_MAX_PUSH_CAP, finishGuardSettings } from "./finish-guard.js";
import { SUPPORTED_PROVIDERS } from "./providers/names.js";

/**
 * Gauss CLI + drop-in compatibility flag parser for Claude Code (`gauss-claude`),
 * Antigravity (`gauss-agy`), and Pi/ParetoBench (`--mode json`).
 *
 * Everything a command needs beyond its flags is imported where it is used: `--version` and `gauss ctx` (which a model
 * runs in the middle of its work) should not load providers, the agent loop or the terminal UI.
 */

const STOP_SIGNALS = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 };

export function parseArgs(argv, { compatMode = "gauss" } = {}) {
  const opts = {
    compatMode,
    subcommand: "",
    subArgs: [],
    prompt: "",
    print: false,
    provider: "",
    model: "",
    effort: "",
    baseUrl: "",
    apiKeyEnv: "",
    cwd: process.cwd(),
    continueLast: false,
    resumeId: "",
    sessionId: "",
    persistSession: true,
    outputFormat: "text", // text | json | stream-json | pi-json
    inputFormat: "text",  // text | stream-json
    maxTurns: null,
    maxOutputTokens: null,
    contextWindow: null,
    bashTimeoutS: null,
    maxOutputChars: null,
    autoCompact: null,
    autoCompress: null,
    workspaceSnapshot: null,
    meter: null,
    finishGuard: null, // null = config/env default; false = --no-finish-guard; object = explicit opt-in
    finishGuardMaxPushes: null,
    bare: false,
    long: false,
    trustCwd: false,
    systemPrompt: "",
    appendSystemPrompt: "",
    printTimeoutS: 0,
    help: false,
    version: false,
  };

  if (argv[0] && ["ctx", "config", "trust", "doctor", "update", "sessions", "models", "usage", "login", "logout"].includes(argv[0])) {
    opts.subcommand = argv[0];
    opts.subArgs = argv.slice(1);
    return opts;
  }

  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    const nextNumber = () => { // anything but a positive number leaves the configured value in place
      const n = Number(next());
      return Number.isFinite(n) && n > 0 ? n : null;
    };
    switch (a) {
      case "-h":
      case "--help":
        opts.help = true;
        break;
      case "-v":
      case "--version":
        opts.version = true;
        break;
      case "-p":
      case "--print":
      case "--prompt":
        opts.print = true;
        if (argv[i + 1] && !argv[i + 1].startsWith("-")) {
          opts.prompt = next();
        }
        break;
      case "--provider":
        opts.provider = next() || "";
        break;
      case "-m":
      case "--model": {
        const val = next() || "";
        // Support `provider/model` shorthand if provider wasn't set explicitly
        const slash = val.indexOf("/");
        if (!opts.provider && slash > 0 && SUPPORTED_PROVIDERS.includes(val.slice(0, slash))) {
          opts.provider = val.slice(0, slash);
          opts.model = val.slice(slash + 1);
        } else {
          opts.model = val;
        }
        break;
      }
      case "--effort":
      case "--thinking":
        opts.effort = next() || "";
        break;
      case "--base-url":
      case "--api-base":
        opts.baseUrl = next() || "";
        break;
      case "--api-key-env":
        opts.apiKeyEnv = next() || "";
        break;
      case "--cwd":
      case "-C":
        opts.cwd = resolve(next() || process.cwd());
        break;
      case "-c":
      case "--continue":
        opts.continueLast = true;
        break;
      case "-r":
      case "--resume":
      case "--conversation":
        opts.resumeId = next() || "";
        break;
      case "--session-id":
        opts.sessionId = next() || "";
        break;
      case "--no-session":
      case "--no-session-persistence":
        opts.persistSession = false;
        break;
      case "--output-format":
        opts.outputFormat = next() || "text";
        break;
      case "--input-format":
        opts.inputFormat = next() || "text";
        break;
      case "--mode": {
        const m = next() || "";
        if (m === "json") opts.outputFormat = "pi-json";
        // Antigravity execution modes (accept-edits, auto, plan) accepted for drop-in compat
        break;
      }
      case "--max-turns":
        opts.maxTurns = nextNumber();
        break;
      case "--max-output-tokens":
        opts.maxOutputTokens = nextNumber();
        break;
      case "--context-window":
        opts.contextWindow = nextNumber();
        break;
      case "--timeout":
      case "--bash-timeout":
        opts.bashTimeoutS = nextNumber();
        break;
      case "--print-timeout": {
        const raw = next() || "0";
        const m = /^(\d+)(s|m)?$/.exec(raw);
        opts.printTimeoutS = m ? Number(m[1]) * (m[2] === "m" ? 60 : 1) : 0;
        break;
      }
      case "--max-output-chars":
        opts.maxOutputChars = nextNumber();
        break;
      case "--auto-compact":
        opts.autoCompact = true;
        break;
      case "--no-auto-compress":
        opts.autoCompress = false;
        break;
      case "--auto-compress":
        opts.autoCompress = true;
        break;
      case "--no-snapshot":
        opts.workspaceSnapshot = false;
        break;
      case "--no-meter":
        opts.meter = false;
        break;
      case "--no-finish-guard":
        opts.finishGuard = false;
        break;
      case "--finish-guard":
        opts.finishGuard = { enabled: true };
        break;
      case "--finish-guard-max-pushes": {
        const n = Number(next()?.trim() || NaN); // 0 is a value here: no pushes
        opts.finishGuardMaxPushes = Number.isInteger(n) && n >= 0 ? Math.min(n, FINISH_GUARD_MAX_PUSH_CAP) : null;
        break;
      }
      case "--bare":
      case "--no-context-files":
        opts.bare = true;
        break;
      case "--long":
        opts.long = true;
        break;
      case "--trust-cwd":
        opts.trustCwd = true;
        break;
      case "--system-prompt":
        opts.systemPrompt = next() || "";
        break;
      case "--system-prompt-file": {
        const p = next();
        if (p) opts.systemPrompt = readFileSync(p, "utf8");
        break;
      }
      case "--append-system-prompt":
        opts.appendSystemPrompt = next() || "";
        break;
      case "--append-system-prompt-file": {
        const p = next();
        if (p) opts.appendSystemPrompt = readFileSync(p, "utf8");
        break;
      }
      // Drop-in Claude Code / Antigravity / Pi compatibility flags accepted cleanly
      case "--setting-sources":
      case "--permission-mode":
      case "--allowedTools":
      case "--allowed-tools":
      case "--tools":
      case "--add-dir":
      case "--mcp-config":
      case "--settings":
      case "--agent":
      case "--json-schema":
        next();
        break;
      case "--disable-slash-commands":
      case "--strict-mcp-config":
      case "--no-chrome":
      case "--no-skills":
      case "--no-mcp":
      case "--no-prompt-templates":
      case "--offline":
      case "--verbose":
      case "--dangerously-skip-permissions":
      case "-ne":
        break;
      default:
        if (a.startsWith("--session-id=")) opts.sessionId = a.slice("--session-id=".length);
        else if (!a.startsWith("-")) positional.push(a);
        break;
    }
  }

  if (!opts.prompt && positional.length > 0) {
    opts.prompt = positional.join(" ");
  }

  // Compatibility shim defaults: `gauss-claude` implies provider=claude-code; `gauss-agy` implies provider=agy
  if (!opts.provider) {
    if (compatMode === "claude") opts.provider = "claude-code";
    else if (compatMode === "agy") opts.provider = "agy";
  }

  return opts;
}

function printHelp() {
  process.stdout.write(`gauss ${packageVersion()} — minimal coding-agent harness

Usage:
  gauss --provider <provider> --model <model> [options]
  gauss -p "<prompt>" --provider <provider> --model <model> [options]
  gauss-claude -p "<prompt>" --model <model> [claude-compatible flags]
  gauss-agy    -p "<prompt>" --model <model> [agy-compatible flags]

Providers:
  anthropic     Direct Anthropic Messages API (ANTHROPIC_API_KEY)
  openai        OpenAI Responses API (OPENAI_API_KEY)
  openai-chat   Any OpenAI-compatible Chat Completions API (--base-url, --api-key-env)
  gemini        Direct Google Gemini API (GEMINI_API_KEY)
  claude-code   Claude Code subscription shim (uses local \`claude\` CLI login)
  agy           Antigravity CLI shim (uses local \`agy\` ACP MCP bridge or headless)

Options:
  -p, --print [prompt]        Run non-interactively and print final reply
  --provider <name>           Model provider (no built-in default)
  -m, --model <id>            Model id (or <provider>/<id>)
  --effort <level>            Reasoning effort (low|medium|high|xhigh|max)
  --base-url <url>            Custom API base URL (for openai-chat/openai/anthropic)
  --api-key-env <VAR>         Env var holding API key
  -c, --continue              Continue latest session for current directory
  -r, --resume <id>           Resume session by ID
  --session-id <id>           Pin a specific session ID (UUID or ASCII identifier)
  --no-session                Do not persist session metadata
  --output-format <fmt>       text | json (Claude) | stream-json | pi-json (--mode json)
  --max-turns <N>             Maximum agent steps per turn (default: no limit in interactive sessions, 500 with -p)
  --auto-compact              Enable automatic zero-cost deterministic compaction
  --no-auto-compress          Disable automatic UltraCompress on unrelated topic shifts
  --no-snapshot               Disable turn-1 workspace directory header
  --no-meter                  Disable per-turn context/cost meter line
  --no-finish-guard           Let a turn end with work still open (also GAUSS_FINISH_GUARD=0)
  --finish-guard              Turn the finish guard on when the config file turns it off
  --finish-guard-max-pushes <N>  Finish-guard pushes per prompt (default 3, at most 20)
  --bare                      Ignore workspace AGENTS.md / CLAUDE.md / skills
  --trust-cwd                 Allow workspace context files for this run

Subcommands:
  gauss ctx stat|prune|compact|recall|drop   Inspect, UltraCompress, recall, or prune $GAUSS_TRANSCRIPT
  gauss config get|set|path   Manage ~/.config/gauss/config.json
  gauss trust [dir]           Trust a directory for AGENTS.md / CLAUDE.md / skills
  gauss doctor                Check local runtime and Claude Code / Antigravity shims
  gauss login                 Sign in with ChatGPT (GPT models on your ChatGPT plan; shared with Steak Pi)
  gauss logout                Sign out of ChatGPT (removes only the saved ChatGPT OAuth credential)
  gauss models [--json]       List the models the local agy login offers (base model + effort)
  gauss usage [--json]        Show the Gemini subscription usage meter from \`agy usage\`
  gauss update [flags]        Check, install, skip, rollback, or toggle auto-updates
  gauss sessions              List saved sessions
`);
}

function findLatestSessionForCwd(cwd, env = process.env) {
  const root = sessionsRoot(env);
  try {
    const dirs = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory());
    let best = null;
    let bestTime = 0;
    for (const d of dirs) {
      if (!isValidSessionId(d.name)) continue;
      const meta = readJsonSafe(join(root, d.name, "meta.json"), null);
      if (meta && resolve(meta.cwd || "") === resolve(cwd)) {
        const tr = readJsonSafe(join(root, d.name, "transcript.json"), null)
          || readJsonSafe(join(root, d.name, "transcript.last_good.json"), null);
        const msgs = Array.isArray(tr) ? tr : Array.isArray(tr?.messages) ? tr.messages : [];
        if (msgs.length === 0) continue;
        const isoMs = typeof meta.updatedAt === "string" ? Date.parse(meta.updatedAt) : NaN;
        const numMs = Number(meta.updatedAtMs);
        const t = (Number.isFinite(isoMs) && isoMs > 0 ? isoMs : 0)
          || (Number.isFinite(numMs) && numMs > 0 ? numMs : 0)
          || statSync(join(root, d.name)).mtimeMs;
        if (t > bestTime) {
          bestTime = t;
          best = d.name;
        }
      }
    }
    return best;
  } catch {
    return null;
  }
}

async function runSubcommand(sub, args, env = process.env) {
  if (sub === "ctx") {
    const { runContextCli } = await import("./context-cli.js");
    const res = runContextCli(args, env);
    process.stdout.write(`${res.output}\n`);
    return res.exitCode;
  }
  if (sub === "trust") {
    const target = resolve(args[0] || process.cwd());
    trustDir(target, env);
    process.stdout.write(`trusted: ${target}\n`);
    return 0;
  }
  if (sub === "config") {
    const action = args[0] || "get";
    if (action === "path") {
      process.stdout.write(`${configPath(env)}\n`);
      return 0;
    }
    if (action === "set" && args[1] && args[2] !== undefined) {
      const key = args[1];
      let val = args[2];
      if (val === "true") val = true;
      else if (val === "false") val = false;
      else if (/^\d+$/.test(val)) val = Number(val);
      saveConfigPatch({ [key]: val }, env);
      process.stdout.write(`set ${key}=${JSON.stringify(val)}\n`);
      return 0;
    }
    process.stdout.write(`${JSON.stringify(loadConfig(env), null, 2)}\n`);
    return 0;
  }
  if (sub === "sessions") {
    const root = sessionsRoot(env);
    try {
      const dirs = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => {
        const meta = readJsonSafe(join(root, d.name, "meta.json"), {});
        const isoMs = typeof meta.updatedAt === "string" ? Date.parse(meta.updatedAt) : NaN;
        const numMs = Number(meta.updatedAtMs);
        const t = (Number.isFinite(isoMs) && isoMs > 0 ? isoMs : 0)
          || (Number.isFinite(numMs) && numMs > 0 ? numMs : 0)
          || (() => { try { return statSync(join(root, d.name)).mtimeMs; } catch { return 0; } })();
        return { name: d.name, meta, t };
      }).sort((a, b) => (b.t - a.t) || b.name.localeCompare(a.name));
      for (const d of dirs.slice(0, 30)) {
        process.stdout.write(`${d.name}  ${d.meta.provider || "-"}/${d.meta.model || "-"}  ${d.meta.cwd || "-"}\n`);
      }
    } catch { /* none */ }
    return 0;
  }
  if (sub === "login") {
    const { loginChatGpt } = await import("./providers/chatgpt-auth.js");
    const { gaussConfigDir } = await import("./config.js");
    const { spawn } = await import("node:child_process");
    try {
      await loginChatGpt({
        env,
        configDir: gaussConfigDir(env),
        notify: (url) => {
          if (process.platform === "darwin") { try { spawn("open", [url], { stdio: "ignore", detached: true }).unref(); } catch { /* printed below */ } }
          process.stdout.write(`Sign in with ChatGPT in your browser. If it did not open, visit:\n${url}\n`);
        },
      });
    } catch (err) {
      process.stderr.write(`gauss login: ${String(err?.message || err)}\n`);
      return 1;
    }
    process.stdout.write("Signed in with ChatGPT. Use --provider openai --model <model>, or /model in a session.\n");
    return 0;
  }
  if (sub === "logout") {
    const { logoutChatGpt } = await import("./providers/chatgpt-auth.js");
    try {
      const removed = await logoutChatGpt({ env });
      process.stdout.write(removed ? "Signed out of ChatGPT.\n" : "Not signed in to ChatGPT.\n");
      return 0;
    } catch (err) {
      process.stderr.write(`gauss logout: ${String(err?.message || err)}\n`);
      return 1;
    }
  }
  if (sub === "models") {
    const { listAgyModelCatalog, groupAgyModels } = await import("./providers/agy/index.js");
    const command = env.GAUSS_AGY_BIN || "agy";
    let catalog;
    try {
      catalog = listAgyModelCatalog({ command, env });
    } catch (err) {
      process.stderr.write(`agy models unavailable: ${String(err?.message || err).split("\n")[0]}\n`);
      return 1;
    }
    const groups = groupAgyModels(catalog);
    if (args.includes("--json")) {
      process.stdout.write(`${JSON.stringify({ provider: "agy", groups, models: catalog }, null, 2)}\n`);
      return 0;
    }
    const width = Math.max(...groups.map((g) => g.name.length), 0);
    const lines = ["agy (Antigravity / Gemini subscription):"];
    for (const g of groups) lines.push(`  ${g.name.padEnd(width)}  ${g.efforts.length ? g.efforts.join(", ") : "-"}`);
    process.stdout.write(`${lines.join("\n")}\n`);
    return 0;
  }
  if (sub === "usage") {
    const { readAgyUsage, formatAgyUsageMeters } = await import("./providers/agy/index.js");
    const command = env.GAUSS_AGY_BIN || "agy";
    let usage;
    try {
      usage = readAgyUsage({ command, env });
    } catch (err) {
      process.stderr.write(`agy usage unavailable: ${String(err?.message || err).split("\n")[0]}\n`);
      return 1;
    }
    if (args.includes("--json")) {
      process.stdout.write(`${JSON.stringify(usage, null, 2)}\n`);
      return 0;
    }
    const lines = formatAgyUsageMeters(usage.meters);
    process.stdout.write(`${lines.length ? lines.join("\n") : "no usage buckets reported"}\n`);
    return 0;
  }
  if (sub === "doctor") {
    const [{ checkClaudeAuth }, { listAgyModelCatalog, groupAgyModels, readAgyUsage, formatAgyUsageMeters }] = await Promise.all([
      import("./providers/claude-code/index.js"), import("./providers/agy/index.js"),
    ]);
    const cfg = loadConfig(env);
    const cc = await claudeDoctorStatus({ checkClaudeAuth, command: env.GAUSS_CLAUDE_CODE_COMMAND || "claude", env });
    const openaiStatus = await openaiDoctorStatus(env);
    const agyCommand = env.GAUSS_AGY_BIN || "agy";
    let agyStatus = "not found";
    try {
      const groups = groupAgyModels(listAgyModelCatalog({ command: agyCommand, env }));
      const viaGemini = groups.filter((g) => g.viaGemini).length;
      agyStatus = `ok (${groups.length} model(s)${viaGemini ? `, ${viaGemini} Claude via Gemini` : ""})`;
    } catch (err) {
      agyStatus = `unavailable (${String(err?.message || err).split("\n")[0]})`;
    }
    let agyUsageLines = [];
    try {
      agyUsageLines = formatAgyUsageMeters(readAgyUsage({ command: agyCommand, env }).meters, { bar: false });
    } catch (err) {
      agyUsageLines = [`unavailable (${String(err?.message || err).split("\n")[0]})`];
    }
    process.stdout.write([
      `gauss ${packageVersion()} (node ${process.version})`,
      `config:      ${configPath(env)}`,
      `route:       ${cfg.provider || "(unset)"} / ${cfg.model || "(unset)"}`,
      `claude-code: ${cc.ok ? `ok${cc.via ? ` (${cc.via})` : ""}` : `unavailable (${cc.detail.split("\n")[0]})`}`,
      `openai:      ${openaiStatus}`,
      `agy:         ${agyStatus}`,
      ...agyUsageLines.map((line, i) => `${i === 0 ? "agy usage:  " : "            "} ${line}`),
    ].join("\n") + "\n");
    return 0;
  }
  if (sub === "update") {
    const { checkForUpdate, setAutoUpdate, setSkippedVersion } = await import("./updates.js");
    const { installKind, installRelease, pendingAutoUpdate, rollback } = await import("./update-install.js");
    const kind = installKind(env);
    if (args[0] === "--auto" && args.length <= 2) {
      const mode = args[1] || "status";
      if (!["on", "off", "status"].includes(mode)) throw new Error("Expected --auto on|off|status");
      if (mode === "on") {
        if (kind !== "direct") throw new Error("Automatic updates require a direct Gauss installation.");
        setAutoUpdate(true, env);
        process.stdout.write("automatic updates: on\n");
        return 0;
      }
      if (mode === "off") {
        setAutoUpdate(false, env);
        process.stdout.write("automatic updates: off\n");
        return 0;
      }
      const cfg = loadConfig(env);
      const enabled = cfg.updates?.auto === true && kind === "direct";
      const pending = enabled ? pendingAutoUpdate(env) : null;
      const suffix = pending ? ` (pending ${pending.latest} — ${pending.reason})` : "";
      process.stdout.write(`automatic updates: ${enabled ? "on" : "off"}${suffix}\n`);
      return 0;
    }
    if (args.length && (args.length !== 1 || !["--check", "--skip", "--rollback"].includes(args[0]))) {
      throw new Error("Usage: gauss update [--check|--skip|--rollback|--auto on|off|status]");
    }
    if (args[0] === "--rollback") {
      rollback(env);
      process.stdout.write("rolled back to previous version\n");
      return 0;
    }
    const res = await checkForUpdate({ force: true, env });
    if (!res.ok) {
      process.stderr.write(`update check failed: ${res.error}\n`);
      return 1;
    }
    if (args.includes("--skip")) {
      if (!res.available) {
        process.stderr.write("No newer release found to skip.\n");
        return 1;
      }
      setSkippedVersion(res.latest, env);
      process.stdout.write(`skipped version ${res.latest}\n`);
      return 0;
    }
    if (args.includes("--check")) {
      if (res.available) {
        process.stdout.write(`update available: ${res.current} -> ${res.latest}\n`);
        return 10;
      }
      process.stdout.write(`up to date (${res.current})\n`);
      return 0;
    }
    if (!res.available) {
      process.stdout.write(`gauss ${res.current} is already up to date.\n`);
      return 0;
    }
    process.stdout.write(`gauss ${res.current} -> ${res.latest}\n`);
    if (res.notes) process.stdout.write(`${res.notes.split("\n").slice(0, 6).join("\n").replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "")}\n`);
    if (!["direct", "npm", "brew"].includes(kind)) throw new Error("Update this checkout or managed package using its original installation method.");
    if (kind !== "direct") process.stdout.write(`Using ${kind} to update Gauss.\n`);
    const tty = process.stdin.isTTY && process.stdout.isTTY && process.stderr.isTTY;
    const input = tty && (await import("node:readline")).createInterface({ input: process.stdin, terminal: false });
    const lines = input && input[Symbol.asyncIterator]();
    async function confirm(prompt, defaultYes) {
      process.stdout.write(prompt);
      const { value, done } = await lines.next();
      return !done && (/^y(es)?$/i.test(value.trim()) || (defaultYes && !value.trim()));
    }
    try {
      if (tty && !await confirm(`Install ${res.latest} now? [Y/n] `, true)) return 0;
      await installRelease(res, env);
      process.stdout.write("Gauss updated for the next launch.\n");
      if (tty && kind === "direct" && loadConfig(env).updates.auto === undefined) {
        setAutoUpdate(await confirm("Install future updates automatically? [y/N] ", false), env);
      }
      return 0;
    } finally {
      if (input) input.close();
    }
  }
  return 2;
}

async function readStdinAll() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Steps per turn. An interactive session works until the task is done (Esc stops it), like other coding agents: a
 * step cap that ends a long task mid-way and waits for "continue" applies only when one is set (--max-turns,
 * GAUSS_MAX_TURNS, config maxTurns), and to unattended runs (-p, JSON or RPC input/output).
 */
export function effectiveMaxTurns(opts, cfg) {
  if (opts.maxTurns != null) return opts.maxTurns;
  const interactive = !opts.print && !opts.prompt && opts.outputFormat === "text" && opts.inputFormat === "text";
  return cfg.explicitMaxTurns || !interactive ? cfg.maxTurns : Infinity;
}

export async function runCli(argv, { compatMode = "gauss", env = process.env } = {}) {
  const opts = parseArgs(argv, { compatMode });
  if (opts.version) {
    process.stdout.write(`${packageVersion()}\n`);
    return 0;
  }
  if (opts.help) {
    printHelp();
    return 0;
  }
  if (opts.subcommand) {
    return await runSubcommand(opts.subcommand, opts.subArgs, env);
  }

  // Before the session starts, so a refused route causes no request and no child process.
  const route = loadConfig(env);
  const refusal = routeRefusal(opts.provider || route.provider, opts.model || route.model, env);
  if (refusal) throw new Error(refusal);

  // Protect provider loading and session initialization as well as the turn.
  const { retryPendingAutoUpdate, startSession } = await import("./update-install.js");
  const endSession = await startSession(env);
  const exitState = { updateHandled: false };
  try {
    return await runSession(opts, env, endSession, exitState);
  } finally {
    try {
      const { reapProcessGroups } = await import("./tool-bash.js");
      await reapProcessGroups(undefined, { env });
    } catch { /* best-effort orphan cleanup */ }
    endSession();
    if (!exitState.updateHandled) {
      await retryPendingAutoUpdate(env).catch(() => {});
    }
  }
}

async function runSession(opts, env, endSession, exitState = {}) {
  const [
    { GaussAgent, newSessionId },
    { createProvider },
    { loadWorkspaceContext },
    { emitStreamJsonEvent, formatClaudeJson, formatPiAgentEnd },
    { checkForUpdate, formatUpdateNotice, isStrictlyNewer, recordNoticeShown, shouldCheckAutomatically, shouldShowNotice, updateCacheFile },
    { installKind, pruneRollback, queueAutoUpdate },
    { resolveModelContextWindow },
  ] = await Promise.all([
    import("./agent.js"), import("./providers/index.js"), import("./compat/workspace.js"), import("./compat/formats.js"), import("./updates.js"), import("./update-install.js"), import("./model-context.js"),
  ]);

  pruneRollback(env);

  const cfg = loadConfig(env);
  const resolvedProvider = opts.provider || cfg.provider;
  const resolvedModel = opts.model || cfg.model;
  const resolvedEffort = opts.effort || cfg.effort;
  const resolvedBaseUrl = opts.baseUrl || cfg.baseUrl;
  const resolvedWindow = resolveModelContextWindow({
    provider: resolvedProvider,
    long: Boolean(opts.long),
    model: resolvedModel,
    effort: resolvedEffort,
    baseUrl: resolvedBaseUrl,
    explicit: opts.contextWindow,
    config: cfg,
    env,
  });
  // CLI flags override config; the env opt-out (GAUSS_FINISH_GUARD=0|...) still wins last.
  const finishGuard = (() => {
    const base = { ...(cfg.finishGuard || {}) };
    if (opts.finishGuard === false) base.enabled = false;
    else if (opts.finishGuard && typeof opts.finishGuard === "object") Object.assign(base, opts.finishGuard);
    if (opts.finishGuardMaxPushes != null) base.maxPushes = opts.finishGuardMaxPushes;
    return finishGuardSettings(base, env);
  })();
  const resolved = {
    provider: resolvedProvider,
    model: resolvedModel,
    effort: resolvedEffort,
    baseUrl: resolvedBaseUrl,
    apiKeyEnv: opts.apiKeyEnv || cfg.apiKeyEnv,
    maxTurns: effectiveMaxTurns(opts, cfg),
    maxOutputTokens: opts.maxOutputTokens ?? cfg.maxOutputTokens,
    contextWindow: resolvedWindow.contextWindow,
    explicitContextWindow: resolvedWindow.explicit,
    bashTimeoutS: opts.bashTimeoutS ?? cfg.bashTimeoutS,
    maxOutputChars: opts.maxOutputChars ?? cfg.maxOutputChars,
    maxParallelTools: cfg.maxParallelTools,
    maxRetries: cfg.maxRetries,
    autoCompact: opts.autoCompact ?? cfg.autoCompact,
    autoCompress: opts.autoCompress === null ? cfg.autoCompress : { ...(cfg.autoCompress || {}), enabled: opts.autoCompress },
    workspaceSnapshot: opts.workspaceSnapshot ?? cfg.workspaceSnapshot,
    meter: opts.meter ?? cfg.meter,
    finishGuard,
    config: cfg,
  };

  requireRoute(resolved);

  const providerOpts = { env, maxRetries: resolved.maxRetries };
  if (resolved.baseUrl) providerOpts.baseUrl = resolved.baseUrl;
  if (resolved.apiKeyEnv) providerOpts.apiKeyEnv = resolved.apiKeyEnv;
  const provider = createProvider(resolved.provider, providerOpts);

  let sessionId = opts.resumeId || "";
  if (sessionId && !isValidSessionId(sessionId)) {
    throw new Error(`Invalid --resume "${sessionId}": use ASCII letters, digits, '.', '_' or '-' (no path separators or '..').`);
  }
  if (!sessionId && opts.continueLast) {
    sessionId = findLatestSessionForCwd(opts.cwd, env) || "";
  }
  const resuming = Boolean(sessionId);
  const pinnedSessionId = Boolean(!sessionId && opts.sessionId);
  if (!sessionId && opts.sessionId) {
    if (!isValidSessionId(opts.sessionId)) {
      throw new Error(`Invalid --session-id "${opts.sessionId}": use ASCII letters, digits, '.', '_' or '-' (no path separators or '..').`);
    }
    sessionId = opts.sessionId;
  }
  if (!sessionId) sessionId = newSessionId();
  const isInteractiveSession = !opts.print && !opts.prompt && opts.outputFormat === "text" && opts.inputFormat === "text";
  const lazyPersist = isInteractiveSession && !resuming && !pinnedSessionId && opts.persistSession;

  const extraContext = loadWorkspaceContext(opts.cwd, {
    allowUntrusted: opts.trustCwd,
    bare: opts.bare,
    env,
  });

  const agent = new GaussAgent({
    provider,
    model: resolved.model,
    effort: resolved.effort,
    cwd: opts.cwd,
    sessionId,
    persistSession: opts.persistSession,
    lazyPersist,
    systemPrompt: opts.systemPrompt || undefined,
    appendPrompt: opts.appendSystemPrompt || undefined,
    extraContext,
    maxTurns: resolved.maxTurns,
    maxOutputTokens: resolved.maxOutputTokens,
    contextWindow: resolved.contextWindow,
    explicitContextWindow: resolved.explicitContextWindow,
    bashTimeoutS: resolved.bashTimeoutS,
    maxOutputChars: resolved.maxOutputChars,
    maxParallelTools: resolved.maxParallelTools,
    autoCompact: resolved.autoCompact,
    autoCompress: resolved.autoCompress,
    workspaceSnapshot: resolved.workspaceSnapshot,
    meter: resolved.meter,
    finishGuard: resolved.finishGuard,
    rates: cfg.rates,
    env,
    onEvent(ev) {
      if (opts.outputFormat === "stream-json") {
        emitStreamJsonEvent((s) => process.stdout.write(s), ev);
      }
    },
  });

  if (resuming) agent.loadSession();

  // Best-effort disk cleanup of long-inactive sessions and stale temporary folders: off the start-up path, at most once
  // every 6 hours, never with --no-session, never the current session or one a live process still owns.
  if (opts.persistSession) {
    try {
      const { scheduleSessionGc } = await import("./session-gc.js");
      scheduleSessionGc({ env, currentSessionDir: () => agent.sessionDir, persistSession: true });
    } catch { /* cleanup is optional */ }
  }

  const runningVersion = packageVersion();
  // Headless print mode
  if (opts.print || opts.prompt) {
    const code = await runHeadless();
    if (code === 0) pruneRollback(env, runningVersion);
    return code;
  }

  async function runHeadless() {
    let promptText = opts.prompt;
    if (!promptText && !process.stdin.isTTY) {
      const stdinText = (await readStdinAll()).trim();
      if (opts.inputFormat === "stream-json" && stdinText) {
        // Parse NDJSON user frames (Antigravity / Claude Code stream-json stdin compat)
        const parts = [];
        for (const line of stdinText.split(/\r?\n/)) {
          try {
            const ev = JSON.parse(line);
            const content = ev?.message?.content;
            if (typeof content === "string") parts.push(content);
            else if (Array.isArray(content)) {
              for (const b of content) if (b?.type === "text" && b.text) parts.push(b.text);
            }
          } catch { /* ignore */ }
        }
        promptText = parts.join("\n").trim();
      } else {
        promptText = stdinText;
      }
    }
    if (!promptText) {
      process.stderr.write("error: no prompt provided\n");
      await agent.close();
      return 2;
    }

    const controller = new AbortController();
    let timer = null;
    if (opts.printTimeoutS > 0) {
      timer = setTimeout(() => controller.abort(new Error(`Timed out after ${opts.printTimeoutS}s`)), opts.printTimeoutS * 1000);
      timer.unref?.();
    }

    // Commands run in their own process groups, which a Ctrl-C in the terminal never reaches: stop the turn, and it stops them.
    let stopped = "";
    let forced = 0;
    const onStop = async (sig) => {
      if (stopped) {
        // A second stop quits at once, except while a sign-in renewal is in flight: that is finished and saved first
        // (a third stop quits regardless), or the spent token would sign every tool out.
        forced += 1;
        const code = 128 + (STOP_SIGNALS[sig] ?? 13);
        if (forced === 1) {
          const auth = await import("./providers/chatgpt-auth.js");
          if (auth.renewalsPending()) {
            process.stderr.write("gauss: finishing a sign-in renewal before quitting (stop again to quit anyway)\n");
            await auth.settleRenewals();
          }
        }
        try {
          const { reapProcessGroupsSync } = await import("./tool-bash.js");
          reapProcessGroupsSync(undefined, { env });
        } catch { /* best-effort */ }
        process.exit(code);
      }
      stopped = sig;
      controller.abort(new Error(`stopped by ${sig}`));
    };
    for (const sig of Object.keys(STOP_SIGNALS)) process.on(sig, onStop);
    // Nobody reads the answer any more (`| head`): working on would only spend tokens.
    const onReaderGone = () => { if (!stopped) onStop("SIGPIPE"); };
    process.stdout.on("error", onReaderGone);

    try {
      const result = await agent.runTurn(promptText, { signal: controller.signal });
      if (opts.outputFormat === "json") {
        process.stdout.write(`${formatClaudeJson(result)}\n`);
      } else if (opts.outputFormat === "pi-json") {
        process.stdout.write(`${formatPiAgentEnd(result)}\n`);
      } else if (opts.outputFormat === "stream-json") {
        process.stdout.write(`${formatClaudeJson(result)}\n`);
      } else {
        process.stdout.write(`${result.text}\n`);
      }
      return 0;
    } catch (err) {
      if (!stopped) throw err;
      process.stderr.write(`gauss: ${err?.message || err}\n`);
      return 128 + (STOP_SIGNALS[stopped] ?? 13);
    } finally {
      process.stdout.off("error", onReaderGone);
      clearTimeout(timer);
      await agent.close();
      for (const sig of Object.keys(STOP_SIGNALS)) process.off(sig, onStop);
    }
  }

  // Interactive REPL + non-blocking background update check
  const jsonOutput = opts.outputFormat !== "text";
  let updateNoticePromise = null;
  if (shouldCheckAutomatically({ env, headless: false, jsonOutput })) {
    updateNoticePromise = checkForUpdate({ env }).catch(() => null);
  }

  const { runInteractive } = await import("./interactive.js");
  const sessionOutcome = await runInteractive({ agent, opts: resolved, env, updateCheck: updateNoticePromise });
  pruneRollback(env, runningVersion);
  if (sessionOutcome?.runUpdate) {
    exitState.updateHandled = true;
    endSession(); // Release before installing the update in the same terminal.
    return await runSubcommand("update", sessionOutcome.updateArgs || [], env);
  }
  if (updateNoticePromise && !sessionOutcome?.suppressExitNotice) {
    endSession(); // Release before dispatching the detached installer.
    const upd = await Promise.race([updateNoticePromise, new Promise((r) => setTimeout(() => r(null), 500))]);
    const cached = readJsonSafe(updateCacheFile(env), {});
    const cachedFailed = Boolean(cached?.error);
    const cachedLatest = !cachedFailed && typeof cached?.latest === "string" ? cached.latest : "";
    const target = cachedFailed
      ? null
      : (cachedLatest && isStrictlyNewer(cachedLatest, runningVersion) && (!upd?.latest || isStrictlyNewer(cachedLatest, upd.latest))
        ? { ok: true, available: true, current: runningVersion, latest: cachedLatest }
        : upd);
    if (target?.ok && target.available) {
      const queued = await queueAutoUpdate(target, env);
      if (queued) exitState.updateHandled = true;
      else if (shouldShowNotice({ latest: target.latest, env })) {
        recordNoticeShown(target.latest, { env });
        process.stderr.write(`\n${formatUpdateNotice({ latest: target.latest, current: target.current, installKind: installKind(env) })}\n`);
      }
    }
  }
  return 0;
}

/** Run the CLI as this process: report errors, deliver everything printed, then exit. */
export async function runMain(argv, { name = "gauss", compatMode = "gauss" } = {}) {
  process.stdout.on("error", () => {}); // a reader that went away (`| head`) must not crash a turn half way
  let code = 1;
  try {
    code = await runCli(argv, { compatMode });
  } catch (err) {
    process.stderr.write(`${name}: ${describeError(err)}\n`);
  }
  // Output to a pipe is written in the background: exiting at once would cut off whatever the reader has not taken yet.
  await new Promise((done) => process.stdout.write("", done));
  // A sign-in renewal still in flight (a background worker's, say) is finished and saved before exiting. The session's
  // own stop handlers are gone by now: until it is saved, a first stop only says so, and a second quits regardless.
  try {
    const auth = await import("./providers/chatgpt-auth.js");
    if (auth.renewalsPending()) {
      let stops = 0;
      const onStop = () => {
        stops += 1;
        if (stops === 1) process.stderr.write(`${name}: finishing a sign-in renewal before quitting (stop again to quit anyway)\n`);
        else process.exit(code);
      };
      const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
      for (const sig of signals) process.on(sig, onStop);
      try { await auth.settleRenewals(); } finally { for (const sig of signals) process.off(sig, onStop); }
    }
  } catch { /* nothing to wait for */ }
  process.exit(code);
}

/** `claude auth status` exits 0 also when signed out: only an affirmative answer counts ("loggedIn": true). */
export function claudeLoggedIn(res) {
  if (!res?.ok) return false;
  const text = String(res.detail || "").trim();
  try { return JSON.parse(text)?.loggedIn === true; } catch { /* older CLIs print text */ }
  // Text answers: only the documented affirmative line ("Logged in as …" / "Logged in using …") counts.
  return /^\s*logged in (?:as|using|with|via)\b/im.test(text) && !/\bnot (?:currently )?logged in\b|logged in:\s*(?:false|no)\b/i.test(text);
}

/**
 * The default Claude login, else the logins the local account router hands out (as sessions use them), so doctor
 * does not call a working routed setup unavailable.
 */
async function claudeDoctorStatus({ checkClaudeAuth, command, env }) {
  // The login Gauss itself would use: a pinned folder first (GAUSS_CLAUDE_CODE_CONFIG_DIR, as the provider reads it).
  const pinned = String(env.GAUSS_CLAUDE_CODE_CONFIG_DIR || "").trim();
  const own = checkClaudeAuth({ command, env: pinned ? { ...env, CLAUDE_CONFIG_DIR: pinned } : env });
  if (claudeLoggedIn(own)) return { ok: true, detail: own.detail };
  try {
    const { accountRouterPath, createRouterCall } = await import("./providers/claude-code/accounts.js");
    const router = createRouterCall(accountRouterPath(env), { timeoutMs: 10_000, env });
    const status = router ? await router(["status"]) : null;
    const accounts = Array.isArray(status?.providers?.claude?.accounts) ? status.providers.claude.accounts : [];
    const signedIn = [];
    for (const a of accounts) {
      const dir = a?.launchEnv?.set?.CLAUDE_CONFIG_DIR || a?.configDir;
      if (typeof dir !== "string" || !dir.startsWith("/")) continue;
      if (claudeLoggedIn(checkClaudeAuth({ command, env: { ...env, CLAUDE_CONFIG_DIR: dir } }))) signedIn.push(a.label || a.id);
    }
    if (signedIn.length) return { ok: true, via: `account router: ${signedIn.join(", ")}` };
  } catch { /* report the default login's state */ }
  const detail = !own.ok ? own.detail : /^\s*\{/.test(String(own.detail || "")) ? "not signed in" : "sign-in state unknown";
  return { ok: false, detail };
}

async function openaiDoctorStatus(env) {
  const ways = [];
  if (env.OPENAI_API_KEY) ways.push("OPENAI_API_KEY");
  try {
    const { readChatGptCredential } = await import("./providers/chatgpt-auth.js");
    if (readChatGptCredential(env)) ways.push("ChatGPT sign-in");
  } catch { /* unreadable store */ }
  try {
    const { findCodexAuthFile } = await import("./providers/codex-auth.js");
    const file = await findCodexAuthFile({ env });
    if (file) ways.push(`Codex sign-in (${file.replace(env.HOME || "\u0000", "~")})`);
  } catch { /* router unavailable */ }
  return ways.length ? `ok (${ways.join(", ")})` : "no key or sign-in (`gauss login`, or set OPENAI_API_KEY)";
}
