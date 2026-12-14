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
        description: "Independent tasks to run in parallel",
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
      background: { type: "boolean", description: "Return immediately with runId and poll via usap_hub (default false)" },
      maxConcurrency: { type: "integer", description: "Max parallel workers (default 4, max 6)" },
    },
    required: ["goal", "tasks"],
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
      const defaults = getDefaults?.() || {};
      const cwd = worker.task.cwd ? resolve(defaults.cwd || process.cwd(), worker.task.cwd) : (defaults.cwd || process.cwd());
      const tools = worker.task.allowBash === false ? [] : [BASH_TOOL];
      childAgent = await createAgent({
        cwd,
        model: worker.model,
        effort: worker.effort,
        tools,
        maxTurns: Math.max(1, Math.min(48, Number(worker.task.maxTurns || 24))),
        persistSession: false,
        finishGuard: false,
        meter: false,
      });
      const res = await childAgent.runTurn(buildWorkerBrief(run.goal, worker.task), { signal: run.abort.signal });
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

  function startRun(input, parentSignal) {
    const goal = String(input?.goal || "").trim();
    if (!goal) throw new Error("usap_subagents: `goal` is required");
    if (!Array.isArray(input?.tasks) || input.tasks.length === 0) {
      throw new Error("usap_subagents: `tasks` must be a non-empty array");
    }
    const defaults = getDefaults?.() || {};
    const runId = `usap-${randomBytes(4).toString("hex")}`;
    const abort = new AbortController();
    const workers = input.tasks.map((t, idx) => ({
      label: String(t?.label || `worker-${idx + 1}`).trim(),
      task: t,
      model: String(t?.model || defaults.model || ""),
      effort: t?.effort !== undefined ? String(t.effort) : (defaults.effort || ""),
      status: "queued",
      startedAt: 0,
      endedAt: 0,
      output: "",
      error: "",
    }));
    const concurrency = Math.max(1, Math.min(6, Number(input?.maxConcurrency || 4), workers.length));
    const run = { runId, goal, state: "running", workers, abort, createdAt: Date.now(), promise: null };
    runs.set(runId, run);
    notify();

    // Link foreground cancellation to parent signal
    const onParentAbort = () => abort.abort(new Error("Parent turn aborted"));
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
      parentSignal?.removeEventListener?.("abort", onParentAbort);
      const anyFailed = run.workers.some((w) => w.status === "failed");
      const allCancelled = run.workers.every((w) => w.status === "cancelled");
      run.state = allCancelled ? "cancelled" : anyFailed ? "failed" : "done";
      notify();
    });
    return run;
  }

  const dispatchTool = {
    ...USAP_DISPATCH_SCHEMA,
    async execute(_id, input, signal) {
      try {
        const run = startRun(input, signal);
        if (input?.background) {
          return {
            output: `Started background run ${run.runId} with ${run.workers.length} worker(s). Use usap_hub(action:"status"|"wait", runId:"${run.runId}") to check results.`,
            isError: false,
          };
        }
        await run.promise;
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
    async execute(_id, input, signal) {
      const action = String(input?.action || "").toLowerCase();
      if (action === "list") {
        if (runs.size === 0) return { output: "(no subagent runs)", isError: false };
        return { output: [...runs.values()].map((r) => formatRunSummary(r, false)).join("\n\n"), isError: false };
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
        const waitMs = Math.max(1, Math.min(120, Number(input?.timeout_s || 60))) * 1000;
        let timer;
        const onAbort = () => {};
        const abortP = signal ? new Promise((r) => { if (signal.aborted) r(); else signal.addEventListener("abort", r, { once: true }); }) : new Promise(() => {});
        await Promise.race([
          run.promise,
          new Promise((r) => { timer = setTimeout(r, waitMs); timer.unref?.(); }),
          abortP,
        ]);
        clearTimeout(timer);
        return { output: formatRunSummary(run, true), isError: false };
      }
      return { output: `usap_hub: unknown action "${action}"`, isError: true };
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
