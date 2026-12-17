import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * Phased task/plan tracker for Gauss (zero dependencies).
 * Persists to `todo.json` inside the session directory and returns `details.state.phases`
 * in the exact shape recognized by `src/finish-guard.js` (`todosOfDetails`).
 *
 * State machine semantics (matching Steak Pi / UltraPlan):
 * - Phased list; phases and items run in order.
 * - `init` with an identical plan shape (same phase titles & task texts in order) is
 *   idempotent so re-sending the plan never wipes progress.
 * - After any state change, if nothing is `in_progress`, the earliest `pending` item
 *   auto-promotes to `in_progress`. `blocked` items never auto-promote.
 * - Single `start` makes exactly one item active (demoting others); bulk `start` keeps
 *   every explicitly named task active and demotes unrelated actives.
 * - Single `done`/`drop`/`rm` accept a task (text, prefix/substring, 1-based step/index,
 *   `phase.item` like `1.2`, or item `id`) or a phase name/index/id (task takes precedence).
 */

export const TODO_FILE = "todo.json";

export const TODO_TOOL_SCHEMA = Object.freeze({
  name: "todo",
  description:
    "Phased task/plan tracker. Ops: init|start|done|drop|rm|block|unblock|append|view (bulk ops pass items without task/phase). Updates the pinned TUI plan panel.",
  parameters: {
    type: "object",
    properties: {
      op: {
        type: "string",
        enum: ["init", "start", "done", "drop", "rm", "block", "unblock", "append", "view"],
        description: "Operation to perform on the plan",
      },
      list: {
        type: "array",
        description: "For init: array of { phase, items } phases (if an MCP bridge drops nested array objects, pass listJson instead)",
        items: {
          type: "object",
          properties: {
            phase: { type: "string" },
            items: { type: "array", items: { type: "string" } },
          },
          required: ["phase", "items"],
        },
      },
      listJson: {
        type: "string",
        description: "Optional JSON-encoded array of { phase, items } objects for init (fallback when a tool bridge drops nested array objects)",
      },
      phase: { type: "string", description: "Target phase name, 1-based phase number, or phase id (for append, phase-level done/drop/rm, or disambiguating task)" },
      task: { type: "string", description: "Target task text (exact, unique prefix/substring, 1-based step like '1' or '1.2', or item id)" },
      items: { type: "array", items: { type: "string" }, description: "Task items (for append or atomic bulk ops)" },
      reason: { type: "string", description: "Reason when blocking a task" },
    },
    required: ["op"],
    additionalProperties: false,
  },
});

export function emptyTodoState() {
  return { phases: [] };
}

function normalizeStatus(status) {
  const s = String(status || "pending").toLowerCase();
  if (s === "in_progress" || s === "done" || s === "blocked" || s === "dropped") return s;
  if (s === "completed" || s === "complete" || s === "finished") return "done";
  if (s === "active" || s === "started" || s === "working") return "in_progress";
  if (s === "cancelled" || s === "canceled" || s === "skipped") return "dropped";
  return "pending";
}

function normalizeReason(value) {
  if (value === undefined || value === null) return undefined;
  const s = String(value).replace(/\s+/g, " ").trim();
  return s || undefined;
}

function normalizeId(value) {
  if (value === undefined || value === null) return undefined;
  const s = String(value).trim();
  return s || undefined;
}

export function loadTodoState(sessionDir) {
  if (!sessionDir) return emptyTodoState();
  const file = join(sessionDir, TODO_FILE);
  if (!existsSync(file)) return emptyTodoState();
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (Array.isArray(parsed?.phases)) {
      return {
        phases: parsed.phases
          .filter((p) => p && typeof (p.title ?? p.name) === "string")
          .map((p) => {
            const phaseId = normalizeId(p.id);
            return {
              ...(phaseId ? { id: phaseId } : {}),
              title: String(p.title ?? p.name),
              items: Array.isArray(p.items)
                ? p.items
                    .filter((it) => it && typeof (it.text ?? it.content) === "string" && String(it.text ?? it.content).trim())
                    .map((it) => {
                      const reason = normalizeReason(it.reason);
                      const itemId = normalizeId(it.id);
                      return {
                        ...(itemId ? { id: itemId } : {}),
                        text: String(it.text ?? it.content).trim(),
                        status: normalizeStatus(it.status),
                        ...(reason ? { reason } : {}),
                      };
                    })
                : [],
            };
          }),
      };
    }
  } catch {
    // Ignore malformed disk file
  }
  return emptyTodoState();
}

export function saveTodoState(sessionDir, state) {
  if (!sessionDir) return;
  const file = join(sessionDir, TODO_FILE);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
}

