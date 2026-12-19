import test from "node:test";
import assert from "node:assert/strict";
import { applyTodoOp, emptyTodoState, TODO_TOOL_SCHEMA } from "../src/todo.js";

const plan = (...texts) => applyTodoOp(emptyTodoState(), { op: "init", list: [{ phase: "Now", items: texts }] }).state;
const flat = (state) => state.phases.flatMap((p) => p.items.map((it) => `${it.id ? `${it.id}:` : ""}${it.text}=${it.status}`));
const unchanged = (state, input, re) => {
  const before = JSON.stringify(state);
  assert.throws(() => applyTodoOp(state, input), re);
  assert.equal(JSON.stringify(state), before, "nothing changed");
};

test("the six real calls that failed in the audit now work", () => {
  const seeded = applyTodoOp(emptyTodoState(), { op: "init", list: [{ phase: "P", items: [{ id: "w1-browse-reads", text: "a" }, { id: "w2-rank-writes", text: "b" }] }] }).state;
  assert.deepEqual(flat(applyTodoOp(seeded, { action: "update", items: [{ done: true, id: "w1-browse-reads" }, { done: true, id: "w2-rank-writes" }] }).state),
    ["w1-browse-reads:a=done", "w2-rank-writes:b=done"]);
  const fresh = emptyTodoState();
  assert.deepEqual(flat(applyTodoOp(fresh, { items: [{ content: "Fix A", id: "a", status: "in_progress" }, { content: "Fix B", id: "b", status: "pending" }], mode: "replace" }).state),
    ["a:Fix A=in_progress", "b:Fix B=pending"]);
  assert.deepEqual(flat(applyTodoOp(fresh, { items: [{ id: "a", title: "Fix A" }, { id: "b", title: "Fix B" }] }).state),
    ["a:Fix A=in_progress", "b:Fix B=pending"]);
  assert.deepEqual(flat(applyTodoOp(fresh, { action: "replace", items: [{ content: "Diag", id: "diag", status: "in_progress" }, { content: "Code", id: "code", status: "pending" }] }).state),
    ["diag:Diag=in_progress", "code:Code=pending"]);
  assert.deepEqual(flat(applyTodoOp(fresh, { todos: [{ content: "Copy", id: "assets", status: "in_progress" }, { content: "Data", id: "data", status: "pending" }] }).state),
    ["assets:Copy=in_progress", "data:Data=pending"]);
});

test("a todos list is the whole plan, like TodoWrite: it replaces the plan with the statuses it states", () => {
  const live = plan("Build", "Ship");
  const r = applyTodoOp(live, { todos: [{ content: "Write docs", status: "completed" }, { content: "Release", status: "in_progress" }] });
  assert.deepEqual(flat(r.state), ["Write docs=done", "Release=in_progress"]);
  assert.equal(r.state.phases.length, 1);
  assert.equal(r.state.phases[0].title, "Now", "a single phase keeps its title");
  assert.equal(applyTodoOp(live, { todos: ["x"], phase: "Sprint 2" }).state.phases[0].title, "Sprint 2");
  assert.equal(applyTodoOp(applyTodoOp(emptyTodoState(), { op: "init", list: [{ phase: "A", items: ["1"] }, { phase: "B", items: ["2"] }] }).state, { todos: ["x"] }).state.phases[0].title, "Plan");
});

test("an entry without a status keeps the status of the same id, or of the same exact text", () => {
  let s = applyTodoOp(emptyTodoState(), { todos: [{ id: "a", content: "Build", status: "completed" }, { id: "b", content: "Ship", status: "in_progress" }] }).state;
  s = applyTodoOp(s, { todos: [{ id: "a", content: "Build the app" }, { content: "Ship" }, { content: "Announce" }] }).state;
  assert.deepEqual(flat(s), ["a:Build the app=done", "Ship=in_progress", "Announce=pending"]);
});

test("statuses are checked before anything changes, on both paths (status ?? state, as normalisation reads them)", () => {
  const live = applyTodoOp(emptyTodoState(), { todos: [{ id: "a", content: "Build", status: "completed" }, { id: "b", content: "Ship" }] }).state;
  unchanged(live, { todos: [{ content: "Build", status: "complted" }] }, /unknown status "complted"/);
  unchanged(live, { todos: [{ content: "Build", status: null, state: "complted" }] }, /unknown status/);
  unchanged(live, { op: "update", items: [{ id: "b", status: "done" }, { id: "a", status: "reopen" }] }, /unknown status "reopen"/);
  for (const [word, want] of [["In Progress", "in_progress"], ["in-progress", "in_progress"], ["not_started", "pending"], ["cancelled", "dropped"], ["on_hold", "blocked"]]) {
    const items = applyTodoOp(live, { todos: [{ content: "Y", status: "in_progress" }, { content: "X", status: word }] }).state.phases[0].items;
    assert.equal(items[1].status, want, word);
  }
});

test("a duplicate id in a whole-plan list is refused", () => {
  unchanged(plan("Build", "Ship"), { todos: [{ id: "a", content: "Build" }, { id: "a", content: "Ship" }] }, /id "a" appears twice/);
});

