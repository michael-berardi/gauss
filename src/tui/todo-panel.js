import { cut, fitSegs, oneLine, segWidth, strWidth, wrapSegs } from "./term.js";
import { stripRedundantPhaseNumber } from "../todo.js";

/**
 * Boxed, OMP-inspired pinned plan panel for the Gauss TUI (zero dependencies).
 *
 * Renders a rounded frame above the composer with a `TODO` header and overall
 * progress, numbered phase rows with per-phase `done/total` counts, and task
 * rows using the state machine's `[x] [>] [ ] [!]` markers so the panel and
 * tool output never disagree. Active tasks are emphasized (accent + bold),
 * completed tasks are struck through, and blocked tasks show their reason.
 *
 * The default view is bounded (active phase + following phases, task windows
 * anchored on the active task, `… n more` summaries) and wraps long task text
 * with a hanging indent. Clicking the panel or pressing Ctrl+T toggles full
 * expansion, and a viewport `heightLimit` re-bounds cleanly without ever slicing
 * off the bottom border.
 */

const MIN_WIDTH = 6;
const MIN_WRAP_WIDTH = 8;
const MIN_FRAME_WIDTH = 24;
const NARROW_WIDTH = 40;
const DEFAULT_MAX_ROWS = 14;
const DEFAULT_MAX_ROWS_NARROW = 8;
const TASK_CAP = 6;
const TASK_CAP_NARROW = 3;
const PHASE_CAP = 3;
const PHASE_CAP_NARROW = 2;

const STATUS_GLYPH = Object.freeze({
  done: "[x]",
  in_progress: "[>]",
  pending: "[ ]",
  blocked: "[!]",
  dropped: "[-]",
});

function finiteColumns(columns) {
  return Number.isFinite(columns) ? Math.max(0, Math.floor(columns)) : 80;
}

function plural(count, singular) {
  return `${count} ${count === 1 ? singular : `${singular}s`}`;
}

function phaseTitle(phase) {
  return oneLine(phase?.title ?? phase?.name ?? "") || "Unnamed phase";
}

function itemText(item) {
  return oneLine(item?.text ?? item?.content ?? "") || "Untitled task";
}

export function hasTodoPlan(state) {
  return Boolean(state?.phases?.some((phase) => Array.isArray(phase?.items) && phase.items.length > 0));
}

export function todoPanelStats(state) {
  let done = 0;
  let total = 0;
  let blocked = 0;
  for (const phase of state?.phases || []) {
    for (const item of phase?.items || []) {
      if (item?.status === "dropped") continue;
      total += 1;
      if (item?.status === "done") done += 1;
      else if (item?.status === "blocked") blocked += 1;
    }
  }
  return { done, total, blocked };
}

function phaseProgress(phase) {
  const activeItems = (phase?.items || []).filter((item) => item?.status !== "dropped");
  return {
    done: activeItems.filter((item) => item?.status === "done").length,
    total: activeItems.length,
  };
}

/** Phase holding the active task, else first open phase, else last non-empty phase. */
function activePhaseIndex(phases) {
  const active = phases.findIndex((phase) =>
    (phase?.items || []).some((item) => item?.status === "in_progress"));
  if (active >= 0) return active;
  const open = phases.findIndex((phase) =>
    (phase?.items || []).some((item) => item?.status !== "done" && item?.status !== "dropped"));
  if (open >= 0) return open;
  for (let i = phases.length - 1; i >= 0; i--) {
    if ((phases[i]?.items || []).length > 0) return i;
  }
  return Math.max(0, phases.length - 1);
}

/** Bounded task window anchored on the active (or first open) task. */
function selectTasks(items, cap) {
  if (items.length <= cap) return { items, hiddenBefore: 0, hiddenAfter: 0 };
  const active = items.findIndex((item) => item?.status === "in_progress");
  const open = items.findIndex((item) => item?.status !== "done" && item?.status !== "dropped");
  const anchor = active >= 0 ? active : open >= 0 ? open : items.length - 1;
  const start = Math.max(0, Math.min(items.length - cap, anchor - Math.floor((cap - 1) / 2)));
  return {
    items: items.slice(start, start + cap),
    hiddenBefore: start,
    hiddenAfter: items.length - start - cap,
  };
}

