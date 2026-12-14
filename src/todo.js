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
 * - Single `done`/`drop`/`rm` accept a task or a phase name (task takes precedence).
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
      phase: { type: "string", description: "Target phase name (for append, phase-level done/drop/rm, or disambiguating task)" },
      task: { type: "string", description: "Target task text (exact, unique prefix, or unique substring)" },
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
  return "pending";
}

function normalizeReason(value) {
  if (value === undefined || value === null) return undefined;
  const s = String(value).replace(/\s+/g, " ").trim();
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
          .map((p) => ({
            title: String(p.title ?? p.name),
            items: Array.isArray(p.items)
              ? p.items
                  .filter((it) => it && typeof (it.text ?? it.content) === "string" && String(it.text ?? it.content).trim())
                  .map((it) => {
                    const reason = normalizeReason(it.reason);
                    return {
                      text: String(it.text ?? it.content).trim(),
                      status: normalizeStatus(it.status),
                      ...(reason ? { reason } : {}),
                    };
                  })
              : [],
          })),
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

function findPhase(state, phaseName) {
  const want = String(phaseName || "").trim().toLowerCase();
  if (!want) return null;
  const exact = state.phases.find((p) => p.title.trim().toLowerCase() === want);
  if (exact) return exact;
  const matches = state.phases.filter((p) => p.title.trim().toLowerCase().includes(want));
  if (matches.length === 1) return matches[0];
  return null;
}

function findItemOrNull(state, taskText, phaseName) {
  const want = String(taskText || "").trim().toLowerCase();
  if (!want) return null;
  const phases = phaseName ? [findPhase(state, phaseName)].filter(Boolean) : state.phases;
  if (phaseName && phases.length === 0) {
    throw new Error(`todo: unknown phase "${phaseName}" — known phases: ${state.phases.map((p) => p.title).join(", ") || "(none)"}`);
  }
  const exact = [];
  const prefix = [];
  const partial = [];
  for (const p of phases) {
    for (let i = 0; i < p.items.length; i++) {
      const lower = p.items[i].text.trim().toLowerCase();
      if (lower === want) exact.push({ phase: p, index: i, item: p.items[i] });
      else if (lower.startsWith(want)) prefix.push({ phase: p, index: i, item: p.items[i] });
      else if (lower.includes(want)) partial.push({ phase: p, index: i, item: p.items[i] });
    }
  }
  const hits = exact.length > 0 ? exact : prefix.length > 0 ? prefix : partial;
  if (hits.length === 0) return null;
  if (hits.length > 1) throw new Error(`todo: task "${taskText}" matches ${hits.length} items; provide more text or 'phase'`);
  return hits[0];
}

function findItem(state, taskText, phaseName) {
  const want = String(taskText || "").trim();
  if (!want) throw new Error("todo: `task` is required");
  const hit = findItemOrNull(state, want, phaseName);
  if (!hit) throw new Error(`todo: task not found: "${taskText}"`);
  return hit;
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

export function renderTodoText(state) {
  const counts = todoCounts(state);
  if (!state?.phases?.length || counts.total === 0) return "(no active plan)";
  const lines = [];
  state.phases.forEach((p, idx) => {
    const activeItems = p.items.filter((i) => i.status !== "dropped");
    const done = activeItems.filter((i) => i.status === "done").length;
    lines.push(`${idx + 1}. ${p.title} (${done}/${activeItems.length})`);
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
  complete: "done",
  completed: "done",
  finish: "done",
  finished: "done",
  add: "append",
  remove: "rm",
  delete: "rm",
  del: "rm",
});

function extractItemText(x) {
  if (typeof x === "string") return x.trim();
  if (x && typeof x === "object" && !Array.isArray(x)) {
    const raw = x.text ?? x.task ?? x.title ?? x.content ?? x.label ?? x.name ?? "";
    return typeof raw === "string" ? raw.trim() : "";
  }
  return "";
}

function parseStringList(value) {
  if (Array.isArray(value)) return value.map(extractItemText).filter(Boolean);
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) return parsed.map(extractItemText).filter(Boolean);
      } catch { /* fall through to single item */ }
    }
    return [trimmed];
  }
  const single = extractItemText(value);
  return single ? [single] : [];
}

function taskArgOf(input) {
  return input?.task ?? input?.item ?? input?.text;
}

function parseInitList(input) {
  const primary = input?.list !== undefined ? input.list : input?.phases;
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
  return raw;
}

function resolveTodoOp(input) {
  const raw = String(input?.op ?? input?.action ?? "").trim().toLowerCase();
  if (!raw) {
    if (input && (input.list !== undefined || input.listJson !== undefined || input.phases !== undefined) && taskArgOf(input) === undefined) {
      return { op: "init", raw: "" };
    }
    const hasMutationArg = input && (
      input.list !== undefined
      || input.listJson !== undefined
      || input.phases !== undefined
      || taskArgOf(input) !== undefined
      || input.items !== undefined
      || input.phase !== undefined
      || input.reason !== undefined
    );
    if (!hasMutationArg) return { op: "view", raw: "" };
    return { op: "", raw: "" };
  }
  return { op: TODO_OP_ALIASES[raw] || raw, raw };
}

