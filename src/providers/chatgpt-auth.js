import { randomBytes, createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync, utimesSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/**
 * Sign in with ChatGPT ("ChatGPT plan usage") for the `openai` Responses provider at api.openai.com.
 *
 * The credential lives where Steak Pi keeps it: the `openai` entry of `<PI_CODING_AGENT_DIR or ~/.pi/agent>/auth.json`
 * (owner-only). One sign-in serves both tools. Every write happens under the same `auth.json.lock` directory lock
 * Steak Pi takes (proper-lockfile layout: a directory whose mtime is refreshed while held, stale after 30 s), and the
 * file is re-read inside the lock, so a refresh by one tool never discards a rotation by the other.
 *
 * Flow and endpoints follow OpenAI's "Sign in with ChatGPT" docs (developers.openai.com/siwc): dynamic client
 * registration, PKCE, `resource=https://api.openai.com/v1`, scope `chatgpt.tokens.use.direct`, refresh tokens that
 * rotate on every refresh, and `GET /v1/models` for the account's model catalog.
 */

const AUTHORIZE_URL = "https://auth.openai.com/api/accounts/authorize";
const TOKEN_URL = "https://auth.openai.com/api/accounts/oauth/token";
const RESOURCE = "https://api.openai.com/v1";
const DYNAMIC_CLIENT_ID = "dynamic_agent_client";
const AGENT_NAME_HINT = "Gauss";
const DIRECT_TOKEN_SCOPE = "chatgpt.tokens.use.direct";
const SCOPE = `openid profile email offline_access resource.invoke ${DIRECT_TOKEN_SCOPE}`;
const CALLBACK_PORT = 1455;
const CALLBACK_PATH = "/auth/callback";
const REDIRECT_URI = `http://127.0.0.1:${CALLBACK_PORT}${CALLBACK_PATH}`;
/** Same margin Steak Pi stores: a request never starts with a token about to expire. */
const EXPIRY_MARGIN_MS = 3 * 60 * 1000;
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 30_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const CHATGPT_LOGIN_HINT = "run /login in Gauss (or `gauss login`) to sign in with ChatGPT, or set OPENAI_API_KEY";

export function piAgentDir(env = process.env) {
  return env.PI_CODING_AGENT_DIR?.trim() || join(env.HOME || homedir(), ".pi", "agent");
}

export function authFile(env = process.env) {
  return join(piAgentDir(env), "auth.json");
}

function ownerOnly(st) {
  return st.isFile() && (st.mode & 0o077) === 0 && (typeof process.getuid !== "function" || st.uid === process.getuid());
}

/** The whole auth.json object, or {} when absent. Throws a named error for an unsafe or unreadable file. */
export function readStore(file) {
  let st;
  try {
    st = lstatSync(file);
  } catch (err) {
    if (err?.code === "ENOENT") return {};
    throw new Error(`ChatGPT sign-in store ${file} cannot be inspected: ${err?.code || err}`);
  }
  if (!ownerOnly(st)) throw new Error(`ChatGPT sign-in store ${file} must be an owner-only (0600) regular file`);
  try {
    const data = JSON.parse(readFileSync(file, "utf8"));
    return data && typeof data === "object" && !Array.isArray(data) ? data : {};
  } catch {
    throw new Error(`ChatGPT sign-in store ${file} is not valid JSON`);
  }
}

/** Remove the saved ChatGPT OAuth credential under Steak Pi's lock, leaving other providers untouched. */
export async function logoutChatGpt({ env = process.env } = {}) {
  return withAuthLock(env, async (file, { owned } = {}) => {
    const store = readStore(file);
    if (!store.openai || store.openai.type !== "oauth") return false;
    delete store.openai;
    writeStoreIfOwned(file, store, owned);
    return true;
  });
}

/**
 * Throws when the ChatGPT sign-in store exists but cannot be trusted to say "no sign-in": not an owner-only regular file,
 * not a JSON object, or an `openai` OAuth entry that is there but unusable. Used before choosing another credential,
 * so a damaged sign-in is reported instead of silently replaced by a different account.
 */
export function assertChatGptStoreReadable(env = process.env) {
  const file = authFile(env);
  let real = file;
  try { real = realpathSync(file); } catch (err) {
    // A link whose target is gone (moved, unmounted), the store's or its folder's, is a store that cannot be read,
    // not a missing sign-in.
    if (err?.code === "ENOENT" && !danglingLinkOnPath(file)) return;
    throw new Error(`ChatGPT sign-in store ${file} cannot be resolved: ${err?.code || err}`);
  }
  const data = readStoreValue(real);
  if (data === undefined) return;
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error(`ChatGPT sign-in store ${file} is not a JSON object`);
  const entry = data.openai;
  if (entry && typeof entry === "object" && entry.type === "oauth" && !(typeof entry.access === "string" && entry.access)) {
    throw new Error(`ChatGPT sign-in in ${file} is malformed: ${CHATGPT_LOGIN_HINT}`);
  }
}

function readStoreValue(file) {
  let st;
  try { st = lstatSync(file); } catch (err) {
    if (err?.code === "ENOENT") return undefined;
    throw new Error(`ChatGPT sign-in store ${file} cannot be inspected: ${err?.code || err}`);
  }
  if (!ownerOnly(st)) throw new Error(`ChatGPT sign-in store ${file} must be an owner-only (0600) regular file`);
  try { return JSON.parse(readFileSync(file, "utf8")); } catch {
    throw new Error(`ChatGPT sign-in store ${file} is not valid JSON`);
  }
}

/** True when the file, or a folder above it, is a symbolic link whose target does not exist. */
export function danglingLinkOnPath(file) {
  let p = file;
  for (let i = 0; i < 64; i++) {
    let st = null;
    try { st = lstatSync(p); } catch { /* not there: look further up */ }
    if (st?.isSymbolicLink()) {
      try { realpathSync(p); } catch { return true; }
      return false; // a working link: what lies beyond it is simply absent
    }
    if (st) return false; // an existing real folder or file: nothing dangling above the missing part
    const up = dirname(p);
    if (up === p) return false;
    p = up;
  }
  return false;
}

/** The `openai` OAuth entry, or null. Never throws for a missing or foreign-shaped entry. */
export function readChatGptCredential(env = process.env) {
  const file = authFile(env);
  try {
    if (!ownerOnly(statSync(file))) return null;
    const entry = JSON.parse(readFileSync(file, "utf8"))?.openai;
    return entry && entry.type === "oauth" && typeof entry.access === "string" && entry.access ? entry : null;
  } catch {
    return null;
  }
}

function stageStore(file, data) {
  const tmp = `${file}.gauss-${process.pid}-${randomBytes(4).toString("hex")}.tmp`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    const bytes = Buffer.from(`${JSON.stringify(data, null, 2)}\n`, "utf8");
    // writeSync may write less than asked: a store cut short would lose every other sign-in in it.
    for (let off = 0; off < bytes.length;) {
      const n = writeSync(fd, bytes, off, bytes.length - off);
      if (!(n > 0)) throw new Error(`Sign-in store ${file} could not be written`);
      off += n;
    }
    fsyncSync(fd);
  } catch (err) {
    try { closeSync(fd); } catch { /* already closed */ }
    try { unlinkSync(tmp); } catch { /* never made */ }
    throw err;
  }
  closeSync(fd);
  return tmp;
}

