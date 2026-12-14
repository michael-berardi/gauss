import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { BASH_TOOL } from "./prompt.js";
import { headChars } from "./text.js";

/**
 * Provider-neutral, zero-dependency parallel subagent runtime for Gauss (USAP-compatible semantics).
 * Spawns bounded headless child `GaussAgent` workers concurrently with optional model/effort overrides,
 * owned/read path scope instructions, background runs, and live status/wait/cancel hub controls.
 */

export const USAP_DISPATCH_SCHEMA = Object.freeze({
  name: "usap_subagents",
  description:
    "Run independent subtasks in parallel with bounded headless worker agents. Set background:true to continue working and poll via usap_hub.",
  parameters: {
    type: "object",
    properties: {
      goal: { type: "string", description: "Shared goal for this parallel worker group" },
      tasks: {
        type: "array",
        description: "Independent tasks to run in parallel (objects with label & task, or non-empty task strings). If an MCP bridge strips nested array objects, pass tasksJson instead.",
        items: {
          type: "object",
          properties: {
            label: { type: "string", description: "Short worker label" },
            task: { type: "string", description: "Complete self-contained task brief" },
            cwd: { type: "string", description: "Optional working directory for this worker" },
            model: { type: "string", description: "Optional model override for this worker" },
            effort: { type: "string", description: "Optional thinking effort override" },
            ownedPaths: { type: "array", items: { type: "string" }, description: "Paths this worker owns for edits (disjoint across parallel writers)" },
            readPaths: { type: "array", items: { type: "string" }, description: "Read-only scope paths" },
            allowBash: { type: "boolean", description: "Allow bash tool (default true)" },
            maxTurns: { type: "integer", description: "Optional max turns per worker (default 24)" },
          },
          required: ["label", "task"],
        },
      },
      tasksJson: {
        type: "string",
        description: "Optional JSON-encoded array of task objects (fallback when a tool bridge drops nested array objects)",
      },
      background: { type: "boolean", description: "Return immediately with runId and poll via usap_hub (default false)" },
      maxConcurrency: { type: "integer", description: "Max parallel workers (default 4, max 6)" },
    },
    required: ["goal"],
    additionalProperties: false,
  },
});

export const USAP_HUB_SCHEMA = Object.freeze({
  name: "usap_hub",
  description: "Inspect, wait on, or cancel parallel subagent runs started by usap_subagents.",
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["list", "status", "wait", "cancel"], description: "Hub action" },
      runId: { type: "string", description: "Target runId (for status, wait, cancel)" },
      timeout_s: { type: "integer", description: "Optional wait timeout in seconds (1..120, default 60)" },
    },
    required: ["action"],
    additionalProperties: false,
  },
});

function buildWorkerBrief(goal, task) {
  const lines = [
    "You are a bounded parallel worker agent. The parent session owns final integration.",
    `Goal: ${goal}`,
    `Worker label: ${task.label}`,
  ];
  if (Array.isArray(task.ownedPaths) && task.ownedPaths.length > 0) {
    lines.push(`Owned paths (only modify files within these paths): ${task.ownedPaths.join(", ")}`);
  } else {
    lines.push("Read-only worker: do NOT modify repository files; inspect and report concise findings.");
  }
  if (Array.isArray(task.readPaths) && task.readPaths.length > 0) {
    lines.push(`Read scope: ${task.readPaths.join(", ")}`);
  }
  lines.push("", "Task:", String(task.task || "").trim(), "", "Keep your final reply concise, factual, and grounded in exact file paths/outputs.");
  return lines.join("\n");
}

function formatRunSummary(run, includeOutputs = true) {
  const counts = { queued: 0, running: 0, done: 0, failed: 0, cancelled: 0 };
  for (const w of run.workers) counts[w.status] = (counts[w.status] || 0) + 1;
  const lines = [
    `USAP ${run.runId} (${run.state}) — ${run.goal}`,
    `Workers: ${counts.done}/${run.workers.length} done, ${counts.running} running, ${counts.queued} queued, ${counts.failed} failed${counts.cancelled ? `, ${counts.cancelled} cancelled` : ""}`,
  ];
  for (const w of run.workers) {
    const dur = w.endedAt ? ` · ${((w.endedAt - w.startedAt) / 1000).toFixed(1)}s` : w.startedAt ? ` · ${((Date.now() - w.startedAt) / 1000).toFixed(0)}s` : "";
    lines.push(`- [${w.status}] ${w.label} (${w.model}${dur})`);
    if (includeOutputs && w.error) lines.push(`  error: ${headChars(w.error, 400)}`);
    else if (includeOutputs && w.output) lines.push(`  ${headChars(w.output.replace(/\n+/g, " "), 1200)}`);
  }
  return lines.join("\n");
}

