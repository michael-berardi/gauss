import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * Phased task/plan tracker for Gauss (zero dependencies).
 * Persists to `todo.json` inside the session directory and returns `details.state.phases`
 * in the exact shape recognized by `src/finish-guard.js` (`todosOfDetails`).
 */

export const TODO_FILE = "todo.json";

export const TODO_TOOL_SCHEMA = Object.freeze({
  name: "todo",
  description:
    "Phased task/plan tracker. Ops: init|start|done|drop|rm|block|unblock|append|view. Updates the pinned TUI plan panel.",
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
        description: "For init: array of { phase, items } phases",
        items: {
          type: "object",
          properties: {
            phase: { type: "string" },
            items: { type: "array", items: { type: "string" } },
          },
          required: ["phase", "items"],
        },
      },
      phase: { type: "string", description: "Target phase name (for append or disambiguating task)" },
      task: { type: "string", description: "Target task text (exact or unique substring)" },
      items: { type: "array", items: { type: "string" }, description: "Task items (for append or bulk ops)" },
      reason: { type: "string", description: "Reason when blocking a task" },
    },
    required: ["op"],
    additionalProperties: false,
  },
});

export function emptyTodoState() {
  return { phases: [] };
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
          .filter((p) => p && typeof p.title === "string")
          .map((p) => ({
            title: p.title,
            items: Array.isArray(p.items)
              ? p.items
                  .filter((it) => it && typeof it.text === "string" && it.text.trim())
                  .map((it) => ({
                    text: it.text.trim(),
                    status: normalizeStatus(it.status),
                    ...(it.reason ? { reason: String(it.reason) } : {}),
                  }))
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

function normalizeStatus(status) {
  const s = String(status || "pending").toLowerCase();
  if (s === "in_progress" || s === "done" || s === "blocked" || s === "dropped") return s;
  return "pending";
}

function findPhase(state, phaseName) {
  const want = String(phaseName || "").trim().toLowerCase();
  if (!want) return null;
  const exact = state.phases.find((p) => p.title.toLowerCase() === want);
  if (exact) return exact;
  const matches = state.phases.filter((p) => p.title.toLowerCase().includes(want));
  if (matches.length === 1) return matches[0];
  return null;
}

function findItem(state, taskText, phaseName) {
  const want = String(taskText || "").trim().toLowerCase();
  if (!want) throw new Error("todo: `task` is required");
  const phases = phaseName ? [findPhase(state, phaseName)].filter(Boolean) : state.phases;
  if (phaseName && phases.length === 0) {
    throw new Error(`todo: unknown phase "${phaseName}" — known phases: ${state.phases.map((p) => p.title).join(", ") || "(none)"}`);
  }
  const exact = [];
  const partial = [];
  for (const p of phases) {
    for (let i = 0; i < p.items.length; i++) {
      const lower = p.items[i].text.toLowerCase();
      if (lower === want) exact.push({ phase: p, index: i, item: p.items[i] });
      else if (lower.includes(want)) partial.push({ phase: p, index: i, item: p.items[i] });
    }
  }
  const hits = exact.length > 0 ? exact : partial;
  if (hits.length === 0) throw new Error(`todo: task not found: "${taskText}"`);
  if (hits.length > 1) throw new Error(`todo: task "${taskText}" matches ${hits.length} items; provide more text or 'phase'`);
  return hits[0];
}

export function renderTodoText(state) {
  if (!state?.phases?.length) return "(no active plan)";
  const lines = [];
  state.phases.forEach((p, idx) => {
    const done = p.items.filter((i) => i.status === "done").length;
    lines.push(`${idx + 1}. ${p.title} (${done}/${p.items.length})`);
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

export function applyTodoOp(state, input) {
  const next = {
    phases: (state?.phases || []).map((p) => ({
      title: p.title,
      items: (p.items || []).map((it) => ({ ...it })),
    })),
  };
  const op = String(input?.op || "").trim().toLowerCase();

  switch (op) {
    case "view":
      return { state: next, output: renderTodoText(next) };

    case "init": {
      if (!Array.isArray(input?.list) || input.list.length === 0) {
        throw new Error("todo init: `list` must be a non-empty array of { phase, items }");
      }
      next.phases = input.list.map((entry) => {
        const title = String(entry?.phase || entry?.title || "").trim();
        if (!title) throw new Error("todo init: each entry needs a non-empty `phase`");
        const items = Array.isArray(entry?.items)
          ? entry.items.map((x) => String(x || "").trim()).filter(Boolean).map((text) => ({ text, status: "pending" }))
          : [];
        if (items.length === 0) throw new Error(`todo init: phase "${title}" needs at least one item`);
        return { title, items };
      });
      return { state: next, output: renderTodoText(next) };
    }

    case "append": {
      const items = Array.isArray(input?.items)
        ? input.items.map((x) => String(x || "").trim()).filter(Boolean)
        : (input?.task ? [String(input.task).trim()] : []);
      if (items.length === 0) throw new Error("todo append: provide `items` or `task`");
      let phase = input?.phase ? findPhase(next, input.phase) : next.phases.at(-1);
      if (!phase) {
        phase = { title: String(input?.phase || "Tasks").trim() || "Tasks", items: [] };
        next.phases.push(phase);
      }
      for (const text of items) phase.items.push({ text, status: "pending" });
      return { state: next, output: renderTodoText(next) };
    }

    case "start":
    case "done":
    case "drop":
    case "block":
    case "unblock": {
      const targets = Array.isArray(input?.items) && input.items.length > 0 && !input?.task
        ? input.items
        : [input?.task];
      const statusMap = { start: "in_progress", done: "done", drop: "dropped", block: "blocked", unblock: "pending" };
      const targetStatus = statusMap[op];
      for (const t of targets) {
        const found = findItem(next, t, input?.phase);
        found.item.status = targetStatus;
        if (op === "block" && input?.reason) found.item.reason = String(input.reason).trim();
        else delete found.item.reason;
      }
      return { state: next, output: renderTodoText(next) };
    }

    case "rm": {
      const targets = Array.isArray(input?.items) && input.items.length > 0 && !input?.task
        ? input.items
        : [input?.task];
      for (const t of targets) {
        const found = findItem(next, t, input?.phase);
        found.phase.items.splice(found.index, 1);
      }
      next.phases = next.phases.filter((p) => p.items.length > 0);
      return { state: next, output: renderTodoText(next) };
    }

    default:
      throw new Error(`todo: unknown op "${op}"`);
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
      try { onChange?.(memState); } catch { /* ignore */ }
    },
    async execute(_id, input) {
      try {
        const current = read();
        const { state, output } = applyTodoOp(current, input);
        if (String(input?.op || "").toLowerCase() !== "view") write(state);
        else { try { onChange?.(state); } catch { /* ignore */ } }
        return { output, isError: false, details: { state } };
      } catch (err) {
        return { output: err?.message || String(err), isError: true };
      }
    },
  };
}