export function hasActiveTodoPlan(sessionDir) {
  const st = loadTodoState(sessionDir);
  return st.phases.some((p) => p.items.length > 0);
}

function normalizeLooseText(value) {
  return String(value || "")
    .replace(/^\s*(?:\[[x>\s!\-]\]|[-*•])\s+/i, "")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[^a-z0-9]+/gi, " ")
    .trim()
    .toLowerCase();
}

function findPhase(state, phaseName) {
  if (phaseName === undefined || phaseName === null) return null;
  const raw = String(phaseName).trim();
  const want = raw.toLowerCase();
  if (!want) return null;

  const byId = state.phases.find((p) => p.id && p.id.trim().toLowerCase() === want);
  if (byId) return byId;

  const exact = state.phases.find((p) => p.title.trim().toLowerCase() === want);
  if (exact) return exact;

  const matches = state.phases.filter((p) => p.title.trim().toLowerCase().includes(want));
  if (matches.length === 1) return matches[0];

  const numMatch = /^(?:phase\s+|p|#)?(\d+)$/i.exec(raw);
  if (numMatch) {
    const idx = Number(numMatch[1]) - 1;
    if (Number.isInteger(idx) && idx >= 0 && idx < state.phases.length) {
      return state.phases[idx];
    }
  }
  return null;
}

function isZeroOrNegativePosition(rawTarget) {
  const raw = String(rawTarget ?? "").trim();
  if (!raw) return false;
  const dotted = /^(?:(?:phase|step|task|item)\s+|#)?(-?\d+)\.(-?\d+)$/i.exec(raw);
  if (dotted) return Number(dotted[1]) < 1 || Number(dotted[2]) < 1;
  const num = /^(?:(?:step|task|item)\s+|#)?(-?\d+)$/i.exec(raw);
  if (num) return Number(num[1]) < 1;
  return false;
}

function findItemByPosition(state, rawTarget, phaseName) {
  const raw = String(rawTarget ?? "").trim();
  if (!raw) return null;

  // Phase.item notation: "1.2", "#2.1", "phase 1.2"
  const dotted = /^(?:(?:phase|step|task|item)\s+|#)?(\d+)\.(\d+)$/i.exec(raw);
  if (dotted) {
    const pIdx = Number(dotted[1]) - 1;
    const iIdx = Number(dotted[2]) - 1;
    const phase = state.phases[pIdx];
    if (phase && iIdx >= 0 && iIdx < phase.items.length) {
      return { phase, index: iIdx, item: phase.items[iIdx] };
    }
    return null;
  }

  // 1-based flat (or within-phase) numeric step: 1, "1", "#1", "step 1", "task 1", "item 1"
  const numMatch = /^(?:(?:step|task|item)\s+|#)?(\d+)$/i.exec(raw);
  if (!numMatch) return null;
  const oneBased = Number(numMatch[1]);
  if (!Number.isInteger(oneBased) || oneBased < 1) return null;

  if (phaseName !== undefined && phaseName !== null && String(phaseName).trim() !== "") {
    const phase = findPhase(state, phaseName);
    if (!phase) return null;
    const idx = oneBased - 1;
    return idx < phase.items.length ? { phase, index: idx, item: phase.items[idx] } : null;
  }

  let cursor = 0;
  for (const p of state.phases) {
    for (let i = 0; i < p.items.length; i++) {
      cursor += 1;
      if (cursor === oneBased) return { phase: p, index: i, item: p.items[i] };
    }
  }
  return null;
}

function findItemOrNull(state, taskText, phaseName) {
  if (taskText === undefined || taskText === null) return null;
  const raw = String(taskText).trim();
  const want = raw.toLowerCase();
  if (!want) return null;

  const hasPhase = phaseName !== undefined && phaseName !== null && String(phaseName).trim() !== "";
  const phases = hasPhase ? [findPhase(state, phaseName)].filter(Boolean) : state.phases;
  if (hasPhase && phases.length === 0) {
    throw new Error(`todo: unknown phase "${phaseName}" — known phases: ${state.phases.map((p) => p.title).join(", ") || "(none)"}`);
  }

  // 1. Exact item id match
  const byId = [];
  for (const p of phases) {
    for (let i = 0; i < p.items.length; i++) {
      if (p.items[i].id && p.items[i].id.trim().toLowerCase() === want) {
        byId.push({ phase: p, index: i, item: p.items[i] });
      }
    }
  }
  if (byId.length === 1) return byId[0];
  if (byId.length > 1) throw new Error(`todo: task "${taskText}" matches ${byId.length} items; provide 'phase'`);

  // 2. Exact full-text match
  const exact = [];
  for (const p of phases) {
    for (let i = 0; i < p.items.length; i++) {
      if (p.items[i].text.trim().toLowerCase() === want) {
        exact.push({ phase: p, index: i, item: p.items[i] });
      }
    }
  }
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) throw new Error(`todo: task "${taskText}" matches ${exact.length} items; provide more text or 'phase'`);

  // 3. Explicit 1-based positional numeric check BEFORE prefix/substring matching
  // (so 0 never fuzzily matches "Review 0" and "1" never collides with multiple items containing "1").
  if (isZeroOrNegativePosition(raw)) {
    throw new Error(`todo: step numbers are 1-based (got "${taskText}"); pass items like ["1", "2", "3"] or task text/id.${formatAvailableHint(state)}`);
  }
  const posHit = findItemByPosition(state, raw, hasPhase ? phaseName : undefined);
  if (posHit) return posHit;

  // 4. Prefix / substring text match
  const prefix = [];
  const partial = [];
  for (const p of phases) {
    for (let i = 0; i < p.items.length; i++) {
      const lower = p.items[i].text.trim().toLowerCase();
      if (lower.startsWith(want)) prefix.push({ phase: p, index: i, item: p.items[i] });
      else if (lower.includes(want)) partial.push({ phase: p, index: i, item: p.items[i] });
    }
  }
  const hits = prefix.length > 0 ? prefix : partial;
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) throw new Error(`todo: task "${taskText}" matches ${hits.length} items; provide more text or 'phase'`);

  // 4. Loose normalized text match (handles copied checkboxes like "[>] ...", smart quotes, or punctuation drift)
  const looseWant = normalizeLooseText(raw);
  if (looseWant.length >= 4) {
    const looseExact = [];
    const loosePartial = [];
    for (const p of phases) {
      for (let i = 0; i < p.items.length; i++) {
        const loose = normalizeLooseText(p.items[i].text);
        if (loose === looseWant) looseExact.push({ phase: p, index: i, item: p.items[i] });
        else if (loose.includes(looseWant) || looseWant.includes(loose)) loosePartial.push({ phase: p, index: i, item: p.items[i] });
      }
    }
    const looseHits = looseExact.length > 0 ? looseExact : loosePartial;
    if (looseHits.length === 1) return looseHits[0];
  }

  return null;
}

function formatAvailableHint(state) {
  const rows = [];
  let n = 0;
  for (const p of state?.phases || []) {
    for (const it of p.items || []) {
      n += 1;
      if (it.status !== "done" && it.status !== "dropped" && rows.length < 6) {
        const short = it.text.length > 60 ? `${it.text.slice(0, 59)}…` : it.text;
        rows.push(`${n}. "${short}"`);
      }
    }
  }
  if (rows.length === 0) return "";
  return ` Open items: ${rows.join("; ")} (pass task text/substring or 1-based step number).`;
}

function findItem(state, taskText, phaseName) {
  const want = taskText !== undefined && taskText !== null ? String(taskText).trim() : "";
  if (!want) throw new Error(`todo: \`task\` is required.${formatAvailableHint(state)}`);
  const hit = findItemOrNull(state, taskText, phaseName);
  if (!hit) {
    if (isZeroOrNegativePosition(want)) {
      throw new Error(`todo: step numbers are 1-based (got "${taskText}"); pass items like ["1", "2", "3"] or task text/id.${formatAvailableHint(state)}`);
    }
    throw new Error(`todo: task not found: "${taskText}".${formatAvailableHint(state)}`);
  }
  return hit;
}

function activeItems(state) {
  const out = [];
  for (const p of state?.phases || []) {
    for (let i = 0; i < p.items.length; i++) {
      if (p.items[i].status === "in_progress") out.push({ phase: p, index: i, item: p.items[i] });
    }
  }
  return out;
}

/** Auto-promote the earliest pending item when nothing is active. */
function promoteNext(state) {
  const anyActive = state.phases.some((p) => p.items.some((it) => it.status === "in_progress"));
  if (anyActive) return state;
  for (const p of state.phases) {
    const next = p.items.find((it) => it.status === "pending");
    if (next) {
      next.status = "in_progress";
      delete next.reason;
      return state;
    }
  }
  return state;
}

function samePlanShape(state, phases) {
  if ((state.phases || []).length !== phases.length) return false;
  return state.phases.every((p, idx) => {
    const candidate = phases[idx];
    return p.title.trim() === candidate.title.trim()
      && p.items.length === candidate.items.length
      && p.items.every((it, i) => it.text.trim() === candidate.items[i].text.trim());
  });
}

export function stripRedundantPhaseNumber(title, oneBasedIndex) {
  const raw = String(title || "").trim();
  if (!raw || !Number.isInteger(oneBasedIndex) || oneBasedIndex < 1) return raw;
  const match = new RegExp(`^${oneBasedIndex}(?:\\.|\\))\\s+(.+)$`).exec(raw);
  return match && match[1].trim() ? match[1].trim() : raw;
}

export function renderTodoText(state) {
  const counts = todoCounts(state);
  if (!state?.phases?.length || counts.total === 0) return "(no active plan)";
  const lines = [];
  state.phases.forEach((p, idx) => {
    const active = p.items.filter((i) => i.status !== "dropped");
    const done = active.filter((i) => i.status === "done").length;
    const displayTitle = stripRedundantPhaseNumber(p.title, idx + 1);
    lines.push(`${idx + 1}. ${displayTitle} (${done}/${active.length})`);
    for (const it of p.items) {
      const box = it.status === "done" ? "[x]"
        : it.status === "in_progress" ? "[>]"
        : it.status === "blocked" ? "[!]"
        : it.status === "dropped" ? "[-]"
        : "[ ]";
      const reason = it.status === "blocked" && it.reason ? ` — ${it.reason}` : "";
      lines.push(`   ${box} ${it.text}${reason}`);
    }
  });
  lines.push(`Overall: ${counts.done}/${counts.total} done${counts.blocked > 0 ? ` (${counts.blocked} blocked)` : ""}.`);
  return lines.join("\n");
}

export function todoCounts(state) {
  let total = 0;
  let done = 0;
  let inProgress = 0;
  let blocked = 0;
  for (const p of state?.phases || []) {
    for (const it of p.items || []) {
      if (it.status === "dropped") continue;
      total += 1;
      if (it.status === "done") done += 1;
      else if (it.status === "in_progress") inProgress += 1;
      else if (it.status === "blocked") blocked += 1;
    }
  }
  return { total, done, inProgress, blocked, open: total - done };
}

const TODO_VALID_OPS = ["init", "start", "done", "drop", "rm", "block", "unblock", "append", "view"];
const TODO_OP_ALIASES = Object.freeze({
  list: "view",
  get: "view",
  show: "view",
  status: "view",
  read: "view",
  ls: "view",
  set: "init",
  create: "init",
  replace: "init",
  plan: "init",
  begin: "start",
  active: "start",
  in_progress: "start",
  activate: "start",
  working: "start",
  resume: "start",
  complete: "done",
  completed: "done",
  finish: "done",
  finished: "done",
  check: "done",
  tick: "done",
  resolve: "done",
  resolved: "done",
  mark_done: "done",
  complete_task: "done",
  next: "next",
  advance: "next",
  add: "append",
  push: "append",
  remove: "rm",
  delete: "rm",
  del: "rm",
  clear: "clear",
  reset: "clear",
});

function extractItemText(x) {
  if (typeof x === "string") return x.trim();
  if (x && typeof x === "object" && !Array.isArray(x)) {
    const raw = x.text ?? x.task ?? x.title ?? x.content ?? x.label ?? x.name ?? x.description ?? "";
    return typeof raw === "string" ? raw.trim() : "";
  }
  return "";
}

function extractItemRecord(x) {
  const text = extractItemText(x);
  if (!text) return null;
  if (x && typeof x === "object" && !Array.isArray(x)) {
    const id = normalizeId(x.id ?? x.task_id ?? x.taskId ?? x.item_id ?? x.itemId);
    const status = x.status !== undefined || x.state !== undefined ? normalizeStatus(x.status ?? x.state) : "pending";
    const reason = status === "blocked" ? normalizeReason(x.reason) : undefined;
    return {
      ...(id ? { id } : {}),
      text,
      status,
      ...(reason ? { reason } : {}),
    };
  }
  return { text, status: "pending" };
}

function parseItemRecordArray(arr) {
  const out = [];
  for (let i = 0; i < arr.length; i++) {
    const rec = extractItemRecord(arr[i]);
    if (!rec) {
      throw new Error(`todo: item list contains empty/invalid entry at index ${i}`);
    }
    out.push(rec);
  }
  return out;
}

function parseItemRecords(value) {
  if (Array.isArray(value)) return parseItemRecordArray(value);
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) return parseItemRecordArray(parsed);
      } catch (err) {
        if (String(err?.message || "").startsWith("todo:")) throw err;
        /* fall through to single item */
      }
    }
    return [{ text: trimmed, status: "pending" }];
  }
  const single = extractItemRecord(value);
  return single ? [single] : [];
}