export function writeStoreAtomic(file, data) {
  renameSync(stageStore(file, data), file);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Error codes OAuth servers define (RFC 6749/6750 and OpenAI's refresh codes): only these are ever repeated. */
const OAUTH_ERROR_CODES = new Set([
  "invalid_request", "invalid_client", "invalid_grant", "unauthorized_client", "unsupported_grant_type", "invalid_scope",
  "access_denied", "server_error", "temporarily_unavailable", "invalid_token", "insufficient_scope", "expired_token",
  "token_expired", "refresh_token_expired", "refresh_token_reused", "refresh_token_invalidated", "authorization_pending",
  "slow_down", "invalid_dpop_proof",
]);
export function oauthErrorCode(raw) {
  return typeof raw === "string" && OAUTH_ERROR_CODES.has(raw) ? raw : "";
}

/**
 * Hold Steak Pi's auth.json lock (a `<file>.lock` directory, as proper-lockfile makes it) while `fn` runs.
 * The lock's mtime is refreshed while held so the other tool never judges it stale; a lock older than 30 s
 * is stale and taken over, exactly as proper-lockfile does.
 */
export async function withAuthLock(env, fn) {
  mkdirSync(piAgentDir(env), { recursive: true, mode: 0o700 });
  return withStoreLock(authFile(env), fn);
}

/** Refresh the held lock this often: well inside the 10 s after which a proper-lockfile *sync* lock (Steak Pi's) is stale. */
const LOCK_TOUCH_MS = 2_000;

function stampLock(lock) {
  const t = new Date();
  utimesSync(lock, t, t);
  return statSync(lock).mtimeMs;
}

/**
 * The same proper-lockfile-style lock around any Steak Pi credential store, for an existing folder. Like proper-lockfile
 * it locks `<realpath of file>.lock`, so a symlinked auth.json shares Steak Pi's lock. `fn(file, { owned })` runs while
 * the lock is held; `owned()` is false once another process has taken the lock over (its mtime is no longer ours), and
 * a writer must check it right before writing. A lock that is no longer ours is never touched or removed.
 */
export async function withStoreLock(file, fn, { waitMs = LOCK_WAIT_MS } = {}) {
  let target = file;
  try { target = realpathSync(file); } catch { /* not created yet: lock the path as given */ }
  const lock = `${target}.lock`;
  const deadline = Date.now() + waitMs;
  for (let attempt = 0; ; attempt++) {
    try {
      mkdirSync(lock);
      break;
    } catch (err) {
      if (err?.code !== "EEXIST") throw new Error(`Sign-in store lock ${lock} cannot be taken: ${err?.code || err}`);
    }
    let age = 0;
    let present = true;
    try { age = Date.now() - statSync(lock).mtimeMs; } catch (err) {
      if (err?.code !== "ENOENT") throw new Error(`Sign-in store lock ${lock} cannot be inspected: ${err?.code || err}`);
      present = false; // released between the two calls
    }
    if (present && age > LOCK_STALE_MS) {
      try { rmdirSync(lock); present = false; } catch (err) {
        if (err?.code === "ENOENT") present = false;
        // Anything else (say, a lock folder with files in it) is waited for like a live lock, within the deadline.
      }
    }
    if (Date.now() > deadline) throw new Error(`Sign-in store lock ${lock} is held by another process (Steak Pi?); try again`);
    await sleep(present ? Math.min(50 * 2 ** attempt, 1000) : 5);
  }
  let ownMtime = 0;
  let lost = false;
  try { ownMtime = stampLock(lock); } catch { lost = true; }
  const owned = () => {
    if (lost) return false;
    try { if (statSync(lock).mtimeMs !== ownMtime) lost = true; } catch { lost = true; }
    return !lost;
  };
  const touch = setInterval(() => {
    if (!owned()) { clearInterval(touch); return; }
    try { ownMtime = stampLock(lock); } catch { lost = true; }
  }, LOCK_TOUCH_MS);
  touch.unref?.();
  try {
    // The real path throughout: renaming onto a symlink would replace the link, not the store it points at.
    return await fn(target, { owned });
  } finally {
    clearInterval(touch);
    if (owned()) {
      try { rmdirSync(lock); } catch { /* already released */ }
    }
  }
}

/**
 * Writes `data` only while the lock is still ours and, with `expect`, only while the store still is what the caller
 * read (`expect(currentStore)` true). Both are checked after the new file is staged and synced, right before the
 * rename; a staged write that fails them is discarded.
 */
export function writeStoreIfOwned(file, data, owned, expect) {
  const refuse = (why) => new Error(`Sign-in store ${file} ${why}; not writing`);
  if (typeof owned === "function" && !owned()) throw refuse("lock was taken over by another process");
  const tmp = stageStore(file, data);
  try {
    if (typeof owned === "function" && !owned()) throw refuse("lock was taken over by another process");
    if (typeof expect === "function" && !expect(readStore(file))) throw refuse("changed while it was being renewed");
    renameSync(tmp, file);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* renamed or gone */ }
    throw err;
  }
}

/**
 * A token renewal must not be cut short by the turn that asked for it: once the provider has rotated the refresh
 * token, the reply has to be read and saved, or the stored one is spent and both tools are signed out. So the turn's
 * signal is only checked before sending; the exchange itself is bounded by its own timeout.
 */
export const RENEWAL_TIMEOUT_MS = 60_000;
export function renewalSignal(turnSignal) {
  turnSignal?.throwIfAborted?.();
  return AbortSignal.timeout(RENEWAL_TIMEOUT_MS);
}

/**
 * A renewal that was sent but whose answer never arrived may have rotated the refresh token at the provider: sending
 * the stored one again could spend it a second time. Such an error is never retried automatically (`noRetry`).
 */
/**
 * Refresh tokens whose renewal was sent without an answer, per store: this process never sends one of them again.
 * The mark lapses by itself once the store holds a different token (Steak Pi renewed it, or a new sign-in).
 */
const uncertainRenewals = new Set();
const renewalKey = (file, refresh) => `${file}\u0000${createHash("sha256").update(String(refresh)).digest("hex")}`;
export function markRenewalUncertain(file, refresh) { uncertainRenewals.add(renewalKey(file, refresh)); }
export function renewalUncertain(file, refresh) { return uncertainRenewals.has(renewalKey(file, refresh)); }

/**
 * One renewal per stored refresh token in this process, whatever the lock does: a caller that finds the same token
 * already being renewed waits for that renewal's outcome instead of sending the token a second time.
 */
const renewalsInFlight = new Map();
/**
 * Waits (at most `timeoutMs`) for every renewal this process has in flight, so exiting never cuts off an exchange the
 * provider may already have applied: the rotated token is saved first.
 */
export function renewalsPending() {
  return renewalsInFlight.size > 0;
}

export async function settleRenewals(timeoutMs = RENEWAL_TIMEOUT_MS) {
  if (renewalsInFlight.size === 0) return;
  let timer;
  await Promise.race([
    Promise.allSettled([...renewalsInFlight.values()]),
    new Promise((r) => { timer = setTimeout(r, timeoutMs); timer.unref?.(); }),
  ]);
  clearTimeout(timer);
}

export function renewalInFlight(file, refresh) {
  return renewalsInFlight.get(renewalKey(file, refresh)) || null;
}
export function renewOnce(file, refresh, fn) {
  const key = renewalKey(file, refresh);
  const running = renewalsInFlight.get(key);
  if (running) return running;
  const flight = Promise.resolve().then(fn).finally(() => renewalsInFlight.delete(key));
  renewalsInFlight.set(key, flight);
  return flight;
}

/**
 * Saves a completed renewal. If saving fails (no disk space, the lock lost, the store changed), the provider has
 * already rotated the token: the old one is spent and the new one is gone, so the old one is marked and the failure
 * is reported as uncertain, never repeated.
 */
export function commitRenewal(file, oldRefresh, what, save) {
  try {
    save();
  } catch (err) {
    markRenewalUncertain(file, oldRefresh);
    throw uncertainRenewalError(what, err);
  }
}

export function uncertainRenewalError(what, cause) {
  return Object.assign(new Error(`${what} renewal was interrupted and may have taken effect; if requests keep failing, sign in again`, { cause }), { noRetry: true });
}

/** Connection failures that happen before a request leaves this machine: repeating such a renewal is safe. */
const NOT_SENT_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "ENETDOWN", "UND_ERR_CONNECT_TIMEOUT"]);