export function applyTodoOp(state, input) {
  const next = {
    phases: (state?.phases || []).map((p) => ({
      title: p.title ?? p.name ?? "",
      items: (p.items || []).map((it) => ({
        text: it.text ?? it.content ?? "",
        status: normalizeStatus(it.status),
        ...(it.reason ? { reason: it.reason } : {}),
      })),
    })),
  };
  const { op, raw } = resolveTodoOp(input);

  switch (op) {
    case "view":
      return { state: next, output: renderTodoText(next) };

    case "init": {
      const rawList = parseInitList(input);
      const parsed = rawList.map((entry) => {
        const title = String(entry?.phase || entry?.title || entry?.name || "").trim();
        if (!title) throw new Error("todo init: each entry needs a non-empty `phase`");
        const items = parseStringList(entry?.items ?? entry?.tasks).map((text) => ({ text, status: "pending" }));
        if (items.length === 0) throw new Error(`todo init: phase "${title}" needs at least one item`);
        return { title, items };
      });
      if (samePlanShape(next, parsed)) {
        return { state: next, output: renderTodoText(next) };
      }
      next.phases = parsed;
      promoteNext(next);
      return { state: next, output: renderTodoText(next) };
    }

    case "append": {
      const singleTask = taskArgOf(input);
      const items = input?.items !== undefined
        ? parseStringList(input.items)
        : (singleTask ? [String(singleTask).trim()].filter(Boolean) : []);
      if (items.length === 0) throw new Error("todo append: provide `items` or `task`");
      let phase = input?.phase ? findPhase(next, input.phase) : next.phases.at(-1);
      if (!phase) {
        phase = { title: String(input?.phase || "Tasks").trim() || "Tasks", items: [] };
        next.phases.push(phase);
      }
      for (const text of items) phase.items.push({ text, status: "pending" });
      promoteNext(next);
      return { state: next, output: renderTodoText(next) };
    }

    case "start": {
      const singleTask = taskArgOf(input);
      const bulkItems = input?.items !== undefined ? parseStringList(input.items) : [];
      const bulk = bulkItems.length > 0 && !singleTask;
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

    case "done": {
      const singleTask = taskArgOf(input);
      const bulkItems = input?.items !== undefined ? parseStringList(input.items) : [];
      const bulk = bulkItems.length > 0 && !singleTask;
      if (bulk) {
        const hits = bulkItems.map((t) => findItem(next, t));
        for (const h of hits) {
          h.item.status = "done";
          delete h.item.reason;
        }
      } else if (!singleTask && input?.phase) {
        const phase = findPhase(next, input.phase);
        if (!phase) throw new Error(`todo: unknown phase "${input.phase}"`);
        for (const it of phase.items) {
          it.status = "done";
          delete it.reason;
        }
      } else {
        const hit = findItemOrNull(next, singleTask, input?.phase);
        if (hit) {
          hit.item.status = "done";
          delete hit.item.reason;
        } else if (!input?.phase && singleTask) {
          const phase = findPhase(next, singleTask);
          if (!phase) throw new Error(`todo: task not found: "${singleTask}"`);
          for (const it of phase.items) {
            it.status = "done";
            delete it.reason;
          }
        } else {
          throw new Error(`todo: task not found: "${singleTask || ""}"`);
        }
      }
      promoteNext(next);
      return { state: next, output: renderTodoText(next) };
    }

    case "block":
    case "unblock": {
      const singleTask = taskArgOf(input);
      const bulkItems = input?.items !== undefined ? parseStringList(input.items) : [];
      const bulk = bulkItems.length > 0 && !singleTask;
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
      const bulkItems = input?.items !== undefined ? parseStringList(input.items) : [];
      const bulk = bulkItems.length > 0 && !singleTask;
      if (bulk) {
        // Resolve every target up front so errors leave state untouched; splice sequentially.
        for (const t of bulkItems) findItem(next, t);
        for (const t of bulkItems) {
          const h = findItem(next, t);
          h.phase.items.splice(h.index, 1);
        }
      } else if (!singleTask && input?.phase) {
        const phase = findPhase(next, input.phase);
        if (!phase) throw new Error(`todo: unknown phase "${input.phase}"`);
        phase.items = [];
      } else {
        const hit = findItemOrNull(next, singleTask, input?.phase);
        if (hit) {
          hit.phase.items.splice(hit.index, 1);
        } else if (!input?.phase && singleTask) {
          const phase = findPhase(next, singleTask);
          if (!phase) throw new Error(`todo: task not found: "${singleTask}"`);
          phase.items = [];
        } else {
          throw new Error(`todo: task not found: "${singleTask || ""}"`);
        }
      }
      if (!next.phases.some((p) => p.items.length > 0)) next.phases = [];
      promoteNext(next);
      return { state: next, output: renderTodoText(next) };
    }

    default:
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
