import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Optional Claude account routing through a local, credential-free account router.
 *
 * Gauss names no account, plan or person. When a router executable is present
 * (`GAUSS_CLAUDE_ACCOUNT_ROUTER`, `ULTRATERM_ACCOUNT_ROUTER`, or the UltraTerm
 * default `~/.ultraterm/bin/ut-provider-accounts`), Gauss asks it which Claude
 * login folder to use, the same contract other harnesses use:
 *   select --provider claude --model <id> [--exclude a,b]  -> {ok, account:{id,label,configDir,launchEnv}}
 *   status                                                  -> {providers:{claude:{accounts:[{id,reserve}]}}}
 *   ingest --provider claude --account <id>  (stdin: rate_limit_event JSON)
 * Without a router every call is inert and the CLI's own login is used.
 */

const ACCOUNT_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const DEFAULT_TIMEOUT_MS = 20_000;
const RESERVE_RECHECK_MS = 60_000;
const INFO_KEYS = ["status", "resetsAt", "rateLimitType", "overageStatus", "overageDisabledReason", "isUsingOverage", "unifiedWindows"];

export function accountRouterPath(env = process.env) {
  if (env.GAUSS_CLAUDE_ACCOUNT_ROUTER === "off") return "";
  const explicit = env.GAUSS_CLAUDE_ACCOUNT_ROUTER || env.ULTRATERM_ACCOUNT_ROUTER;
  if (explicit) return existsSync(explicit) ? explicit : "";
  const home = env.HOME || homedir();
  const fallback = join(home, ".ultraterm", "bin", "ut-provider-accounts");
  return existsSync(fallback) ? fallback : "";
}

function canonical(dir) {
  try { return realpathSync(dir); } catch { return resolve(dir); }
}

export function createRouterCall(path, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (!path) return null;
  return (args, stdin) => new Promise((res, rej) => {
    const child = execFile(path, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      try {
        return res(JSON.parse(stdout));
      } catch {
        const cause = error?.killed ? `timed out after ${timeoutMs}ms` : error ? `exited with ${error.code ?? error.message}` : "gave no JSON";
        const tail = String(stderr || "").trim().slice(0, 200);
        rej(new Error(`account router ${args[0]} ${cause}${tail ? `: ${tail}` : ""}`));
      }
    });
    if (stdin !== undefined) child.stdin?.end(stdin);
  });
}

/** True when an error from the CLI or the API means this login cannot be used (not a transient failure). */
export function isAccountAuthError(err) {
  const msg = String(err?.message || err || "");
  return /API (401|403)\b/.test(msg)
    || /oauth_not_allowed|authentication_error|permission_error|OAuth authentication/i.test(msg)
    || /can't use your Claude subscription|payment is past due|Not logged in|Please run \/login|Invalid API key/i.test(msg);
}

/** Turn a raw relay/CLI error into one readable line (keeps the provider's own message and code). */
export function describeClaudeError(err) {
  const msg = String(err?.message || err || "");
  const m = msg.match(/^Claude Code API (\d{3}): (\{[\s\S]*\})\s*$/);
  if (m) {
    try {
      const body = JSON.parse(m[2]);
      const e = body.error || body;
      const code = e.details?.error_code || e.type || "";
      return `Claude API ${m[1]}: ${e.message || "request refused"}${code ? ` (${code})` : ""}`;
    } catch { /* keep raw */ }
  }
  return msg;
}

/**
 * Per-provider account state. `envFor()` returns the CLAUDE_CONFIG_DIR override to apply,
 * `moveAfterFailure()` switches to the router's next eligible account.
 */
