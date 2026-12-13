import { execFile, execFileSync } from "node:child_process";

/**
 * `agy models` catalog parsing.
 *
 * `agy models` prints one `id<TAB>Display Name` line per offered model (the spinner goes to stderr):
 *
 *   <family>-<model>-high	<Family> <Model> (High)
 *   <family>-<model>-low	<Family> <Model> (Low)
 *
 * The id's trailing effort token is a *thought level*, and ACP offers thought levels as their own
 * `thought_level` option, so Gauss keeps model and effort apart: `baseId` is the id ACP's model option
 * offers and `effort` is the level to select after it. No model id is hard-coded here; only the generic
 * thought-level vocabulary shared by ACP agents.
 */

/** Generic ACP thought levels, longest first so `xhigh` wins over a hypothetical `high` suffix. */
export const AGY_EFFORT_LEVELS = Object.freeze(["minimal", "xhigh", "medium", "high", "low", "max"]);

const CLAUDE_FAMILY_RE = /^claude(?:\s|$)/i;

function splitEffort(id) {
  const lower = id.toLowerCase();
  for (const level of AGY_EFFORT_LEVELS) {
    const suffix = `-${level}`;
    if (lower.endsWith(suffix) && id.length > suffix.length) {
      return { baseId: id.slice(0, -suffix.length), effort: level };
    }
  }
  return { baseId: id, effort: "" };
}

function stripEffortFromName(name, effort) {
  if (!effort) return name;
  const m = new RegExp(`\\s*\\(${effort}\\)\\s*$`, "i").exec(name);
  return m ? name.slice(0, m.index).trim() : name;
}

function slug(text) {
  return String(text || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "bucket";
}

/**
 * Parse `agy models` output into catalog entries.
 * Claude-family models are served by the same Google subscription as Gemini, so their display name
 * ends with "(Gemini)" to tell them apart from a Claude Code subscription login.
 */
export function parseAgyModels(text) {
  const entries = [];
  const seen = new Set();
  for (const line of String(text || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const tab = trimmed.indexOf("\t");
    const id = (tab >= 0 ? trimmed.slice(0, tab) : trimmed).trim();
    const name = (tab >= 0 ? trimmed.slice(tab + 1) : "").trim() || id;
    if (!id || /\s/.test(id) || seen.has(id)) continue;
    seen.add(id);
    const { baseId, effort } = splitEffort(id);
    const baseName = stripEffortFromName(name, effort);
    const viaGemini = CLAUDE_FAMILY_RE.test(name);
    entries.push({
      id,
      name,
      baseId,
      baseName,
      effort,
      viaGemini,
      displayName: viaGemini ? `${baseName} (Gemini)` : baseName,
    });
  }
  return entries;
}

/** Run `agy models` and return its catalog entries. */
export function listAgyModelCatalog({ command = "agy", env = process.env, timeoutMs = 20_000 } = {}) {
  const out = execFileSync(command, ["models"], {
    env,
    encoding: "utf8",
    timeout: timeoutMs,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return parseAgyModels(out);
}

/** Run `agy models` asynchronously so interactive UIs never block the event loop. */
export function listAgyModelCatalogAsync({ command = "agy", env = process.env, timeoutMs = 20_000, signal } = {}) {
  return new Promise((resolve, reject) => {
    execFile(command, ["models"], {
      env,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      signal,
    }, (err, stdout) => {
      if (err) reject(err);
      else resolve(parseAgyModels(stdout));
    });
  });
}

/**
 * Group catalog entries by base model (the id ACP's model option offers), keeping the effort levels
 * each base supports in catalog order. Useful for a model picker or `gauss models`.
 */
export function groupAgyModels(entries) {
  const groups = new Map();
  for (const entry of entries || []) {
    const key = entry.baseId;
    if (!groups.has(key)) {
      groups.set(key, { baseId: key, name: entry.displayName, viaGemini: Boolean(entry.viaGemini), efforts: [], ids: [] });
    }
    const group = groups.get(key);
    if (entry.effort && !group.efforts.includes(entry.effort)) group.efforts.push(entry.effort);
    group.ids.push(entry.id);
  }
  return [...groups.values()];
}

export { slug as agyBucketSlug };