function extractTargetRef(x) {
  if (typeof x === "number" && Number.isFinite(x)) return String(x);
  if (typeof x === "string") return x.trim();
  if (x && typeof x === "object" && !Array.isArray(x)) {
    const raw = x.task ?? x.item ?? x.text ?? x.title ?? x.content ?? x.id ?? x.step ?? x.index ?? x.number ?? "";
    return raw !== undefined && raw !== null ? String(raw).trim() : "";
  }
  return "";
}

function validateTargetArray(arr) {
  const out = [];
  for (let i = 0; i < arr.length; i++) {
    const ref = extractTargetRef(arr[i]);
    if (!ref) {
      throw new Error(`todo: target list contains empty/invalid entry at index ${i}`);
    }
    out.push(ref);
  }
  return out;
}

function parseTargetList(value) {
  if (Array.isArray(value)) return validateTargetArray(value);
  if (typeof value === "number" && Number.isFinite(value)) return [String(value)];
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) return validateTargetArray(parsed);
      } catch (err) {
        if (String(err?.message || "").startsWith("todo:")) throw err;
        /* fall through to single item */
      }
    }
    return [trimmed];
  }
  const single = extractTargetRef(value);
  return single ? [single] : [];
}

const SINGLE_TASK_KEYS = Object.freeze([
  "task", "item", "text", "title", "id", "task_id", "taskId", "item_id", "itemId",
  "step", "index", "number", "num", "taskIndex", "itemIndex",
]);