test("status updates resolve every reference before changing anything; ids are ids, steps are positions", () => {
  const live = applyTodoOp(emptyTodoState(), { todos: [{ id: "2", content: "Build" }, { id: "1", content: "Ship" }] }).state;
  assert.deepEqual(flat(applyTodoOp(live, { op: "update", items: [{ id: "1", status: "done" }] }).state), ["2:Build=in_progress", "1:Ship=done"]);
  assert.deepEqual(flat(applyTodoOp(live, { op: "update", items: [{ step: 1, status: "done" }] }).state), ["2:Build=done", "1:Ship=in_progress"]);
  unchanged(live, { op: "update", items: [{ id: "3", status: "done" }] }, /id "3" names no task/);
  unchanged(live, { op: "update", items: [{ id: "2", task: "Ship", status: "done" }] }, /names different tasks/);
  unchanged(live, { op: "update", items: [{ id: "2", status: "done" }, { id: "2", status: "blocked" }] }, /listed twice with different statuses/);
  unchanged(live, { op: "update", items: [{ id: "1", status: "done" }, { id: "9", status: "done" }] }, /names no task/);
  // Text references use the usual task matching; a top-level status applies to entries without their own.
  assert.deepEqual(flat(applyTodoOp(live, { op: "mark", status: "done", items: [{ task: "Ship" }] }).state), ["2:Build=in_progress", "1:Ship=done"]);
  // Without an op, a list of references (no text) with statuses is an update too.
  assert.deepEqual(flat(applyTodoOp(live, { items: [{ id: "2", status: "completed" }] }).state), ["2:Build=done", "1:Ship=in_progress"]);
  // Blocking keeps the reason.
  const blocked = applyTodoOp(live, { op: "update", items: [{ id: "1", status: "blocked", reason: "needs 2FA" }] }).state;
  assert.equal(blocked.phases[0].items[1].reason, "needs 2FA");
});

test("ambiguous shapes are refused with an example, never guessed", () => {
  const live = plan("Build", "Ship");
  // References without text are an update: they must name tasks.
  unchanged(live, { todos: [{ id: "a", done: true }] }, /id "a" names no task/);
  unchanged(live, { todos: [{ id: "a", done: true }, { content: "Ship" }] }, /every entry needs its text/);
  // Text-only task objects without an op: a full resend keeps the statuses; a partial one is asked about.
  assert.deepEqual(flat(applyTodoOp(live, { items: [{ content: "Build" }, { content: "Ship" }] }).state), ["Build=in_progress", "Ship=pending"]);
  unchanged(live, { items: [{ content: "Build" }] }, /unclear whether/);
  assert.deepEqual(flat(applyTodoOp(emptyTodoState(), { items: [{ content: "Build" }, { content: "Test" }] }).state), ["Build=in_progress", "Test=pending"]);
  unchanged(live, { items: ["Build"], mode: "x" }, /missing `op`.*"todos"/);
});

test("a todos list of phases is the phased plan", () => {
  const r = applyTodoOp(emptyTodoState(), { todos: [{ phase: "Now", items: ["Build"] }, { phase: "Next", items: ["Ship"] }] });
  assert.deepEqual(r.state.phases.map((p) => p.title), ["Now", "Next"]);
});

test("the existing ops keep their meaning next to the new shapes", () => {
  const live = plan("Build", "Ship");
  assert.deepEqual(flat(applyTodoOp(live, { op: "done", items: ["1"] }).state), ["Build=done", "Ship=in_progress"]);
  assert.deepEqual(flat(applyTodoOp(live, { op: "append", items: ["Announce"] }).state), ["Build=in_progress", "Ship=pending", "Announce=pending"]);
  assert.deepEqual(flat(applyTodoOp(live, { op: "update", task: "Ship", status: "done" }).state), ["Build=in_progress", "Ship=done"]);
});

test("the schema accepts every form the description advertises", () => {
  const props = TODO_TOOL_SCHEMA.parameters.properties;
  assert.equal(TODO_TOOL_SCHEMA.parameters.required, undefined, "op may be omitted for todos");
  assert.equal("enum" in props.op, false, "op aliases pass strict validators");
  const check = (input) => {
    for (const k of Object.keys(input)) assert.ok(props[k], `schema declares ${k}`);
  };
  for (const ex of [
    { todos: [{ content: "Fix A", status: "in_progress" }] },
    { op: "init", list: [{ phase: "Now", items: ["a"] }] },
    { op: "done", task: "1" },
    { op: "update", items: ["1"], status: "done" },
    { op: "block", task: "a", reason: "2FA" },
    { op: "append", phase: "Now", items: ["b"] },
  ]) {
    check(ex);
    applyTodoOp(plan("a", "b"), ex);
  }
  assert.ok(JSON.stringify(TODO_TOOL_SCHEMA).length < 2400, "the schema stays small: it is sent every turn");
});

test("an items list without an op that leaves out tasks of a live plan is asked about, never guessed", () => {
  const live = applyTodoOp(emptyTodoState(), { todos: [{ id: "a", content: "Build" }, { id: "b", content: "Ship" }] }).state;
  unchanged(live, { items: [{ id: "a", content: "Build", status: "completed" }] }, /unclear whether .* replaces the plan or updates/);
  // The full list again is a resend: statuses update, nothing is lost.
  assert.deepEqual(flat(applyTodoOp(live, { items: [{ id: "a", content: "Build", status: "completed" }, { id: "b", content: "Ship", status: "in_progress" }] }).state),
    ["a:Build=done", "b:Ship=in_progress"]);
  // An explicit replace (op or mode) and `todos` are always the whole plan.
  assert.deepEqual(flat(applyTodoOp(live, { items: [{ content: "New", status: "pending" }], mode: "replace" }).state), ["New=in_progress"]);
  assert.deepEqual(flat(applyTodoOp(live, { todos: [{ content: "New", status: "pending" }] }).state), ["New=in_progress"]);
});