function connectFailure(e) {
  if (!e || typeof e !== "object") return false;
  // Several addresses tried (an AggregateError): its own code says nothing; every attempt must have failed to connect.
  if (Array.isArray(e.errors) && e.errors.length > 0) return e.errors.every(connectFailure);
  if (typeof e.code === "string" && NOT_SENT_CODES.has(e.code)) return true;
  return e.code === "ETIMEDOUT" && e.syscall === "connect"; // the connection was never made
}

function neverSent(err) {
  for (let e = err, i = 0; e && i < 4; e = e.cause, i++) {
    if (connectFailure(e)) return true;
  }
  return false;
}

/**
 * POST a token renewal and read its whole answer. A failure after the request may have been sent (reset, timeout, a
 * body cut short) is an uncertain renewal: see uncertainRenewalError.
 */
export async function postRenewal(fetchImpl, url, init, what) {
  let res;
  try {
    res = await fetchImpl(url, init);
  } catch (err) {
    if (neverSent(err)) throw err;
    throw uncertainRenewalError(what, err);
  }
  let text;
  try { text = await res.text(); } catch (err) { throw uncertainRenewalError(what, err); }
  return { res, text };
}

async function requestToken(body, fetchImpl, signal, { renewal = false } = {}) {
  const init = {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
    body,
    signal,
  };
  let res;
  let text;
  if (renewal) {
    ({ res, text } = await postRenewal(fetchImpl, TOKEN_URL, init, "ChatGPT sign-in"));
    if (res.status >= 500) throw uncertainRenewalError("ChatGPT sign-in", new Error(`token server answered ${res.status}`));
  } else {
    res = await fetchImpl(TOKEN_URL, init);
    text = await res.text().catch(() => "");
  }
  if (!res.ok) {
    let code = "";
    try { code = JSON.parse(text)?.error || ""; } catch { /* not JSON */ }
    code = oauthErrorCode(code); // a known code, never an echoed value
    const err = new Error(`ChatGPT token request failed (${res.status}${code ? ` ${code}` : ""})`);
    err.status = res.status;
    err.code = code;
    throw err;
  }
  try {
    const data = JSON.parse(text);
    if (data && typeof data === "object") return data;
  } catch { /* fall through */ }
  // A 200 that cannot be read may still have rotated the token.
  if (renewal) throw uncertainRenewalError("ChatGPT sign-in", new Error("token response is not a JSON object"));
  throw new Error("ChatGPT token response is not a JSON object");
}

