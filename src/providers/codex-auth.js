import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { accountRouterPath, createRouterCall } from "./claude-code/accounts.js";
import {
  commitRenewal, danglingLinkOnPath, markRenewalUncertain, oauthErrorCode, piAgentDir, postRenewal, readStore, renewalSignal, renewalUncertain,
  renewalInFlight, renewOnce, uncertainRenewalError, withStoreLock, writeStoreIfOwned,
} from "./chatgpt-auth.js";

/**
 * The ChatGPT-plan Codex OAuth sign-in that Steak Pi keeps as the `openai-codex` entry of its auth.json, for the
 * `openai` Responses provider when there is no API key and no Sign-in-with-ChatGPT credential. Requests then go to the
 * ChatGPT Codex Responses backend. Nothing here names a model.
 *
 * Where the sign-in lives: `<PI_CODING_AGENT_DIR or ~/.pi/agent>/auth.json`, else the agent folder the local
 * credential-free provider-account router (UltraTerm's `ut-provider-accounts`) names for its `codex` provider.
 * A renewal happens under the same `auth.json.lock` Steak Pi takes, re-reading the file inside the lock and writing
 * the rotated refresh token back, so neither tool ever invalidates the other's sign-in.
 */

export const CODEX_RESPONSES_URL = "https://chatgpt.com/backend-api/codex/responses";
const TOKEN_URL = "https://auth.openai.com/oauth/token";
/** The public client id of the Codex CLI sign-in Steak Pi performs; a renewal must use the client that issued the token. */
const CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const JWT_AUTH_CLAIM = "https://api.openai.com/auth";
const RENEW_MARGIN_MS = 5 * 60_000;
const ENTRY = "openai-codex";

function ownerOnlyFile(file) {
  try {
    const st = lstatSync(file);
    return st.isFile() && (st.mode & 0o077) === 0 && (typeof process.getuid !== "function" || st.uid === process.getuid());
  } catch {
    return false;
  }
}

/**
 * The store's real path (a symlinked auth.json is used where it points, as Steak Pi does), "" when there is no file,
 * or an error when a store exists but is not an owner-only regular file: then no other account is chosen in its place.
 */
function canonicalStore(file) {
  try { lstatSync(file); } catch (err) {
    // A store under a folder link whose target is gone cannot be read: that is not "no sign-in".
    if (err?.code === "ENOENT" && danglingLinkOnPath(file)) throw new Error(`Codex sign-in store ${file} cannot be resolved: its folder link points nowhere`);
    if (err?.code === "ENOENT") return "";
    throw new Error(`Codex sign-in store ${file} cannot be inspected: ${err?.code || err}`);
  }
  let real;
  try { real = realpathSync(file); } catch (err) {
    // A link whose target is gone (moved, unmounted) is a store that cannot be read, never a missing sign-in.
    throw new Error(`Codex sign-in store ${file} cannot be resolved: ${err?.code || err}`);
  }
  if (!ownerOnlyFile(real)) throw new Error(`Codex sign-in store ${file} must be an owner-only (0600) regular file`);
  return real;
}

function usableEntry(entry) {
  return entry && entry.type === "oauth" && typeof entry.access === "string" && entry.access ? entry : null;
}