export function createUsapManager({ createAgent, getDefaults, onChange } = {}) {
  const runs = new Map();

  function snapshot() {
    const active = [];
    for (const run of runs.values()) {
      const running = run.workers.filter((w) => w.status === "running").length;
      const queued = run.workers.filter((w) => w.status === "queued").length;
      const done = run.workers.filter((w) => w.status === "done").length;
      const failed = run.workers.filter((w) => w.status === "failed").length;
      active.push({
        runId: run.runId,
        goal: run.goal,
        state: run.state,
        total: run.workers.length,
        running,
        queued,
        done,
        failed,
        workers: run.workers.map((w) => ({ label: w.label, model: w.model, status: w.status, startedAt: w.startedAt, endedAt: w.endedAt })),
      });
    }
    return active;
  }

  function notify() {
    try { onChange?.(snapshot()); } catch { /* ignore */ }
  }

  async function runWorker(run, worker) {
    if (run.abort.signal.aborted) {
      worker.status = "cancelled";
      worker.endedAt = Date.now();
      notify();
      return;
    }
    worker.status = "running";
    worker.startedAt = Date.now();
    notify();

    let childAgent = null;
    try {
      const taskObj = worker.task && typeof worker.task === "object" ? worker.task : null;
      if (!taskObj || !String(taskObj.task || "").trim()) {
        throw new Error("invalid worker task payload (expected { label, task })");
      }
      const defaults = getDefaults?.() || {};
      const cwd = taskObj.cwd ? resolve(defaults.cwd || process.cwd(), taskObj.cwd) : (defaults.cwd || process.cwd());
      const tools = taskObj.allowBash === false ? [] : [BASH_TOOL];
      childAgent = await createAgent({
        cwd,
        model: worker.model,
        effort: worker.effort,
        tools,
        maxTurns: Math.max(1, Math.min(48, Number(taskObj.maxTurns || 24))),
        persistSession: false,
        finishGuard: false,
        meter: false,
      });
      const res = await childAgent.runTurn(buildWorkerBrief(run.goal, taskObj), { signal: run.abort.signal });
      if (run.abort.signal.aborted || res?.aborted) {
        worker.status = "cancelled";
      } else {
        worker.status = "done";
        worker.output = String(res?.text || "").trim() || "(no text output)";
      }
    } catch (err) {
      if (run.abort.signal.aborted) {
        worker.status = "cancelled";
      } else {
        worker.status = "failed";
        worker.error = err?.message || String(err);
      }
    } finally {
      worker.endedAt = Date.now();
      try { await childAgent?.close?.(); } catch { /* ignore */ }
      notify();
    }
  }

  function parseTasks(input) {
    const hasUsableTasks = Array.isArray(input?.tasks)
      && input.tasks.length > 0
      && !input.tasks.some((item) => item === null || item === undefined);
    let raw = hasUsableTasks
      ? input.tasks
      : (typeof input?.tasksJson === "string" && input.tasksJson.trim() ? input.tasksJson : input?.tasks);
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (!trimmed) throw new Error("usap_subagents: `tasks` must be a non-empty array");
      try {
        raw = JSON.parse(trimmed);
      } catch (err) {
        throw new Error(`usap_subagents: invalid JSON in tasks/tasksJson: ${err?.message || err}`);
      }
    }
    if (!Array.isArray(raw) || raw.length === 0) {
      throw new Error("usap_subagents: `tasks` must be a non-empty array of { label, task, ... } objects (or pass `tasksJson` as a JSON-encoded array string)");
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
      normalized.push({
        ...item,
        label,
        task: taskText,
      });
    }

    if (badEntries.length > 0) {
      throw new Error(
        `usap_subagents: \`tasks\` contains ${badEntries.length} null/invalid entry(s) (indices: ${badEntries.join(", ")}). `
        + `Each entry must be { label, task, ... } or a non-empty task string. `
        + `If your MCP bridge dropped nested objects from the array, pass \`tasksJson\` as a JSON-encoded string (e.g. tasksJson: "[{\"label\":\"w1\",\"task\":\"...\"}]").`,
      );
    }
    if (missingTask.length > 0) {
      throw new Error(`usap_subagents: task entry(s) at index ${missingTask.join(", ")} are missing a non-empty \`task\` brief.`);
    }
    return normalized;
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

  function startRun(input, parentSignal) {
    const goal = String(input?.goal || "").trim();
    if (!goal) throw new Error("usap_subagents: `goal` is required");
    const tasks = parseTasks(input);
    const defaults = getDefaults?.() || {};
    const runId = `usap-${randomBytes(4).toString("hex")}`;
    const abort = new AbortController();
    const workers = tasks.map((t, idx) => ({
      label: String(t.label || `worker-${idx + 1}`).trim(),
      task: t,
      model: String(t.model || defaults.model || ""),
      effort: t.effort !== undefined ? String(t.effort) : (defaults.effort || ""),
      status: "queued",
      startedAt: 0,
      endedAt: 0,
      output: "",
      error: "",
    }));
    const concurrency = Math.max(1, Math.min(6, Number(input?.maxConcurrency || 4), workers.length));
    const onParentAbort = () => abort.abort(new Error("Parent turn aborted"));
    const detachParentAbort = () => {
      parentSignal?.removeEventListener?.("abort", onParentAbort);
    };
    const run = {
      runId,
      goal,
      state: "running",
      workers,
      abort,
      createdAt: Date.now(),
      promise: null,
      detachParentAbort,
    };
    runs.set(runId, run);
    notify();

    // Link foreground cancellation to parent signal
    if (!input?.background && parentSignal) {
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
    run.promise = Promise.all(pool).finally(() => {
      detachParentAbort();
      const anyFailed = run.workers.some((w) => w.status === "failed");
      const allCancelled = run.workers.every((w) => w.status === "cancelled");
      run.state = allCancelled ? "cancelled" : anyFailed ? "failed" : "done";
      notify();
    });
    return run;
  }

  const dispatchTool = {
    ...USAP_DISPATCH_SCHEMA,
    async execute(_id, input, signal, ctx) {
      try {
        const run = startRun(input, signal);
        if (input?.background) {
          return {
            output: `Started background run ${run.runId} with ${run.workers.length} worker(s). Use usap_hub(action:"status"|"wait", runId:"${run.runId}") to check results.`,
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
              isError: false,
            };
          }
        } else {
          await run.promise;
        }
        return {
          output: formatRunSummary(run, true),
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
      const action = String(input?.action ?? input?.op ?? "").trim().toLowerCase();
      if (action === "list") {
        if (runs.size === 0) return { output: "(no subagent runs)", isError: false };
        return { output: [...runs.values()].map((r) => formatRunSummary(r, false)).join("\n\n"), isError: false };
      }
      if (action !== "status" && action !== "wait" && action !== "cancel") {
        return { output: `usap_hub: unknown action "${action}". Valid actions: list, status, wait, cancel.`, isError: true };
      }
      const run = input?.runId ? runs.get(String(input.runId)) : [...runs.values()].at(-1);
      if (!run) return { output: `usap_hub: unknown runId "${String(input?.runId || "")}"`, isError: true };
      if (action === "status") {
        return { output: formatRunSummary(run, run.state !== "running"), isError: false };
      }
      if (action === "cancel") {
        run.abort.abort(new Error("Cancelled via usap_hub"));
        await run.promise.catch(() => {});
        return { output: formatRunSummary(run, true), isError: false };
      }
      if (action === "wait") {
        let waitMs = Math.max(1, Math.min(120, Number(input?.timeout_s || 60))) * 1000;
        const budgetMs = remainingToolBudgetMs(ctx);
        if (budgetMs > 0) waitMs = Math.min(waitMs, budgetMs);
        let timer;
        let onAbort = null;
        const abortP = signal
          ? new Promise((r) => {
              if (signal.aborted) r();
              else {
                onAbort = r;
                signal.addEventListener("abort", onAbort, { once: true });
              }
            })
          : new Promise(() => {});
        try {
          await Promise.race([
            run.promise,
            new Promise((r) => { timer = setTimeout(r, waitMs); timer.unref?.(); }),
            abortP,
          ]);
        } finally {
          clearTimeout(timer);
          if (onAbort && signal) signal.removeEventListener("abort", onAbort);
        }
        return { output: formatRunSummary(run, true), isError: false };
      }
      return { output: `usap_hub: unknown action "${action}". Valid actions: list, status, wait, cancel.`, isError: true };
    },
  };

  return {
    dispatchTool,
    hubTool,
    snapshot,
    async cancelAll() {
      for (const run of runs.values()) run.abort.abort(new Error("Session closed"));
      await Promise.all([...runs.values()].map((r) => r.promise?.catch(() => {})));
      runs.clear();
      notify();
    },
  };
}