test("review follow-ups: one entry per task for a full resend, phase scope, phased todos, empty update lists", () => {
  const twoPhases = applyTodoOp(emptyTodoState(), { op: "init", list: [{ phase: "API", items: [{ id: "a", text: "Run tests" }] }, { phase: "UI", items: [{ id: "b", text: "Run tests" }] }] }).state;
  unchanged(twoPhases, { items: [{ content: "Run tests", status: "completed" }] }, /unclear whether/);
  const ab = applyTodoOp(emptyTodoState(), { op: "init", list: [{ phase: "API", items: [{ id: "a", text: "Build" }] }, { phase: "UI", items: [{ id: "b", text: "Ship" }] }] }).state;
  unchanged(ab, { op: "update", phase: "UI", items: [{ id: "a", status: "done" }] }, /not in phase "UI"/);
  unchanged(ab, { op: "update", phase: "UI", items: [{ step: "1.1", status: "done" }] }, /not in phase "UI"/);
  assert.deepEqual(flat(applyTodoOp(ab, { op: "update", phase: "UI", items: [{ id: "b", status: "done" }] }).state), ["a:Build=in_progress", "b:Ship=done"]);
  // Phased todos: statuses applied and validated, ids unique.
  const resent = applyTodoOp(ab, { todos: [{ phase: "API", items: [{ id: "a", content: "Build", status: "completed" }] }, { phase: "UI", items: [{ id: "b", content: "Ship", status: "completed" }] }] }).state;
  assert.deepEqual(flat(resent), ["a:Build=done", "b:Ship=done"]);
  unchanged(ab, { todos: [{ phase: "API", items: [{ id: "a", content: "Build", status: "complted" }] }] }, /unknown status/);
  unchanged(ab, { todos: [{ phase: "API", items: [{ id: "a", content: "Build" }] }, { phase: "UI", items: [{ id: "a", content: "Ship" }] }] }, /appears twice/);
  unchanged(ab, { op: "update", todos: [], status: "done" }, /list of tasks to update is empty/);
});

test("review follow-ups 2: phase scope for bare and dotted references, nested update lists, per-phase resends", () => {
  const ab = applyTodoOp(emptyTodoState(), { op: "init", list: [{ phase: "API", items: [{ id: "a", text: "Build" }] }, { phase: "UI", items: [{ id: "b", text: "Ship" }] }] }).state;
  unchanged(ab, { op: "update", phase: "UI", items: ["1.1"], status: "done" }, /not in phase "UI"/);
  unchanged(ab, { op: "update", phase: "UI", items: [{ phase: "API", id: "a", status: "done" }] }, /differs from the requested phase/);
  unchanged(ab, { op: "update", todos: [{ phase: "UI", items: ["Ship"] }], status: "done" }, /not phase lists/);
  assert.deepEqual(flat(applyTodoOp(ab, { op: "update", phase: "UI", items: ["1"], status: "done" }).state), ["a:Build=in_progress", "b:Ship=done"]);
  // Same text in two phases: a resend without statuses keeps each phase's own status.
  let two = applyTodoOp(emptyTodoState(), { todos: [{ phase: "API", items: [{ content: "Run tests", status: "completed" }] }, { phase: "UI", items: [{ content: "Run tests", status: "in_progress" }] }] }).state;
  two = applyTodoOp(two, { todos: [{ phase: "API", items: ["Run tests"] }, { phase: "UI", items: ["Run tests"] }] }).state;
  assert.deepEqual(flat(two), ["Run tests=done", "Run tests=in_progress"]);
});

test("single targets respect a requested phase; loose matching needs whole words and comparable text", () => {
  const ab = applyTodoOp(emptyTodoState(), { op: "init", list: [{ phase: "API", items: ["Build"] }, { phase: "UI", items: ["Ship"] }] }).state;
  unchanged(ab, { op: "update", phase: "UI", task: "1.1", status: "done" }, /not in phase "UI"/);
  unchanged(ab, { op: "rm", phase: "UI", task: "1.1" }, /not in phase "UI"/);
  const cjk = applyTodoOp(emptyTodoState(), { op: "init", list: [{ phase: "P", items: ["发布", "Review docs"] }] }).state;
  unchanged(cjk, { op: "update", items: ["Fix login"], status: "done" }, /names no task|not found/);
  const bs = plan("Build", "Ship");
  unchanged(bs, { op: "update", items: ["Fix membership bug"], status: "done" }, /names no task|not found/);
  // Whole-word loose matches still work.
  assert.deepEqual(flat(applyTodoOp(bs, { op: "done", task: "[x] ship" }).state), ["Build=in_progress", "Ship=done"]);
});

test("bulk ops honour a requested phase, and todos next to another op is refused", () => {
  const ab = applyTodoOp(emptyTodoState(), { op: "init", list: [{ phase: "API", items: ["Build"] }, { phase: "UI", items: ["Ship"] }] }).state;
  unchanged(ab, { op: "rm", phase: "UI", items: ["1.1"] }, /not in phase "UI"/);
  unchanged(ab, { op: "done", phase: "UI", items: ["1.1"] }, /not in phase "UI"/);
  assert.deepEqual(flat(applyTodoOp(ab, { op: "done", phase: "UI", items: ["1"] }).state), ["Build=in_progress", "Ship=done"]);
  unchanged(ab, { op: "done", todos: [{ content: "Ship", status: "completed" }] }, /replaces the whole plan; use it without op "done"/);
});