function credentialFrom(token, clientId, now = Date.now()) {
  const need = (v, f) => {
    if (typeof v !== "string" || !v.trim()) throw new Error(`ChatGPT token response has no ${f}`);
    return v;
  };
  const scopes = need(token.scope, "scope").trim().split(/\s+/);
  if (!scopes.includes(DIRECT_TOKEN_SCOPE)) {
    throw new Error(`ChatGPT plan usage was not granted (${DIRECT_TOKEN_SCOPE} missing): allow it when signing in`);
  }
  if (typeof token.expires_in !== "number" || !(token.expires_in > 0)) throw new Error("ChatGPT token response has no expires_in");
  return {
    type: "oauth",
    access: need(token.access_token, "access_token"),
    refresh: need(token.refresh_token, "refresh_token"),
    expires: now + token.expires_in * 1000 - EXPIRY_MARGIN_MS,
    clientId,
    scopes,
  };
}

/**
 * A usable access token for api.openai.com, renewing it under the shared lock when it is about to expire.
 * Returns "" when there is no ChatGPT sign-in. A renewal OpenAI refuses (revoked or reused refresh token)
 * is a named error that says how to sign in again.
 */
export async function chatGptAccessToken({ env = process.env, now = Date.now, fetchImpl = fetch, signal } = {}) {
  const fresh = (c) => c && !(typeof c.expires === "number" && c.expires <= now() + 30_000);
  const current = readChatGptCredential(env);
  if (!current) return "";
  if (fresh(current)) return current.access;
  let real = authFile(env);
  try { real = realpathSync(real); } catch { /* as given */ }
  const flight = typeof current.refresh === "string" ? renewalInFlight(real, current.refresh) : null;
  if (flight) return flight;
  return withAuthLock(env, async (file, { owned } = {}) => {
    const store = readStore(file);
    const entry = store.openai;
    if (!entry || entry.type !== "oauth") return "";
    if (fresh(entry)) return entry.access; // the other tool renewed it while we waited
    if (typeof owned === "function" && !owned()) throw new Error("ChatGPT sign-in lock could not be held; try again");
    if (typeof entry.refresh !== "string" || !entry.refresh || typeof entry.clientId !== "string" || !entry.clientId) {
      throw new Error(`ChatGPT sign-in expired and has no refresh token: ${CHATGPT_LOGIN_HINT}`);
    }
    if (renewalUncertain(file, entry.refresh)) {
      throw uncertainRenewalError("An earlier ChatGPT sign-in", new Error("this refresh token was already sent once without an answer"));
    }
    return renewOnce(file, entry.refresh, async () => {
    let token;
    let next;
    try {
      token = await requestToken(new URLSearchParams({
        grant_type: "refresh_token", client_id: entry.clientId, refresh_token: entry.refresh, resource: RESOURCE,
      }), fetchImpl, renewalSignal(signal), { renewal: true });
      try {
        next = credentialFrom(token, entry.clientId, now());
      } catch (err) {
        // A 200 whose tokens cannot be used may still have rotated the stored one.
        throw uncertainRenewalError("ChatGPT sign-in", err);
      }
    } catch (err) {
      if (err?.noRetry) {
        markRenewalUncertain(file, entry.refresh);
        throw err;
      }
      if (err.status === 400 || err.status === 401) {
        throw new Error(`ChatGPT sign-in expired and OpenAI refused to renew it (${err.code || err.status}): ${CHATGPT_LOGIN_HINT}`);
      }
      throw new Error(`ChatGPT sign-in could not be renewed: ${err.message}`, { cause: err });
    }
    commitRenewal(file, entry.refresh, "ChatGPT sign-in", () => {
      writeStoreIfOwned(file, { ...readStore(file), openai: next }, owned, (cur) => cur.openai?.refresh === entry.refresh);
    });
    return next.access;
    });
  });
}

