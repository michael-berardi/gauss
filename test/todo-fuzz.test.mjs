import test from "node:test";
import assert from "node:assert/strict";
import { applyTodoOp, emptyTodoState } from "../src/todo.js";
let seed = 7919 * 3 + 17;
const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const pick = (a) => a[Math.floor(rnd() * a.length)];
const base = () => applyTodoOp(emptyTodoState(), { op: "init", list: [{ phase: "API", items: [{ id: "1", text: "Build API" }, { id: "2", text: "Test" }] }, { phase: "UI v1.0", items: [{ id: "3", text: "Ship" }] }] }).state;
const refs = ["1", "2", "3", "9", "Test", "Ship", "Build", "1.1", "2.1", "1.2", "step 2", "#3", "API", "UI", "[x] Test", "membership"];
const statuses = [undefined, "", "done", "cancelled", "in_progress", "blocked", "bogus", null];
const ops = [undefined, "", " ", "[]", "{}", "update", "mark", "done", "rm", "drop", "start", "block", "unblock", "append", "view", "init", "replace", "set_status", "complete", "delete"];
const listVal = () => pick([
  undefined, [], "[]", "", null, {},
  [pick(refs)], [pick(refs), pick(refs)], pick(refs),
  [{ id: pick(refs) }], { id: pick(refs) }, JSON.stringify({ id: pick(refs) }), JSON.stringify([pick(refs)]),
  [{ step: pick(refs) }], [{ task: pick(refs), status: pick(statuses) }], [{ content: pick(refs), status: pick(statuses) }],
  [{ title: "API", items: [pick(refs)] }], [{ phase: pick(["API", "UI", "Nope"]), items: [pick(refs)] }],
]);
const DESTRUCTIVE_OPS = new Set(["rm", "drop", "delete", "init", "replace", "set", "create", "plan", "write", "sync", "overwrite", "clear", "reset", "remove", "del"]);
const count = (st) => st.phases.reduce((n, p) => n + p.items.length, 0);
const texts = (st) => st.phases.flatMap((p) => p.items.map((i) => i.text)).sort().join("|");
test("randomised todo calls: only explicit removals or plan writes delete; updates never reshape; errors change nothing", () => {
  const problems = [];
  let failures = 0;
for (let i = 0; i < 4000; i++) {
  const input = {};
  const op = pick(ops); if (op !== undefined) input[pick(["op", "action"])] = op;
  if (rnd() < 0.3) input.op = pick(["", undefined]) ?? input.op;
  for (const k of ["items", "tasks", "todos", "list", "ids", "steps"]) if (rnd() < 0.25) input[k] = listVal();
  if (rnd() < 0.4) input.status = pick(statuses);
  if (rnd() < 0.15) input.state = pick(statuses);
  if (rnd() < 0.3) input.task = pick([...refs, "", undefined]);
  if (rnd() < 0.3) input.phase = pick(["API", "UI v1.0", "UI", "v1", "Nope", "", undefined, "1", "2", "#2", "phase 1"]);
  if (rnd() < 0.1) input.mode = pick(["replace", "", "x"]);
  for (const k of Object.keys(input)) if (input[k] === undefined) delete input[k];
  const st = base();
  const before = JSON.stringify(st);
  let out;
  try { out = applyTodoOp(st, input); } catch (e) {
    if (!(e instanceof Error) || !String(e.message).startsWith("todo")) { failures++; problems.push("THROW", JSON.stringify(input), e?.message); }
    if (JSON.stringify(st) !== before) { failures++; problems.push("MUTATED-ON-ERROR", JSON.stringify(input)); }
    continue;
  }
  const after = out.state;
  const rawOp = String([input.op, input.action].find((v) => typeof v === "string" && v.trim()) ?? "").trim().toLowerCase();
  const effectiveWrite = !rawOp && (Array.isArray(input.todos) || /^\s*\[/.test(String(input.todos ?? "")) || ["items", "tasks"].some((k) => Array.isArray(input[k]) && input[k].length && input[k].every((e) => e && typeof e === "object" && (e.content || e.text || e.title || e.task))))
    || (String(input.mode ?? "").trim() === "replace" && ["todos", "items", "tasks"].some((k) => Array.isArray(input[k]) && input[k].length > 0))
    || (!rawOp && input.list !== undefined && input.list !== null && !(Array.isArray(input.list) && !input.list.length) && !/^\s*(\[\s*\])?\s*$/.test(typeof input.list === "string" ? input.list : "x") && input.task === undefined); // 0.11.9: a no-op list is an init
  const allowedDestroy = DESTRUCTIVE_OPS.has(rawOp) || effectiveWrite;
  if (!allowedDestroy && count(after) < count(st)) { failures++; problems.push("DELETED", JSON.stringify(input), "→", JSON.stringify(after.phases.map((p) => [p.title, p.items.map((x) => x.text + "=" + x.status)]))); }
  // A removal scoped to a phase only removes tasks of that phase (and a repeat removes nothing more outside it).
  const intended = { API: "API", "UI v1.0": "UI v1.0", UI: "UI v1.0", v1: "UI v1.0", "1": "API", "2": "UI v1.0", "#2": "UI v1.0", "phase 1": "API" }[input.phase];
  if (["rm", "drop", "delete"].includes(rawOp) && intended) {
    const keep = (x) => x.phases.filter((p) => p.title !== intended).flatMap((p) => p.items.map((i) => `${p.title}/${i.id}`)).sort().join("|");
    if (keep(after) !== keep(st)) { failures++; (typeof problems !== "undefined" ? problems : { push: console.log }).push("OUT-OF-PHASE " + JSON.stringify(input)); }
  }
  const titles = (x) => x.phases.map((p) => p.title).join("|");
  const statusOnly = !rawOp && [input.status, input.state].some((v) => typeof v === "string" && v.trim()) && !effectiveWrite;
  if ((["update", "mark", "set_status"].includes(rawOp) || statusOnly) && (texts(after) !== texts(st) || titles(after) !== titles(st))) { failures++; problems.push("UPDATE-RESHAPED", JSON.stringify(input), "→", JSON.stringify(after.phases.map((p) => [p.title, p.items.map((x) => x.text + "=" + x.status)]))); }
  if (failures > 10) break;
}
assert.equal(failures, 0, problems.join("\n"));
});

test("randomised scoped removals, applied twice: nothing outside the selected phase is ever removed", () => {
  const selectors = { API: "API", "UI v1.0": "UI v1.0", UI: "UI v1.0", v1: "UI v1.0", "1": "API", "2": "UI v1.0", "#2": "UI v1.0", "phase 1": "API", "p2": "UI v1.0" };
  const targets = ["1", "2", "3", "1.1", "1.2", "2.1", "step 2", "#1", "Test", "Ship", "Build", "Build API", "v1", "API", "[x] Test", "1.0", "Run"];
  const problems = [];
  for (let i = 0; i < 3000; i++) {
    const sel = pick(Object.keys(selectors));
    const op = pick(["rm", "drop", "delete"]);
    const key = pick(["items", "tasks", "task", "ids", "steps"]);
    const value = key === "task" ? pick(targets) : pick([[pick(targets)], [pick(targets), pick(targets)], pick(targets)]);
    const input = { op, phase: sel, [key]: value };
    let st = base();
    const outside = (x) => x.phases.filter((p) => p.title !== selectors[sel]).flatMap((p) => p.items.map((it) => `${p.title}/${it.text}`)).sort().join("|");
    const before = outside(st);
    for (let round = 0; round < 2; round++) {
      try { st = applyTodoOp(st, input).state; } catch { /* refused: fine */ }
      if (outside(st) !== before) { problems.push(`${JSON.stringify(input)} round ${round + 1}`); break; }
    }
    if (problems.length > 5) break;
  }
  assert.deepEqual(problems, []);
});