test("a phased todos list next to another op is refused; an empty one (as tools fill defaults) is ignored", () => {
  const ab = applyTodoOp(emptyTodoState(), { op: "init", list: [{ phase: "API", items: ["Build", "Test"] }, { phase: "UI", items: ["Ship"] }] }).state;
  unchanged(ab, { op: "done", todos: [{ phase: "UI", items: ["Ship"] }] }, /use it without op "done"/);
  unchanged(ab, { op: "rm", phase: "API", todos: [{ phase: "API", items: ["Build"] }] }, /use it without op "rm"/);
  // OpenAI-style calls fill every optional field: an empty todos next to a normal op changes nothing about it.
  assert.deepEqual(flat(applyTodoOp(ab, { op: "done", task: "Test", todos: [], items: [], list: [], phase: "", reason: "", status: "" }).state),
    ["Build=in_progress", "Test=done", "Ship=pending"]);
});

test("empty default lists next to a real update target are ignored; without a target they are refused", () => {
  const bs = plan("Build", "Ship");
  for (const op of ["update", "mark"]) {
    assert.deepEqual(flat(applyTodoOp(bs, { op, task: "Ship", status: "done", todos: [], items: [], list: [], phase: "", reason: "" }).state), ["Build=in_progress", "Ship=done"], op);
  }
  unchanged(bs, { op: "update", status: "done", todos: [], items: [], phase: "", task: "" }, /list of tasks to update is empty/);
});

test("empty defaults that some models fill in are dropped before the ops read them", () => {
  const ab = applyTodoOp(emptyTodoState(), { op: "init", list: [{ phase: "API", items: ["Build"] }, { phase: "UI", items: ["Ship"] }] }).state;
  const filled = (o) => ({ op: "", todos: [], list: [], listJson: "", phase: "", task: "", items: [], reason: "", status: "", ...o });
  assert.deepEqual(flat(applyTodoOp(ab, filled({ op: "update", phase: "UI", status: "done" })).state), ["Build=in_progress", "Ship=done"]);
  assert.deepEqual(flat(applyTodoOp(ab, filled({ op: "done", task: "Build" })).state), ["Build=done", "Ship=in_progress"]);
  assert.match(applyTodoOp(ab, filled({})).output, /Build/, "all-empty is a view");
  assert.deepEqual(flat(applyTodoOp(ab, filled({ op: "append", phase: "UI", items: ["Announce"] })).state), ["Build=in_progress", "Ship=pending", "Announce=pending"]);
});

test("a blank op never hides the action beside it; empty lists of any kind are no update target", () => {
  const live = applyTodoOp(emptyTodoState(), { op: "init", list: [{ phase: "API", items: ["Build", "Test"] }, { phase: "UI", items: ["Ship"] }] }).state;
  assert.deepEqual(flat(applyTodoOp(live, { op: "", action: "update", todos: [{ content: "Ship", status: "completed" }] }).state), ["Build=in_progress", "Test=pending", "Ship=done"]);
  for (const key of ["list", "ids", "steps", "indices"]) {
    unchanged(live, { op: "update", status: "done", [key]: [] }, /list of tasks to update is empty/);
  }
  const withIds = applyTodoOp(emptyTodoState(), { todos: [{ id: "a", content: "Build" }, { id: "b", content: "Ship" }] }).state;
  assert.deepEqual(flat(applyTodoOp(withIds, { op: "update", status: "done", ids: ["b"], items: [] }).state), ["a:Build=in_progress", "b:Ship=done"]);
});

test("typed id lists in an update stay ids, and empty encoded or null lists are no target", () => {
  const live = applyTodoOp(emptyTodoState(), { todos: [{ id: "1", content: "Build" }, { id: "2", content: "Ship" }] }).state;
  let s = applyTodoOp(live, { op: "update", status: "cancelled", ids: ["1"], items: [] }).state;
  assert.deepEqual(flat(s), ["1:Build=dropped", "2:Ship=in_progress"], "cancelled is marked dropped, never deleted");
  s = applyTodoOp(s, { op: "update", status: "cancelled", ids: ["1"], items: [] }).state;
  assert.deepEqual(flat(s), ["1:Build=dropped", "2:Ship=in_progress"], "repeating it changes nothing else");
  unchanged(live, { op: "update", status: "done", ids: ["9"] }, /id "9" names no task/);
  unchanged(live, { op: "update", status: "done", todos: "[]" }, /list of tasks to update is empty/);
  unchanged(live, { op: "update", status: "done", items: null }, /list of tasks to update is empty/);
  assert.deepEqual(flat(applyTodoOp(live, { op: "update", status: "done", steps: [2] }).state), ["1:Build=in_progress", "2:Ship=done"]);
});

test("bulk lists keep each entry's type in every op: an id is never a position, inside or outside a phase", () => {
  const live = applyTodoOp(emptyTodoState(), { op: "init", list: [{ phase: "API", items: [{ id: "1", text: "Build" }] }, { phase: "UI", items: [{ id: "2", text: "Ship" }] }] }).state;
  unchanged(live, { op: "update", status: "cancelled", phase: "UI", list: [{ id: "1" }], items: [] }, /not in phase "UI"/);
  unchanged(live, { op: "rm", phase: "UI", ids: ["1"], items: [] }, /not in phase "UI"/);
  unchanged(live, { op: "rm", ids: ["9"] }, /id "9" names no task/);
  assert.deepEqual(flat(applyTodoOp(live, { op: "rm", ids: ["1"] }).state), ["2:Ship=in_progress"]);
  assert.deepEqual(flat(applyTodoOp(live, { op: "update", status: "done", todos: { id: "2" }, items: [] }).state), ["1:Build=in_progress", "2:Ship=done"]);
});