/** Stable per-machine host id: Steak Pi's `deviceId` when present (same host), else Gauss's own. */
function hostId(env, configDir) {
  for (const f of [join(piAgentDir(env), "settings.json"), join(configDir, "device.json")]) {
    try {
      const id = JSON.parse(readFileSync(f, "utf8"))?.deviceId;
      if (typeof id === "string" && UUID.test(id)) return `urn:uuid:${id.toLowerCase()}`;
    } catch { /* next */ }
  }
  const id = randomUUID();
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const fd = openSync(join(configDir, "device.json"), "w", 0o600);
  try { writeSync(fd, `${JSON.stringify({ deviceId: id })}\n`); } finally { closeSync(fd); }
  return `urn:uuid:${id}`;
}

/**
 * Interactive sign-in. `notify(url)` is called with the browser URL; the promise resolves once the browser
 * returns to the local callback and the code is exchanged. The new credential replaces the `openai` entry
 * (other entries are kept), under the shared lock.
 */
export async function loginChatGpt({ env = process.env, configDir, notify, fetchImpl = fetch, signal, timeoutMs = 10 * 60_000 } = {}) {
  const { createServer } = await import("node:http"); // only a sign-in needs a listener
  const existing = readChatGptCredential(env);
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(32).toString("base64url");
  const nonce = randomBytes(32).toString("base64url");
  const savedClient = typeof existing?.clientId === "string" && existing.clientId ? existing.clientId : "";
  const params = new URLSearchParams({
    client_id: savedClient || DYNAMIC_CLIENT_ID,
    response_type: "code",
    redirect_uri: REDIRECT_URI,
    resource: RESOURCE,
    scope: SCOPE,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    nonce,
  });
  if (!savedClient) {
    params.set("agent_name_hint", AGENT_NAME_HINT);
    params.set("ext_agent_host_id", hostId(env, configDir || join(env.HOME || homedir(), ".config", "gauss")));
  }
  const url = `${AUTHORIZE_URL}?${params}`;

  let server;
  const result = new Promise((resolve, reject) => {
    server = createServer((req, res) => {
      const u = new URL(req.url || "/", REDIRECT_URI);
      if (u.pathname !== CALLBACK_PATH) { res.writeHead(404).end(); return; }
      const page = (msg) => res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`<!doctype html><title>Gauss</title><p>${msg}</p>`);
      if (u.searchParams.get("state") !== state) { page("Sign-in state did not match; return to Gauss and run /login again."); reject(new Error("ChatGPT sign-in state mismatch")); return; }
      const error = u.searchParams.get("error");
      if (error) { page("Sign-in was not completed. You can close this tab."); reject(new Error(`ChatGPT sign-in was declined (${error})`)); return; }
      const code = u.searchParams.get("code");
      const clientId = u.searchParams.get("client_id")?.trim() || savedClient;
      if (!code || !clientId) { page("Sign-in returned no code; run /login again."); reject(new Error("ChatGPT sign-in returned no code or client id")); return; }
      if (savedClient && clientId !== savedClient) { page("Sign-in returned a different app registration; run /login again."); reject(new Error("ChatGPT sign-in returned a different client id")); return; }
      page("Signed in to ChatGPT. You can close this tab and return to Gauss.");
      resolve({ code, clientId });
    });
    server.once("error", (err) => reject(err?.code === "EADDRINUSE"
      ? new Error(`Port ${CALLBACK_PORT} is busy (another sign-in in Steak Pi or Codex?). Finish or cancel it, then run /login again.`)
      : err));
    server.listen(CALLBACK_PORT, "127.0.0.1", () => notify?.(url));
  });
  const timer = setTimeout(() => server?.emit("error", new Error("ChatGPT sign-in timed out; run /login again")), timeoutMs);
  timer.unref?.();
  const onAbort = () => server?.emit("error", new Error("ChatGPT sign-in cancelled"));
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const { code, clientId } = await result;
    const token = await requestToken(new URLSearchParams({
      grant_type: "authorization_code", client_id: clientId, code, code_verifier: verifier, redirect_uri: REDIRECT_URI, resource: RESOURCE,
    }), fetchImpl, signal);
    if (typeof token.id_token !== "string" || !token.id_token.trim()) throw new Error("ChatGPT token response has no id_token");
    const credential = credentialFrom(token, clientId);
    await withAuthLock(env, async (file, { owned } = {}) => writeStoreIfOwned(file, { ...readStore(file), openai: credential }, owned));
    return { scopes: credential.scopes };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    server?.close();
    server?.closeAllConnections?.();
  }
}

