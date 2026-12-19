import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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
    "Phased task/plan tracker. Ops: init|start|done|drop|rm|block|unblock|append|view (bulk ops pass items without task/phase). Or, like TodoWrite, pass the whole plan as `todos` (no op): it replaces the plan. Updates the pinned TUI plan panel.",
  parameters: {
    type: "object",
    properties: {
      op: {
        type: "string",
        description: "Operation: init | start | done | drop | rm | block | unblock | append | view (common aliases accepted; omit when passing `todos`)",
      },
      todos: {
        type: "array",
        description: "The whole plan, TodoWrite-style: replaces it. Each item { content, status (pending|in_progress|completed|blocked|cancelled), id? }",
        items: {
          type: "object",
          properties: {
            content: { type: "string" },
            status: { type: "string" },
            id: { type: "string" },
          },
          required: ["content"],
        },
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
      status: { type: "string", description: "With op update/mark: the status to set on `task` or `items`" },
    },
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
  // Written whole then renamed: a crash or full disk mid-write leaves the previous plan, never a torn file that would
  // read as "no plan" and switch the finish guard off.
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, file);
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw err;
  }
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
    .replace(/[^\p{L}\p{N}]+/gu, " ") // letters and digits of every script count, not only ASCII ones
    .trim()
    .toLowerCase();
}

/** True when `part` appears in `whole` as whole words ("ship" is not in "membership"). */
function containsWords(whole, part) {
  return Boolean(part) && ` ${whole} `.includes(` ${part} `);
}