/** The ChatGPT account id inside a Codex access token, or "". */
export function codexAccountId(token) {
  try {
    const part = String(token).split(".")[1];
    if (!part) return "";
    const claims = JSON.parse(Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
    const id = claims?.[JWT_AUTH_CLAIM]?.chatgpt_account_id;
    return typeof id === "string" ? id : "";
  } catch {
    return "";
  }
}

/**
 * The Codex entry of a store at its real path, or null when it has none. A store that cannot be read, or an entry
 * that is there but unusable, is an error: never a reason to use another account instead.
 */
function readEntry(real) {
  if (!real) return null;
  if (!ownerOnlyFile(real)) throw new Error(`Codex sign-in store ${real} must be an owner-only (0600) regular file`);
  const raw = readStore(real)?.[ENTRY];
  if (raw === undefined) return null;
  const entry = usableEntry(raw);
  if (!entry) throw new Error(`Codex sign-in in ${real} is malformed; sign in again with Steak Pi`);
  return entry;
}

const CACHE_MS = 60_000;

function envFingerprint(env) {
  // As the router receives it: every defined value as a string, the way child processes are given them.
  const entries = Object.entries(env || {}).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

/**
 * The real path of the auth.json that holds a Codex sign-in, or "". `call` replaces the account-router call (tests).
 * The router runs in the caller's environment and is asked only when the Steak Pi store exists without a Codex
 * sign-in (or does not exist). A Steak Pi store that is unsafe or unreadable is an error, never a reason to use
 * another account. `cache` (an object the caller owns, one per environment) keeps the router's answer for a minute.
 */
export async function findCodexAuthFile({ env = process.env, call, now = Date.now, cache } = {}) {
  const own = canonicalStore(join(piAgentDir(env), "auth.json"));
  if (readEntry(own)) return own;
  if (env.GAUSS_CODEX_ACCOUNT_ROUTER === "off") return "";
  const routerPath = call === undefined ? accountRouterPath(env) : "";
  // The answer depends on the router program and the whole environment it runs in: it is reused only for exactly
  // the same ones, and the folder it named is resolved again on every use (a link may have been moved or removed).
  const context = cache ? envFingerprint(env && env !== process.env ? { ...process.env, ...env } : process.env) : "";
  if (cache && cache.logical && cache.context === context && cache.routerPath === routerPath && now() - cache.at < CACHE_MS) {
    const file = canonicalStore(cache.logical);
    if (readEntry(file)) return file;
  }
  const router = call === undefined ? createRouterCall(routerPath, { timeoutMs: 10_000, env }) : call;
  if (!router) return "";
  let out;
  try { out = await router(["select", "--provider", "codex"]); } catch { return ""; }
  const account = out?.ok === true ? out.account || {} : {};
  const dir = account.launchEnv?.set?.PI_CODING_AGENT_DIR || account.agentDir;
  if (typeof dir !== "string" || !dir.startsWith("/")) return "";
  const logical = join(dir, "auth.json");
  const file = canonicalStore(logical);
  if (!readEntry(file)) return "";
  if (cache) Object.assign(cache, { at: now(), logical, context, routerPath });
  return file;
}

const nonEmpty = (v) => typeof v === "string" && v.trim().length > 0;

async function renew(entry, fetchImpl, signal) {
  // Bounded by its own timeout, not the turn (renewalSignal); a reply that never fully arrives is an uncertain
  // renewal that is not retried (postRenewal).
  const { res, text } = await postRenewal(fetchImpl, TOKEN_URL, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: entry.refresh, client_id: CODEX_CLIENT_ID }),
    signal: renewalSignal(signal),
  }, "Codex sign-in");
  let data = null;
  try { data = JSON.parse(text); } catch { /* not JSON */ }
  // A gateway or server error may come after the token server already rotated the token.
  if (res.status >= 500) throw uncertainRenewalError("Codex sign-in", new Error(`token server answered ${res.status}`));
  if (!res.ok) {
    const code = oauthErrorCode(typeof data?.error === "string" ? data.error : data?.error?.code);
    const err = new Error(`Codex sign-in could not be renewed (${res.status}${code ? ` ${code}` : ""}); sign in again with Steak Pi`);
    err.status = res.status;
    throw err;
  }
  // A success without usable tokens may still have rotated the stored one: uncertain, never saved, never repeated.
  if (!(nonEmpty(data?.access_token) && nonEmpty(data.refresh_token) && Number.isFinite(data.expires_in) && data.expires_in > 0)) {
    throw uncertainRenewalError("Codex sign-in", new Error("token response is incomplete"));
  }
  const access = data.access_token;
  return { ...entry, type: "oauth", access, refresh: data.refresh_token, expires: Date.now() + data.expires_in * 1000, accountId: codexAccountId(access) || entry.accountId };
}