function taskArgOf(input) {
  if (!input || typeof input !== "object") return undefined;
  for (const key of SINGLE_TASK_KEYS) {
    const val = input[key];
    if (val !== undefined && val !== null && String(val).trim() !== "") return val;
  }
  return undefined;
}

function hasExplicitBulkKey(input, { allowList = false } = {}) {
  if (!input || typeof input !== "object") return false;
  const keys = allowList
    ? ["items", "tasks", "steps", "indices", "ids", "list"]
    : ["items", "tasks", "steps", "indices", "ids"];
  return keys.some((k) => input[k] !== undefined);
}

function bulkTargetsOf(input, { allowList = false } = {}) {
  if (!input || typeof input !== "object") return [];
  const keys = allowList
    ? ["items", "tasks", "steps", "indices", "ids", "list"]
    : ["items", "tasks", "steps", "indices", "ids"];
  for (const key of keys) {
    if (input[key] !== undefined) return parseTargetList(input[key]);
  }
  return [];
}

function isFlatTaskObjectArray(arr) {
  if (!Array.isArray(arr) || arr.length === 0) return false;
  return arr.every((e) => (
    e && typeof e === "object" && !Array.isArray(e)
    && e.items === undefined && e.tasks === undefined
    && extractItemText(e).length > 0
  ));
}