function findPhase(state, phaseName) {
  if (phaseName === undefined || phaseName === null) return null;
  // A phase already resolved is passed on as itself: looking its title up again could land on another phase's id.
  if (typeof phaseName === "object" && state.phases.includes(phaseName)) return phaseName;
  if (typeof phaseName === "object" && phaseName?.pinnedPhase && state.phases.includes(phaseName.pinnedPhase)) return phaseName.pinnedPhase;
  const raw = String(phaseName).trim();
  const want = raw.toLowerCase();
  if (!want) return null;

  const byId = state.phases.find((p) => p.id && p.id.trim().toLowerCase() === want);
  if (byId) return byId;

  const exact = state.phases.find((p) => p.title.trim().toLowerCase() === want);
  if (exact) return exact;

  // A number is a 1-based position, before any partial title match ("1" never means "Release v1.0").
  const numMatch = /^(?:phase\s+|p|#)?(\d+)$/i.exec(raw);
  if (numMatch) {
    const idx = Number(numMatch[1]) - 1;
    return Number.isInteger(idx) && idx >= 0 && idx < state.phases.length ? state.phases[idx] : null;
  }

  const matches = state.phases.filter((p) => p.title.trim().toLowerCase().includes(want));
  if (matches.length === 1) return matches[0];
  return null;
}

/** A phase named exactly (id or title), never by number or partial title: used where a task target may mean a phase. */
function findPhaseByName(state, name) {
  const want = String(name ?? "").trim().toLowerCase();
  if (!want) return null;
  // Every id before any title, as findPhase does: an id names its phase even when another phase is titled like it.
  return state.phases.find((p) => p.id && p.id.trim().toLowerCase() === want)
    || state.phases.find((p) => p.title.trim().toLowerCase() === want) || null;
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
      // "2.1" names a task anywhere; with a phase requested it must lie inside that phase.
      if (phaseName !== undefined && phaseName !== null && String(phaseName).trim() !== "") {
        const scope = findPhase(state, phaseName);
        if (scope && scope !== phase) throw new Error(`todo: "${raw}" is not in phase "${scope.title}". Nothing changed.`);
      }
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
  // A target already resolved from several agreeing fields (pinSingleTarget) is that task, looked up no further.
  if (typeof taskText === "object" && taskText.pinned && state.phases.includes(taskText.pinned.phase)) return taskText.pinned;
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

  // An exact id or text that exists only outside the requested phase: refuse instead of guessing inside the phase.
  if (hasPhase) {
    const outside = [];
    for (const p of state.phases) {
      if (phases.includes(p)) continue;
      for (const it of p.items) {
        if ((it.id && it.id.trim().toLowerCase() === want) || it.text.trim().toLowerCase() === want) outside.push(it);
      }
    }
    if (outside.length > 0) throw new Error(`todo: "${outside[0].text}" is not in phase "${phases[0].title}". Nothing changed.`);
  }

  // 3. Explicit 1-based positional numeric check BEFORE prefix/substring matching
  // (so 0 never fuzzily matches "Review 0" and "1" never collides with multiple items containing "1").
  if (isZeroOrNegativePosition(raw)) {
    throw new Error(`todo: step numbers are 1-based (got "${taskText}"); pass items like ["1", "2", "3"] or task text/id.${formatAvailableHint(state)}`);
  }
  const posHit = findItemByPosition(state, raw, hasPhase ? phaseName : undefined);
  if (posHit) return posHit;
  // A step that is not there ("1.2", "step 3") names no task: it is never turned into a text search.
  if (/^(?:(?:phase|step|task|item)\s+|#)?\d+(?:\.\d+)?$/i.test(raw)) return null;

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
        if (!loose) continue; // nothing comparable: never a match
        if (loose === looseWant) looseExact.push({ phase: p, index: i, item: p.items[i] });
        // Only the request inside a task ("tests" in "Run tests"), never a task inside a longer request: "Run tests
        // offline" must not land on "Run tests".
        else if (containsWords(loose, looseWant)) loosePartial.push({ phase: p, index: i, item: p.items[i] });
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
    // The first reference field that says something (a blank one is a filled-in default); the typed resolver later
    // checks that all of them agree.
    for (const k of SINGLE_TASK_KEYS) {
      const v = x[k];
      if ((typeof v === "string" && v.trim()) || (typeof v === "number" && Number.isFinite(v))) return String(v).trim();
    }
    return "";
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

// Every field that can carry a task's text on creation (see extractItemText) is also a target: a field the tool
// reads as a task when writing must never be ignored when removing (and so widen an op to the whole phase).
const SINGLE_TASK_KEYS = Object.freeze([
  "task", "item", "text", "title", "content", "target", "name", "label", "description", "id", "task_id", "taskId",
  "item_id", "itemId", "step", "index", "number", "num", "taskIndex", "itemIndex",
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

/*
 * TodoWrite-shaped input (what models trained on Claude Code send), kept deliberately simple:
 *  - A list of task objects WITH text is the whole plan and replaces it: `{todos:[{content,status,id}]}`, or such a list
 *    under `items`/`tasks` with no op or with a replace-like op (init/replace/set/write/...). Statuses come from the
 *    list; an entry without one keeps the status of the item with the same id (or, failing that, the same exact text).
 *  - A list of references WITHOUT text, each with its own status (`[{id:"a", done:true}]`, `[{step:2,
 *    status:"completed"}]`), or any list under op update/mark/set_status, updates those items. Every reference must
 *    resolve (id fields by id only, step/index/number by position, text by the usual task matching); nothing changes
 *    unless all of them do.
 *  - Unknown statuses are errors on both paths, before anything changes.
 */
const WRITE_OPS = new Set(["init", "replace", "set", "create", "plan", "write", "sync", "overwrite"]);
const UPDATE_OPS = new Set(["update", "mark", "set_status", "set-status", "status_update"]);
const ID_KEYS = Object.freeze(["id", "task_id", "taskId", "item_id", "itemId"]);
const POSITION_KEYS = Object.freeze(["step", "index", "number", "num", "taskIndex", "itemIndex"]);
const TEXT_REF_KEYS = Object.freeze(["task", "item", "target", "text", "title", "content", "name", "label", "description"]);
const STATUS_WORDS = Object.freeze({
  pending: "pending", open: "pending", todo: "pending", not_started: "pending", "not started": "pending", unblocked: "pending",
  in_progress: "in_progress", "in-progress": "in_progress", "in progress": "in_progress", inprogress: "in_progress",
  active: "in_progress", started: "in_progress", working: "in_progress", doing: "in_progress", current: "in_progress",
  done: "done", completed: "done", complete: "done", finished: "done", resolved: "done", closed: "done",
  blocked: "blocked", on_hold: "blocked", "on hold": "blocked", waiting: "blocked",
  dropped: "dropped", cancelled: "dropped", canceled: "dropped", skipped: "dropped", abandoned: "dropped",
});

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

/** The first value that is not blank: a blank `status` (a filled-in default) never hides the `state` beside it. */
function firstNonBlank(...values) {
  return values.find((v) => v !== undefined && v !== null && String(v).trim() !== "");
}

/** The status an entry states, canonical, or undefined when it states none. Unknown words are errors. */
function entryStatus(entry, fallback) {
  if (isPlainObject(entry)) {
    if (entry.done === true || entry.completed === true || entry.checked === true) return "done";
    const raw = firstNonBlank(entry.status, entry.state);
    if (raw !== undefined) return canonicalStatusWord(raw);
  }
  if (fallback !== undefined && fallback !== null && String(fallback).trim() !== "") return canonicalStatusWord(fallback);
  return undefined;
}

function canonicalStatusWord(raw) {
  const key = String(raw).trim().toLowerCase();
  const hit = STATUS_WORDS[key] ?? STATUS_WORDS[key.replace(/[\s-]+/g, "_")];
  if (!hit) {
    throw new Error(`todo: unknown status "${raw}". Valid statuses: pending, in_progress, completed (done), blocked, cancelled (dropped). Nothing changed.`);
  }
  return hit;
}

function listUnder(input, key) {
  let v = input?.[key];
  if (typeof v === "string") {
    const t = v.trim();
    if (!(t.startsWith("[") && t.endsWith("]"))) return null;
    try { v = JSON.parse(t); } catch { return null; }
  }
  return Array.isArray(v) && v.length > 0 ? v : null;
}

function hasRefField(entry) {
  return isPlainObject(entry) && [...ID_KEYS, ...POSITION_KEYS].some((k) => entry[k] !== undefined && entry[k] !== null && String(entry[k]).trim() !== "");
}

/**
 * True when every task of a non-empty plan has its own entry in the list (by id, else by exact text; one entry stands
 * for one task only): a full resend.
 */
function coversPlan(state, entries) {
  const items = (state?.phases || []).flatMap((p) => p.items);
  const used = new Set();
  const unmatched = [];
  for (const it of items) {
    const id = it.id?.trim().toLowerCase();
    const i = id ? entries.findIndex((e, n) => !used.has(n) && isPlainObject(e) && normalizeId(e.id)?.toLowerCase() === id) : -1;
    if (i >= 0) used.add(i);
    else unmatched.push(it);
  }
  for (const it of unmatched) {
    const text = it.text.trim().toLowerCase();
    const i = entries.findIndex((e, n) => !used.has(n) && extractItemText(e).toLowerCase() === text
      && !(isPlainObject(e) && normalizeId(e.id) && normalizeId(e.id).toLowerCase() !== (it.id || "").trim().toLowerCase()));
    if (i < 0) return false;
    used.add(i);
  }
  return true;
}

/**
 * The entries a list-like field holds: an array, a JSON-encoded array or object, a single object, or a single scalar
 * target; null when it holds nothing.
 */
function entriesOf(value) {
  if (value === undefined || value === null) return null;
  if (Array.isArray(value)) return value.length ? value : null;
  if (typeof value === "string") {
    const t = value.trim();
    if (!t) return null;
    if (t.startsWith("[") || t.startsWith("{")) {
      try {
        const v = JSON.parse(t);
        if (Array.isArray(v)) return v.length ? v : null;
        if (isPlainObject(v)) return Object.keys(v).length ? [v] : null;
      } catch { /* not JSON: the text itself */ }
    }
    return [t];
  }
  if (typeof value === "number") return [value];
  return isPlainObject(value) && Object.keys(value).length ? [value] : null;
}

/** `{ kind, key, entries }` for TodoWrite-shaped input and for every update, else null (the 0.11.9 ops). */
function todoWriteShape(input, rawOp, state) {
  if (!isPlainObject(input)) return null;
  const planKey = ["todos", "items", "tasks"].find((k) => listUnder(input, k));
  // `mode: "replace"` counts only next to a plan list: alone it replaces nothing (and says nothing else).
  if (!rawOp && planKey && WRITE_OPS.has(String(input.mode ?? "").trim().toLowerCase())) rawOp = "replace";
  if (WRITE_OPS.has(rawOp) && !planKey && ["todos", "items", "tasks"].some((k) => entriesOf(input[k]))) {
    throw new Error(`todo ${rawOp}: a replacement needs the whole plan as a list (todos:[{ content, status }]). Nothing changed.`);
  }

  // Updates set statuses and never delete: every form goes through the listed update.
  if (UPDATE_OPS.has(rawOp)) return updateShape(input);

  const todos = entriesOf(input.todos);
  // `todos` is the whole plan: another op next to it is a mistake, never a reason to act on other tasks.
  if (todos && rawOp && !WRITE_OPS.has(rawOp)) {
    throw new Error(`todo: \`todos\` replaces the whole plan; use it without op "${rawOp}" (or with op:"update" to change only the listed tasks). Nothing changed.`);
  }
  // No op but a status: that is an update, with update rules (statuses are set, nothing is deleted), unless the input
  // is a TodoWrite plan (`todos` with task texts, or phases).
  const statusOnly = !rawOp && firstNonBlank(input.status, input.state) !== undefined;
  if (statusOnly) {
    const plan = listUnder(input, "todos");
    const isPlan = plan && (plan.every((e) => extractItemText(e)) || plan.some((e) => isPlainObject(e) && (e.items !== undefined || e.tasks !== undefined)));
    if (!isPlan) return updateShape(input);
  }
  const key = ["todos", "items", "tasks"].find((k) => listUnder(input, k));
  if (!key) return null;
  const entries = listUnder(input, key);
  const objects = entries.every(isPlainObject);
  // Phase-shaped entries ({ phase, items }) are the phased plan: `todos` of phases is a write, other keys are not ours.
  if (objects && entries.some((e) => e.items !== undefined || e.tasks !== undefined)) {
    return key === "todos" && (!rawOp || WRITE_OPS.has(rawOp)) ? { kind: "phased", key, entries } : null;
  }
  const withText = entries.filter((e) => extractItemText(e)).length;
  const allText = withText === entries.length;
  if (rawOp && !WRITE_OPS.has(rawOp)) return null;
  if (allText && (rawOp || key === "todos")) return { kind: "write", key, entries };
  if (allText && objects) {
    // Under `items`/`tasks` with no op, a list that leaves out tasks of a live plan could be meant as an update of some
    // of them: that is asked about, never guessed. (`todos`, or an explicit replace, is always the whole plan.)
    const live = (state?.phases || []).some((p) => p.items.length > 0);
    if (!live || coversPlan(state, entries)) return { kind: "write", key, entries };
    throw new Error(`todo: unclear whether this \`${key}\` list replaces the plan or updates some of its tasks. `
      + "Send the whole plan as `todos` to replace it, or pass op:\"update\" to change only the listed tasks. Nothing changed.");
  }
  if (!rawOp && objects && withText === 0 && entries.every(hasRefField)) return updateShape(input); // every target checked
  if (key === "todos" || (!rawOp && objects)) {
    throw new Error("todo: a `todos` list is the whole plan: every entry needs its text ({ content, status }). "
      + "To change only some items, pass op:\"update\" with items:[{ id or step, status }]. Nothing changed.");
  }
  return null;
}

/**
 * Every update form as a listed update: lists under todos/items/tasks/list (arrays, JSON-encoded arrays or one
 * object), typed `ids`/`steps`/`indices`, a single task-like field, or a whole `phase`. An update naming only empty
 * lists is refused; one naming nothing at all keeps the 0.11.9 meaning (the current task).
 */
function updateShape(input) {
  const entries = [];
  for (const k of ["todos", "items", "tasks", "list"]) {
    const list = entriesOf(input[k]);
    if (!list) continue;
    if (list.some((e) => isPlainObject(e) && (e.items !== undefined || e.tasks !== undefined))) {
      throw new Error("todo update: list the tasks themselves (items:[{ id or task, status, phase? }]), not phase lists. Nothing changed.");
    }
    entries.push(...list);
  }
  for (const k of ["ids", "steps", "indices"]) {
    const list = entriesOf(input[k]);
    if (list) for (const v of list) entries.push(isPlainObject(v) ? v : k === "ids" ? { id: v } : { step: v });
  }
  // Every single-target field the call carries (task, content, id, step, ...): they must all name the same task.
  let singleEntry;
  for (const k of new Set([...SINGLE_TASK_KEYS, ...TEXT_REF_KEYS, ...ID_KEYS, ...POSITION_KEYS])) {
    const v = input[k];
    if (v === undefined || v === null || (typeof v === "string" && v.trim() === "")) continue;
    if (Array.isArray(v) ? v.length > 0 : isPlainObject(v)) {
      throw new Error(`todo update: \`${k}\` takes one task; list several under items. Nothing changed.`);
    }
    if (Array.isArray(v) || isPlainObject(v)) continue; // an empty default
    (singleEntry ??= {})[k] = v;
  }
  if (entries.length > 0) return { kind: "update", key: "items", entries, ...(singleEntry !== undefined ? { single: singleEntry } : {}) };
  if (singleEntry !== undefined) return { kind: "update", key: "task", entries: [singleEntry] };
  if (String(input.phase ?? "").trim() !== "") return { kind: "update_phase", key: "phase", entries: [] };
  if (["todos", "items", "tasks", "list", "ids", "steps", "indices"].some((k) => k in input)) {
    throw new Error("todo update: the list of tasks to update is empty. Nothing changed.");
  }
  return null;
}

/**
 * Some models fill every optional field of a tool with an empty default (`items: []`, `task: ""`, `phase: ""`).
 * Such empty values say nothing, so they are dropped before the ops read the input.
 */
const DEFAULTABLE_KEYS = Object.freeze([
  "op", "action", "mode", "items", "tasks", "todos", "list", "steps", "ids", "indices", "phases", "task", "phase", "reason",
  "status", "state", "listJson", "id", "step",
]);
function dropEmptyDefaults(input) {
  if (!isPlainObject(input)) return input;
  let out = input;
  for (const k of DEFAULTABLE_KEYS) {
    const v = input[k];
    const blank = typeof v === "string" && v.trim() === "";
    const encodedEmpty = typeof v === "string" && /^\s*(?:\[\s*\]|\{\s*\})\s*$/.test(v); // "[]" and "{}" say nothing either
    const empty = (Array.isArray(v) && v.length === 0) || v === null || blank
      || (encodedEmpty && !["op", "action", "mode"].includes(k)); // an op of "[]" is an unknown op, not a missing one
    if (empty) {
      if (out === input) out = { ...input };
      delete out[k];
    }
  }
  return out;
}

function resolveTodoOp(input, state) {
  let normalized = normalizeShorthandInput(input);
  // A blank `op` (a filled-in default) is no op: the shorthand behind it (`rm: true`) is the operation.
  const blank = (v) => v === undefined || v === null || (typeof v === "string" && !v.trim());
  if (isPlainObject(input) && blank(input.op) && blank(input.action) && ("op" in input || "action" in input)) {
    const { op: _op, action: _action, ...rest } = input;
    normalized = normalizeShorthandInput(rest);
  }
  // A whole plan (`listJson`, `phases`, also JSON-encoded) belongs to init or a replacement only: next to another op
  // (also one given by shorthand, `rm: true`, behind a blank `op`) it is refused, never dropped (which could leave
  // that op without its target and widen it). Checked on every form the op can take here.
  for (const form of [normalized, normalizeShorthandInput(dropEmptyDefaults(input))]) {
    if (!isPlainObject(form)) continue;
    const opWord = String([form.op, form.action].find((v) => typeof v === "string" && v.trim()) ?? "").trim().toLowerCase();
    const nonEmptyPlan = (v) => (Array.isArray(v) ? v.length > 0 : typeof v === "string" ? !/^\s*(?:\[\s*\]|\{\s*\})?\s*$/.test(v) : isPlainObject(v) && Object.keys(v).length > 0);
    if ((nonEmptyPlan(form.listJson) || nonEmptyPlan(form.phases)) && opWord && !WRITE_OPS.has(opWord)) {
      throw new Error(`todo: a whole plan (listJson/phases) goes with op "init", not "${opWord}". Nothing changed.`);
    }
  }
  // Dropped from what the caller sent, not from what a shorthand made: `{ done: [] }` stays an (invalid) empty list.
  const withoutDefaults = normalizeShorthandInput(dropEmptyDefaults(input));
  // A blank `op` (a filled-in default) never hides the `action` beside it.
  const nonBlank = (v) => (typeof v === "string" && v.trim() ? v : undefined);
  const raw = String(nonBlank(normalized?.op) ?? nonBlank(normalized?.action) ?? "").trim().toLowerCase();
  const shape = todoWriteShape(normalized, raw, state);
  if (shape?.kind === "phased") return { op: "todo_write", raw, input: normalized, shape };
  if (shape?.kind === "update_phase") return { op: "update_phase", raw, input: normalized, shape };
  if (shape) return { op: shape.kind === "write" ? "todo_write" : "update_items", raw, input: normalized, shape };
  return resolveLegacyOp(withoutDefaults);
}

function resolveLegacyOp(normalized) {
  const raw = String(normalized?.op ?? normalized?.action ?? "").trim().toLowerCase();
  if (!raw) {
    const keys = normalized && typeof normalized === "object" && !Array.isArray(normalized)
      ? Object.keys(normalized).filter((k) => normalized[k] !== undefined)
      : [];
    if (keys.length === 0) return { op: "view", raw: "", input: normalized };
    if ((normalized.list !== undefined || normalized.listJson !== undefined || normalized.phases !== undefined) && taskArgOf(normalized) === undefined) {
      return { op: "init", raw: "", input: normalized };
    }
    const fromStatus = statusToOp(firstNonBlank(normalized?.status, normalized?.state));
    if (fromStatus && (taskArgOf(normalized) !== undefined || bulkTargetsOf(normalized).length > 0 || normalized?.phase !== undefined)) {
      // A status never deletes: cancelling goes through op:"update", which marks tasks dropped.
      if (fromStatus === "drop") throw new Error('todo: to cancel tasks pass op:"update" with them and status:"cancelled" (they are kept as dropped). Nothing changed.');
      return { op: fromStatus, raw: "", input: normalized };
    }
    // Never silently treat a non-empty object with unrecognized keys as a read-only view.
    return { op: "", raw: keys.join(","), input: normalized, unknownKeys: keys };
  }
  if (raw === "update" || raw === "mark" || raw === "set_status" || raw === "set-status") {
    const mapped = statusToOp(firstNonBlank(normalized?.status, normalized?.state));
    if (mapped === "drop") throw new Error('todo update: name the tasks to cancel (task, items or phase); they are kept as dropped. Nothing changed.');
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
  const resolved = resolveTodoOp(input, next);
  const { op, raw, unknownKeys } = resolved;
  input = resolved.input;
  // Several fields naming one task (an id and its text, say) must all name the same task, each by its own kind (an id
  // by id, a step by position, text by text); it is then passed on by its unambiguous position.
  if (["start", "done", "drop", "rm", "block", "unblock"].includes(op)) input = pinSingleTarget(next, input);

  switch (op) {
    case "todo_write":
      return resolved.shape.kind === "phased"
        ? writeWholePlan(next, input, null, resolved.shape.entries)
        : writeWholePlan(next, input, resolved.shape.entries);

    case "update_items":
      if (resolved.shape.single !== undefined) {
        // A single target next to a list must be one of the listed tasks: two different targets are a mistake.
        const one = resolveListedReference(next, resolved.shape.single, input?.phase);
        const listed = resolved.shape.entries.map((e) => resolveListedReference(next, e, input?.phase).item);
        if (!listed.includes(one.item)) throw new Error(`todo update: \`task\` names "${one.item.text}", which the listed tasks do not include. Nothing changed.`);
      }
      return updateListedItems(next, input, resolved.shape.entries);

    case "update_phase": {
      const status = entryStatus(null, firstNonBlank(input?.status, input?.state));
      if (!status) throw new Error("todo update: pass the `status` to set on the phase. Nothing changed.");
      const phase = findPhase(next, input.phase);
      if (!phase) throw new Error(`todo: unknown phase "${input.phase}". Nothing changed.`);
      const reason = status === "blocked" ? normalizeReason(input?.reason) : undefined;
      for (const it of phase.items) {
        it.status = status;
        if (reason) it.reason = reason;
        else if (status !== "blocked") delete it.reason;
      }
      promoteNext(next);
      return { state: next, output: renderTodoText(next) };
    }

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
      const hits = bulk ? typedBulkHits(next, input) : targets.map((t) => findItem(next, t, input?.phase));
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
        const hits = typedBulkHits(next, input);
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
          const phase = findPhaseByName(next, singleTask); // a whole phase only by its exact name or id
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
      const hits = bulk ? typedBulkHits(next, input) : targets.map((t) => findItem(next, t, input?.phase));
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
        const hits = typedBulkHits(next, input);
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
          const phase = findPhaseByName(next, singleTask); // a whole phase only by its exact name or id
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
        throw new Error(`todo: missing \`op\` (got unrecognized keys: ${unknownKeys.join(", ")}). Valid ops: ${TODO_VALID_OPS.join(", ")}. `
          + 'Or pass the whole plan TodoWrite-style: {"todos":[{"content":"Fix A","status":"in_progress"},{"content":"Fix B","status":"pending"}]}.');
      }
      throw new Error(`todo: unknown op "${raw}". Valid ops: ${TODO_VALID_OPS.join(", ")}.`);
  }
}

/**
 * TodoWrite: the list is the whole plan. `entries` is a flat list (one phase), `phaseEntries` a list of
 * { phase, items }. Everything is validated first (texts, statuses, unique ids); then the plan is replaced.
 */
function writeWholePlan(state, input, entries, phaseEntries = null) {
  const byId = new Map();
  const byText = new Map();
  const byPhaseText = new Map();
  for (const p of state.phases) {
    for (const it of p.items) {
      if (it.id) byId.set(it.id.trim().toLowerCase(), it);
      const t = it.text.trim().toLowerCase();
      byText.set(t, byText.has(t) ? null : it); // null: the text is not unique
      const pt = `${p.title.trim().toLowerCase()}\u0000${t}`;
      byPhaseText.set(pt, byPhaseText.has(pt) ? null : it);
    }
  }
  const seenIds = new Set();
  let n = 0;
  const toItem = (entry, phaseTitle) => {
    n += 1;
    const text = extractItemText(entry);
    if (!text) throw new Error(`todo: entry ${n} has no text. Nothing changed.`);
    const id = isPlainObject(entry) ? normalizeId(entry.id ?? entry.task_id ?? entry.taskId ?? entry.item_id ?? entry.itemId) : undefined;
    if (id) {
      const key = id.toLowerCase();
      if (seenIds.has(key)) throw new Error(`todo: id "${id}" appears twice in the list. Nothing changed.`);
      seenIds.add(key);
    }
    const stated = entryStatus(entry);
    const inPhase = phaseTitle ? byPhaseText.get(`${phaseTitle.trim().toLowerCase()}\u0000${text.toLowerCase()}`) : undefined;
    const previous = (id && byId.get(id.toLowerCase())) || inPhase || byText.get(text.toLowerCase()) || null;
    const status = stated ?? previous?.status ?? "pending";
    const reason = status === "blocked"
      ? normalizeReason(isPlainObject(entry) ? entry.reason : undefined) ?? (stated === undefined ? previous?.reason : undefined)
      : undefined;
    return { ...(id ? { id } : {}), text, status, ...(reason ? { reason } : {}) };
  };
  let phases;
  if (phaseEntries) {
    const seenPhaseIds = new Set();
    phases = phaseEntries.map((pe, i) => {
      const title = [pe.phase, pe.title, pe.name].find((v) => typeof v === "string" && v.trim())?.trim();
      if (!title) throw new Error(`todo: phase ${i + 1} has no title. Nothing changed.`);
      const phaseId = normalizeId(pe.id);
      if (phaseId) {
        if (seenPhaseIds.has(phaseId.toLowerCase())) throw new Error(`todo: phase id "${phaseId}" appears twice in the list. Nothing changed.`);
        seenPhaseIds.add(phaseId.toLowerCase());
      }
      const list = Array.isArray(pe.items ?? pe.tasks) ? (pe.items ?? pe.tasks) : [];
      if (list.length === 0) throw new Error(`todo: phase "${title}" has no tasks. Nothing changed.`);
      const pid = normalizeId(pe.id);
      return { ...(pid ? { id: pid } : {}), title, items: list.map((e) => toItem(e, title)) };
    });
  } else {
    const keepTitle = state.phases.length === 1 ? state.phases[0].title : "";
    const title = String(input?.phase ?? "").trim() || keepTitle || "Plan";
    phases = [{ title, items: entries.map((e) => toItem(e, title)) }];
  }
  state.phases = phases;
  promoteNext(state);
  return { state, output: renderTodoText(state) };
}

/** The item one listed reference names. Every reference field it carries must name the same item, inside every scope. */
function resolveListedReference(state, entry, phaseName) {
  if (isPlainObject(entry)) {
    for (const k of [...ID_KEYS, ...POSITION_KEYS, ...TEXT_REF_KEYS]) {
      const v = entry[k];
      if (Array.isArray(v) || isPlainObject(v)) throw new Error(`todo: \`${k}\` in a listed item takes one value. Nothing changed.`);
    }
  }
  const scopes = [phaseName, isPlainObject(entry) ? entry.phase : undefined]
    .filter((v) => v !== undefined && v !== null && String(v).trim() !== "")
    .map((v) => {
      const scope = findPhase(state, v);
      if (!scope) throw new Error(`todo: unknown phase "${v}". Nothing changed.`);
      return scope;
    });
  if (scopes.length === 2 && scopes[0] !== scopes[1]) {
    throw new Error(`todo: the item's phase "${scopes[1].title}" differs from the requested phase "${scopes[0].title}". Nothing changed.`);
  }
  const scopeName = scopes.length ? scopes[0] : undefined; // the phase itself, never its title looked up again
  const hits = [];
  const note = (hit, field, value) => {
    if (!hit) {
      // Say so when the task exists, only not in the requested phase.
      let elsewhere = null;
      if (scopeName !== undefined && (typeof value === "string" || typeof value === "number")) {
        try { elsewhere = findItemOrNull(state, value); } catch { elsewhere = null; }
      }
      if (elsewhere) throw new Error(`todo: "${elsewhere.item.text}" is not in phase "${scopes[0].title}". Nothing changed.`);
      throw new Error(`todo: ${field} "${value}" names no task.${formatAvailableHint(state)} Nothing changed.`);
    }
    hits.push(hit);
  };
  if (!isPlainObject(entry)) {
    note(findItemOrNull(state, entry, scopeName), "task", entry);
  } else {
    for (const k of ID_KEYS) {
      const v = normalizeId(entry[k]);
      if (!v) continue;
      const want = v.toLowerCase();
      const found = [];
      for (const p of state.phases) p.items.forEach((it, index) => { if (it.id && it.id.trim().toLowerCase() === want) found.push({ phase: p, index, item: it }); });
      if (found.length > 1) throw new Error(`todo: id "${v}" matches ${found.length} tasks. Nothing changed.`);
      note(found[0], k, v);
    }
    for (const k of POSITION_KEYS) {
      if (entry[k] === undefined || entry[k] === null || String(entry[k]).trim() === "") continue;
      note(findItemByPosition(state, entry[k], /\./.test(String(entry[k])) ? undefined : scopeName), k, entry[k]);
    }
    for (const k of TEXT_REF_KEYS) {
      const v = typeof entry[k] === "number" && Number.isFinite(entry[k]) ? String(entry[k]) : entry[k]; // task: 2 is "2"
      if (typeof v !== "string" || !v.trim()) continue;
      // A text field names a task by its text first: an exact text match wins over another task's id or position.
      note(exactTextHit(state, v, scopeName) ?? findItemOrNull(state, v, scopeName), k, v);
    }
  }
  if (hits.length === 0) throw new Error("todo: each listed item needs an id, a step, or its task text. Nothing changed.");
  if (hits.some((h) => h.item !== hits[0].item)) throw new Error("todo: one listed item names different tasks in its fields. Nothing changed.");
  // Ids and dotted steps ("1.2") name tasks anywhere: they too must lie inside the requested phase.
  for (const scope of scopes) {
    if (hits[0].phase !== scope) throw new Error(`todo: "${hits[0].item.text}" is not in phase "${scope.title}". Nothing changed.`);
  }
  return hits[0];
}

/**
 * The tasks a bulk op's list names, with each entry's type kept: `ids` are ids, `steps`/`indices` positions, and
 * objects carry their own typed fields. Every entry must resolve (inside any requested phase) before anything changes.
 */
const BULK_KEYS = Object.freeze(["items", "tasks", "steps", "indices", "ids", "list"]);
function typedBulkHits(state, input) {
  for (const key of BULK_KEYS) {
    if (input?.[key] === undefined) continue;
    let v = input[key];
    if (typeof v === "string") {
      const t = v.trim();
      if (t.startsWith("[") && t.endsWith("]")) { try { v = JSON.parse(t); } catch { /* a single target */ } }
    }
    const list = Array.isArray(v) ? v : [v];
    if (list.length === 0) throw new Error(`todo: target list must be non-empty.${formatAvailableHint(state)}`);
    list.forEach((e, i) => {
      const empty = e === null || e === undefined || (typeof e === "string" && !e.trim()) || (isPlainObject(e) && Object.keys(e).length === 0);
      if (empty) throw new Error(`todo: target list contains empty/invalid entry at index ${i}`);
    });
    const withoutBlanks = (e) => (isPlainObject(e)
      ? Object.fromEntries(Object.entries(e).filter(([, v]) => !(typeof v === "string" && v.trim() === "") && v !== null))
      : e);
    const entries = (key === "ids" ? list.map((e) => (isPlainObject(e) ? e : { id: e }))
      : key === "steps" || key === "indices" ? list.map((e) => (isPlainObject(e) ? e : { step: e }))
        : list).map(withoutBlanks);
    return entries.map((e) => resolveListedReference(state, e, input?.phase));
  }
  return [];
}

/** The one task whose text is exactly `value` (case-insensitive) inside the scope, or null (none, or several). */
function exactTextHit(state, value, scope) {
  const want = String(value).trim().toLowerCase();
  const phases = scope ? [findPhase(state, scope)].filter(Boolean) : state.phases;
  const hits = [];
  for (const p of phases) p.items.forEach((item, index) => { if (item.text.trim().toLowerCase() === want) hits.push({ phase: p, index, item }); });
  return hits.length === 1 ? hits[0] : null;
}

function pinSingleTarget(state, input) {
  if (!isPlainObject(input)) return input;
  const fields = {};
  for (const k of SINGLE_TASK_KEYS) {
    const v = input[k];
    if ((typeof v === "string" && v.trim()) || (typeof v === "number" && Number.isFinite(v))) fields[k] = v;
  }
  const keys = Object.keys(fields);
  // One generic field (task, item) keeps its long-standing meaning (id, position or text, with the phase fallback).
  if (keys.length === 0 || (keys.length === 1 && (keys[0] === "task" || keys[0] === "item"))) return input;
  let hit;
  try {
    hit = resolveListedReference(state, fields, input.phase);
  } catch (err) {
    // A single field that names a whole phase exactly (its id or title) means that phase, resolved here and passed on
    // as the phase itself: never turned into a generic target that could be read as a position.
    // Only a text or id field, only without a phase of its own: a step that is gone, or a target inside a named phase,
    // never widens into a whole-phase operation.
    const explicitPhase = input.phase !== undefined && input.phase !== null && String(input.phase).trim() !== "";
    const phase = keys.length === 1 && !POSITION_KEYS.includes(keys[0]) && !explicitPhase ? findPhaseByName(state, fields[keys[0]]) : null;
    if (phase) {
      const rest = Object.fromEntries(Object.entries(input).filter(([k]) => k !== keys[0]));
      return { ...rest, phase: { pinnedPhase: phase, toString: () => phase.title } };
    }
    throw err;
  }
  const out = { ...input };
  for (const k of Object.keys(fields)) delete out[k];
  out.task = { pinned: hit, toString: () => hit.item.text }; // the resolved task itself, not a text to look up again
  return out;
}

/** Sets each listed item's own status (or the top-level one). Resolves and validates all of them before any change. */
function updateListedItems(state, input, entries) {
  const top = firstNonBlank(input?.status, input?.state);
  const changes = entries.map((entry) => {
    const status = entryStatus(entry, top);
    if (!status) throw new Error("todo: every listed item needs a status (or pass a top-level `status`). Nothing changed.");
    const hit = resolveListedReference(state, entry, input?.phase);
    return { hit, status, reason: status === "blocked" ? normalizeReason((isPlainObject(entry) && entry.reason) || input?.reason) : undefined };
  });
  const targets = new Map();
  for (const c of changes) {
    const prior = targets.get(c.hit.item);
    if (prior && prior !== c.status) throw new Error(`todo: "${c.hit.item.text}" is listed twice with different statuses. Nothing changed.`);
    targets.set(c.hit.item, c.status);
  }
  for (const c of changes) {
    c.hit.item.status = c.status;
    if (c.reason) c.hit.item.reason = c.reason;
    else if (c.status !== "blocked") delete c.hit.item.reason;
  }
  promoteNext(state);
  return { state, output: renderTodoText(state) };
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