/**
 * `{ token, accountId }` for the Codex backend, renewing an expiring token under the shared lock, or null when there is
 * no Codex sign-in. Never logs or returns the refresh token. A renewal starts only while the lock is ours and is
 * written back only if the lock is still ours and the stored sign-in is still the one that was renewed. A refresh token
 * whose renewal was interrupted is never sent again by this process (see renewalUncertain).
 */
export async function codexAccess({ env = process.env, signal, fetchImpl = fetch, now = Date.now, call, cache } = {}) {
  const file = await findCodexAuthFile({ env, call, now, cache });
  if (!file) return null;
  const fresh = (e) => e && !(typeof e.expires === "number" && e.expires <= now() + RENEW_MARGIN_MS);
  const result = (e) => {
    const accountId = (typeof e.accountId === "string" && e.accountId) || codexAccountId(e.access);
    if (!accountId) throw new Error("Codex sign-in has no ChatGPT account id; sign in again with Steak Pi");
    return { token: e.access, accountId, file };
  };
  const current = readEntry(file);
  if (!current) return null;
  if (fresh(current)) return result(current);
  // This process is already renewing that token: share its outcome rather than queue behind the lock it holds.
  const flight = typeof current.refresh === "string" ? renewalInFlight(file, current.refresh) : null;
  if (flight) return flight;
  return withStoreLock(file, async (target, { owned } = {}) => {
    const entry = usableEntry(readStore(target)[ENTRY]);
    if (!entry) return null;
    if (fresh(entry)) return result(entry); // Steak Pi renewed it while we waited
    if (typeof owned === "function" && !owned()) throw new Error("Codex sign-in lock could not be held; try again");
    if (typeof entry.refresh !== "string" || !entry.refresh) throw new Error("Codex sign-in expired and has no refresh token; sign in again with Steak Pi");
    if (renewalUncertain(target, entry.refresh)) {
      throw uncertainRenewalError("An earlier Codex sign-in", new Error("this refresh token was already sent once without an answer"));
    }
    return renewOnce(target, entry.refresh, async () => {
      let next;
      try {
        next = await renew(entry, fetchImpl, signal);
      } catch (err) {
        if (err?.noRetry) markRenewalUncertain(target, entry.refresh);
        throw err;
      }
      commitRenewal(target, entry.refresh, "Codex sign-in", () => {
        writeStoreIfOwned(target, { ...readStore(target), [ENTRY]: next }, owned, (cur) => cur?.[ENTRY]?.refresh === entry.refresh);
      });
      return result(next);
    });
  });
}

/** True when a Codex sign-in can be found (doctor, model lists); never renews. */
export async function hasCodexSignIn(opts = {}) {
  return Boolean(await findCodexAuthFile(opts));
}

/**
 * The models the shared model catalogue (`<Steak Pi folder>/models.json`) lists for its `openai-codex` provider, for
 * the model picker: `{ id, name, efforts }`. The Codex backend's own list is not queried.
 */
export function codexCatalogModels(env = process.env) {
  try {
    const data = JSON.parse(readFileSync(join(piAgentDir(env), "models.json"), "utf8"));
    const models = data?.providers?.["openai-codex"]?.models;
    if (!Array.isArray(models)) return [];
    return models
      .filter((m) => m && typeof m.id === "string" && m.id.trim())
      .map((m) => ({
        id: m.id,
        name: typeof m.name === "string" && m.name ? m.name : m.id,
        efforts: Object.keys(m.thinkingLevelMap || {}).filter((e) => ["none", "minimal", "low", "medium", "high", "xhigh", "max"].includes(e)),
        defaultEffort: null,
      }));
  } catch {
    return [];
  }
}
