import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { redactSecrets } from "./errors.js";
import { BASH_TOOL } from "./prompt.js";
import { SUPPORTED_PROVIDERS } from "./providers/names.js";
import { headChars, headUtf8Bytes } from "./text.js";

/**
 * Provider-neutral, zero-dependency parallel subagent runtime for Gauss (USAP-compatible semantics).
 * Spawns bounded headless child `GaussAgent` workers concurrently with optional provider/model/effort
 * overrides, owned/read path scope instructions, background runs, deterministic redacted live worker
 * telemetry for the TUI, bounded hub result retrieval, and status/wait/cancel hub controls.
 *
 * Note: `ownedPaths` and `readPaths` are prompt-level scope instructions; shell commands via `bash`
 * remain unrestricted unless `allowBash: false` is set (at run or task level) or a host policy restricts it.
 */

export const USAP_MAX_CONCURRENCY = 12;
export const USAP_MAX_WORKER_TURNS = 128;
/** Default per-worker turn budget when neither the task nor the run sets `maxTurns`. */
export const USAP_DEFAULT_WORKER_TURNS = 48;
const MAX_RETAINED_COMPLETED_RUNS = 24;
const MAX_SUMMARY_BYTES = 7_500;
const MAX_SINGLE_WORKER_BYTES = 6_800;
const MAX_ERROR_CHARS = 480;

const RECOGNIZED_PROVIDERS = new Set([
  ...SUPPORTED_PROVIDERS,
  "openai-codex",
  "openai-compatible",
  "claude",
  "antigravity",
]);

const GATEWAY_PROVIDERS = new Set(["openai-chat", "openai-compatible"]);

function providerFamily(name) {
  const key = String(name || "").trim().toLowerCase();
  if (!key) return "";
  if (key === "openai-codex" || key === "openai-chat" || key === "openai-compatible") return "openai";
  if (key === "claude") return "claude-code";
  if (key === "antigravity") return "agy";
  return key;
}

function parseProviderModel(rawModel, explicitProvider = "") {
  const prov = String(explicitProvider || "").trim().toLowerCase();
  const modelStr = String(rawModel || "").trim();
  if (prov && !RECOGNIZED_PROVIDERS.has(prov)) {
    throw new Error(`usap_subagents: unknown provider "${explicitProvider}". Supported providers: ${SUPPORTED_PROVIDERS.join(", ")}.`);
  }
  // Only strip/validate a provider/ prefix when an explicit provider was provided;
  // otherwise keep slash-containing model IDs opaque for gateway/compatible providers (PRIVACY.md).
  if (prov) {
    const slash = modelStr.indexOf("/");
    if (slash > 0) {
      const prefix = modelStr.slice(0, slash).trim().toLowerCase();
      const rest = modelStr.slice(slash + 1).trim();
      if (RECOGNIZED_PROVIDERS.has(prefix)) {
        if (providerFamily(prov) !== providerFamily(prefix) && prov !== prefix) {
          throw new Error(`usap_subagents: conflicting provider "${explicitProvider}" and model prefix "${prefix}/..."`);
        }
        if (!rest) {
          throw new Error(`usap_subagents: model "${rawModel}" is missing a model id after "${prefix}/"`);
        }
        return { provider: prov, model: rest, explicitProvider: true };
      }
    }
  }
  return { provider: prov, model: modelStr, explicitProvider: Boolean(prov) };
}

function splitRecognizedProviderPrefix(rawModel) {
  const modelStr = String(rawModel || "").trim();
  const slash = modelStr.indexOf("/");
  if (slash <= 0) return null;
  const prefix = modelStr.slice(0, slash).trim().toLowerCase();
  const rest = modelStr.slice(slash + 1).trim();
  if (!rest || !RECOGNIZED_PROVIDERS.has(prefix)) return null;
  return { prefix, rest };
}

function stripSameProviderPrefix(rawModel, effectiveProvider) {
  const modelStr = String(rawModel || "").trim();
  const eff = String(effectiveProvider || "").trim().toLowerCase();
  if (!modelStr || !eff || GATEWAY_PROVIDERS.has(eff)) return modelStr;
  const split = splitRecognizedProviderPrefix(modelStr);
  if (!split || GATEWAY_PROVIDERS.has(split.prefix)) return modelStr;
  if (providerFamily(split.prefix) === providerFamily(eff)) return split.rest;
  return modelStr;
}

function parseStrictPositiveInt(value, name, { min = 1, max, fallback } = {}) {
  if (value === undefined) return fallback;
  if (typeof value !== "number" && typeof value !== "string") {
    throw new Error(`usap_subagents: \`${name}\` must be an integer >= ${min} (got ${JSON.stringify(value)})`);
  }
  if (typeof value === "string" && !/^[+-]?\d+$/.test(value.trim())) {
    throw new Error(`usap_subagents: \`${name}\` must be an integer >= ${min} (got ${JSON.stringify(value)})`);
  }
  const n = typeof value === "number" ? value : Number(value.trim());
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min) {
    throw new Error(`usap_subagents: \`${name}\` must be an integer >= ${min} (got ${JSON.stringify(value)})`);
  }
  return max ? Math.min(max, n) : n;
}

function parseStrictBoolean(value, name, fallback) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "boolean") {
    throw new Error(`usap_subagents: \`${name}\` must be a boolean (got ${JSON.stringify(value)})`);
  }
  return value;
}

const SCOPE_HINT = "Give editors nonempty ownedPaths per task; otherwise workers are instructed to be read-only (not sandboxed).";
export const USAP_DISPATCH_HINT = `${SCOPE_HINT} For routing and examples use usap_subagents({action:"help"}).`;
const WAIT_MS_SCHEMA = Object.freeze({ type: "integer", description: "Alternative wait timeout in milliseconds (1..120000; timeout_s takes precedence)" });

export const USAP_DISPATCH_SCHEMA = Object.freeze({
  name: "usap_subagents",
  description:
    "Run independent subtasks in parallel with bounded headless worker agents (USAP). Always prefer usap_subagents over spawning raw CLI subagents via bash. Set background:true to continue working and poll via usap_hub. On MCP bridges that strip nested array objects, pass tasksJson as a JSON-encoded array string. " + USAP_DISPATCH_HINT,
  parameters: {
    type: "object",
    properties: {
      goal: { type: "string", description: "Shared goal for this parallel worker group" },
      tasks: {
        type: "array",
        description: "Independent tasks to run in parallel ({ label, task } objects). If an MCP bridge strips nested array objects, pass tasksJson instead.",
        items: {
          type: "object",
          properties: {
            label: { type: "string", description: "Short worker label" },
            task: { type: "string", description: "Complete self-contained task brief" },
            cwd: { type: "string", description: "Optional working directory for this worker" },
            provider: { type: "string", description: `Optional provider override for this worker (${SUPPORTED_PROVIDERS.join(", ")})` },
            model: { type: "string", description: "Optional model ID for this worker (pass `provider` separately to target another provider)" },
            effort: { type: "string", description: "Optional thinking effort override" },
            ownedPaths: { type: "array", items: { type: "string" }, description: "Prompt-level paths this worker owns for edits (disjoint across parallel writers)" },
            readPaths: { type: "array", items: { type: "string" }, description: "Prompt-level read-only scope paths" },
            allowBash: { type: "boolean", description: "Allow bash tool (default true; cannot override run-level allowBash:false)" },
            maxTurns: { type: "integer", description: `Optional max turns per worker (default ${USAP_DEFAULT_WORKER_TURNS}, max ${USAP_MAX_WORKER_TURNS})` },
          },
          required: ["label", "task"],
        },
      },
      tasksJson: {
        type: "string",
        description: "Optional JSON-encoded array of task objects (fallback when a tool bridge drops nested array objects)",
      },
      workers: {
        type: "array",
        description: "Alias for tasks",
        items: { type: "object" },
      },
      workersJson: {
        type: "string",
        description: "Alias for tasksJson",
      },
      task: { type: "string", description: "Shorthand for a one-worker dispatch: a complete self-contained task brief (used when `tasks` is omitted)" },
      prompt: { type: "string", description: "Alias for the one-worker `task` shorthand" },
      label: { type: "string", description: "Worker label for the one-worker `task` shorthand (default \"worker\")" },
      ownedPaths: { type: "array", items: { type: "string" }, description: "Owned edit paths for the one-worker `task` shorthand" },
      readPaths: { type: "array", items: { type: "string" }, description: "Read-only scope paths for the one-worker `task` shorthand" },
      provider: { type: "string", description: `Optional run-level default provider override for all workers (${SUPPORTED_PROVIDERS.join(", ")})` },
      model: { type: "string", description: "Optional run-level default model ID for all workers (pass `provider` separately to target another provider)" },
      effort: { type: "string", description: "Optional run-level default thinking effort override for all workers" },
      cwd: { type: "string", description: "Optional run-level default working directory for all workers" },
      allowBash: { type: "boolean", description: "Optional run-level bash permission (default true; false disables bash for all workers)" },
      maxTurns: { type: "integer", description: `Optional run-level default max turns per worker (default ${USAP_DEFAULT_WORKER_TURNS}, max ${USAP_MAX_WORKER_TURNS})` },
      background: { type: "boolean", description: "Return immediately with runId and poll via usap_hub (default false)" },
      maxConcurrency: { type: "integer", description: `Max parallel workers (default 4, max ${USAP_MAX_CONCURRENCY})` },
      action: { type: "string", description: "Optional hub action: list | status | wait | cancel | help (prefer usap_hub directly)" },
      op: { type: "string", description: "Alias for hub action (prefer usap_hub directly)" },
      runId: { type: "string", description: "Target runId when forwarding a hub action" },
      timeout_s: { type: "integer", description: "Wait timeout in seconds when forwarding wait" },
      timeoutMs: WAIT_MS_SCHEMA,
      worker: { type: "string", description: "Worker label or 1-based index when forwarding status" },
      offset: { type: "integer", description: "Optional UTF-8 byte offset for paginated single-worker retrieval" },
      compact: { type: "boolean", description: "Compact summary without worker outputs when forwarding status" },
    },
    additionalProperties: false,
  },
});