test("updates never delete, in any form; todos beside a removal is refused", () => {
  const live = applyTodoOp(emptyTodoState(), { op: "init", list: [{ phase: "API", items: [{ id: "1", text: "Build" }, { id: "2", text: "Test" }] }, { phase: "UI", items: [{ id: "3", text: "Ship" }] }] }).state;
  unchanged(live, { op: "rm", phase: "API", todos: { id: "1" }, items: [] }, /replaces the whole plan; use it without op "rm"/);
  let s = applyTodoOp(live, { op: "update", status: "cancelled", list: [{ step: 1 }], items: [] }).state;
  s = applyTodoOp(s, { op: "update", status: "cancelled", list: [{ step: 1 }], items: [] }).state;
  assert.deepEqual(flat(s), ["1:Build=dropped", "2:Test=in_progress", "3:Ship=pending"]);
  assert.deepEqual(flat(applyTodoOp(live, { op: "update", task: "Ship", status: "cancelled" }).state), ["1:Build=in_progress", "2:Test=pending", "3:Ship=dropped"]);
  assert.deepEqual(flat(applyTodoOp(live, { op: "update", phase: "API", status: "cancelled" }).state), ["1:Build=dropped", "2:Test=dropped", "3:Ship=in_progress"]);
});

test("encoded or scalar targets keep their meaning: never widened to a phase, never hidden from the todos check", () => {
  const live = applyTodoOp(emptyTodoState(), { op: "init", list: [{ phase: "API", items: [{ id: "1", text: "Build" }, { id: "2", text: "Test" }] }, { phase: "UI", items: [{ id: "3", text: "Ship" }] }] }).state;
  unchanged(live, { op: "rm", phase: "API", todos: JSON.stringify({ id: "1" }), items: [] }, /replaces the whole plan; use it without op "rm"/);
  unchanged(live, { op: "rm", phase: "API", todos: "Build", items: [] }, /replaces the whole plan/);
  assert.deepEqual(flat(applyTodoOp(live, { op: "update", phase: "API", items: "Test", status: "done" }).state), ["1:Build=in_progress", "2:Test=done", "3:Ship=pending"]);
  assert.deepEqual(flat(applyTodoOp(live, { op: "update", items: JSON.stringify({ id: "3" }), status: "done" }).state), ["1:Build=in_progress", "2:Test=pending", "3:Ship=done"]);
});

test("a status without an op is an update: one target stays one target, and nothing is deleted", () => {
  const live = applyTodoOp(emptyTodoState(), { op: "init", list: [{ phase: "API", items: [{ id: "1", text: "Build" }, { id: "2", text: "Test" }] }, { phase: "UI", items: [{ id: "3", text: "Ship" }] }] }).state;
  for (const todos of [{ id: "2" }, JSON.stringify({ id: "2" })]) {
    assert.deepEqual(flat(applyTodoOp(live, { phase: "API", status: "cancelled", todos, items: [] }).state), ["1:Build=in_progress", "2:Test=dropped", "3:Ship=pending"]);
  }
  assert.deepEqual(flat(applyTodoOp(live, { phase: "API", status: "cancelled" }).state), ["1:Build=dropped", "2:Test=dropped", "3:Ship=in_progress"]);
  assert.deepEqual(flat(applyTodoOp(live, { task: "Ship", status: "done" }).state), ["1:Build=in_progress", "2:Test=pending", "3:Ship=done"]);
  for (const k of ["ids", "steps", "indices"]) {
    assert.deepEqual(flat(applyTodoOp(live, { op: "update", task: "Test", status: "done", [k]: "[]" }).state), ["1:Build=in_progress", "2:Test=done", "3:Ship=pending"], k);
  }
});

test("implicit updates: the first non-blank status decides, phase lists are refused, and items are references", () => {
  const live = applyTodoOp(emptyTodoState(), { op: "init", list: [{ phase: "API", items: [{ id: "1", text: "Build API" }, { id: "2", text: "Test" }] }, { phase: "UI", items: [{ id: "3", text: "Ship" }] }] }).state;
  assert.deepEqual(flat(applyTodoOp(live, { status: "", state: "cancelled", task: "Test" }).state), ["1:Build API=in_progress", "2:Test=dropped", "3:Ship=pending"]);
  assert.deepEqual(flat(applyTodoOp(live, { status: "", state: "cancelled", phase: "API", todos: { id: "2" }, items: [] }).state), ["1:Build API=in_progress", "2:Test=dropped", "3:Ship=pending"]);
  unchanged(live, { status: "cancelled", items: [{ title: "API", items: ["Test"] }] }, /not phase lists/);
  const all = applyTodoOp(live, { status: "done", items: [{ id: "1", text: "Build API" }, { id: "2", text: "Test" }, { id: "3", text: "Ship" }] }).state;
  assert.deepEqual(all.phases.map((p) => p.title), ["API", "UI"], "an update never reshapes the plan");
  assert.deepEqual(flat(all), ["1:Build API=done", "2:Test=done", "3:Ship=done"]);
  unchanged(live, { status: "done", items: [{ id: "1" }], ids: ["9"] }, /id "9" names no task/);
  assert.deepEqual(flat(applyTodoOp(live, { op: "done", items: "[]", ids: ["2"] }).state), ["1:Build API=in_progress", "2:Test=done", "3:Ship=pending"]);
});