function parseInitList(input) {
  const primary = input?.list !== undefined ? input.list : input?.phases;
  const isFlatStringArray = Array.isArray(primary)
    && primary.length > 0
    && primary.every((e) => typeof e === "string" && e.trim().length > 0);
  if (isFlatStringArray) {
    return [{ phase: String(input?.phase || "Plan").trim() || "Plan", items: primary }];
  }
  const hasUsableList = Array.isArray(primary)
    && primary.length > 0
    && !primary.some((e) => !e || typeof e !== "object" || Array.isArray(e));
  let raw = hasUsableList
    ? primary
    : (typeof input?.listJson === "string" && input.listJson.trim() ? input.listJson : primary);
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) throw new Error("todo init: `list` must be a non-empty array of { phase, items }");
    try {
      raw = JSON.parse(trimmed);
    } catch (err) {
      throw new Error(`todo init: invalid JSON in list/listJson: ${err?.message || err}`);
    }
  }
  if (Array.isArray(raw) && raw.length > 0 && raw.every((e) => typeof e === "string" && e.trim().length > 0)) {
    return [{ phase: String(input?.phase || "Plan").trim() || "Plan", items: raw }];
  }
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error("todo init: `list` must be a non-empty array of { phase, items } (or pass `listJson` as a JSON-encoded string)");
  }
  const badIndices = [];
  raw.forEach((entry, idx) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) badIndices.push(idx);
  });
  if (badIndices.length > 0) {
    throw new Error(
      `todo init: \`list\` contains ${badIndices.length} null/invalid entry(s) (indices: ${badIndices.join(", ")}). `
      + `If your MCP bridge dropped nested objects from the array, pass \`listJson\` as a JSON-encoded string (e.g. listJson: "[{\\"phase\\":\\"P1\\",\\"items\\":[\\"step 1\\"]}]").`
    );
  }
  // All-flat list of itemless task objects (e.g. phases: [{ id: "p1", title: "..." }, ...]) -> single phase retaining ids.
  if (isFlatTaskObjectArray(raw)) {
    return [{ phase: String(input?.phase || "Plan").trim() || "Plan", items: raw }];
  }
  return raw;
}

