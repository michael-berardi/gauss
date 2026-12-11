import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { DEFAULT_CONTEXT_WINDOW, gaussCacheDir, gaussConfigDir, readJsonSafe, writeJsonAtomic } from "./config.js";

/**
 * Provider-neutral model context-window resolver.
 *
 * Reads context windows already on file (Gauss config, user models.json,
 * provider model stores/caches, and Gauss's own learned provider-reported cache)
 * and falls back to DEFAULT_CONTEXT_WINDOW (1,000,000 tokens) when no entry
 * exists. Carries zero hardcoded model IDs or vendor preferences.
 */

export { DEFAULT_CONTEXT_WINDOW };
const MAX_LEARNED_ENTRIES = 256;

const PROVIDER_ALIASES = {
  claude: ["claude-code", "anthropic"],
  "claude-code": ["anthropic"],
  anthropic: ["claude-code"],
  antigravity: ["agy"],
  agy: ["antigravity", "google", "gemini"],
  gemini: ["google", "agy"],
  google: ["gemini"],
  openai: ["openai-codex", "openai-chat", "openai-compatible"],
  "openai-chat": ["openai", "openai-codex", "openrouter"],
  "openai-compatible": ["openai", "openai-chat", "openrouter"],
  "openai-codex": ["openai"],
};

const EFFORT_SUFFIX_RE = /-(?:off|minimal|low|medium|high|xhigh|max)$/i;