export function createAccountRouting({ env = process.env, call } = {}) {
  const router = call === undefined ? createRouterCall(accountRouterPath(env)) : call;
  const explicitDir = (env.GAUSS_CLAUDE_CODE_CONFIG_DIR || env.CLAUDE_CONFIG_DIR || "").trim();
  let current = null; // { id, label, configDir }
  let resolved = false;
  const excluded = new Set();
  let reserveCheckedAt = 0;
  let statusCache = null;

  async function status() {
    const s = await router(["status"]);
    if (s?.ok === false) throw new Error(`account router status refused: ${s.error || "no cause given"}`);
    statusCache = s;
    return s;
  }

  function accountFromStatus(s, pred) {
    const list = s?.providers?.claude?.accounts;
    return Array.isArray(list) ? list.find(pred) : undefined;
  }

  async function identifyExplicit() {
    if (!router || !explicitDir) return null;
    try {
      const s = await status();
      const target = canonical(explicitDir);
      const acct = accountFromStatus(s, (a) => {
        const dir = a?.launchEnv?.set?.CLAUDE_CONFIG_DIR || a?.configDir;
        return typeof dir === "string" && canonical(dir) === target;
      });
      if (acct && ACCOUNT_RE.test(acct.id)) return { id: acct.id, label: acct.label || acct.id, configDir: explicitDir };
    } catch { /* identification is advisory */ }
    const id = env.ULTRATERM_PROVIDER_ACCOUNT;
    return id && ACCOUNT_RE.test(id) ? { id, label: id, configDir: explicitDir } : null;
  }

  async function select(model) {
    const args = ["select", "--provider", "claude"];
    if (model) args.push("--model", model);
    if (excluded.size) args.push("--exclude", [...excluded].join(","));
    const out = await router(args);
    if (!out || out.ok !== true) {
      throw new Error(`No Claude account is available: ${out?.error || "the account router offered none"}`);
    }
    const a = out.account || {};
    const dir = a.launchEnv?.set?.CLAUDE_CONFIG_DIR || a.configDir;
    if (!ACCOUNT_RE.test(a.id || "") || typeof dir !== "string" || !dir.startsWith("/")) {
      throw new Error("account router returned an account without a valid login folder");
    }
    return { id: a.id, label: a.label || a.id, configDir: dir };
  }

  return {
    get enabled() { return Boolean(router); },
    get current() { return current; },

    /** Resolve once per session: explicit folder wins, else ask the router. */
    async ensure(model) {
      if (resolved) return current;
      resolved = true;
      if (!router) return null;
      if (explicitDir) {
        current = await identifyExplicit();
        return current;
      }
      current = await select(model);
      return current;
    },

    /** Env keys to layer over the child's env. */
    envFor() {
      if (current?.configDir) return { CLAUDE_CONFIG_DIR: current.configDir };
      if (explicitDir) return { CLAUDE_CONFIG_DIR: explicitDir };
      return {};
    },

    /** Move to the next eligible account after an auth/plan refusal. Returns a notice or throws. */
    async moveAfterFailure(model, cause) {
      if (!router) throw cause;
      if (current?.id) excluded.add(current.id);
      else if (!explicitDir) excluded.add("__default__");
      const before = current?.label || "the default Claude login";
      let next;
      try {
        next = await select(model);
      } catch (err) {
        throw new Error(`${describeClaudeError(cause)} — and ${err.message}`);
      }
      if (current && next.id === current.id) throw cause;
      current = next;
      reserveCheckedAt = 0;
      return `${before} was refused (${describeClaudeError(cause)}); continuing on ${next.label}.`;
    },

    /** Re-check an owner reserve at most once a minute; only accounts that declare one cost a call. */
    async checkReserve(model) {
      if (!router || !current?.id) return null;
      const now = Date.now();
      if (now - reserveCheckedAt < RESERVE_RECHECK_MS) return null;
      reserveCheckedAt = now;
      let s;
      try { s = await status(); } catch (err) {
        const known = accountFromStatus(statusCache, (a) => a?.id === current.id);
        if (known?.reserve) throw new Error(`Claude account reserve for ${current.label} could not be checked: ${err.message}`);
        return null;
      }
      const acct = accountFromStatus(s, (a) => a?.id === current.id);
      if (!acct?.reserve || acct.reserve.ok === true) return null;
      const why = acct.reserve.why || "is at its owner's reserve";
      return this.moveAfterFailure(model, new Error(`${acct.label || current.id} ${why}`));
    },

    /** Feed one official rate_limit_event to the router (fire-and-forget; never blocks a turn). */
    report(info, sessionId) {
      if (!router || !info || typeof info !== "object" || !info.unifiedWindows) return;
      const id = current?.id;
      if (!id) return;
      const filtered = {};
      for (const k of INFO_KEYS) if (info[k] !== undefined) filtered[k] = info[k];
      if (typeof filtered.isUsingOverage !== "boolean") filtered.isUsingOverage = false;
      const payload = JSON.stringify({
        account: id,
        observedAt: Math.floor(Date.now() / 1000),
        type: "rate_limit_event",
        rate_limit_info: filtered,
        ...(sessionId && /^[0-9a-f-]{36}$/i.test(sessionId) ? { session_id: sessionId } : {}),
      });
      router(["ingest", "--provider", "claude", "--account", id], payload).catch(() => {});
    },
  };
}