function statusToOp(status) {
  const s = String(status || "").trim().toLowerCase();
  if (s === "done" || s === "completed" || s === "complete" || s === "finished") return "done";
  if (s === "in_progress" || s === "active" || s === "started" || s === "working") return "start";
  if (s === "blocked") return "block";
  if (s === "dropped" || s === "cancelled" || s === "canceled" || s === "skipped") return "drop";
  if (s === "pending" || s === "open" || s === "todo" || s === "unblocked") return "unblock";
  return "";
}

const SHORTHAND_TARGET_OPS = Object.freeze(["done", "start", "drop", "rm", "block", "unblock"]);

function normalizeShorthandInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  if (input.op !== undefined || input.action !== undefined) return input;
  for (const key of SHORTHAND_TARGET_OPS) {
    if (input[key] !== undefined && input[key] !== null) {
      const val = input[key];
      const next = { ...input, op: key };
      delete next[key];
      if (Array.isArray(val)) next.items = val;
      else if (val === true) { /* explicit bare op like {"done": true} */ }
      else next.task = val;
      return next;
    }
  }
  if (input.append !== undefined && input.append !== null) {
    const val = input.append;
    const next = { ...input, op: "append" };
    delete next.append;
    if (Array.isArray(val)) next.items = val;
    else next.task = val;
    return next;
  }
  if (input.init !== undefined && input.init !== null) {
    const val = input.init;
    const next = { ...input, op: "init" };
    delete next.init;
    if (Array.isArray(val)) next.list = val;
    else if (typeof val === "string") next.listJson = val;
    return next;
  }
  if (input.clear === true || input.reset === true) {
    const next = { ...input, op: "clear" };
    delete next.clear;
    delete next.reset;
    return next;
  }
  return input;
}

function resolveTodoOp(input) {
  const normalized = normalizeShorthandInput(input);
  const raw = String(normalized?.op ?? normalized?.action ?? "").trim().toLowerCase();
  if (!raw) {
    const keys = normalized && typeof normalized === "object" && !Array.isArray(normalized)
      ? Object.keys(normalized).filter((k) => normalized[k] !== undefined)
      : [];
    if (keys.length === 0) return { op: "view", raw: "", input: normalized };
    if ((normalized.list !== undefined || normalized.listJson !== undefined || normalized.phases !== undefined) && taskArgOf(normalized) === undefined) {
      return { op: "init", raw: "", input: normalized };
    }
    const fromStatus = statusToOp(normalized?.status ?? normalized?.state);
    if (fromStatus && (taskArgOf(normalized) !== undefined || bulkTargetsOf(normalized).length > 0 || normalized?.phase !== undefined)) {
      return { op: fromStatus, raw: "", input: normalized };
    }
    // Never silently treat a non-empty object with unrecognized keys as a read-only view.
    return { op: "", raw: keys.join(","), input: normalized, unknownKeys: keys };
  }
  if (raw === "update" || raw === "mark" || raw === "set_status" || raw === "set-status") {
    const mapped = statusToOp(normalized?.status ?? normalized?.state);
    if (mapped) return { op: mapped, raw, input: normalized };
  }
  return { op: TODO_OP_ALIASES[raw] || raw, raw, input: normalized };
}