export const USAP_HUB_SCHEMA = Object.freeze({
  name: "usap_hub",
  description: "Inspect, wait on, or cancel parallel subagent runs started by usap_subagents. Pass `worker` on status to retrieve one worker's full output without truncation.",
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", description: "Hub action: list | status | wait | cancel | help (common aliases such as stop, tail or routes are accepted)" },
      runId: { type: "string", description: "Target runId (for status, wait, cancel)" },
      worker: { type: "string", description: "Optional worker label or 1-based index to retrieve full output for a single worker (for status)" },
      offset: { type: "integer", description: "Optional UTF-8 byte offset for paginated single-worker output retrieval (default 0)" },
      compact: { type: "boolean", description: "Return compact status without worker output bodies (default false)" },
      timeout_s: { type: "integer", description: "Optional wait timeout in seconds (1..120, default 60)" },
      timeoutMs: WAIT_MS_SCHEMA,
    },
    required: ["action"],
    additionalProperties: false,
  },
});

const HUB_ACTION_ALIASES = new Map([
  ["list", "list"],
  ["ls", "list"],
  ["runs", "list"],
  ["status", "status"],
  ["get", "status"],
  ["inspect", "status"],
  ["check", "status"],
  ["poll", "status"],
  ["tail", "status"],
  ["logs", "status"],
  ["log", "status"],
  ["output", "status"],
  ["result", "status"],
  ["results", "status"],
  ["show", "status"],
  ["view", "status"],
  ["wait", "wait"],
  ["await", "wait"],
  ["join", "wait"],
  ["cancel", "cancel"],
  ["stop", "cancel"],
  ["abort", "cancel"],
  ["kill", "cancel"],
  ["help", "help"],
  ["?", "help"],
  ["routes", "help"],
  ["models", "help"],
  ["providers", "help"],
  ["usage", "help"],
  ["options", "help"],
]);

/** Brief list of valid hub actions plus accepted aliases, for error messages and help text. */
export const HUB_ACTIONS_HINT = "list, status, wait, cancel, help (aliases: ls/runs -> list; get/inspect/check/poll/tail/logs/log/output/result/results/show/view -> status; await/join -> wait; stop/abort/kill -> cancel; ?/routes/models/providers/usage/options -> help)";

export function normalizeHubAction(raw) {
  const key = String(raw || "").trim().toLowerCase();
  return HUB_ACTION_ALIASES.get(key) || "";
}
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const WRAPPER_CMDS = new Set(["env", "command", "sudo", "nohup", "time", "nice", "ionice", "exec"]);
const SETUP_BUILTINS = new Set(["cd", "pushd", "popd", "set", "umask", "ulimit", "export", "unset"]);

function isUsableTaskArray(arr) {
  return Array.isArray(arr)
    && arr.length > 0
    && !arr.some((item) => item === null || item === undefined);
}

function parseJsonTaskString(raw, fieldName) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return null;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    const msg = err?.message || String(err);
    let hint = "";
    const posMatch = /position\s+(\d+)/i.exec(msg);
    if (posMatch) {
      const pos = Number(posMatch[1]);
      if (Number.isFinite(pos) && pos >= 0 && pos <= trimmed.length) {
        const start = Math.max(0, pos - 32);
        const end = Math.min(trimmed.length, pos + 32);
        const excerpt = redactSecrets(trimmed.slice(start, end)).replace(/\s+/g, " ").trim();
        if (excerpt) {
          hint = ` near "${start > 0 ? "…" : ""}${excerpt}${end < trimmed.length ? "…" : ""}"`;
        }
      }
    }
    throw new Error(`usap_subagents: invalid JSON in ${fieldName}: ${msg}${hint}`);
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error(`usap_subagents: \`${fieldName}\` must be a JSON-encoded non-empty array of { label, task, ... } objects`);
  }
  return parsed;
}

function normalizeRawTasks(raw) {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(
      "usap_subagents: `tasks` must be a non-empty array of { label, task, ... } objects "
      + "(or pass `tasksJson` as a JSON-encoded array string). Each worker needs a self-contained `task` brief.",
    );
  }

  const normalized = [];
  const badEntries = [];
  const missingTask = [];

  for (let idx = 0; idx < raw.length; idx++) {
    let item = raw[idx];
    if (typeof item === "string") {
      const trimmed = item.trim();
      if (!trimmed) {
        badEntries.push(idx);
        continue;
      }
      if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) item = parsed;
          else item = { label: `worker-${idx + 1}`, task: trimmed };
        } catch {
          item = { label: `worker-${idx + 1}`, task: trimmed };
        }
      } else {
        item = { label: `worker-${idx + 1}`, task: trimmed };
      }
    }

    if (!item || typeof item !== "object" || Array.isArray(item)) {
      badEntries.push(idx);
      continue;
    }

    const taskText = String(item.task ?? item.prompt ?? item.brief ?? item.description ?? "").trim();
    if (!taskText) {
      missingTask.push(idx);
      continue;
    }

    const label = String(item.label || item.name || item.id || `worker-${idx + 1}`).trim();
    // Validate task-level optional fields early
    const taskMaxTurns = item.maxTurns !== undefined
      ? parseStrictPositiveInt(item.maxTurns, `tasks[${idx}].maxTurns`, { min: 1, max: USAP_MAX_WORKER_TURNS })
      : undefined;
    const taskAllowBash = item.allowBash !== undefined
      ? parseStrictBoolean(item.allowBash, `tasks[${idx}].allowBash`, true)
      : undefined;
    if (item.provider !== undefined || item.model !== undefined) {
      parseProviderModel(item.model || "", item.provider || "");
    }
    normalized.push({
      ...item,
      label,
      task: taskText,
      ...(taskMaxTurns !== undefined ? { maxTurns: taskMaxTurns } : {}),
      ...(taskAllowBash !== undefined ? { allowBash: taskAllowBash } : {}),
    });
  }

  if (badEntries.length > 0) {
    throw new Error(
      `usap_subagents: \`tasks\` contains ${badEntries.length} null/invalid entry(s) (indices: ${badEntries.join(", ")}). `
      + `Each entry must be { label, task, ... } or a non-empty task string. `
      + `If your MCP bridge dropped nested objects from the array, pass \`tasksJson\` as a JSON-encoded string (e.g. tasksJson: "[{\\"label\\":\\"w1\\",\\"task\\":\\"...\\"}]").`,
    );
  }
  if (missingTask.length > 0) {
    throw new Error(`usap_subagents: task entry(s) at index ${missingTask.join(", ")} are missing a non-empty \`task\` brief.`);
  }
  return normalized;
}