function statusStyle(status, P) {
  switch (status) {
    case "done": return { glyph: P.success || "", body: `${P.strike || ""}${P.success || ""}` };
    case "in_progress": return { glyph: `${P.bold || ""}${P.accent || ""}`, body: `${P.bold || ""}${P.bright || P.accent || ""}` };
    case "blocked": return { glyph: P.warning || "", body: P.warning || "" };
    case "dropped": return { glyph: P.dim || "", body: `${P.strike || ""}${P.dim || ""}` };
    default: return { glyph: P.dim || "", body: P.muted || P.dim || "" };
  }
}

function renderTaskRows(item, inner, P) {
  const status = STATUS_GLYPH[item?.status] ? item.status : "pending";
  const glyphText = `${STATUS_GLYPH[status]} `;
  const styles = statusStyle(status, P);
  const reason = status === "blocked" && item?.reason ? ` — ${oneLine(item.reason)}` : "";
  const bodyText = `${itemText(item)}${reason}`;
  const indent = "  ";
  const firstPrefix = [[indent, ""], [glyphText, styles.glyph]];
  const leadWidth = indent.length + glyphText.length; // 6 cols
  const available = inner - leadWidth;

  if (available < MIN_WRAP_WIDTH || !bodyText) {
    return [fitSegs([...firstPrefix, [bodyText, styles.body]], inner, P.dim || "")];
  }
  const hangingPrefix = [[" ".repeat(leadWidth), ""]];
  return wrapSegs([[bodyText, styles.body]], inner, {
    first: firstPrefix,
    rest: hangingPrefix,
  }).map((row) => fitSegs(row, inner, P.dim || ""));
}

/**
 * Pure layout returning styled segment rows (Gauss `[text, style][]` rows).
 * Returns `[]` when the plan is empty or the width is unusable.
 */