test("a status never deletes; replace needs a plan; a single target and a list must agree", () => {
  const live = applyTodoOp(emptyTodoState(), { op: "init", list: [{ phase: "API", items: [{ id: "1", text: "Build API" }, { id: "2", text: "Test" }] }, { phase: "UI", items: [{ id: "3", text: "Ship" }] }] }).state;
  for (const op of ["[]", "{}"]) {
    unchanged(live, { op, task: "Test", status: "cancelled" }, /unknown op|cancel tasks/);
  }
  // `mode: "replace"` without a plan list replaces nothing: the status makes it an update of the one task named.
  assert.deepEqual(flat(applyTodoOp(live, { mode: "replace", phase: "API", status: "cancelled", todos: { id: "2" }, items: [] }).state),
    ["1:Build API=in_progress", "2:Test=dropped", "3:Ship=pending"]);
  unchanged(live, { op: "replace", todos: { id: "2" } }, /needs the whole plan as a list/);
  unchanged(live, { op: "update", phase: "API", task: "Ship", items: ["Test"], status: "done" }, /not in phase|do not include/);
  unchanged(live, { op: "update", task: "Ship", items: ["Test"], status: "done" }, /do not include/);
  assert.deepEqual(flat(applyTodoOp(live, { op: "update", task: "Test", items: ["Test"], status: "done" }).state), ["1:Build API=in_progress", "2:Test=done", "3:Ship=pending"]);
  unchanged(live, { task: "Test", status: "", state: "cancelled", op: "[]" }, /unknown op|cancel tasks/);
});

test("repeating a scoped removal never lands on a different task; implicit updates check every target", () => {
  let s = applyTodoOp(emptyTodoState(), { op: "init", list: [{ phase: "Now", items: ["Run tests", "Run tests offline", "Build"] }, { phase: "Later", items: ["Run tests offline"] }] }).state;
  s = applyTodoOp(s, { op: "rm", phase: "Now", items: ["Run tests offline"] }).state;
  assert.deepEqual(flat(s), ["Run tests=in_progress", "Build=pending", "Run tests offline=pending"]);
  unchanged(s, { op: "rm", phase: "Now", items: ["Run tests offline"] }, /not in phase "Now"/);
  const live = applyTodoOp(emptyTodoState(), { op: "init", list: [{ phase: "API", items: [{ id: "1", text: "Build API" }, { id: "2", text: "Test" }] }, { phase: "UI", items: [{ id: "3", text: "Ship" }] }] }).state;
  unchanged(live, { phase: "API", task: "Ship", items: [{ id: "2", done: true }] }, /not in phase|do not include/);
});

test("a numeric phase selector is a position before any partial title match", () => {
  const live = applyTodoOp(emptyTodoState(), { op: "init", list: [{ phase: "Backend", items: ["Compile", "Run tests"] }, { phase: "Release v1.0", items: ["Publish", "Verify"] }] }).state;
  assert.deepEqual(flat(applyTodoOp(live, { op: "rm", phase: "1", items: ["1"] }).state), ["Run tests=in_progress", "Publish=pending", "Verify=pending"]);
  assert.deepEqual(flat(applyTodoOp(live, { op: "done", phase: "2", items: ["1"] }).state), ["Compile=in_progress", "Run tests=pending", "Publish=done", "Verify=pending"]);
  assert.deepEqual(flat(applyTodoOp(live, { op: "done", phase: "v1.0", items: ["2"] }).state), ["Compile=in_progress", "Run tests=pending", "Publish=pending", "Verify=done"]);
});

test("a step that is gone names no task: repeating a positional removal never falls back to text", () => {
  let s = applyTodoOp(emptyTodoState(), { op: "init", list: [{ phase: "Review", items: ["Test step 1 → 2 transition", "Check links"] }, { phase: "Publish", items: ["Document step 1 → 2 transition"] }] }).state;
  s = applyTodoOp(s, { op: "rm", phase: "Review", items: ["step 1.2"] }).state;
  assert.deepEqual(flat(s), ["Test step 1 → 2 transition=in_progress", "Document step 1 → 2 transition=pending"]);
  unchanged(s, { op: "rm", phase: "Review", items: ["step 1.2"] }, /names no task|not found/);
  let t = applyTodoOp(emptyTodoState(), { op: "init", list: [{ phase: "Review", items: ["Test TLS 1.2", "Check"] }, { phase: "Publish", items: ["Document TLS 1.2"] }] }).state;
  t = applyTodoOp(t, { op: "rm", phase: "Review", items: ["1.2"] }).state;
  unchanged(t, { op: "rm", phase: "Review", items: ["1.2"] }, /names no task|not found/);
  // A task literally named like a step is still found by its exact text.
  const named = applyTodoOp(emptyTodoState(), { op: "init", list: [{ phase: "P", items: ["Step 3", "Other"] }] }).state;
  assert.deepEqual(flat(applyTodoOp(named, { op: "done", task: "Step 3" }).state), ["Step 3=done", "Other=in_progress"]);
});

test("a task target falls back to a whole phase only by the phase's exact name, never a number or part of a title", () => {
  let s = applyTodoOp(emptyTodoState(), { op: "init", list: [{ phase: "Review", items: ["Check links", "Fix typo"] }, { phase: "Release v1.2", items: ["Publish v1.2", "Tag v1.2"] }] }).state;
  s = applyTodoOp(s, { op: "rm", task: "1.2" }).state;
  assert.deepEqual(flat(s), ["Check links=in_progress", "Publish v1.2=pending", "Tag v1.2=pending"]);
  for (const op of ["rm", "drop", "delete", "done"]) unchanged(s, { op, task: "1.2" }, /not found|names no task/);
  assert.deepEqual(flat(applyTodoOp(s, { op: "done", task: "Release v1.2" }).state), ["Check links=in_progress", "Publish v1.2=done", "Tag v1.2=done"]);
});

