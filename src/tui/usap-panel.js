import { cleanText, cut, fitSegs, segWidth, strWidth } from "./term.js";

/**
 * Steak Pi-grade boxed pinned USAP subagents panel for the Gauss TUI (zero dependencies).
 *
 * Renders a rounded frame above the Plan panel / composer whenever parallel USAP
 * subagent runs are active:
 *   ╭──────────────────────────────────────────────────────────────╮
 *   │ Subagents · 3 working · 2 queued · 1/6 done · click to expand│
 *   │ · audit-home  worker-fast high           running · 14s │
 *   │ · audit-blog  worker-fast high            running · 9s │
 *   │ ○ audit-docs  worker-fast high                  queued │
 *   │ +2 assignments · click to expand                             │
 *   ╰──────────────────────────────────────────────────────────────╯
 *
 * All worker-authored strings are sanitized (ANSI, control, and BiDi isolates stripped).
 * Width-adaptive cell fitting drops thinking effort first, then truncates label tail
 * (protecting a 12-col minimum), then drops model meta. Height-bounded via `heightLimit`
 * so the rounded bottom border is never sliced off in small viewports.
 */

const MIN_WIDTH = 6;
const MIN_FRAME_WIDTH = 24;
const MIN_NAME = 12;
const MAX_META = 24;
const BIDI_AND_CTRL_RE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;

const TERMINAL_STATES = new Set(["done", "failed", "aborted", "cancelled", "timed_out", "interrupted"]);
const PROBLEM_STATES = new Set(["failed", "aborted", "cancelled", "timed_out", "interrupted"]);

function finiteColumns(columns) {
  return Number.isFinite(columns) ? Math.max(0, Math.floor(columns)) : 80;
}

export function sanitizeUsapText(value) {
  if (typeof value !== "string") return "";
  return cleanText(value).replace(BIDI_AND_CTRL_RE, " ").replace(/\s+/g, " ").trim();
}

function counted(total, singular, plural = `${singular}s`) {
  return `${total} ${total === 1 ? singular : plural}`;
}

function stateLabel(value) {
  const s = sanitizeUsapText(String(value || "")).toLowerCase();
  return s ? s.replace(/_/g, " ") : "unknown";
}