export function applyTodoOp(state, input) {
  const next = {
    phases: (state?.phases || []).map((p) => ({
      ...(p.id ? { id: p.id } : {}),
      title: p.title ?? p.name ?? "",
      items: (p.items || []).map((it) => ({
        ...(it.id ? { id: it.id } : {}),
        text: it.text ?? it.content ?? "",
        status: normalizeStatus(it.status),
        ...(it.reason ? { reason: it.reason } : {}),
      })),
    })),
  };
  const resolved = resolveTodoOp(input);
  const { op, raw, unknownKeys } = resolved;
  input = resolved.input;

  switch (op) {
    case "view":
      return { state: next, output: renderTodoText(next) };

    case "clear":
      next.phases = [];
      return { state: next, output: renderTodoText(next) };

    case "init": {
      const rawList = parseInitList(input);
      const parsed = rawList.map((entry) => {
        const phaseId = normalizeId(entry?.id);
        const rawTitle = [entry?.phase, entry?.title, entry?.name, entry?.label, entry?.heading, phaseId]
          .find((v) => typeof v === "string" && v.trim().length > 0);
        const title = rawTitle ? rawTitle.trim() : "";
        if (!title) throw new Error("todo init: each entry needs a non-empty `phase`");
        const items = parseItemRecords(entry?.items ?? entry?.tasks);
        if (items.length === 0) throw new Error(`todo init: phase "${title}" needs at least one item (pass list: [{ phase: "${title}", items: ["step 1"] }])`);
        return { ...(phaseId ? { id: phaseId } : {}), title, items };
      });
      if (samePlanShape(next, parsed)) {
        // Backfill newly supplied phase/item ids while preserving existing statuses and progress.
        parsed.forEach((cand, pIdx) => {
          const cur = next.phases[pIdx];
          if (cand.id && !cur.id) cur.id = cand.id;
          cand.items.forEach((candItem, iIdx) => {
            if (candItem.id && !cur.items[iIdx].id) cur.items[iIdx].id = candItem.id;
          });
        });
        return { state: next, output: renderTodoText(next) };
      }
      next.phases = parsed;
      promoteNext(next);
      return { state: next, output: renderTodoText(next) };
    }

    case "append": {
      const singleTask = taskArgOf(input);
      const items = input?.items !== undefined || input?.tasks !== undefined
        ? parseItemRecords(input.items ?? input.tasks)
        : (singleTask !== undefined ? parseItemRecords(String(singleTask)) : []);
      if (items.length === 0) throw new Error("todo append: provide `items` or `task`");
      let phase = input?.phase !== undefined ? findPhase(next, input.phase) : next.phases.at(-1);
      if (!phase) {
        phase = { title: String(input?.phase || "Tasks").trim() || "Tasks", items: [] };
        next.phases.push(phase);
      }
      for (const item of items) phase.items.push(item);
      promoteNext(next);
      return { state: next, output: renderTodoText(next) };
    }

    case "start": {
      const singleTask = taskArgOf(input);
      const explicitBulk = hasExplicitBulkKey(input, { allowList: true });
      const bulkItems = bulkTargetsOf(input, { allowList: true });
      if (explicitBulk && bulkItems.length === 0 && singleTask === undefined) {
        throw new Error(`todo ${op}: target list must be non-empty.${formatAvailableHint(next)}`);
      }
      const bulk = bulkItems.length > 0 && singleTask === undefined;
      const targets = bulk ? bulkItems : [singleTask];
      const hits = targets.map((t) => findItem(next, t, bulk ? undefined : input?.phase));
      const activeSet = new Set(hits.map((h) => h.item));
      for (const p of next.phases) {
        for (const it of p.items) {
          if (it.status === "in_progress" && !activeSet.has(it)) it.status = "pending";
        }
      }
      for (const it of activeSet) {
        it.status = "in_progress";
        delete it.reason;
      }
      return { state: next, output: renderTodoText(next) };
    }

    case "next": {
      const current = activeItems(next);
      if (current.length === 0) {
        promoteNext(next);
        return { state: next, output: renderTodoText(next) };
      }
      for (const h of current) {
        h.item.status = "done";
        delete h.item.reason;
      }
      promoteNext(next);
      return { state: next, output: renderTodoText(next) };
    }

    case "done": {
      const singleTask = taskArgOf(input);
      const explicitBulk = hasExplicitBulkKey(input, { allowList: true });
      const bulkItems = bulkTargetsOf(input, { allowList: true });
      if (explicitBulk && bulkItems.length === 0 && singleTask === undefined) {
        throw new Error(`todo ${op}: target list must be non-empty.${formatAvailableHint(next)}`);
      }
      const bulk = bulkItems.length > 0 && singleTask === undefined;
      const hasPhase = input?.phase !== undefined && input?.phase !== null && String(input.phase).trim() !== "";
      if (bulk) {
        const hits = bulkItems.map((t) => findItem(next, t));
        for (const h of hits) {
          h.item.status = "done";
          delete h.item.reason;
        }
      } else if (singleTask === undefined && hasPhase) {
        const phase = findPhase(next, input.phase);
        if (!phase) throw new Error(`todo: unknown phase "${input.phase}"`);
        for (const it of phase.items) {
          it.status = "done";
          delete it.reason;
        }
      } else if (singleTask === undefined && !hasPhase) {
        const current = activeItems(next);
        if (current.length === 1) {
          current[0].item.status = "done";
          delete current[0].item.reason;
        } else {
          throw new Error(`todo done: missing target — pass \`task\` (substring, "1", or "1.2"), \`phase\`, or \`items\`. ${formatAvailableHint(next).trim()}`.trim());
        }
      } else {
        const hit = findItemOrNull(next, singleTask, hasPhase ? input.phase : undefined);
        if (hit) {
          hit.item.status = "done";
          delete hit.item.reason;
        } else if (!hasPhase && singleTask !== undefined) {
          const phase = findPhase(next, singleTask);
          if (!phase) throw new Error(`todo: task not found: "${singleTask}".${formatAvailableHint(next)}`);
          for (const it of phase.items) {
            it.status = "done";
            delete it.reason;
          }
        } else {
          throw new Error(`todo: task not found: "${singleTask ?? ""}".${formatAvailableHint(next)}`);
        }
      }
      promoteNext(next);
      return { state: next, output: renderTodoText(next) };
    }

    case "block":
    case "unblock": {
      const singleTask = taskArgOf(input);
      const explicitBulk = hasExplicitBulkKey(input, { allowList: true });
      const bulkItems = bulkTargetsOf(input, { allowList: true });
      if (explicitBulk && bulkItems.length === 0 && singleTask === undefined) {
        throw new Error(`todo ${op}: target list must be non-empty.${formatAvailableHint(next)}`);
      }
      const bulk = bulkItems.length > 0 && singleTask === undefined;
      const targets = bulk ? bulkItems : [singleTask];
      const hits = targets.map((t) => findItem(next, t, bulk ? undefined : input?.phase));
      const reason = op === "block" ? normalizeReason(input?.reason) : undefined;
      for (const h of hits) {
        if (op === "block") {
          h.item.status = "blocked";
          if (reason) h.item.reason = reason;
          else delete h.item.reason;
        } else {
          h.item.status = "pending";
          delete h.item.reason;
        }
      }
      promoteNext(next);
      return { state: next, output: renderTodoText(next) };
    }

    case "drop":
    case "rm": {
      const singleTask = taskArgOf(input);
      const explicitBulk = hasExplicitBulkKey(input, { allowList: true });
      const bulkItems = bulkTargetsOf(input, { allowList: true });
      if (explicitBulk && bulkItems.length === 0 && singleTask === undefined) {
        throw new Error(`todo ${op}: target list must be non-empty.${formatAvailableHint(next)}`);
      }
      const bulk = bulkItems.length > 0 && singleTask === undefined;
      const hasPhase = input?.phase !== undefined && input?.phase !== null && String(input.phase).trim() !== "";
      if (bulk) {
        // Resolve every target up front so errors leave state untouched and numeric indices stay stable.
        const hits = bulkItems.map((t) => findItem(next, t));
        const toRemove = new Set(hits.map((h) => h.item));
        for (const p of next.phases) {
          p.items = p.items.filter((it) => !toRemove.has(it));
        }
      } else if (singleTask === undefined && hasPhase) {
        const phase = findPhase(next, input.phase);
        if (!phase) throw new Error(`todo: unknown phase "${input.phase}"`);
        phase.items = [];
      } else {
        const hit = findItemOrNull(next, singleTask, hasPhase ? input.phase : undefined);
        if (hit) {
          hit.phase.items.splice(hit.index, 1);
        } else if (!hasPhase && singleTask !== undefined) {
          const phase = findPhase(next, singleTask);
          if (!phase) throw new Error(`todo: task not found: "${singleTask}".${formatAvailableHint(next)}`);
          phase.items = [];
        } else {
          throw new Error(`todo: task not found: "${singleTask ?? ""}".${formatAvailableHint(next)}`);
        }
      }
      if (!next.phases.some((p) => p.items.length > 0)) next.phases = [];
      promoteNext(next);
      return { state: next, output: renderTodoText(next) };
    }

    default:
      if (Array.isArray(unknownKeys) && unknownKeys.length > 0) {
        throw new Error(`todo: missing \`op\` (got unrecognized keys: ${unknownKeys.join(", ")}). Valid ops: ${TODO_VALID_OPS.join(", ")}.`);
      }
      throw new Error(`todo: unknown op "${raw}". Valid ops: ${TODO_VALID_OPS.join(", ")}.`);
  }
}

export function createTodoTool({ getSessionDir, persistSession = true, onChange } = {}) {
  let memState = emptyTodoState();
  const read = () => (persistSession ? loadTodoState(getSessionDir?.()) : memState);
  const write = (state) => {
    memState = state;
    if (persistSession) saveTodoState(getSessionDir?.(), state);
    try { onChange?.(state); } catch { /* UI callback never breaks tool execution */ }
  };

  return {
    ...TODO_TOOL_SCHEMA,
    getState: read,
    reset() {
      memState = emptyTodoState();
      if (persistSession) {
        const dir = getSessionDir?.();
        if (dir) {
          try { rmSync(join(dir, TODO_FILE), { force: true }); } catch { /* ignore */ }
        }
      }
      try { onChange?.(memState); } catch { /* ignore */ }
    },
    async execute(_id, input) {
      try {
        const current = read();
        const { op } = resolveTodoOp(input);
        const { state, output } = applyTodoOp(current, input);
        if (op !== "view") write(state);
        else { try { onChange?.(state); } catch { /* ignore */ } }
        return { output, isError: false, details: { state } };
      } catch (err) {
        return { output: err?.message || String(err), isError: true };
      }
    },
  };
}