test("numeric task references are references too, and must agree with the other fields", () => {
  const live = applyTodoOp(emptyTodoState(), { todos: [{ id: "a", content: "Build" }, { id: "b", content: "Test" }] }).state;
  unchanged(live, { op: "rm", items: [{ task: 2, id: "a" }] }, /names different tasks/);
  assert.deepEqual(flat(applyTodoOp(live, { op: "rm", items: [{ task: 2 }] }).state), ["a:Build=in_progress"]);
  assert.deepEqual(flat(applyTodoOp(live, { op: "update", items: [{ task: 1, status: "done" }] }).state), ["a:Build=done", "b:Test=in_progress"]);
});

test("a single update target's fields must agree too", () => {
  const live = applyTodoOp(emptyTodoState(), { todos: [{ id: "a", content: "Build" }, { id: "b", content: "Test" }] }).state;
  unchanged(live, { op: "update", task: 2, id: "a", status: "done" }, /names different tasks/);
  assert.deepEqual(flat(applyTodoOp(live, { op: "update", task: 2, id: "b", status: "done" }).state), ["a:Build=in_progress", "b:Test=done"]);
});

test("content and other aliases are single targets of an update too", () => {
  const live = plan("Build", "Test");
  assert.deepEqual(flat(applyTodoOp(live, { op: "update", content: "Test", status: "done" }).state), ["Build=in_progress", "Test=done"]);
  assert.deepEqual(flat(applyTodoOp(live, { op: "update", content: "Test", phase: "Now", status: "done" }).state), ["Build=in_progress", "Test=done"]);
});

test("content and target name a task in removals too: never widened to the whole phase", () => {
  const live = plan("Build", "Test");
  assert.deepEqual(flat(applyTodoOp(live, { op: "rm", phase: "Now", content: "Test", items: [] }).state), ["Build=in_progress"]);
  assert.deepEqual(flat(applyTodoOp(live, { op: "rm", phase: "Now", target: "Build" }).state), ["Test=in_progress"]);
});

test("name and label name a task too; a list under a single-target key is refused", () => {
  const live = plan("Build", "Test");
  assert.deepEqual(flat(applyTodoOp(live, { op: "rm", phase: "Now", name: "Test", items: [] }).state), ["Build=in_progress"]);
  assert.deepEqual(flat(applyTodoOp(live, { op: "rm", phase: "Now", label: "Build" }).state), ["Test=in_progress"]);
  unchanged(live, { op: "update", phase: "Now", task: ["Test"], status: "done" }, /takes one task/);
});

test("a listed item's reference fields take one value each", () => {
  const live = applyTodoOp(emptyTodoState(), { todos: [{ id: "a", content: "Build" }, { id: "b", content: "Test" }] }).state;
  unchanged(live, { op: "update", items: [{ id: "a", task: ["Test"], status: "done" }] }, /takes one value/);
  unchanged(live, { op: "update", items: [{ id: "a", task: { name: "Test" }, status: "done" }] }, /takes one value/);
});

test("every reference alias is understood by bulk ops too", () => {
  const live = applyTodoOp(emptyTodoState(), { todos: [{ id: "a", content: "Build" }, { id: "b", content: "Test" }] }).state;
  for (const key of ["target", "name", "label", "task_id", "taskId"]) {
    const value = key.startsWith("task") ? "b" : "Test";
    assert.deepEqual(flat(applyTodoOp(live, { op: "rm", items: [{ [key]: value }] }).state), ["a:Build=in_progress"], key);
  }
});

test("phase ids win over titles, and blank or index aliases in bulk lists are understood", () => {
  const ph = applyTodoOp(emptyTodoState(), { op: "init", list: [{ phase: "Release", id: "prep", items: ["Build", "Test"] }, { phase: "Production", id: "release", items: ["Deploy"] }] }).state;
  assert.deepEqual(flat(applyTodoOp(ph, { op: "rm", id: "release" }).state), ["Build=in_progress", "Test=pending"]);
  const live = plan("Build", "Test");
  for (const entry of [{ taskIndex: 2 }, { itemIndex: 2 }, { task: "", target: "Test" }]) {
    assert.deepEqual(flat(applyTodoOp(live, { op: "rm", items: [entry] }).state), ["Build=in_progress"], JSON.stringify(entry));
  }
});

test("a scoped reference keeps the phase it resolved, even when another phase's id matches its title", () => {
  const ph = applyTodoOp(emptyTodoState(), { op: "init", list: [{ phase: "Release", id: "prep", items: ["Build", "Test"] }, { phase: "Production", id: "release", items: ["Deploy"] }] }).state;
  assert.deepEqual(flat(applyTodoOp(ph, { op: "rm", phase: "prep", items: ["Test"] }).state), ["Build=in_progress", "Deploy=pending"]);
  assert.deepEqual(flat(applyTodoOp(ph, { op: "update", phase: "prep", items: [{ task: "Test", status: "done" }] }).state), ["Build=in_progress", "Test=done", "Deploy=pending"]);
});

test("description names a task wherever it can create one", () => {
  const live = applyTodoOp(emptyTodoState(), { todos: [{ phase: "Plan", items: [{ description: "Build" }, { description: "Test" }] }] }).state;
  assert.deepEqual(flat(applyTodoOp(live, { op: "rm", phase: "Plan", description: "Test", items: [] }).state), ["Build=in_progress"]);
  assert.deepEqual(flat(applyTodoOp(live, { op: "update", items: [{ description: "Build", status: "done" }] }).state), ["Build=done", "Test=in_progress"]);
});