function firstNonEmptyText(...values) {
  for (const v of values) {
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
}

/** Goal for the one-worker shorthand: the task's first non-empty line, trimmed to ~120 chars. */
function deriveGoalFromTask(taskText) {
  const line = String(taskText || "").split(/\r?\n/).map((l) => l.trim()).find(Boolean) || "";
  if (line.length <= 120) return line;
  return `${line.slice(0, 119).trimEnd()}…`;
}

/**
 * Pure normalization for `usap_subagents` inputs, shared by dispatch execution and TUI call labels.
 * Returns either `{ kind: "hub", ... }` for hub-action forwarding or `{ kind: "dispatch", ... }`.
 */
/**
 * True when a tool-free worker's reply contains a tool invocation written out as markup (`<invoke name=…>`, possibly
 * inside `<function_calls>`) on a line of its own, outside fenced code: text that only pretends a command ran.
 */
function hasInvocationMarkup(text) {
  const prose = String(text || "").replace(/(^|\n)[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\2[ \t]*(?=\n|$)|$)/g, "$1");
  return /(?:^|\n)[ \t]*(?:<function_calls\s*>\s*)?<invoke\s+name\s*=\s*["'][\w.-]+["']\s*>/i.test(prose);
}

/** An API's refusal of a request whose history holds tool calls but which defines no tools. */
const MISSING_TOOLS_TEXT = [
  /\bmust (?:also )?(?:define|declare|provide|include|specify) (?:the )?(?:tools|functions)\b/i,
  /\b(?:tools|functions|tool definitions|function declarations) (?:are|is|must be|need to be) (?:required|defined|declared|provided|missing)\b/i,
  /\brequires? (?:the )?(?:tools|tool definitions|function declarations)\b/i,
  /\bmissing (?:tool|function) (?:definitions?|declarations?)\b/i,
  /\bno (?:tools|tool definitions|function declarations) (?:were |are )?(?:defined|declared|provided|given)\b/i,
];
function isMissingToolsRefusal(err) {
  if (!err || err.noRetry === true) return false;
  // Every status in the cause chain must be absent or 400: a 401 or 5xx is not this refusal, whatever it says.
  for (let e = err, i = 0; e && typeof e === "object" && i < 16; e = e.cause, i++) {
    for (const v of [e.status, e.statusCode, e.response?.status]) {
      const n = typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v) : NaN;
      if (Number.isFinite(n) && n !== 0 && n !== 400) return false;
    }
  }
  const text = String(err.message || "");
  if (/(?:\bnot\b|n't\b|\bnever\b|\bno longer\b)[^.;]{0,30}\b(?:require|need|use|support|allow)/i.test(text)) return false;
  return MISSING_TOOLS_TEXT.some((re) => re.test(text));
}

/** The first value that is not blank: a blank `action` (a filled-in default) never hides the `op` beside it. */
function firstNonBlank(...values) {
  return values.find((v) => v !== undefined && v !== null && String(v).trim() !== "");
}

/** True when a call carries work to dispatch (a goal, tasks, or a single task/prompt). */
function hasDispatchFields(input) {
  const obj = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  return Boolean(
    String(obj.goal || "").trim()
    || obj.tasks !== undefined
    || (typeof obj.tasksJson === "string" && obj.tasksJson.trim())
    || obj.workers !== undefined
    || (typeof obj.workersJson === "string" && obj.workersJson.trim())
    || (typeof obj.task === "string" && obj.task.trim())
    || (typeof obj.prompt === "string" && obj.prompt.trim()),
  );
}

export function normalizeUsapDispatchInput(input) {
  const obj = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const rawAction = String(firstNonBlank(obj.action, obj.op) ?? "").trim().toLowerCase();
  const hasDispatchPayload = hasDispatchFields(obj);

  if (rawAction) {
    const canonicalAction = normalizeHubAction(rawAction);
    if (hasDispatchPayload) {
      const targetAct = canonicalAction || rawAction;
      throw new Error(
        `usap_subagents: ambiguous request combining hub action "${rawAction}" with dispatch fields. `
        + `Use usap_hub(action:"${targetAct}") for hub operations or pass goal + tasks/tasksJson to dispatch workers.`,
      );
    }
    if (!canonicalAction) {
      throw new Error(
        `usap_subagents: unknown action/op "${rawAction}". Valid hub actions: ${HUB_ACTIONS_HINT}. `
        + `To inspect/wait/cancel runs use usap_hub(action:"list"|"status"|"wait"|"cancel"|"help"); to start workers pass { goal, tasksJson } (or a single \`task\` string).`,
      );
    }
    return {
      kind: "hub",
      action: canonicalAction,
      runId: obj.runId ? String(obj.runId) : undefined,
      timeout_s: obj.timeout_s,
      timeoutMs: obj.timeoutMs,
      worker: obj.worker !== undefined ? String(obj.worker) : undefined,
      offset: obj.offset,
      compact: obj.compact,
    };
  }

  // One-worker shorthand: a top-level `task` (or `prompt`) string with no task array.
  const topTask = [obj.task, obj.prompt].find((v) => typeof v === "string" && v.trim()) || "";
  const topTaskText = topTask ? topTask.trim() : "";
  const goal = firstNonEmptyText(obj.goal, obj.routeReason, obj.description) || deriveGoalFromTask(topTaskText);
  if (!goal) {
    throw new Error(
      "usap_subagents: `goal` is required (to inspect or control existing runs, call usap_hub with action:\"list\"|\"status\"|\"wait\"|\"cancel\")",
    );
  }

  const background = parseStrictBoolean(obj.background, "background", false);
  const maxConcurrency = parseStrictPositiveInt(obj.maxConcurrency, "maxConcurrency", {
    min: 1,
    max: USAP_MAX_CONCURRENCY,
    fallback: 4,
  });
  const runMaxTurns = obj.maxTurns !== undefined
    ? parseStrictPositiveInt(obj.maxTurns, "maxTurns", { min: 1, max: USAP_MAX_WORKER_TURNS })
    : undefined;
  const runAllowBash = obj.allowBash !== undefined
    ? parseStrictBoolean(obj.allowBash, "allowBash", true)
    : undefined;
  const runRoute = (obj.provider !== undefined || obj.model !== undefined)
    ? parseProviderModel(obj.model || "", obj.provider || "")
    : { provider: "", model: "", explicitProvider: false };
  const runEffort = obj.effort !== undefined && obj.effort !== null ? String(obj.effort).trim() : undefined;
  const runCwd = typeof obj.cwd === "string" && obj.cwd.trim() ? obj.cwd.trim() : undefined;

  // Resolve canonical vs alias task representations without silently masking conflicts.
  const tasksUsable = isUsableTaskArray(obj.tasks);
  const workersUsable = isUsableTaskArray(obj.workers);
  const hasTasksJson = typeof obj.tasksJson === "string" && obj.tasksJson.trim().length > 0;
  const hasWorkersJson = typeof obj.workersJson === "string" && obj.workersJson.trim().length > 0;

  if (tasksUsable && workersUsable) {
    throw new Error("usap_subagents: pass either `tasks` or `workers`, not both");
  }
  if (hasTasksJson && hasWorkersJson) {
    throw new Error("usap_subagents: pass either `tasksJson` or `workersJson`, not both");
  }

  let raw;
  if (tasksUsable) {
    raw = obj.tasks;
  } else if (workersUsable) {
    raw = obj.workers;
  } else if (hasTasksJson) {
    raw = parseJsonTaskString(obj.tasksJson, "tasksJson");
  } else if (hasWorkersJson) {
    raw = parseJsonTaskString(obj.workersJson, "workersJson");
  } else if (typeof obj.tasks === "string" && obj.tasks.trim()) {
    raw = parseJsonTaskString(obj.tasks, "tasks");
  } else if (typeof obj.workers === "string" && obj.workers.trim()) {
    raw = parseJsonTaskString(obj.workers, "workers");
  } else if (Array.isArray(obj.tasks) && obj.tasks.length > 0) {
    // Contains nulls/undefineds and no valid JSON fallback -> let normalizeRawTasks emit the helpful bridge hint.
    raw = obj.tasks;
  } else if (Array.isArray(obj.workers) && obj.workers.length > 0) {
    raw = obj.workers;
  } else {
    raw = [];
  }

  if (topTaskText && (!Array.isArray(raw) || raw.length === 0)) {
    // Run-level fields (cwd/provider/model/effort/maxTurns/allowBash) already apply to this single worker
    // through `defaults`; copying them onto the task too would double-resolve a relative cwd.
    raw = [{
      label: firstNonEmptyText(obj.label, obj.name) || "worker",
      task: topTaskText,
      ...(Array.isArray(obj.ownedPaths) ? { ownedPaths: obj.ownedPaths } : {}),
      ...(Array.isArray(obj.readPaths) ? { readPaths: obj.readPaths } : {}),
    }];
  }

  const tasks = normalizeRawTasks(raw);

  return {
    kind: "dispatch",
    goal,
    tasks,
    background,
    maxConcurrency,
    defaults: {
      provider: runRoute.provider || undefined,
      model: runRoute.model || undefined,
      effort: runEffort,
      cwd: runCwd,
      maxTurns: runMaxTurns,
      allowBash: runAllowBash,
    },
  };
}

const USAP_WRAP_UP_PROMPT = "[usap] Turn budget exhausted. Do not call tools. Reply now with a concise factual summary: what you completed, files changed, verification run, and what remains.";

function buildWorkerBrief(goal, task, maxTurns = 0, allowBash = true) {
  const lines = [
    "You are a bounded parallel worker agent. The parent session owns final integration.",
    `Goal: ${goal}`,
    `Worker label: ${task.label}`,
  ];
  if (Number.isInteger(maxTurns) && maxTurns > 0) {
    lines.push(`Turn budget: ${maxTurns} steps (reserve your final 1-2 steps for a concise summary of findings, edits, and verification).`);
  }
  if (!allowBash) {
    lines.push("Use only the information supplied here. State what cannot be verified.");
  } else if (Array.isArray(task.ownedPaths) && task.ownedPaths.length > 0) {
    lines.push(`Owned paths (only modify files within these paths): ${task.ownedPaths.join(", ")}`);
  } else {
    lines.push("Read-only worker: do NOT modify repository files; inspect and report concise findings.");
  }
  if (allowBash && Array.isArray(task.readPaths) && task.readPaths.length > 0) {
    lines.push(`Read scope: ${task.readPaths.join(", ")}`);
  }
  lines.push("", "Task:", String(task.task || "").trim(), "", "Keep your final reply concise, factual, and grounded in exact file paths/outputs.");
  return lines.join("\n");
}

function sanitizeErrorText(err) {
  const raw = err?.message || String(err || "");
  return headChars(redactSecrets(raw).replace(/\s+/g, " ").trim(), MAX_ERROR_CHARS);
}

function formatWorkerError(err, worker) {
  const base = sanitizeErrorText(err);
  const split = splitRecognizedProviderPrefix(worker?.model);
  if (split && worker?.provider && providerFamily(split.prefix) !== providerFamily(worker.provider)) {
    const hint = ` (to target provider "${split.prefix}", pass provider:"${split.prefix}" and model:"${split.rest}" separately)`;
    if (!base.includes(`provider:"${split.prefix}"`)) {
      const budget = Math.max(80, MAX_ERROR_CHARS - hint.length);
      return `${headChars(base, budget)}${hint}`;
    }
  }
  return base;
}

function formatUsapHelp(getDefaults) {
  const d = getDefaults?.() || {};
  const prov = String(d.provider || "").trim() || "(current provider)";
  const model = String(d.model || "").trim() || "(current model)";
  const effort = String(d.effort || "").trim();
  const cwd = String(d.cwd || "").trim() || process.cwd();
  return [
    "USAP subagents usage:",
    `- Session defaults: provider=${prov}, model=${model}${effort ? `, effort=${effort}` : ""}, cwd=${cwd}`,
    "- Dispatch: usap_subagents({ goal, tasks: [{ label, task, cwd?, provider?, model?, effort?, maxTurns?, allowBash?, ownedPaths?, readPaths? }], background?, maxConcurrency?, maxTurns?, provider?, model?, effort?, cwd?, allowBash? })",
    `- ${SCOPE_HINT} Set allowBash:false for text-only workers.`,
    "- On MCP bridges that strip nested array objects, pass `tasksJson` (JSON-encoded array string) instead of `tasks`.",
    `- Cross-provider routing: pass \`provider\` and \`model\` as separate fields (never rely on \`provider/model\` without \`provider\`). Supported providers: ${SUPPORTED_PROVIDERS.join(", ")} (aliases: claude -> claude-code, antigravity -> agy).`,
    "- Single worker shorthand: usap_subagents({ task, label?, goal?, cwd?, provider?, model?, effort?, maxTurns?, allowBash?, ownedPaths?, readPaths?, background? })",
    `- Worker turn budget: default ${USAP_DEFAULT_WORKER_TURNS} per worker, max ${USAP_MAX_WORKER_TURNS}; a worker that exhausts it gets one tool-free wrap-up step to report its summary.`,
    `- Control runs: usap_hub({ action, runId?, worker?, offset?, compact?, timeout_s? }) with action: ${HUB_ACTIONS_HINT}. wait also accepts timeoutMs (capped at 120s).`,
  ].join("\n");
}

function splitShellSegments(line) {
  // Never attempt to parse nested command/process substitutions for a short TUI hint.
  if (line.includes("$(") || line.includes("${") || line.includes("`") || line.includes("<(") || line.includes(">(")) return null;
  const segments = [];
  let tokens = [];
  let cur = "";
  let quote = "";
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (quote === '"' && ch === "\\" && i + 1 < line.length) {
        cur += line[++i];
        continue;
      }
      if (ch === quote) { quote = ""; continue; }
      cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === "\\" && i + 1 < line.length) { cur += line[++i]; continue; }
    if (/\s/.test(ch)) {
      if (cur) { tokens.push(cur); cur = ""; }
      continue;
    }
    if (ch === ";" || (ch === "&" && line[i + 1] === "&")) {
      if (cur) { tokens.push(cur); cur = ""; }
      if (tokens.length > 0) { segments.push(tokens); tokens = []; }
      if (ch === "&") i += 1;
      if (segments.length >= 4) break;
      continue;
    }
    if ("|&<>()`".includes(ch)) {
      if (cur) { tokens.push(cur); cur = ""; }
      tokens.push(ch);
      break;
    }
    cur += ch;
  }
  if (quote) return null; // unbalanced quotes -> bail conservatively to "bash"
  if (cur) tokens.push(cur);
  if (tokens.length > 0) segments.push(tokens);
  return segments;
}

function extractSegmentExecutable(tokens) {
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (!tok || ENV_ASSIGN_RE.test(tok)) { idx += 1; continue; }
    if (/^[|&;<>()$`"']/.test(tok) || tok.includes("=")) return "";
    const base = tok.replace(/^.*[\\/]/, "");
    if (WRAPPER_CMDS.has(base)) {
      idx += 1;
      while (idx < tokens.length && (tokens[idx].startsWith("-") || ENV_ASSIGN_RE.test(tokens[idx]))) {
        if (base === "sudo" && /^-[ugChp]$/.test(tokens[idx])) idx += 2;
        else if (base === "env" && /^-[uSC]$/.test(tokens[idx])) idx += 2;
        else idx += 1;
      }
      continue;
    }
    const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, "");
    if (!cleaned || cleaned.startsWith("-") || cleaned !== base) return "";
    return cleaned.slice(0, 18);
  }
  return "";
}

/** Extract a safe, non-secret executable hint from a bash command (never exposing env assignment values). */
function compactToolHint(ev) {
  const name = String(ev?.name || "bash").trim();
  if (name === "bash" && ev?.command) {
    const lines = String(ev.command)
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"))
      .slice(0, 4);
    let fallback = "";
    for (const line of lines) {
      const segments = splitShellSegments(line);
      if (!segments || segments.length === 0) return fallback ? `bash:${fallback}` : "bash";
      for (const tokens of segments) {
        const exe = extractSegmentExecutable(tokens);
        if (!exe) return fallback ? `bash:${fallback}` : "bash";
        if (SETUP_BUILTINS.has(exe)) {
          if (!fallback) fallback = exe;
          continue;
        }
        return `bash:${exe}`;
      }
    }
    return fallback ? `bash:${fallback}` : "bash";
  }
  return name.slice(0, 24);
}

function runSnapshot(run) {
  let running = 0;
  let queued = 0;
  let done = 0;
  let failed = 0;
  let cancelled = 0;
  const workers = run.workers.map((w) => {
    if (w.status === "running") running += 1;
    else if (w.status === "queued") queued += 1;
    else if (w.status === "done") done += 1;
    else if (w.status === "failed") failed += 1;
    else if (w.status === "cancelled") cancelled += 1;
    return {
      label: w.label,
      provider: w.provider,
      model: w.model,
      effort: w.effort,
      status: w.status,
      startedAt: w.startedAt,
      endedAt: w.endedAt,
      turns: w.turns,
      toolSuccesses: w.toolSuccesses,
      toolErrors: w.toolErrors,
      currentTool: w.currentTool,
      activeToolCount: w.activeTools ? w.activeTools.size : (w.currentTool ? 1 : 0),
      error: w.error,
    };
  });
  return {
    runId: run.runId,
    goal: run.goal,
    state: run.state,
    provider: run.provider,
    model: run.model,
    effort: run.effort,
    createdAt: run.createdAt,
    endedAt: run.endedAt,
    total: run.workers.length,
    running,
    queued,
    done,
    failed,
    cancelled,
    workers,
  };
}

function formatWorkerDuration(w) {
  if (!w.startedAt || w.startedAt <= 0) return "";
  if (w.endedAt && w.endedAt >= w.startedAt) return ` · ${((w.endedAt - w.startedAt) / 1000).toFixed(1)}s`;
  return ` · ${Math.max(0, Math.floor((Date.now() - w.startedAt) / 1000))}s`;
}

function utf8Slice(text, byteOffset, maxBytes) {
  const buf = Buffer.from(String(text || ""), "utf8");
  const totalBytes = buf.length;
  const start = Math.max(0, Math.min(totalBytes, Number(byteOffset || 0)));
  if (start >= totalBytes) return { chunk: "", start, end: totalBytes, totalBytes, truncated: false };
  const rawEnd = Math.min(totalBytes, start + maxBytes);
  // Step back to avoid splitting a multi-byte UTF-8 sequence at start or end
  let sIdx = start;
  while (sIdx < totalBytes && (buf[sIdx] & 0xc0) === 0x80) sIdx += 1;
  let eIdx = rawEnd;
  while (eIdx > sIdx && eIdx < totalBytes && (buf[eIdx] & 0xc0) === 0x80) eIdx -= 1;
  if (eIdx <= sIdx && rawEnd > sIdx) eIdx = rawEnd;
  return {
    chunk: buf.subarray(sIdx, eIdx).toString("utf8"),
    start: sIdx,
    end: eIdx,
    totalBytes,
    truncated: eIdx < totalBytes,
  };
}

function formatRunSummary(run, includeOutputs = true, { maxBytes = MAX_SUMMARY_BYTES } = {}) {
  const counts = { queued: 0, running: 0, done: 0, failed: 0, cancelled: 0 };
  for (const w of run.workers) counts[w.status] = (counts[w.status] || 0) + 1;
  const goalPreview = headUtf8Bytes(String(run.goal || ""), 240);
  const headerLines = [
    `USAP ${run.runId} (${run.state}) — ${goalPreview}`,
    `Workers: ${counts.done}/${run.workers.length} done, ${counts.running} running, ${counts.queued} queued, ${counts.failed} failed${counts.cancelled ? `, ${counts.cancelled} cancelled` : ""}`,
  ];
  const workerHeaders = run.workers.map((w) => {
    const dur = formatWorkerDuration(w);
    const effortPart = w.effort && w.effort !== "medium" ? ` ${headUtf8Bytes(String(w.effort), 20)}` : "";
    const statsPart = w.turns > 0 ? ` · ${w.turns}t` : "";
    const extraTools = w.activeTools && w.activeTools.size > 1 ? ` (+${w.activeTools.size - 1})` : "";
    const toolPart = w.status === "running" && w.currentTool ? ` · ${headUtf8Bytes(String(w.currentTool), 24)}${extraTools}` : "";
    const rawModelPart = w.provider && w.provider !== run.provider && w.model ? `${w.provider}/${w.model}` : (w.model || "");
    const modelPart = headUtf8Bytes(String(rawModelPart), 64);
    return `- [${w.status}] ${headUtf8Bytes(String(w.label || ""), 64)} (${modelPart}${effortPart}${statsPart}${dur}${toolPart})`;
  });

  if (!includeOutputs) {
    return [...headerLines, ...workerHeaders].join("\n");
  }

  const footerNote = `(Some worker outputs were shortened to fit transport limits; call usap_hub(action:"status", runId:"${run.runId}", worker:"<label>") for paginated full output.)`;
  const reservedBytes = Buffer.byteLength([...headerLines, ...workerHeaders, footerNote].join("\n"), "utf8") + run.workers.length * 16 + 32;
  const outputWorkers = run.workers.filter((w) => w.error || w.output).length;
  const remainingBytes = Math.max(0, maxBytes - reservedBytes);
  const perWorkerBytes = outputWorkers > 0
    ? Math.min(1200, Math.floor(remainingBytes / outputWorkers))
    : 1200;

  let anyClipped = false;
  const lines = [...headerLines];
  run.workers.forEach((w, idx) => {
    lines.push(workerHeaders[idx]);
    if (perWorkerBytes < 48) {
      if (w.error || w.output) anyClipped = true;
      return;
    }
    if (w.error) {
      const errBudget = w.output ? Math.max(40, Math.floor(perWorkerBytes * 0.5)) : perWorkerBytes;
      const errText = headUtf8Bytes(w.error, Math.min(MAX_ERROR_CHARS, errBudget));
      if (Buffer.byteLength(w.error, "utf8") > Buffer.byteLength(errText, "utf8")) anyClipped = true;
      lines.push(`  error: ${errText}`);
      if (w.output) {
        const partialBudget = Math.max(32, perWorkerBytes - Buffer.byteLength(errText, "utf8") - 16);
        const cleanPartial = w.output.replace(/\n+/g, " ");
        const clipped = headUtf8Bytes(cleanPartial, partialBudget);
        if (Buffer.byteLength(cleanPartial, "utf8") > Buffer.byteLength(clipped, "utf8")) anyClipped = true;
        lines.push(`  partial: ${clipped}`);
      }
    } else if (w.output) {
      const clean = w.output.replace(/\n+/g, " ");
      const clipped = headUtf8Bytes(clean, perWorkerBytes);
      if (Buffer.byteLength(clean, "utf8") > Buffer.byteLength(clipped, "utf8")) anyClipped = true;
      lines.push(`  ${clipped}`);
    }
  });
  if (anyClipped) {
    lines.push(footerNote);
  }
  return lines.join("\n");
}

function findWorkerInRun(run, selector) {
  const raw = String(selector || "").trim();
  if (!raw) return null;
  const exact = run.workers.find((w) => w.label === raw);
  if (exact) return exact;
  const ci = run.workers.find((w) => w.label.toLowerCase() === raw.toLowerCase());
  if (ci) return ci;
  if (/^[1-9]\d*$/.test(raw)) {
    const idx = Number(raw) - 1;
    if (idx >= 0 && idx < run.workers.length) return run.workers[idx];
  }
  return null;
}

function formatSingleWorkerDetail(run, w, { offset = 0 } = {}) {
  const dur = formatWorkerDuration(w);
  const effortPart = w.effort && w.effort !== "medium" ? ` ${headUtf8Bytes(String(w.effort), 20)}` : "";
  const statsPart = w.turns > 0 ? ` · ${w.turns}t` : "";
  const extraTools = w.activeTools && w.activeTools.size > 1 ? ` (+${w.activeTools.size - 1})` : "";
  const toolPart = w.status === "running" && w.currentTool ? ` · ${headUtf8Bytes(String(w.currentTool), 24)}${extraTools}` : "";
  const modelPart = headUtf8Bytes(String(w.model || ""), 64);
  const labelPart = headUtf8Bytes(String(w.label || ""), 80);
  const lines = [
    `USAP ${run.runId} · worker ${labelPart} [${w.status}] (${modelPart}${effortPart}${statsPart}${dur}${toolPart})`,
  ];
  if (w.error) lines.push(`error: ${headUtf8Bytes(String(w.error), MAX_ERROR_CHARS)}`);
  if (w.output) {
    const headerBytes = Buffer.byteLength(lines.join("\n"), "utf8");
    const pageBudget = Math.max(512, MAX_SINGLE_WORKER_BYTES - headerBytes - 140);
    const page = utf8Slice(w.output, offset, pageBudget);
    lines.push("", page.chunk || "(end of output)");
    if (page.start > 0 || page.truncated) {
      const nextHint = page.truncated
        ? ` · pass offset:${page.end} for next page`
        : " · end of output";
      lines.push(`[showing bytes ${page.start}..${page.end} of ${page.totalBytes}${nextHint}]`);
    }
  } else if (!w.error) {
    lines.push("", "(no output yet)");
  }
  return lines.join("\n");
}

function attachEventObserver(childAgent, handler) {
  if (!childAgent || typeof childAgent !== "object") return () => {};
  const desc = Object.getOwnPropertyDescriptor(childAgent, "onEvent");
  if (!Object.isExtensible(childAgent) && (!desc || !desc.writable)) return () => {};
  const prevOnEvent = typeof childAgent.onEvent === "function" ? childAgent.onEvent : null;
  const wrapped = (ev) => {
    try { prevOnEvent?.call(childAgent, ev); } catch { /* ignore */ }
    handler(ev);
  };
  try {
    childAgent.onEvent = wrapped;
  } catch {
    return () => {};
  }
  return () => {
    try {
      if (childAgent.onEvent === wrapped) childAgent.onEvent = prevOnEvent || (() => {});
    } catch { /* ignore */ }
  };
}

export function createUsapManager({ createAgent, getDefaults, checkRoute, onChange, maxGlobalConcurrency = USAP_MAX_CONCURRENCY } = {}) {
  const runs = new Map();
  // Cleared runs are hidden, but keep their slots through close (up to the drain ceiling).
  const draining = new Set();
  const globalLimit = Math.max(1, Math.min(USAP_MAX_CONCURRENCY, Number(maxGlobalConcurrency || USAP_MAX_CONCURRENCY)));
  let globalActive = 0;
  const globalWaiters = [];

  function acquireSlot(signal) {
    if (globalActive < globalLimit) {
      globalActive += 1;
      return Promise.resolve(true);
    }
    return new Promise((resolveSlot) => {
      if (signal?.aborted) { resolveSlot(false); return; }
      const entry = {
        grant: () => {
          signal?.removeEventListener?.("abort", onAbort);
          globalActive += 1;
          resolveSlot(true);
        },
      };
      const onAbort = () => {
        const idx = globalWaiters.indexOf(entry);
        if (idx >= 0) globalWaiters.splice(idx, 1);
        resolveSlot(false);
      };
      signal?.addEventListener?.("abort", onAbort, { once: true });
      globalWaiters.push(entry);
    });
  }

  function releaseSlot() {
    globalActive = Math.max(0, globalActive - 1);
    while (globalActive < globalLimit && globalWaiters.length > 0) {
      const next = globalWaiters.shift();
      next?.grant?.();
    }
  }

  function pruneRetainedRuns() {
    const completedIds = [];
    for (const [id, run] of runs.entries()) {
      if (run.state !== "running") completedIds.push(id);
    }
    while (completedIds.length > MAX_RETAINED_COMPLETED_RUNS) {
      const oldest = completedIds.shift();
      if (oldest) runs.delete(oldest);
    }
  }

  function snapshot({ activeOnly = false } = {}) {
    const out = [];
    for (const run of runs.values()) {
      if (activeOnly && run.state !== "running" && !run.workers.some((w) => w.status === "running" || w.status === "queued")) {
        continue;
      }
      out.push(runSnapshot(run));
    }
    return out;
  }

  function notify() {
    try { onChange?.(snapshot({ activeOnly: true })); } catch { /* ignore */ }
  }

  async function runWorker(run, worker) {
    if (run.abort.signal.aborted) {
      worker.status = "cancelled";
      worker.currentTool = "";
      worker.activeTools.clear();
      worker.endedAt = Date.now();
      notify();
      return;
    }

    const granted = await acquireSlot(run.abort.signal);
    if (!granted || run.abort.signal.aborted) {
      if (granted) releaseSlot();
      worker.status = "cancelled";
      worker.currentTool = "";
      worker.activeTools.clear();
      worker.endedAt = Date.now();
      notify();
      return;
    }

    // A late close after forced release must not give away a subsequent worker's slot.
    worker.releaseSlot = () => {
      worker.releaseSlot = null;
      releaseSlot();
    };
    worker.status = "running";
    worker.startedAt = Date.now();
    notify();

    let childAgent = null;
    let restoreObserver = null;
    let toolSeq = 0;

    const handleWorkerEvent = (ev) => {
      if (!ev || typeof ev !== "object") return;
      if (ev.type === "turn_start") {
        // A call repeated after a network or provider error starts the same turn again: count it once.
        if (Number.isFinite(ev.turn) && ev.turn === worker._lastTurnStart) {
          notify();
          return;
        }
        if (Number.isFinite(ev.turn)) worker._lastTurnStart = ev.turn;
        worker.turns += 1;
        notify();
      } else if (ev.type === "tool_start") {
        const callKey = ev.id || ev.toolCallId || `t-${++toolSeq}`;
        const hint = compactToolHint(ev);
        worker.activeTools.set(callKey, hint);
        const nextTool = hint;
        if (worker.currentTool !== nextTool) {
          worker.currentTool = nextTool;
        }
        notify();
      } else if (ev.type === "tool_end") {
        if (ev.isError) worker.toolErrors += 1;
        else worker.toolSuccesses += 1;
        const callKey = ev.id || ev.toolCallId;
        let finishedHint = "";
        if (callKey && worker.activeTools.has(callKey)) {
          finishedHint = worker.activeTools.get(callKey) || "";
          worker.activeTools.delete(callKey);
        } else if (worker.activeTools.size > 0) {
          const firstKey = worker.activeTools.keys().next().value;
          finishedHint = worker.activeTools.get(firstKey) || "";
          worker.activeTools.delete(firstKey);
        }
        if (finishedHint || ev.name) {
          const label = finishedHint || String(ev.name || "tool");
          const tag = ev.timedOut ? "timeout" : ev.isError ? "error" : "ok";
          worker.recentTools.push(`${label} [${tag}]`);
          if (worker.recentTools.length > 8) worker.recentTools.shift();
        }
        const remaining = [...worker.activeTools.values()].at(-1) || "";
        worker.currentTool = remaining;
        notify();
      } else if (ev.type === "turn_end") {
        // Budget notes are queued once a step's reply is accepted, so they reach the next step, never a repeat of this one.
        if (childAgent && Array.isArray(childAgent.pendingNotes) && worker.maxTurns >= 3 && Number(ev.toolCount) > 0) {
          const remainingAfter = worker.maxTurns - worker.turns;
          if (remainingAfter === 2 && worker.maxTurns >= 6 && !worker._warnedNearLimit) {
            worker._warnedNearLimit = true;
            childAgent.pendingNotes.push(
              `[usap] Turn budget warning: 2 steps remaining (${worker.turns}/${worker.maxTurns} used). Finish any final check and prepare your concise factual summary.`,
            );
          } else if (remainingAfter === 1 && !worker._warnedFinalTurn) {
            worker._warnedFinalTurn = true;
            childAgent.pendingNotes.push(
              `[usap] Final turn (${worker.maxTurns}/${worker.maxTurns}): stop calling tools and return a concise factual summary of completed work, findings, modified file paths, test results, and any remaining items now.`,
            );
          }
        }
        if (worker.activeTools.size === 0 && worker.currentTool) {
          worker.currentTool = "";
          notify();
        }
      }
    };

    try {
      const taskObj = worker.task && typeof worker.task === "object" ? worker.task : null;
      if (!taskObj || !String(taskObj.task || "").trim()) {
        throw new Error("invalid worker task payload (expected { label, task })");
      }
      const tools = worker.allowBash ? [BASH_TOOL] : [];
      let observerUsedViaCtor = false;
      const ctorOnEvent = (ev) => {
        observerUsedViaCtor = true;
        handleWorkerEvent(ev);
      };
      childAgent = await createAgent({
        cwd: worker.cwd,
        provider: worker.provider,
        model: worker.model,
        effort: worker.effort,
        tools,
        ...(!worker.allowBash && {
          systemPrompt: "You have no tools or workspace access. Answer from the supplied material; do not simulate tool calls or claim to have run commands.",
          workspaceHeader: false,
        }),
        maxTurns: worker.maxTurns,
        persistSession: false,
        finishGuard: false,
        meter: false,
        onEvent: ctorOnEvent,
      });

      if (run.abort.signal.aborted) {
        worker.status = "cancelled";
        return;
      }
      // Deterministic, zero-LLM worker progress telemetry (never triggers on text/thinking deltas).
      // Compose cleanly if createAgent ignored `onEvent` or already wrapped another callback.
      if (childAgent && typeof childAgent === "object" && childAgent.onEvent !== ctorOnEvent) {
        restoreObserver = attachEventObserver(childAgent, (ev) => {
          if (!observerUsedViaCtor) handleWorkerEvent(ev);
        });
      }

      const res = await childAgent.runTurn(buildWorkerBrief(run.goal, taskObj, worker.maxTurns, worker.allowBash), { signal: run.abort.signal });
      const textOut = String(res?.text || "").trim();
      const stopReason = String(res?.stopReason || "").trim().toLowerCase();
      if (run.abort.signal.aborted || res?.aborted || stopReason === "aborted" || stopReason === "cancelled" || stopReason === "canceled") {
        worker.status = "cancelled";
        if (textOut) worker.output = textOut;
      } else if (res?.maxTurnsReached) {
        // The worker stays running until its wrap-up summary is in: a status read in between never shows a result
        // that is about to change.
        worker.currentTool = "wrap-up summary";
        notify();
        const summary = await requestWrapUpSummary(run, childAgent);
        if (run.abort.signal.aborted) {
          worker.status = "cancelled"; // stopped while it was summarising
        } else {
          worker.status = "failed";
          worker.error = `Reached maxTurns limit (${worker.maxTurns}) without completing`;
        }
        if (summary) worker.output = summary;
        else if (textOut) worker.output = textOut;
        else {
          const partial = extractWorkerProgress(childAgent, worker);
          if (partial) worker.output = partial;
        }
      } else if (stopReason === "max_tokens" || stopReason === "length" || stopReason === "incomplete" || stopReason === "model_context_window_exceeded") {
        worker.status = "failed";
        worker.error = `Worker output truncated (stopReason: "${stopReason}")`;
        worker.output = textOut || extractWorkerProgress(childAgent, worker);
      } else if (res?.error || res?.isError || stopReason === "error" || stopReason === "failed" || stopReason === "refusal" || stopReason === "content_filter") {
        worker.status = "failed";
        worker.error = formatWorkerError(res?.error || res?.errorMessage || `Worker ended with stopReason "${stopReason || "error"}"`, worker);
        worker.output = textOut || extractWorkerProgress(childAgent, worker);
      } else if (!worker.allowBash && hasInvocationMarkup(textOut)) {
        // Literal command markup is not evidence of execution. Never replay it.
        worker.status = "failed";
        worker.error = "Worker emitted a shell invocation with tools disabled; no command executed";
        worker.output = textOut;
      } else {
        worker.status = "done";
        worker.output = textOut || "(no text output)";
      }
    } catch (err) {
      if (run.abort.signal.aborted) {
        worker.status = "cancelled";
      } else {
        worker.status = "failed";
        worker.error = formatWorkerError(err, worker);
        const partial = extractWorkerProgress(childAgent, worker);
        if (partial) worker.output = partial;
      }
    } finally {
      worker.currentTool = "";
      worker.activeTools.clear();
      worker.endedAt = Date.now();
      try { restoreObserver?.(); } catch { /* ignore */ }
      try { await childAgent?.close?.(); } catch { /* ignore */ }
      worker.releaseSlot?.();
      notify();
    }
  }

  /**
   * One extra tool-free step after a worker exhausts its turn budget, so the parent gets the worker's
   * real summary instead of "[stopped after max turns (N)]". Returns "" (keep prior output) when the run
   * was aborted, the call throws, or the reply is empty / still a stop placeholder.
   */
  function extractWorkerProgress(childAgent, worker) {
    const sections = [];
    const msgs = Array.isArray(childAgent?.transcript?.messages) ? childAgent.transcript.messages : [];
    let lastAssistant = "";
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m?.role !== "assistant") continue;
      const t = (Array.isArray(m.content)
        ? m.content.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join("")
        : typeof m.content === "string" ? m.content : "").trim();
      if (t) { lastAssistant = t; break; }
    }
    if (lastAssistant) {
      sections.push(`Last assistant note before failure:\n${headChars(lastAssistant, 1200)}`);
    }
    if (Array.isArray(worker.recentTools) && worker.recentTools.length > 0) {
      sections.push(`Recent completed tool calls (${worker.toolSuccesses} ok, ${worker.toolErrors} err):\n- ${worker.recentTools.slice(-6).join("\n- ")}`);
    }
    if (!sections.length) return "";
    return `[partial progress before error — worker failed after ${worker.turns} turn(s); inspect workspace before relying on partial edits]\n${sections.join("\n\n")}`;
  }

  async function requestWrapUpSummary(run, childAgent) {
    if (run.abort.signal.aborted || !childAgent || typeof childAgent.runTurn !== "function") return "";
    try {
      // runTurn counts steps per call, so maxTurns = 1 allows exactly one more model step; with no tools
      // offered the model can only answer in text.
      const offeredTools = childAgent.tools;
      childAgent.tools = [];
      childAgent.maxTurns = 1;
      // Nothing runs during the wrap-up, also when the tools have to be offered again below: a call is answered, not run.
      childAgent.beforeToolCall = async () => ({ block: true, reason: "[usap] Turn budget exhausted: tools are disabled. Reply with your summary." });
      if (Array.isArray(childAgent.pendingNotes)) childAgent.pendingNotes.length = 0;
      let wrap;
      try {
        wrap = await childAgent.runTurn(USAP_WRAP_UP_PROMPT, { signal: run.abort.signal });
      } catch (err) {
        if (run.abort.signal.aborted) return "";
        // Some APIs refuse a history with tool calls and no tool definitions: ask once more with the tools offered,
        // relying on the instruction alone. Only that refusal is asked again; anything else (an uncertain token
        // renewal above all) is not repeated.
        if (!Array.isArray(offeredTools) || offeredTools.length === 0 || !isMissingToolsRefusal(err)) throw err;
        childAgent.tools = offeredTools;
        wrap = await childAgent.runTurn(USAP_WRAP_UP_PROMPT, { signal: run.abort.signal });
      }
      if (run.abort.signal.aborted || wrap?.aborted) return "";
      // A reply that still tried to call a tool is not a summary (its text is a preamble): keep what the worker said.
      if (wrap?.maxTurnsReached) return "";
      // A summary cut off (output limit, incomplete reply) would replace concrete findings with a fragment.
      if (["max_tokens", "length", "incomplete", "model_context_window_exceeded", "content_filter", "refusal", "error", "failed"].includes(String(wrap?.stopReason || "").toLowerCase())) return "";
      if (wrap?.error || wrap?.isError) return "";
      const text = String(wrap?.text || "").trim();
      if (!text || /^\[stopped after max turns \(\d+\)\]$/.test(text)) return "";
      if (hasInvocationMarkup(text)) return ""; // a written-out tool call is no summary: nothing ran
      return text;
    } catch {
      return "";
    }
  }

  function remainingToolBudgetMs(ctx, marginMs = 8_000) {
    const deadlineAt = Number(ctx?.deadlineAt || 0);
    if (Number.isFinite(deadlineAt) && deadlineAt > 0) {
      return Math.max(250, Math.floor(deadlineAt - Date.now() - marginMs));
    }
    const maxTimeoutS = Number(ctx?.maxToolTimeoutS || 0);
    if (Number.isFinite(maxTimeoutS) && maxTimeoutS > 0) {
      return Math.max(250, Math.floor(maxTimeoutS * 1000 - marginMs));
    }
    return 0;
  }

  function startRun(parsed, parentSignal) {
    const frozenParent = Object.freeze({ ...(getDefaults?.() || {}) });
    const parentProvider = String(frozenParent.provider || "").trim().toLowerCase();
    const parentModel = String(frozenParent.model || "").trim();
    const parentEffort = frozenParent.effort !== undefined && frozenParent.effort !== null ? String(frozenParent.effort) : "";
    const parentCwd = frozenParent.cwd || process.cwd();

    const runDefaults = parsed.defaults || {};
    const runCwd = runDefaults.cwd ? resolve(parentCwd, runDefaults.cwd) : parentCwd;
    const runProvider = runDefaults.provider || parentProvider;
    const rawRunModel = runDefaults.model || (runDefaults.provider && providerFamily(runDefaults.provider) !== providerFamily(parentProvider) ? "" : parentModel);
    const runModel = runDefaults.provider ? rawRunModel : stripSameProviderPrefix(rawRunModel, runProvider);
    const runAllowBash = runDefaults.allowBash !== undefined ? runDefaults.allowBash : true;
    const runMaxTurns = runDefaults.maxTurns !== undefined ? runDefaults.maxTurns : USAP_DEFAULT_WORKER_TURNS;

    const workers = parsed.tasks.map((t, idx) => {
      const taskRoute = parseProviderModel(t.model || "", t.provider || "");
      const effectiveProvider = taskRoute.provider || runProvider;
      const changedProvider = Boolean(
        effectiveProvider && parentProvider && providerFamily(effectiveProvider) !== providerFamily(parentProvider),
      );
      const sameRunProv = !taskRoute.explicitProvider || (runProvider && providerFamily(taskRoute.provider) === providerFamily(runProvider));
      const taskModel = taskRoute.explicitProvider ? taskRoute.model : stripSameProviderPrefix(taskRoute.model, effectiveProvider);
      const effectiveModel = taskModel || (sameRunProv ? runModel : "");
      if (changedProvider && !effectiveModel) {
        throw new Error(
          `usap_subagents: worker "${t.label}" targets provider "${effectiveProvider}" without an explicit model; pass \`model\` alongside \`provider: "${effectiveProvider}"\`.`,
        );
      }
      const sameRunFamily = !effectiveProvider || !runProvider || providerFamily(effectiveProvider) === providerFamily(runProvider);
      const sameParentFamily = !effectiveProvider || !parentProvider || providerFamily(effectiveProvider) === providerFamily(parentProvider);
      const effectiveEffort = t.effort !== undefined && t.effort !== null
        ? String(t.effort)
        : (runDefaults.effort !== undefined && sameRunFamily
          ? runDefaults.effort
          : (sameParentFamily ? parentEffort : ""));
      const effectiveCwd = t.cwd ? resolve(runCwd, t.cwd) : runCwd;
      const effectiveMaxTurns = t.maxTurns !== undefined ? t.maxTurns : runMaxTurns;
      // Run-level allowBash:false strictly prevents tasks from re-enabling bash.
      const effectiveAllowBash = runAllowBash === false ? false : (t.allowBash !== undefined ? t.allowBash : true);

      return {
        label: String(t.label || `worker-${idx + 1}`).trim(),
        task: t,
        provider: effectiveProvider,
        model: effectiveModel,
        effort: effectiveEffort,
        cwd: effectiveCwd,
        maxTurns: effectiveMaxTurns,
        allowBash: effectiveAllowBash,
        status: "queued",
        startedAt: 0,
        endedAt: 0,
        turns: 0,
        toolSuccesses: 0,
        toolErrors: 0,
        currentTool: "",
        activeTools: new Map(),
        recentTools: [],
        output: "",
        error: "",
      };
    });
    // Every task is checked before the run exists, so one refused task starts none of them.
    for (const w of workers) {
      const refusal = checkRoute?.(w.provider || parentProvider, w.model || parentModel);
      if (refusal) throw new Error(`usap_subagents: worker "${w.label}": ${refusal}. No worker was started.`);
    }

    const runId = `usap-${randomBytes(4).toString("hex")}`;
    const abort = new AbortController();
    const concurrency = Math.max(1, Math.min(USAP_MAX_CONCURRENCY, parsed.maxConcurrency, workers.length));
    const onParentAbort = () => abort.abort(new Error("Parent turn aborted"));
    const detachParentAbort = () => {
      parentSignal?.removeEventListener?.("abort", onParentAbort);
    };
    const run = {
      runId,
      goal: parsed.goal,
      state: "running",
      provider: runProvider,
      model: runModel || parentModel,
      effort: runDefaults.effort !== undefined ? runDefaults.effort : parentEffort,
      workers,
      abort,
      createdAt: Date.now(),
      endedAt: 0,
      promise: null,
      detachParentAbort,
    };
    runs.set(runId, run);
    notify();

    // Link foreground cancellation to parent signal
    if (!parsed.background && parentSignal) {
      if (parentSignal.aborted) onParentAbort();
      else parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }

    let cursor = 0;
    const pool = Array.from({ length: concurrency }, async () => {
      while (cursor < workers.length) {
        const w = workers[cursor++];
        await runWorker(run, w);
      }
    });
    const forced = Promise.withResolvers();
    run.forceDrain = forced.resolve;
    run.promise = Promise.race([Promise.all(pool), forced.promise]).finally(() => {
      clearTimeout(run.drainTimer);
      detachParentAbort();
      draining.delete(run);
      // Invariant: a settled run never leaves workers queued or running.
      for (const w of run.workers) {
        if (w.status === "queued" || w.status === "running") {
          w.status = run.abort.signal.aborted ? "cancelled" : "failed";
          if (w.status === "failed" && !w.error) w.error = "Worker did not execute before run settled";
          w.currentTool = "";
          w.activeTools.clear();
          w.endedAt = Date.now();
        }
      }
      run.endedAt = Date.now();
      const anyFailed = run.workers.some((w) => w.status === "failed");
      const anyCancelled = run.workers.some((w) => w.status === "cancelled");
      run.state = anyFailed ? "failed" : anyCancelled ? "cancelled" : "done";
      pruneRetainedRuns();
      notify();
    });
    return run;
  }

  async function executeHub(input, signal, ctx, { forwarded = false } = {}) {
    const rawAction = String(firstNonBlank(input?.action, input?.op) ?? "").trim().toLowerCase();
    const action = normalizeHubAction(rawAction);
    if (action === "help") {
      return {
        output: formatUsapHelp(getDefaults),
        details: { action: "help" },
        isError: false,
      };
    }
    if (action === "list") {
      if (runs.size === 0) return { output: "(no subagent runs)", details: { action: "list", runs: [] }, isError: false };
      return {
        output: [...runs.values()].map((r) => formatRunSummary(r, false)).join("\n\n"),
        details: { action: "list", runs: snapshot() },
        isError: false,
      };
    }
    if (action !== "status" && action !== "wait" && action !== "cancel") {
      return { output: `usap_hub: unknown action "${rawAction}". Valid actions: ${HUB_ACTIONS_HINT}.`, isError: true };
    }
    // Work to dispatch next to a cancel (or any action) is an ambiguous call, never a reason to stop the only run.
    if (!forwarded && hasDispatchFields(input)) {
      return {
        output: `usap_hub: ambiguous request combining action "${rawAction}" with dispatch fields (goal/task/tasks). `
          + "Dispatch workers with usap_subagents; use usap_hub only to list, inspect, wait for or cancel runs.",
        isError: true,
      };
    }
    let run;
    if (action === "cancel" && !input?.runId) {
      const activeRuns = [...runs.values()].filter((r) => r.state === "running");
      if (activeRuns.length === 0) {
        return { output: "usap_hub: no active subagent runs to cancel", isError: true };
      }
      if (activeRuns.length > 1) {
        return {
          output: `usap_hub: multiple active runs (${activeRuns.map((r) => r.runId).join(", ")}); specify \`runId\` to cancel a specific run.`,
          isError: true,
        };
      }
      run = activeRuns[0];
    } else {
      run = input?.runId ? runs.get(String(input.runId)) : [...runs.values()].at(-1);
    }
    if (!run) {
      const rid = String(input?.runId || "").trim();
      // Asking before anything was dispatched is an answer ("none yet"), not a failed call.
      return {
        output: rid ? `usap_hub: unknown runId "${rid}"` : "usap_hub: no subagent runs yet",
        isError: Boolean(rid),
      };
    }
    if (action === "status") {
      if (input?.worker !== undefined && String(input.worker).trim() !== "") {
        const target = findWorkerInRun(run, input.worker);
        if (!target) {
          const labels = run.workers.map((w, i) => `${i + 1}:${w.label}`).join(", ");
          return { output: `usap_hub: unknown worker "${input.worker}" in ${run.runId} (available: ${labels})`, isError: true };
        }
        const offset = input?.offset !== undefined
          ? parseStrictPositiveInt(input.offset, "offset", { min: 0, fallback: 0 })
          : 0;
        return {
          output: formatSingleWorkerDetail(run, target, { offset }),
          details: { action: "status", worker: target.label, offset, run: runSnapshot(run) },
          isError: false,
        };
      }
      const includeOutputs = input?.compact === true ? false : run.state !== "running";
      return {
        output: formatRunSummary(run, includeOutputs),
        details: { action: "status", run: runSnapshot(run) },
        isError: false,
      };
    }
    if (action === "cancel") {
      run.abort.abort(new Error("Cancelled via usap_hub"));
      const budgetMs = remainingToolBudgetMs(ctx);
      const cancelWaitMs = budgetMs > 0 ? Math.min(10_000, budgetMs) : 10_000;
      let timer;
      let timedOut = false;
      try {
        await Promise.race([
          run.promise.catch(() => {}),
          new Promise((r) => { timer = setTimeout(() => { timedOut = true; r(); }, cancelWaitMs); timer.unref?.(); }),
        ]);
      } finally {
        clearTimeout(timer);
      }
      return {
        output: formatRunSummary(run, true) + (timedOut ? "\n\n(Cancellation signal sent; workers still winding down.)" : ""),
        details: { action: "cancel", timedOut, run: runSnapshot(run) },
        isError: false,
      };
    }
    if (action === "wait") {
      let waitMs = input.timeout_s === undefined && input.timeoutMs !== undefined
        ? parseStrictPositiveInt(input.timeoutMs, "timeoutMs", { max: 120_000 })
        : parseStrictPositiveInt(input.timeout_s, "timeout_s", { max: 120, fallback: 60 }) * 1000;
      const budgetMs = remainingToolBudgetMs(ctx);
      if (budgetMs > 0) waitMs = Math.min(waitMs, budgetMs);
      let timer;
      let onAbort = null;
      let timedOut = false;
      let interrupted = false;
      const abortP = signal
        ? new Promise((r) => {
            if (signal.aborted) { interrupted = true; r(); }
            else {
              onAbort = () => { interrupted = true; r(); };
              signal.addEventListener("abort", onAbort, { once: true });
            }
          })
        : new Promise(() => {});
      try {
        await Promise.race([
          run.promise,
          new Promise((r) => { timer = setTimeout(() => { timedOut = true; r(); }, waitMs); timer.unref?.(); }),
          abortP,
        ]);
      } finally {
        clearTimeout(timer);
        if (onAbort && signal) signal.removeEventListener("abort", onAbort);
      }
      const suffix = interrupted && run.state === "running"
        ? `\n\n(Wait interrupted before ${run.runId} settled; workers remain active.)`
        : "";
      return {
        output: formatRunSummary(run, true) + suffix,
        details: { action: "wait", timedOut, interrupted, run: runSnapshot(run) },
        isError: false,
      };
    }
    return { output: `usap_hub: unknown action "${action}"`, isError: true };
  }

  const dispatchTool = {
    ...USAP_DISPATCH_SCHEMA,
    async execute(_id, input, signal, ctx) {
      try {
        const parsed = normalizeUsapDispatchInput(input);
        if (parsed.kind === "hub") {
          return await executeHub(parsed, signal, ctx, { forwarded: true });
        }
        const run = startRun(parsed, signal);
        if (parsed.background) {
          return {
            output: `Started background run ${run.runId} with ${run.workers.length} worker(s). Use usap_hub(action:"status"|"wait", runId:"${run.runId}") to check results.`,
            details: { action: "dispatch", background: true, run: runSnapshot(run) },
            isError: false,
          };
        }
        const budgetMs = remainingToolBudgetMs(ctx);
        if (budgetMs > 0) {
          let timer;
          let timedOut = false;
          await Promise.race([
            run.promise,
            new Promise((r) => {
              timer = setTimeout(() => { timedOut = true; r(); }, budgetMs);
              timer.unref?.();
            }),
          ]);
          clearTimeout(timer);
          if (timedOut && run.state === "running") {
            run.detachParentAbort?.();
            return {
              output: [
                formatRunSummary(run, false),
                `Run ${run.runId} is still running (auto-detached before the tool deadline). Continue working or poll with usap_hub(action:"wait", runId:"${run.runId}", timeout_s:60).`,
              ].join("\n\n"),
              details: { action: "dispatch", timedOut: true, run: runSnapshot(run) },
              isError: false,
            };
          }
        } else {
          await run.promise;
        }
        return {
          output: formatRunSummary(run, true),
          details: { action: "dispatch", run: runSnapshot(run) },
          isError: run.state === "failed" && run.workers.every((w) => w.status === "failed"),
        };
      } catch (err) {
        return { output: err?.message || String(err), isError: true };
      }
    },
  };

  const hubTool = {
    ...USAP_HUB_SCHEMA,
    async execute(_id, input, signal, ctx) {
      try {
        return await executeHub(input, signal, ctx, { forwarded: false });
      } catch (err) {
        return { output: err?.message || String(err), isError: true };
      }
    },
  };

  async function cancelAll({ clear = false, timeoutMs = 5_000, drainTimeoutMs = Math.max(30_000, timeoutMs * 5) } = {}) {
    // Snapshot once: a new dispatch during the grace period does not belong to this cancellation.
    const cancelled = [...runs.values()];
    const settling = [...draining].map((run) => run.promise);
    for (const run of cancelled) {
      if (run.state === "running") {
        run.abort.abort(new Error("Session closed"));
        if (run.promise) settling.push(run.promise);
      }
    }
    if (settling.length > 0) {
      let timer;
      try {
        await Promise.race([
          Promise.allSettled(settling),
          new Promise((r) => { timer = setTimeout(r, timeoutMs); timer.unref?.(); }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }
    for (const run of cancelled) {
      if (clear) runs.delete(run.runId);
      if (run.state !== "running" || draining.has(run)) continue;
      draining.add(run);
      run.drainTimer = setTimeout(() => {
        for (const worker of run.workers) {
          if (!worker.releaseSlot) continue;
          worker.releaseSlot();
          console.warn(`[usap] ${run.runId}: worker did not drain after ${drainTimeoutMs}ms; forcibly released its slot`);
        }
        run.forceDrain(); // also settle any foreground waiters on a wedged child
      }, drainTimeoutMs);
      run.drainTimer.unref?.();
    }
    if (clear) notify();
  }

  return {
    dispatchTool,
    hubTool,
    snapshot,
    cancelAll,
    close: () => cancelAll({ clear: true }),
  };
}
