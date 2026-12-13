import { randomBytes, createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmdirSync, statSync, utimesSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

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
function readStore(file) {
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
  const file = authFile(env);
  return withAuthLock(env, async () => {
    const store = readStore(file);
    if (!store.openai || store.openai.type !== "oauth") return false;
    delete store.openai;
    writeStoreAtomic(file, store);
    return true;
  });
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

function writeStoreAtomic(file, data) {
  const tmp = `${file}.gauss-${process.pid}-${randomBytes(4).toString("hex")}.tmp`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeSync(fd, `${JSON.stringify(data, null, 2)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, file);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Hold Steak Pi's auth.json lock (a `<file>.lock` directory, as proper-lockfile makes it) while `fn` runs.
 * The lock's mtime is refreshed while held so the other tool never judges it stale; a lock older than 30 s
 * is stale and taken over, exactly as proper-lockfile does.
 */
export async function withAuthLock(env, fn) {
  const file = authFile(env);
  mkdirSync(piAgentDir(env), { recursive: true, mode: 0o700 });
  const lock = `${file}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (let attempt = 0; ; attempt++) {
    try {
      mkdirSync(lock);
      break;
    } catch (err) {
      if (err?.code !== "EEXIST") throw new Error(`ChatGPT sign-in lock ${lock} cannot be taken: ${err?.code || err}`);
      let age = 0;
      try { age = Date.now() - statSync(lock).mtimeMs; } catch { continue; }
      if (age > LOCK_STALE_MS) {
        try { rmdirSync(lock); } catch { /* another process took it over */ }
        continue;
      }
      if (Date.now() > deadline) throw new Error(`ChatGPT sign-in lock ${lock} is held by another process (Steak Pi?); try again`);
      await sleep(Math.min(50 * 2 ** attempt, 1000));
    }
  }
  const touch = setInterval(() => { try { const t = new Date(); utimesSync(lock, t, t); } catch { /* lock gone */ } }, LOCK_STALE_MS / 3);
  touch.unref?.();
  try {
    return await fn(file);
  } finally {
    clearInterval(touch);
    try { rmdirSync(lock); } catch { /* already released */ }
  }
}

async function requestToken(body, fetchImpl, signal) {
  const res = await fetchImpl(TOKEN_URL, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
    body,
    signal,
  });
  const text = await res.text().catch(() => "");
  if (!res.ok) {
    let code = "";
    try { code = JSON.parse(text)?.error || ""; } catch { /* not JSON */ }
    const err = new Error(`ChatGPT token request failed (${res.status}${code ? ` ${code}` : ""})`);
    err.status = res.status;
    err.code = code;
    throw err;
  }
  try {
    const data = JSON.parse(text);
    if (data && typeof data === "object") return data;
  } catch { /* fall through */ }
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
  return withAuthLock(env, async (file) => {
    const store = readStore(file);
    const entry = store.openai;
    if (!entry || entry.type !== "oauth") return "";
    if (fresh(entry)) return entry.access; // the other tool renewed it while we waited
    if (typeof entry.refresh !== "string" || !entry.refresh || typeof entry.clientId !== "string" || !entry.clientId) {
      throw new Error(`ChatGPT sign-in expired and has no refresh token: ${CHATGPT_LOGIN_HINT}`);
    }
    let token;
    try {
      token = await requestToken(new URLSearchParams({
        grant_type: "refresh_token", client_id: entry.clientId, refresh_token: entry.refresh, resource: RESOURCE,
      }), fetchImpl, signal);
    } catch (err) {
      if (err.status === 400 || err.status === 401) {
        throw new Error(`ChatGPT sign-in expired and OpenAI refused to renew it (${err.code || err.status}): ${CHATGPT_LOGIN_HINT}`);
      }
      throw new Error(`ChatGPT sign-in could not be renewed: ${err.message}`);
    }
    const next = credentialFrom(token, entry.clientId, now());
    writeStoreAtomic(file, { ...store, openai: next });
    return next.access;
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
    await withAuthLock(env, async (file) => writeStoreAtomic(file, { ...readStore(file), openai: credential }));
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