test("several fields naming one task must agree; a whole plan never rides along with another op", () => {
  const live = applyTodoOp(emptyTodoState(), { todos: [{ id: "test", description: "Run unit tests" }, { id: "test2", description: "Test" }] }).state;
  assert.deepEqual(flat(applyTodoOp(live, { op: "rm", id: "test2", description: "Test" }).state), ["test:Run unit tests=in_progress"]);
  unchanged(live, { op: "rm", id: "test", description: "Test" }, /names different tasks|names no task/);
  const ph = plan("Build", "Test");
  unchanged(ph, { op: "rm", phase: "Now", items: [], listJson: '[{"phase":"Now","items":["Test"]}]' }, /goes with op "init"/);
  unchanged(ph, { op: "done", phases: [{ phase: "Now", items: ["Test"] }] }, /goes with op "init"/);
});

test("a validated target is used as resolved, and encoded or shorthand plans never ride along with a removal", () => {
  let live = applyTodoOp(emptyTodoState(), { todos: [{ id: "1.1", content: "Build" }, { id: "1.2", content: "Test" }, { id: "1.3", content: "Ship" }] }).state;
  live = applyTodoOp(live, { op: "rm", id: "1.1" }).state;
  assert.deepEqual(flat(applyTodoOp(live, { op: "rm", id: "1.3", text: "Ship" }).state), ["1.2:Test=in_progress"]);
  const ph = plan("Build", "Test", "Ship");
  unchanged(ph, { op: "rm", phase: "Now", items: [], phases: '[{"phase":"Now","items":["Test"]}]' }, /goes with op "init"/);
  unchanged(ph, { rm: true, phase: "Now", listJson: '[{"phase":"Now","items":["Test"]}]' }, /goes with op "init"/);
  assert.equal(flat(ph).length, 3);
});

test("a single text field names a task by its text; a blank op never lets a plan ride along", () => {
  const live = applyTodoOp(emptyTodoState(), { todos: [{ id: "test", content: "Run unit tests" }, { id: "qa", content: "Test" }] }).state;
  assert.deepEqual(flat(applyTodoOp(live, { op: "rm", content: "Test" }).state), ["test:Run unit tests=in_progress"]);
  // The generic `task` field keeps its 0.11.9 meaning (an id first).
  assert.deepEqual(flat(applyTodoOp(live, { op: "rm", task: "test" }).state), ["qa:Test=in_progress"]);
  const ph = plan("Build", "Test", "Ship");
  unchanged(ph, { op: "", rm: true, phase: "Now", listJson: '[{"phase":"Now","items":["Test"]}]' }, /goes with op "init"/);
  // A text field that names a whole phase exactly keeps the phase meaning.
  const two = applyTodoOp(emptyTodoState(), { op: "init", list: [{ phase: "Alpha", items: ["a1", "a2"] }, { phase: "Beta", items: ["b1"] }] }).state;
  assert.deepEqual(flat(applyTodoOp(two, { op: "done", text: "Alpha" }).state), ["a1=done", "a2=done", "b1=in_progress"]);
});

test("a phase id is never read as a position; a blank op never lets todos ride along with a removal", () => {
  const ph = applyTodoOp(emptyTodoState(), { op: "init", list: [{ phase: "Build", id: "1", items: ["Compile", "Package"] }, { phase: "Test", id: "2", items: ["Run suite", "Review"] }] }).state;
  assert.deepEqual(flat(applyTodoOp(ph, { op: "rm", id: "2" }).state), ["Compile=in_progress", "Package=pending"]);
  const live = plan("Build", "Test", "Ship");
  unchanged(live, { op: "", rm: true, phase: "Now", todos: [{ content: "Test" }] }, /replaces the whole plan|use it without op/);
  unchanged(live, { op: "", rm: true, phase: "Now", todos: { content: "Test" } }, /replaces the whole plan|use it without op/);
});

test("a step that is gone never widens into its phase; phase ids must be unique", () => {
  let ph = applyTodoOp(emptyTodoState(), { op: "init", list: [{ phase: "Build", id: "1", items: ["Compile", "Package"] }, { phase: "Test", id: "2", items: ["Run suite", "Review"] }] }).state;
  ph = applyTodoOp(ph, { op: "rm", phase: "Test", step: 2 }).state;
  assert.deepEqual(flat(ph), ["Compile=in_progress", "Package=pending", "Run suite=pending"]);
  unchanged(ph, { op: "rm", phase: "Test", step: 2 }, /names no task|not found|not in phase/);
  unchanged(ph, { op: "rm", phase: "Test", id: "2" }, /names no task|not found|not in phase/);
  unchanged(plan("x"), { todos: [{ phase: "API", id: "p1", items: ["a"] }, { phase: "UI", id: "p1", items: ["b"] }] }, /phase id "p1" appears twice/);
});

test("todo.json is written atomically: no temp files left, a failed write keeps nothing half-written", async (t) => {
  const { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { saveTodoState, loadTodoState, TODO_FILE } = await import("../src/todo.js");
  const dir = mkdtempSync(join(tmpdir(), "gauss-todo-atomic-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = applyTodoOp(emptyTodoState(), { op: "add", phase: "P1", items: ["one", "two"] }).state || emptyTodoState();
  saveTodoState(dir, state);
  saveTodoState(dir, state);
  assert.deepEqual(readdirSync(dir), [TODO_FILE]);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, TODO_FILE), "utf8")), state);
  assert.deepEqual(loadTodoState(dir), loadTodoState(dir));
  // The rename cannot replace a folder: the write fails and leaves no temp file behind.
  const blocked = join(dir, "blocked");
  mkdirSync(join(blocked, TODO_FILE, "x"), { recursive: true });
  assert.throws(() => saveTodoState(blocked, state));
  assert.deepEqual(readdirSync(blocked), [TODO_FILE]);
});