/**
 * The signed-in ChatGPT account's model catalog (`GET /v1/models`, `models[]`), keeping only entries meant for
 * display (`visibility: "list"`) in the server's order: `{ id, name, efforts, defaultEffort }`.
 */
export async function listChatGptModels({ env = process.env, fetchImpl = fetch, signal, baseUrl = RESOURCE } = {}) {
  const token = await chatGptAccessToken({ env, fetchImpl, signal });
  if (!token) throw new Error(`no ChatGPT sign-in: ${CHATGPT_LOGIN_HINT}`);
  const res = await fetchImpl(`${baseUrl.replace(/\/+$/, "")}/models`, { headers: { authorization: `Bearer ${token}` }, signal });
  if (!res.ok) throw new Error(`ChatGPT model list failed (${res.status})`);
  const data = await res.json().catch(() => null);
  return parseChatGptModels(data);
}

/**
 * `reasoning.effort` values the Responses API accepts. The account catalog also lists ChatGPT/Codex-only modes
 * (`ultra`, `persistent`) that the API refuses with a 400, so a picker must not offer them.
 */
export const RESPONSES_EFFORTS = Object.freeze(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);

export function parseChatGptModels(data) {
  const list = Array.isArray(data?.models) ? data.models : [];
  return list
    .filter((m) => m && typeof m.slug === "string" && m.slug && (m.visibility ?? "list") === "list")
    .map((m) => ({
      id: m.slug,
      name: typeof m.display_name === "string" && m.display_name ? m.display_name : m.slug,
      efforts: (Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels : [])
        .map((l) => (typeof l === "string" ? l : l?.effort))
        .filter((e) => typeof e === "string" && RESPONSES_EFFORTS.includes(e)),
      defaultEffort: typeof m.default_reasoning_level === "string" ? m.default_reasoning_level : null,
    }));
}