export function renderTodoPanelRows(state, columns, P = {}, options = {}) {
  const width = finiteColumns(columns);
  if (!hasTodoPlan(state) || width < MIN_WIDTH) return [];
  const framed = width >= MIN_FRAME_WIDTH;
  const inner = framed ? width - 4 : width;
  if (inner < 4) return [];

  const narrow = width < NARROW_WIDTH;
  const defaultMaxRows = narrow ? DEFAULT_MAX_ROWS_NARROW : DEFAULT_MAX_ROWS;
  const maxRows = Math.max(
    1,
    Math.floor(Number.isFinite(options?.maxRows) ? options.maxRows : defaultMaxRows),
  );
  const hasHeightLimit = Number.isFinite(options?.heightLimit);
  const heightLimit = hasHeightLimit ? Math.max(1, Math.floor(options.heightLimit)) : Infinity;
  const expanded = options?.expanded === true;

  const stats = todoPanelStats(state);
  const phases = state.phases;
  const activePhase = activePhaseIndex(phases);
  const phaseCap = narrow ? PHASE_CAP_NARROW : PHASE_CAP;
  const taskCap = narrow ? TASK_CAP_NARROW : TASK_CAP;
  const allCompleted = stats.total > 0 && stats.done === stats.total && stats.blocked === 0;

  // Enforce bounded row cap (when !expanded) and hard viewport height ceiling (always, so box never slices).
  const effectiveCap = expanded ? heightLimit : Math.min(maxRows, heightLimit);

  let truncated = false;
  let detailRows = [];

  // Compact completed plans in default collapsed view so finished tasks never pin 10+ rows above the composer.
  if (!expanded && allCompleted) {
    truncated = true;
    detailRows = [];
  } else {
    const start = expanded ? 0 : activePhase;
    const visiblePhases = expanded ? phases : phases.slice(start, start + phaseCap);
    const hiddenPhases = expanded ? 0 : phases.length - start - visiblePhases.length;
    truncated = start > 0 || hiddenPhases > 0;

    const detailEntries = [];
    if (start > 0) {
      detailEntries.push({
        kind: "summary",
        segs: fitSegs([[`… ${plural(start, "earlier phase")}`, P.dim || ""]], inner, P.dim || ""),
      });
    }

    visiblePhases.forEach((phase, offset) => {
      const index = start + offset;
      const isActive = index === activePhase;
      const progress = phaseProgress(phase);
      const prefix = `${index + 1}. `;
      const suffix = ` · ${progress.done}/${progress.total}`;
      const rawTitle = stripRedundantPhaseNumber(phaseTitle(phase), index + 1);
      const titleBudget = inner - strWidth(prefix) - strWidth(suffix);
      const fittedTitle = titleBudget >= 6 && strWidth(rawTitle) > titleBudget
        ? cut(rawTitle, titleBudget)
        : rawTitle;
      detailEntries.push({
        kind: "phase",
        segs: fitSegs([
          [prefix, P.dim || ""],
          [fittedTitle, isActive ? `${P.bold || ""}${P.accent || ""}` : (P.muted || "")],
          [suffix, P.dim || ""],
        ], inner, P.dim || ""),
      });

      const items = Array.isArray(phase?.items) ? phase.items : [];
      const selection = expanded
        ? { items, hiddenBefore: 0, hiddenAfter: 0 }
        : selectTasks(items, taskCap);
      let selItems = selection.items;
      let hiddenBefore = selection.hiddenBefore;
      // On narrow panes, long completed tasks before the active task can wrap past effectiveCap and hide [>].
      // Drop preceding completed/dropped tasks one by one until the active/first-open task's first row fits.
      if (!expanded && isActive && effectiveCap >= 4) {
        const activeIdx = selItems.findIndex((item) => item?.status === "in_progress");
        const openIdx = selItems.findIndex((item) => item?.status !== "done" && item?.status !== "dropped");
        let anchorIdx = activeIdx >= 0 ? activeIdx : openIdx;
        if (anchorIdx > 0) {
          const rendered = selItems.map((item) => renderTaskRows(item, inner, P));
          const rowsBeforePhaseItems = detailEntries.length; // header counted separately via effectiveCap - 2
          const keepBudget = effectiveCap - 2; // reserve 1 header + 1 trailing "… N more rows"
          const rowsBeforeAnchor = () => {
            let sum = rowsBeforePhaseItems + (hiddenBefore > 0 ? 1 : 0);
            for (let i = 0; i < anchorIdx; i++) sum += rendered[i].length;
            return sum;
          };
          while (anchorIdx > 0 && rowsBeforeAnchor() >= keepBudget) {
            const firstStatus = selItems[0]?.status;
            if (firstStatus !== "done" && firstStatus !== "dropped") break;
            selItems = selItems.slice(1);
            rendered.shift();
            hiddenBefore += 1;
            anchorIdx -= 1;
          }
        }
      }
      if (hiddenBefore > 0) {
        truncated = true;
        detailEntries.push({
          kind: "summary",
          segs: fitSegs([["  ", ""], [`… ${plural(hiddenBefore, "earlier task")}`, P.dim || ""]], inner, P.dim || ""),
        });
      }
      const activeItemIdx = isActive ? selItems.findIndex((item) => item?.status === "in_progress") : -1;
      const openItemIdx = isActive ? selItems.findIndex((item) => item?.status !== "done" && item?.status !== "dropped") : -1;
      const anchorItemIdx = activeItemIdx >= 0 ? activeItemIdx : openItemIdx;
      for (let iIdx = 0; iIdx < selItems.length; iIdx++) {
        const item = selItems[iIdx];
        const taskRows = renderTaskRows(item, inner, P);
        taskRows.forEach((row, rIdx) => {
          detailEntries.push({
            kind: rIdx === 0 ? "task-first" : "task-cont",
            isAnchor: isActive && iIdx === anchorItemIdx && rIdx === 0,
            segs: row,
          });
        });
      }
      if (selection.hiddenAfter > 0) {
        truncated = true;
        detailEntries.push({
          kind: "summary",
          segs: fitSegs([["  ", ""], [`… ${plural(selection.hiddenAfter, "more task")}`, P.dim || ""]], inner, P.dim || ""),
        });
      }
    });

    if (hiddenPhases > 0) {
      detailEntries.push({
        kind: "summary",
        segs: fitSegs([[`… ${plural(hiddenPhases, "more phase")}`, P.dim || ""]], inner, P.dim || ""),
      });
    }

    detailRows = detailEntries.map((e) => e.segs);
    if (detailEntries.length + 1 > effectiveCap) {
      truncated = true;
      if (effectiveCap <= 1) {
        detailRows = [];
      } else if (effectiveCap === 2) {
        const hidden = detailEntries.length;
        detailRows = [fitSegs([[`… ${plural(hidden, "more row")}`, P.dim || ""]], inner, P.dim || "")];
      } else {
        let keep = effectiveCap - 2;
        const anchorEntryIdx = detailEntries.findIndex((e) => e.isAnchor);
        if (anchorEntryIdx >= keep && keep >= 1) {
          let phaseHeaderIdx = -1;
          for (let j = anchorEntryIdx - 1; j >= 0; j--) {
            if (detailEntries[j]?.kind === "phase") { phaseHeaderIdx = j; break; }
          }
          const chosen = [];
          const chosenSet = new Set();
          const addIdx = (idx) => {
            if (idx >= 0 && idx < detailEntries.length && !chosenSet.has(idx)) {
              chosenSet.add(idx);
              chosen.push(idx);
            }
          };
          if (keep >= 2 && phaseHeaderIdx >= 0) addIdx(phaseHeaderIdx);
          addIdx(anchorEntryIdx);
          for (let j = anchorEntryIdx + 1; j < detailEntries.length && chosen.length < keep; j++) {
            addIdx(j);
          }
          chosen.sort((a, b) => a - b);
          const lastChosen = chosen[chosen.length - 1];
          const nextDropped = detailEntries[lastChosen + 1];
          const kept = chosen.map((idx) => detailEntries[idx].segs);
          if (nextDropped?.kind === "task-cont" && kept.length > 0) {
            const last = kept[kept.length - 1];
            if (last.length > 0) {
              const lastText = String(last[last.length - 1]?.[0] || "");
              if (!lastText.trimEnd().endsWith("…")) {
                kept[kept.length - 1] = segWidth(last) < inner
                  ? [...last, ["…", P.dim || ""]]
                  : fitSegs([...last, [" ", ""]], inner, P.dim || "");
              }
            }
          }
          const hidden = detailEntries.length - chosen.length;
          kept.push(fitSegs([[`… ${plural(hidden, "more row")}`, P.dim || ""]], inner, P.dim || ""));
          detailRows = kept;
        } else {
          // Avoid leaving a dangling phase heading with zero visible items right above "… N more rows".
          if (keep > 1 && detailEntries[keep - 1]?.kind === "phase") keep -= 1;
          const nextDropped = detailEntries[keep];
          const kept = detailEntries.slice(0, keep).map((e) => e.segs);
          // If a multi-line wrapped task was cut mid-sentence, terminate its last visible line with "…".
          if (nextDropped?.kind === "task-cont" && kept.length > 0) {
            const last = kept[kept.length - 1];
            if (last.length > 0) {
              const lastText = String(last[last.length - 1]?.[0] || "");
              if (!lastText.trimEnd().endsWith("…")) {
                kept[kept.length - 1] = segWidth(last) < inner
                  ? [...last, ["…", P.dim || ""]]
                  : fitSegs([...last, [" ", ""]], inner, P.dim || "");
              }
            }
          }
          const hidden = detailEntries.length - keep;
          kept.push(fitSegs([[`… ${plural(hidden, "more row")}`, P.dim || ""]], inner, P.dim || ""));
          detailRows = kept;
        }
      }
    }
  }

  const headerSegs = [
    ["TODO", `${P.bold || ""}${P.accent || ""}`],
    [` ${stats.done}/${stats.total} done`, P.dim || ""],
    ...(stats.blocked > 0 ? [[` · ${stats.blocked} blocked`, P.warning || ""]] : []),
  ];
  if (options?.clickToToggle && (expanded || truncated)) {
    const toggleWord = expanded ? "collapse" : "expand";
    const candidates = [
      ` · click or Ctrl+T to ${toggleWord}`,
      ` · click to ${toggleWord}`,
      " · ^T",
    ];
    const baseW = segWidth(headerSegs);
    const chosen = candidates.find((c) => baseW + c.length <= inner);
    if (chosen) headerSegs.push([chosen, P.dim || ""]);
  }

  const body = [fitSegs(headerSegs, inner, P.dim || ""), ...detailRows];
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
  boxRows.push([[ `╰${horizontal}╯`, borderStyle ]]);
  return boxRows;
}
