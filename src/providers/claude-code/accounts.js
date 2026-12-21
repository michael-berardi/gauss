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

/**
 * A call to the router at `path`. With `env`, the router runs in the caller's environment (its HOME and folders),
 * layered over this process's so PATH and the like stay available: one process can serve callers with different homes.
 */
export function createRouterCall(path, { timeoutMs = DEFAULT_TIMEOUT_MS, env } = {}) {
  if (!path) return null;
  const childEnv = env && env !== process.env ? { ...process.env, ...env } : undefined;
  return (args, stdin) => new Promise((res, rej) => {
    const child = execFile(path, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, ...(childEnv ? { env: childEnv } : {}) }, (error, stdout, stderr) => {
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
    || /can't use your Claude subscription|payment is past due|Not logged in|Please run \/login|Invalid API key|Failed to authenticate|OAuth session expired|could not be refreshed/i.test(msg);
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
  const router = call === undefined ? createRouterCall(accountRouterPath(env), { env }) : call;
  const explicitDir = (env.GAUSS_CLAUDE_CODE_CONFIG_DIR || env.CLAUDE_CONFIG_DIR || "").trim();
  let current = null; // { id, label, configDir }
  let resolved = false;
  let pending = null; // the resolution in progress, shared by concurrent callers
  let mustSelect = false; // after a failed move away: only a router selection (with its exclusions) may resolve
  let moving = 0; // moves away from the current account in progress
  let moveInFlight = null; // the latest move, which ensure() waits for
  let reserveUnverified = false; // a reserve check failed: until one succeeds, it is made before each request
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
    // An account this session moved away from is never taken back, even if the router offers it.
    if (excluded.has(a.id)) throw new Error(`No Claude account is available: the account router offered ${a.label || a.id} again, which was excluded`);
    return { id: a.id, label: a.label || a.id, configDir: dir, ...(a.reserve ? { reserve: a.reserve } : {}) };
  }

  return {
    get enabled() { return Boolean(router); },
    get current() { return current; },

    /**
     * Resolve once per session: explicit folder wins, else ask the router. Only a completed resolution counts: a
     * selection that failed is asked again next time, never taken as "use the default login" (a retried call after a
     * failed selection must not reach the provider on an account the router never chose).
     */
    async ensure(model) {
      // A move away from the current account is under way: no request may start on the account it leaves.
      while (moveInFlight) await moveInFlight;
      if (resolved) return current;
      if (!router) {
        resolved = true;
        return null;
      }
      if (!pending) {
        pending = (async () => {
          // A pinned folder is identified, unless a move away from it was decided: then only a selection that
          // honours the exclusions may resolve, never the pin again.
          const chosen = explicitDir && !mustSelect ? await identifyExplicit() : await select(model);
          current = chosen;
          resolved = true;
          mustSelect = false;
          return current;
        })().finally(() => { pending = null; });
      }
      return pending;
    },

    /** Env keys to layer over the child's env. */
    envFor() {
      if (current?.configDir) return { CLAUDE_CONFIG_DIR: current.configDir };
      if (explicitDir) return { CLAUDE_CONFIG_DIR: explicitDir };
      return {};
    },

    /** Move to the next eligible account after an auth/plan refusal. Returns a notice or throws. */
    moveAfterFailure(model, cause, failedId = current?.id) {
      const run = this._move(model, cause, failedId);
      // ensure() waits on this; it never rejects (the caller of the move gets the move's own outcome).
      const tracked = run.then(() => {}, () => {}).finally(() => { if (moveInFlight === tracked) moveInFlight = null; });
      moveInFlight = tracked;
      return run;
    },

    async _move(model, cause, failedId) {
      if (!router) throw cause;
      if (failedId) excluded.add(failedId);
      else if (!explicitDir) excluded.add("__default__");
      // The refusal came from an account another move has already left: nothing more to move.
      if (failedId && current?.id && current.id !== failedId) return `${describeClaudeError(cause)}; continuing on ${current.label}.`;
      const before = current?.label || "the default Claude login";
      let next;
      try {
        next = await select(model);
      } catch (err) {
        // Another move finished meanwhile and left the failed account: its working login stays.
        if (failedId && current?.id && current.id !== failedId) return `${describeClaudeError(cause)}; continuing on ${current.label}.`;
        // The account that was refused (or is at its owner's reserve) must not carry on: nothing is selected until a
        // later selection succeeds, and that one still excludes it.
        current = null;
        resolved = false;
        mustSelect = true;
        reserveCheckedAt = 0;
        throw new Error(`${describeClaudeError(cause)} — and ${err.message}`);
      }
      // Another move landed first: keep it (both left the failed account).
      if (failedId && current?.id && current.id !== failedId) return `${describeClaudeError(cause)}; continuing on ${current.label}.`;
      current = next;
      resolved = true; // an earlier move's failure may have cleared these: this success settles the account again
      mustSelect = false;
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
        // What the last status said, or what the selection said: either way, an account with a reserve.
        const cached = accountFromStatus(statusCache, (a) => a?.id === current.id);
        if (cached?.reserve || current?.reserve) {
          // Until a check succeeds, requests wait for one (see reserveUnverified) instead of going out on this account.
          reserveUnverified = true;
          reserveCheckedAt = 0;
          throw new Error(`Claude account reserve for ${current.label} could not be checked: ${err.message}`);
        }
        return null;
      }
      reserveUnverified = false;
      const acct = accountFromStatus(s, (a) => a?.id === current.id);
      if (!acct?.reserve || acct.reserve.ok === true) return null;
      const why = acct.reserve.why || "is at its owner's reserve";
      moving += 1;
      try {
        return await this.moveAfterFailure(model, new Error(`${acct.label || current.id} ${why}`));
      } finally {
        moving -= 1;
      }
    },

    /** True while a move away from the current account is under way. */
    get moving() { return moving > 0; },

    /** True after a reserve check of the current account failed: the next request must check it first. */
    get reserveUnverified() { return reserveUnverified; },

    /** Feed one official rate_limit_event to the router (fire-and-forget; never blocks a turn). */
    report(info, sessionId, accountId = current?.id) {
      if (!router || !info || typeof info !== "object" || !info.unifiedWindows) return;
      const id = accountId;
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
