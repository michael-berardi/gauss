import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Provider-neutral configuration loader.
 * Zero built-in default models, providers, fallbacks, or paid grants:
 * every route is explicitly supplied by the user via CLI flags, env, or config.json.
 */

export const DEFAULT_CONTEXT_WINDOW = 1_000_000;
export const DEFAULT_MAX_TURNS = 500;

/** Strict session identifier check: single path segment, ASCII alnum/._-, never traversal. */
export function isValidSessionId(id) {
  return typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id) && !id.includes("..");
}

export function homeDir(env = process.env) {
  return env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
}

export function gaussConfigDir(env = process.env) {
  if (env.GAUSS_CONFIG_DIR?.trim()) return resolve(env.GAUSS_CONFIG_DIR.trim());
  const xdg = env.XDG_CONFIG_HOME?.trim();
  return xdg ? join(xdg, "gauss") : join(homeDir(env), ".config", "gauss");
}

export function gaussCacheDir(env = process.env) {
  if (env.GAUSS_CACHE_DIR?.trim()) return resolve(env.GAUSS_CACHE_DIR.trim());
  const xdg = env.XDG_CACHE_HOME?.trim();
  return xdg ? join(xdg, "gauss") : join(homeDir(env), ".cache", "gauss");
}

export function gaussDataDir(env = process.env) {
  if (env.GAUSS_DATA_DIR?.trim()) return resolve(env.GAUSS_DATA_DIR.trim());
  const xdg = env.XDG_DATA_HOME?.trim();
  return xdg ? join(xdg, "gauss") : join(homeDir(env), ".local", "share", "gauss");
}

export function sessionsRoot(env = process.env) {
  return join(gaussDataDir(env), "sessions");
}

export function configPath(env = process.env) {
  return join(gaussConfigDir(env), "config.json");
}

export function trustedPathsFile(env = process.env) {
  return join(gaussConfigDir(env), "trusted.json");
}

export function readJsonSafe(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

export function writeJsonAtomic(file, data, mode = 0o600) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode });
  renameSync(tmp, file);
  try { chmodSync(file, mode); } catch { /* ignore on non-POSIX */ }
}

// Names that reach the same provider here: a ban on one holds for the other.
const SAME_PROVIDER = [["agy", "antigravity"], ["claude-code", "claude"], ["openai-chat", "openai-compatible"], ["openai", "openai-codex"]];

/** `*` matches any run of characters; case does not count. */
function globMatch(pattern, value) {
  const source = pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[\\s\\S]*");
  return new RegExp(`^${source}$`, "i").test(value);
}

/** Why `provider` and `model` must not be used under the user's `blockedModels`, or "" when they may be. */
export function routeRefusal(provider, model, env = process.env) {
  const file = configPath(env);
  let text;
  try { text = readFileSync(file, "utf8"); } catch { return ""; }
  const shape = `blockedModels in ${file} must be a list of {"match": "provider/model", "reason": "text"} entries in valid JSON`;
  let raw = null;
  try { raw = JSON.parse(text); } catch { /* reported below if it names a ban */ }
  // A broken file is otherwise ignored; one that names a ban must not lose it that way.
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return text.includes('"blockedModels"') ? shape : "";
  if (!Object.hasOwn(raw, "blockedModels")) return "";
  const list = raw.blockedModels;
  if (!Array.isArray(list) || !list.every((e) => e && typeof e.match === "string" && e.match
    && (e.reason === undefined || typeof e.reason === "string"))) return shape;
  // Trimmed as createProvider does it.
  const name = String(provider || "").trim();
  const id = String(model || "").trim();
  if (!name && !id) return "";
  const names = SAME_PROVIDER.find((group) => group.includes(name.toLowerCase())) || [name];
  const hit = list.find((e) => [id, ...names.map((n) => `${n}/${id}`)].some((v) => globMatch(e.match, v)));
  return hit ? `${name}/${id} is blocked${hit.reason ? `: ${hit.reason}` : ""} (blockedModels in ${file})` : "";
}