function positiveInt(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function normalizeUrl(url) {
  return typeof url === "string" ? url.trim().replace(/\/+$/, "").toLowerCase() : "";
}

function normalizeProvider(name) {
  return typeof name === "string" ? name.trim().toLowerCase() : "";
}

function resolveHome(env) {
  return env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
}

export function contextWindowsCachePath(env = process.env) {
  return join(gaussCacheDir(env), "context-windows.json");
}

function modelIdCandidates(model, effort) {
  const m = typeof model === "string" ? model.trim() : "";
  if (!m) return [];
  const out = [m];
  const e = typeof effort === "string" ? effort.trim().toLowerCase() : "";
  if (e && !EFFORT_SUFFIX_RE.test(m)) out.push(`${m}-${e}`);
  const stripped = m.replace(EFFORT_SUFFIX_RE, "");
  if (stripped && stripped !== m) out.push(stripped);
  return out;
}

function extractWindowFromEntry(entry) {
  if (typeof entry === "number" || typeof entry === "string") return positiveInt(entry);
  if (!entry || typeof entry !== "object") return 0;
  return positiveInt(entry.contextWindow ?? entry.context_window ?? entry.maxContextTokens ?? entry.contextLength);
}

function matchModelInList(models, model, effort, { allowSiblingEffort = false } = {}) {
  if (!Array.isArray(models) || !models.length || !model) return 0;
  const candidates = modelIdCandidates(model, effort);
  const byId = new Map();
  for (const item of models) {
    if (!item || typeof item !== "object" || typeof item.id !== "string") continue;
    const cw = extractWindowFromEntry(item);
    if (cw > 0) byId.set(item.id, cw);
  }
  for (const cand of candidates) {
    if (byId.has(cand)) return byId.get(cand);
  }
  // Suffix match for vendor-prefixed catalog IDs (e.g., "vendor/model-id")
  for (const cand of candidates) {
    const suffix = `/${cand}`;
    for (const [id, cw] of byId) {
      if (id.endsWith(suffix)) return cw;
    }
  }
  if (allowSiblingEffort) {
    const base = model.replace(EFFORT_SUFFIX_RE, "");
    const prefix = `${base}-`;
    let best = 0;
    for (const [id, cw] of byId) {
      if (id.startsWith(prefix) && EFFORT_SUFFIX_RE.test(id)) {
        if (cw > best) best = cw;
      }
    }
    if (best > 0) return best;
  }
  return 0;
}

function matchModelInMap(map, model, effort, { allowSiblingEffort = true } = {}) {
  if (!map || typeof map !== "object" || Array.isArray(map) || !model) return 0;
  const candidates = modelIdCandidates(model, effort);
  for (const cand of candidates) {
    const cw = extractWindowFromEntry(map[cand]);
    if (cw > 0) return cw;
  }
  if (allowSiblingEffort) {
    const base = model.replace(EFFORT_SUFFIX_RE, "");
    const prefix = `${base}-`;
    let best = 0;
    for (const [id, val] of Object.entries(map)) {
      if (id.startsWith(prefix) && EFFORT_SUFFIX_RE.test(id)) {
        const cw = extractWindowFromEntry(val);
        if (cw > best) best = cw;
      }
    }
    if (best > 0) return best;
  }
  return 0;
}

function lookupConfigOverride({ provider, model, effort, config }) {
  if (!config || typeof config !== "object") return 0;
  const provKey = normalizeProvider(provider);
  const provCfg = (provKey && config.providers?.[provider]) || (provKey && config.providers?.[provKey]);
  if (provCfg && typeof provCfg === "object") {
    if (Array.isArray(provCfg.models)) {
      const cw = matchModelInList(provCfg.models, model, effort);
      if (cw > 0) return cw;
    } else if (provCfg.models && typeof provCfg.models === "object") {
      const cw = matchModelInMap(provCfg.models, model, effort, { allowSiblingEffort: false });
      if (cw > 0) return cw;
    }
    const provWin = extractWindowFromEntry(provCfg);
    if (provWin > 0) return provWin;
  }
  if (config.models && typeof config.models === "object") {
    if (provKey && model) {
      const qualified = extractWindowFromEntry(config.models[`${provKey}/${model}`]);
      if (qualified > 0) return qualified;
    }
    const direct = matchModelInMap(config.models, model, effort, { allowSiblingEffort: false });
    if (direct > 0) return direct;
  }
  return 0;
}

function parseProviderCatalog(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const map = raw.providers && typeof raw.providers === "object" && !Array.isArray(raw.providers)
    ? raw.providers
    : raw;
  const entries = [];
  for (const [key, spec] of Object.entries(map)) {
    if (!spec || typeof spec !== "object" || key.startsWith("$")) continue;
    if (!Array.isArray(spec.models)) continue;
    entries.push({
      id: normalizeProvider(key),
      baseUrl: normalizeUrl(spec.baseUrl),
      models: spec.models,
    });
  }
  return entries.length ? entries : null;
}

function lookupInCatalogEntries(entries, { provider, model, effort, baseUrl, mode }) {
  if (!entries?.length || !model) return 0;
  const normUrl = normalizeUrl(baseUrl);
  const normProv = normalizeProvider(provider);

  if (mode === "exact") {
    if (normUrl) {
      for (const entry of entries) {
        if (entry.baseUrl && entry.baseUrl === normUrl) {
          const cw = matchModelInList(entry.models, model, effort);
          if (cw > 0) return cw;
        }
      }
    }
    if (normProv) {
      for (const entry of entries) {
        if (entry.id === normProv) {
          const cw = matchModelInList(entry.models, model, effort);
          if (cw > 0) return cw;
        }
      }
    }
    return 0;
  }

  if (mode === "alias") {
    const aliases = PROVIDER_ALIASES[normProv] || [];
    for (const alias of aliases) {
      for (const entry of entries) {
        if (entry.id === alias) {
          const cw = matchModelInList(entry.models, model, effort);
          if (cw > 0) return cw;
        }
      }
    }
    return 0;
  }

  // mode === "any": cross-provider exact model match
  for (const entry of entries) {
    const cw = matchModelInList(entry.models, model, effort);
    if (cw > 0) return cw;
  }
  return 0;
}

function lookupInLearnedCache(raw, { provider, model, effort, mode }) {
  const windows = raw?.windows;
  if (!windows || typeof windows !== "object" || !model) return 0;
  const normProv = normalizeProvider(provider);
  const candidates = modelIdCandidates(model, effort);

  const checkProv = (p) => {
    for (const cand of candidates) {
      const cw = extractWindowFromEntry(windows[`${p}/${cand}`]);
      if (cw > 0) return cw;
    }
    const base = model.replace(EFFORT_SUFFIX_RE, "");
    const prefix = `${p}/${base}-`;
    let best = 0;
    for (const [k, v] of Object.entries(windows)) {
      if (k.startsWith(prefix) && EFFORT_SUFFIX_RE.test(k)) {
        const cw = extractWindowFromEntry(v);
        if (cw > best) best = cw;
      }
    }
    return best;
  };

  if (mode === "exact") return normProv ? checkProv(normProv) : 0;
  if (mode === "alias") {
    for (const alias of PROVIDER_ALIASES[normProv] || []) {
      const cw = checkProv(alias);
      if (cw > 0) return cw;
    }
    return 0;
  }
  for (const cand of candidates) {
    const suffix = `/${cand}`;
    for (const [k, v] of Object.entries(windows)) {
      if (k.endsWith(suffix)) {
        const cw = extractWindowFromEntry(v);
        if (cw > 0) return cw;
      }
    }
  }
  return 0;
}

function lookupInAgyProbeCache(raw, { provider, model, effort, mode }) {
  if (!raw || typeof raw !== "object" || !model) return 0;
  const normProv = normalizeProvider(provider);
  const isAgy = normProv === "agy" || normProv === "antigravity";
  if (mode === "exact" && !isAgy) return 0;
  if (mode === "alias" && normProv !== "gemini" && normProv !== "google") return 0;

  const maps = [];
  if (raw.contextWindows && typeof raw.contextWindows === "object") {
    for (const v of Object.values(raw.contextWindows)) {
      if (v && typeof v === "object" && !Array.isArray(v)) maps.push(v);
    }
  }
  if (raw.entries && typeof raw.entries === "object") {
    for (const entry of Object.values(raw.entries)) {
      if (entry?.contextWindows && typeof entry.contextWindows === "object") {
        maps.push(entry.contextWindows);
      }
    }
  }
  for (const map of maps) {
    const cw = matchModelInMap(map, model, effort, { allowSiblingEffort: true });
    if (cw > 0) return cw;
  }
  return 0;
}

function loadSources(env) {
  const sources = [];
  const pushCatalog = (file) => {
    if (!file || !existsSync(file)) return;
    const entries = parseProviderCatalog(readJsonSafe(file, null));
    if (entries) sources.push({ kind: "catalog", entries });
  };

  // 1. Gauss's own optional models.json
  pushCatalog(join(gaussConfigDir(env), "models.json"));

  // 2. Explicit GAUSS_MODELS_FILE override (empty or "none" disables external discovery)
  const explicitFiles = env.GAUSS_MODELS_FILE;
  if (explicitFiles !== undefined) {
    const trimmed = explicitFiles.trim();
    if (trimmed && trimmed.toLowerCase() !== "none") {
      for (const part of trimmed.split(delimiter).filter(Boolean)) {
        pushCatalog(resolve(part));
      }
    }
  } else {
    // 3. Shared agent model files on disk (highest-priority explicit models.json first)
    const piAgentDir = env.PI_CODING_AGENT_DIR?.trim()
      ? resolve(env.PI_CODING_AGENT_DIR.trim())
      : join(resolveHome(env), ".pi", "agent");
    pushCatalog(join(piAgentDir, "models.json"));

    // 4. Gauss's own learned provider-reported cache
    const learnedFile = contextWindowsCachePath(env);
    if (existsSync(learnedFile)) {
      const raw = readJsonSafe(learnedFile, null);
      if (raw?.windows) sources.push({ kind: "learned", raw });
    }

    // 5. Provider probe cache (measured server windows)
    const agyCacheFile = join(piAgentDir, "agy", "models-cache.json");
    if (existsSync(agyCacheFile)) {
      const raw = readJsonSafe(agyCacheFile, null);
      if (raw) sources.push({ kind: "agy-cache", raw });
    }

    // 6. Synced provider model store
    pushCatalog(join(piAgentDir, "models-store.json"));
    return sources;
  }

  // Always include Gauss's own learned cache even when GAUSS_MODELS_FILE is set
  const learnedFile = contextWindowsCachePath(env);
  if (existsSync(learnedFile)) {
    const raw = readJsonSafe(learnedFile, null);
    if (raw?.windows) sources.push({ kind: "learned", raw });
  }
  return sources;
}

/**
 * Look up a model's context window from local config, on-file model catalogs,
 * and Gauss's learned provider cache. Returns 0 when nothing is on file.
 */
export function lookupModelContextWindow({ provider = "", model = "", effort = "", baseUrl = "", config = null, env = process.env } = {}) {
  if (!model) return 0;

  const fromConfig = lookupConfigOverride({ provider, model, effort, config });
  if (fromConfig > 0) return fromConfig;

  const sources = loadSources(env);
  for (const mode of ["exact", "alias", "any"]) {
    for (const src of sources) {
      let cw = 0;
      if (src.kind === "catalog") {
        cw = lookupInCatalogEntries(src.entries, { provider, model, effort, baseUrl, mode });
      } else if (src.kind === "learned") {
        cw = lookupInLearnedCache(src.raw, { provider, model, effort, mode });
      } else if (src.kind === "agy-cache") {
        cw = lookupInAgyProbeCache(src.raw, { provider, model, effort, mode });
      }
      if (cw > 0) return cw;
    }
  }
  return 0;
}

/**
 * Resolve the effective startup contextWindow and whether it was explicitly pinned.
 */
export function resolveModelContextWindow({
  provider = "",
  model = "",
  effort = "",
  baseUrl = "",
  explicit = null,
  config = null,
  fallback = DEFAULT_CONTEXT_WINDOW,
  env = process.env,
} = {}) {
  const cliExplicit = positiveInt(explicit);
  if (cliExplicit > 0) return { contextWindow: cliExplicit, explicit: true };

  const envExplicit = positiveInt(env.GAUSS_CONTEXT_WINDOW);
  if (envExplicit > 0) return { contextWindow: envExplicit, explicit: true };

  const cfgGlobalExplicit = config?.explicitContextWindow ? positiveInt(config.contextWindow) : 0;
  if (cfgGlobalExplicit > 0) return { contextWindow: cfgGlobalExplicit, explicit: true };

  const cfgModelExplicit = lookupConfigOverride({ provider, model, effort, config });
  if (cfgModelExplicit > 0) return { contextWindow: cfgModelExplicit, explicit: true };

  const onFile = lookupModelContextWindow({ provider, model, effort, baseUrl, config: null, env });
  if (onFile > 0) return { contextWindow: onFile, explicit: false };

  return { contextWindow: positiveInt(fallback) || DEFAULT_CONTEXT_WINDOW, explicit: false };
}

/**
 * Persist a provider-reported context window so subsequent startups of this model
 * show the exact window immediately before turn 1. Writes only when changed and
 * bounds the file to MAX_LEARNED_ENTRIES entries.
 */
export function recordLearnedContextWindow({ provider = "", model = "", contextWindow = 0, env = process.env } = {}) {
  const normProv = normalizeProvider(provider);
  const trimmedModel = typeof model === "string" ? model.trim() : "";
  const cw = positiveInt(contextWindow);
  if (!normProv || !trimmedModel || !cw || normProv === "mock") return false;

  const file = contextWindowsCachePath(env);
  const current = readJsonSafe(file, null);
  const windows = current?.windows && typeof current.windows === "object" && !Array.isArray(current.windows)
    ? { ...current.windows }
    : {};
  const key = `${normProv}/${trimmedModel}`;
  const prev = extractWindowFromEntry(windows[key]);
  if (prev === cw) return false;

  windows[key] = { contextWindow: cw, updatedAt: Date.now() };
  const keys = Object.keys(windows);
  if (keys.length > MAX_LEARNED_ENTRIES) {
    keys
      .sort((a, b) => Number(windows[b]?.updatedAt || 0) - Number(windows[a]?.updatedAt || 0))
      .slice(MAX_LEARNED_ENTRIES)
      .forEach((k) => { delete windows[k]; });
  }
  writeJsonAtomic(file, { version: 1, windows }, 0o600);
  return true;
}