export function formatUsapDuration(start, end = Date.now()) {
  if (typeof start !== "number" || !Number.isFinite(start) || start <= 0) return "";
  const endMs = typeof end === "number" && Number.isFinite(end) && end > 0 ? end : Date.now();
  const seconds = Math.max(0, Math.floor((endMs - start) / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m`;
}

/**
 * Registry route -> compact model identifier: last route segment, without trailing
 * `-YYYYMMDD` date suffix and without redundant leading `<provider>-` prefix.
 */
export function usapModelLabel(route) {
  const raw = sanitizeUsapText(String(route || "")).replace(/\s*\(.*\)\s*$/, "");
  const parts = raw.split("/").filter(Boolean);
  const last = parts.pop() || "";
  const provider = (parts.pop() || "").toLowerCase();
  const lower = last.toLowerCase();
  const prefix = [provider, provider.split("-")[0]].find(
    (cand) => cand && lower.startsWith(`${cand}-`) && last.length > cand.length + 1,
  );
  return (prefix ? last.slice(prefix.length + 1) : last).replace(/-\d{8}$/, "");
}

function stateStyle(state, P = {}) {
  if (state === "done") return { icon: "✓", tone: "success", style: P.success || "" };
  if (PROBLEM_STATES.has(state)) {
    const isErr = state === "failed";
    const base = isErr ? (P.error || "") : (P.warning || "");
    return { icon: "!", tone: isErr ? "error" : "warning", style: `${P.bold || ""}${base}` };
  }
  if (state === "queued") return { icon: "○", tone: "muted", style: P.muted || P.dim || "" };
  return { icon: "·", tone: "accent", style: P.accent || "" };
}

function modelMeta(worker, run) {
  const route = worker?.model || run?.model || "";
  const label = usapModelLabel(route);
  if (!label) return { meta: "", metaShort: "" };
  const effort = sanitizeUsapText(String(worker?.effort ?? run?.effort ?? "")).toLowerCase();
  const short = cut(label, MAX_META);
  const full = effort && effort !== "medium" ? cut(`${label} ${effort}`, MAX_META + 8) : short;
  return { meta: full, metaShort: short };
}

/** Fit icon, name, and optional model meta into `available` columns without wrapping. */
function fitCells(cells, available) {
  const icon = cells.icon;
  const lead = strWidth(icon) + 1;
  const room = Math.max(0, available - lead);
  const name = cells.name;
  const nameWidth = strWidth(name);
  for (const meta of [cells.meta, cells.metaShort]) {
    if (!meta) continue;
    const metaWidth = strWidth(meta);
    const nameRoom = room - metaWidth - 2;
    if (nameRoom >= Math.min(nameWidth, MIN_NAME)) {
      return {
        icon,
        name: nameWidth <= nameRoom ? name : cut(name, nameRoom),
        meta,
      };
    }
  }
  return {
    icon,
    name: nameWidth <= room ? name : cut(name, room),
    meta: "",
  };
}

function buildTaskSegs(worker, run, inner, P, now) {
  const status = sanitizeUsapText(String(worker?.status || worker?.state || "unknown")).toLowerCase() || "unknown";
  const mark = stateStyle(status, P);
  const elapsed = formatUsapDuration(worker?.startedAt, worker?.endedAt || now);
  const rightText = `${stateLabel(status)}${elapsed ? ` · ${elapsed}` : ""}`;
  const rhs = cut(rightText, Math.max(4, Math.floor(inner / 2)));
  const rhsW = strWidth(rhs);
  const available = Math.max(0, inner - (rhs ? rhsW + 2 : 0));

  const nameStyle = mark.tone === "error" || mark.tone === "warning" ? mark.style : (P.text || "");
  const rightStyle = status === "done" ? (P.muted || P.dim || "") : mark.style;
  const baseName = sanitizeUsapText(String(worker?.label || "")) || "Unnamed task";
  const extraTools = Number(worker?.activeToolCount || 0) > 1 ? ` (+${Number(worker.activeToolCount) - 1})` : "";
  const activeTool = !TERMINAL_STATES.has(status) && worker?.currentTool
    ? `${sanitizeUsapText(String(worker.currentTool))}${extraTools}`
    : "";
  const displayName = activeTool ? `${baseName} · ${activeTool}` : baseName;
  const { meta, metaShort } = modelMeta(worker, run);

  if (available < strWidth(mark.icon) + 2) {
    return fitSegs([[`${mark.icon} ${displayName}`, mark.style]], inner, P.dim || "");
  }

  const fit = fitCells({ icon: mark.icon, name: displayName, meta, metaShort }, available);
  const used = strWidth(fit.icon) + 1 + strWidth(fit.name) + (fit.meta ? 2 + strWidth(fit.meta) : 0);
  const gapLen = Math.max(1, inner - used - rhsW);

  const segs = [
    [fit.icon, mark.style],
    [" ", ""],
    [fit.name, nameStyle],
  ];
  if (fit.meta) segs.push(["  ", ""], [fit.meta, P.muted || P.dim || ""]);
  if (rhs) segs.push([" ".repeat(gapLen), ""], [rhs, rightStyle]);
  return fitSegs(segs, inner, P.dim || "");
}

function getActiveRuns(runs) {
  if (!Array.isArray(runs) || runs.length === 0) return [];
  return runs.filter((r) => {
    if (!r || typeof r !== "object") return false;
    if (r.state === "running") return true;
    const workers = Array.isArray(r.workers) ? r.workers : [];
    return workers.some((w) => !TERMINAL_STATES.has(sanitizeUsapText(String(w?.status || w?.state || "")).toLowerCase()));
  });
}

export function hasActiveUsapRuns(runs) {
  return getActiveRuns(runs).length > 0;
}

/**
 * Deterministic signature of all visible state (excluding wall-clock elapsed ticks)
 * so the TUI suppresses no-op repaint churn on token-only updates.
 */
export function usapVisualSignature(runs) {
  const active = getActiveRuns(runs);
  if (!active.length) return "";
  return active.map((r) => {
    const ws = (r.workers || []).map((w) => [
      w.label || "",
      w.status || w.state || "",
      w.provider || "",
      w.model || "",
      w.effort || "",
      w.currentTool || "",
      w.activeToolCount || 0,
      w.turns || 0,
      w.toolSuccesses || 0,
      w.toolErrors || 0,
      w.startedAt || 0,
      w.endedAt || 0,
      w.error ? String(w.error) : "",
    ].join("|")).join(";");
    return `${r.runId || ""}:${r.state || ""}:${r.goal || ""}:${r.model || ""}:${r.effort || ""}:${ws}`;
  }).join("||");
}

/**
 * Pure layout returning styled segment rows (Gauss `[text, style][]` rows).
 * Returns `[]` when no USAP runs are active or width is unusable.
 */
export function renderUsapPanelRows(runs, columns, P = {}, options = {}) {
  const width = finiteColumns(columns);
  const activeRuns = getActiveRuns(runs);
  if (!activeRuns.length || width < MIN_WIDTH) return [];

  const framed = width >= MIN_FRAME_WIDTH;
  const inner = framed ? width - 4 : width;
  if (inner < 4) return [];

  const now = typeof options.now === "number" && Number.isFinite(options.now) ? options.now : Date.now();
  const expanded = Boolean(options.expanded);
  const heightLimit = Number.isFinite(options.heightLimit) && options.heightLimit > 0
    ? Math.max(1, Math.floor(options.heightLimit))
    : Infinity;

  const entries = activeRuns.flatMap((run) =>
    (Array.isArray(run.workers) ? run.workers : []).map((worker) => ({ worker, run })),
  );
  if (!entries.length) return [];

  let workingCount = 0;
  let queuedCount = 0;
  let doneCount = 0;
  let failedCount = 0;
  let cancelledCount = 0;
  const working = [];
  const queued = [];
  const settled = [];

  for (const entry of entries) {
    const st = sanitizeUsapText(String(entry.worker?.status || entry.worker?.state || "unknown")).toLowerCase();
    if (st === "done") {
      doneCount += 1;
      settled.push(entry);
    } else if (st === "cancelled" || st === "canceled" || st === "interrupted") {
      cancelledCount += 1;
      settled.push(entry);
    } else if (PROBLEM_STATES.has(st)) {
      failedCount += 1;
      settled.push(entry);
    } else if (st === "queued") {
      queuedCount += 1;
      queued.push(entry);
    } else {
      workingCount += 1;
      working.push(entry);
    }
  }

  const orderedActive = [...working, ...queued];
  const limit = width < 70 ? 3 : 6;
  const detailRows = [];

  if (expanded) {
    for (const run of activeRuns) {
      const goal = sanitizeUsapText(String(run.goal || ""));
      const runMeta = [sanitizeUsapText(String(run.runId || "")), usapModelLabel(run.model)].filter(Boolean).join(" · ");
      if (goal) detailRows.push(fitSegs([[goal, P.muted || P.dim || ""]], inner, P.dim || ""));
      if (runMeta) detailRows.push(fitSegs([[runMeta, P.dim || ""]], inner, P.dim || ""));
      const runWorkers = Array.isArray(run.workers) ? run.workers : [];
      const runRunning = runWorkers.filter((w) => {
        const st = sanitizeUsapText(String(w?.status || w?.state || "")).toLowerCase();
        return !TERMINAL_STATES.has(st) && st !== "queued";
      });
      const runQueued = runWorkers.filter((w) => sanitizeUsapText(String(w?.status || w?.state || "")).toLowerCase() === "queued");
      const runSettled = runWorkers.filter((w) => TERMINAL_STATES.has(sanitizeUsapText(String(w?.status || w?.state || "")).toLowerCase()));
      for (const worker of [...runRunning, ...runQueued, ...runSettled]) {
        detailRows.push(buildTaskSegs(worker, run, inner, P, now));
        const turns = Number(worker?.turns || 0);
        const okTools = Number(worker?.toolSuccesses || 0);
        const errTools = Number(worker?.toolErrors || 0);
        if (turns > 0 || okTools > 0 || errTools > 0) {
          const stats = `  · turns ${turns} · ${counted(okTools, "tool")} ok${errTools ? ` · ${counted(errTools, "error")}` : ""}`;
          detailRows.push(fitSegs([[stats, P.dim || ""]], inner, P.dim || ""));
        }
        if (worker?.error) {
          detailRows.push(fitSegs([[`  ${sanitizeUsapText(String(worker.error))}`, P.error || ""]], inner, P.dim || ""));
        }
      }
    }
  } else {
    for (const { worker, run } of orderedActive.slice(0, limit)) {
      detailRows.push(buildTaskSegs(worker, run, inner, P, now));
    }
    if (orderedActive.length > limit) {
      const more = orderedActive.length - limit;
      const hint = options.clickToToggle ? " · click to expand" : " · hub status for details";
      detailRows.push(fitSegs([[`+${counted(more, "assignment")}${hint}`, P.muted || P.dim || ""]], inner, P.dim || ""));
    }
  }

  let visibleDetails = detailRows;
  let truncated = orderedActive.length > limit;
  if (detailRows.length + 1 > heightLimit) {
    truncated = true;
    if (heightLimit <= 1) {
      visibleDetails = [];
    } else if (heightLimit === 2) {
      visibleDetails = [fitSegs([[`… ${counted(detailRows.length, "more row")}`, P.dim || ""]], inner, P.dim || "")];
    } else {
      const keep = heightLimit - 2;
      const hidden = detailRows.length - keep;
      visibleDetails = [
        ...detailRows.slice(0, keep),
        fitSegs([[`… ${counted(hidden, "more row")}`, P.dim || ""]], inner, P.dim || ""),
      ];
    }
  }

  const headerStyle = failedCount > 0 ? `${P.bold || ""}${P.warning || ""}` : `${P.bold || ""}${P.accent || ""}`;
  const countStyle = failedCount > 0 ? (P.warning || "") : (P.muted || P.dim || "");
  const fullCounts = [
    `${workingCount} working`,
    ...(queuedCount ? [`${queuedCount} queued`] : []),
    `${doneCount}/${entries.length} done`,
    ...(failedCount ? [`${failedCount} failed`] : []),
    ...(cancelledCount ? [`${cancelledCount} cancelled`] : []),
  ].join(" · ");
  const compactCounts = [
    `${workingCount} run`,
    ...(queuedCount ? [`${queuedCount} q`] : []),
    `${doneCount}/${entries.length}`,
    ...(failedCount ? [`${failedCount} err`] : []),
    ...(cancelledCount ? [`${cancelledCount} cxl`] : []),
  ].join(" · ");
  const headerCounts = strWidth(`Subagents · ${fullCounts}`) <= inner ? fullCounts : compactCounts;

  const headerSegs = [
    ["Subagents", headerStyle],
    [` · ${headerCounts}`, countStyle],
  ];
  if (options.clickToToggle && (expanded || truncated || settled.length > 0 || activeRuns.some((r) => r.goal))) {
    const word = expanded ? "collapse" : "expand";
    const candidates = [` · click to ${word}`, " · click"];
    const baseW = segWidth(headerSegs);
    const chosen = candidates.find((c) => baseW + c.length <= inner);
    if (chosen) headerSegs.push([chosen, P.dim || ""]);
  }

  const body = [fitSegs(headerSegs, inner, P.dim || ""), ...visibleDetails];
  if (!framed) return body;

  const borderStyle = P.dim || "";
  const horizontal = "─".repeat(Math.max(0, width - 2));
  const boxRows = [[[`╭${horizontal}╮`, borderStyle]]];
  for (const row of body) {
    const fitted = fitSegs(row, inner, P.dim || "");
    const pad = Math.max(0, inner - segWidth(fitted));
    boxRows.push([
      ["│ ", borderStyle],
      ...fitted,
      ...(pad > 0 ? [[" ".repeat(pad), ""]] : []),
      [" │", borderStyle],
    ]);
  }
  boxRows.push([[`╰${horizontal}╯`, borderStyle]]);
  return boxRows;
}