export function loadConfig(env = process.env) {
  const raw = readJsonSafe(configPath(env), {});
  const cfg = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  return {
    provider: env.GAUSS_PROVIDER?.trim() || cfg.provider || "",
    model: env.GAUSS_MODEL?.trim() || cfg.model || "",
    effort: env.GAUSS_EFFORT?.trim() || cfg.effort || "",
    baseUrl: env.GAUSS_BASE_URL?.trim() || cfg.baseUrl || "",
    apiKeyEnv: env.GAUSS_API_KEY_ENV?.trim() || cfg.apiKeyEnv || "",
    maxOutputTokens: Number(env.GAUSS_MAX_OUTPUT_TOKENS || cfg.maxOutputTokens || 16384),
    contextWindow: Number(env.GAUSS_CONTEXT_WINDOW || cfg.contextWindow || DEFAULT_CONTEXT_WINDOW),
    explicitContextWindow: Boolean(env.GAUSS_CONTEXT_WINDOW || cfg.contextWindow),
    bashTimeoutS: Number(env.GAUSS_BASH_TIMEOUT_S || cfg.bashTimeoutS || 120),
    maxOutputChars: Number(env.GAUSS_MAX_OUTPUT_CHARS || cfg.maxOutputChars || 12000),
    maxParallelTools: Number(env.GAUSS_MAX_PARALLEL_TOOLS || cfg.maxParallelTools || 6),
    maxTurns: Number(env.GAUSS_MAX_TURNS || cfg.maxTurns || DEFAULT_MAX_TURNS),
    explicitMaxTurns: Boolean(env.GAUSS_MAX_TURNS || cfg.maxTurns),
    maxRetries: Number(env.GAUSS_MAX_RETRIES || (cfg.maxRetries ?? 2)),
    autoCompact: Boolean(cfg.autoCompact ?? false),
    autoCompress: autoCompressConfig(cfg.autoCompress, env),
    workspaceSnapshot: cfg.workspaceSnapshot !== false,
    meter: cfg.meter !== false,
    rates: cfg.rates && typeof cfg.rates === "object" ? cfg.rates : null,
    finishGuard: finishGuardConfig(cfg.finishGuard, env),
    updates: cfg.updates && typeof cfg.updates === "object" ? cfg.updates : {},
    providers: cfg.providers && typeof cfg.providers === "object" ? cfg.providers : {},
    models: cfg.models && typeof cfg.models === "object" ? cfg.models : {},
  };
}

/**
 * Finish guard: on unless the config (`false`, "off", `{ enabled: false }`) or GAUSS_FINISH_GUARD=0|false|off|no says
 * otherwise. Mirrors `finishGuardSettings` in finish-guard.js; this file imports no other module of Gauss.
 */
function finishGuardConfig(raw, env) {
  const off = (value) => /^(?:0|false|off|no)$/i.test(String(value ?? "").trim());
  const own = raw && typeof raw === "object" ? raw : {};
  return {
    enabled: !off(env.GAUSS_FINISH_GUARD) && !off(raw) && own.enabled !== false,
    maxPushes: Number.isInteger(own.maxPushes) && own.maxPushes >= 0 ? Math.min(own.maxPushes, 20) : 3,
    ...(typeof own.message === "string" && own.message.trim() ? { message: own.message.trim() } : {}),
  };
}

export function saveConfigPatch(patch, env = process.env) {
  const file = configPath(env);
  const current = readJsonSafe(file, {});
  const next = { ...(current && typeof current === "object" ? current : {}), ...patch };
  writeJsonAtomic(file, next, 0o600);
  return next;
}

export function isTrustedDir(dir, env = process.env) {
  const target = resolve(dir);
  const list = readJsonSafe(trustedPathsFile(env), []);
  if (!Array.isArray(list)) return false;
  return list.some((entry) => {
    if (typeof entry !== "string" || !entry) return false;
    const base = resolve(entry);
    return target === base || target.startsWith(`${base}/`) || target.startsWith(`${base}\\`);
  });
}

export function trustDir(dir, env = process.env) {
  const target = resolve(dir);
  const list = readJsonSafe(trustedPathsFile(env), []);
  const next = Array.isArray(list) ? [...new Set([...list, target])] : [target];
  writeJsonAtomic(trustedPathsFile(env), next, 0o600);
  return next;
}

export function requireRoute(opts) {
  if (!opts.provider) {
    throw new Error(
      "No provider configured. Pass --provider <anthropic|openai|openai-codex|openai-chat|gemini|claude-code|agy> "
      + "(or set GAUSS_PROVIDER or `gauss config set provider <name>`).",
    );
  }
  if (!opts.model) {
    throw new Error(
      `No model configured for provider "${opts.provider}". Pass --model <model-id> `
      + "(or set GAUSS_MODEL or `gauss config set model <id>`).",
    );
  }
}

export function packageVersion() {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    return String(pkg.version || "0.0.0");
  } catch {
    return "0.0.0";
  }
}

export function repoSlug() {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    const url = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url || "";
    const match = /github\.com[:/]([^/]+\/[^/.]+?)(?:\.git)?$/i.exec(url);
    return match ? match[1] : "";
  } catch {
    return "";
  }
}

export function binDirPath() {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "bin"); // a URL's pathname keeps spaces as %20
}

export function exists(file) {
  return existsSync(file);
}

/** Topic-shift UltraCompress auto-compress: on by default unless disabled in config or GAUSS_AUTO_COMPRESS=0|false|off|no. */
function autoCompressConfig(raw, env) {
  const off = (value) => /^(?:0|false|off|no)$/i.test(String(value ?? "").trim());
  const envVal = env?.GAUSS_AUTO_COMPRESS;
  if (envVal !== undefined && envVal !== "") return { enabled: !off(envVal) };
  if (raw === false || (typeof raw === "string" && off(raw))) return { enabled: false };
  if (raw && typeof raw === "object") {
    return { ...raw, enabled: raw.enabled !== false };
  }
  return { enabled: true };
}
