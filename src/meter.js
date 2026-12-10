/**
 * Compact per-turn meter + token accounting + TUI context bar.
 */

export function emptyUsage() {
  return {
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    reasoning: 0,
    occupancyFallback: 0,
    turns: 0,
    tools: 0,
    costUsd: 0,
  };
}

export function computeCost(usage, rates) {
  if (!rates || typeof rates !== "object") return 0;
  const i = Number(rates.i ?? rates.input ?? 0);
  const cr = Number(rates.cr ?? rates.cacheRead ?? 0);
  const cw = Number(rates.cw ?? rates.cacheWrite ?? 0);
  const o = Number(rates.o ?? rates.output ?? 0);
  return (usage.input * i) + (usage.cacheRead * cr) + (usage.cacheWrite * cw) + (usage.output * o);
}

export function addTurnUsage(total, turn, rates = null) {
  const input = Number(turn?.input || 0);
  const cacheRead = Number(turn?.cacheRead || 0);
  const cacheWrite = Number(turn?.cacheWrite || 0);
  const output = Number(turn?.output || 0);
  const reasoning = Number(turn?.reasoning || 0);
  const reportedContext = Number(turn?.contextTokens || 0);
  total.input += input;
  total.cacheRead += cacheRead;
  total.cacheWrite += cacheWrite;
  total.output += output;
  total.reasoning += reasoning;
  const granularPrompt = input + cacheRead + cacheWrite;
  if (granularPrompt === 0 && reportedContext > 0) {
    total.occupancyFallback = Math.max(Number(total.occupancyFallback || 0), reportedContext);
  }
  total.turns += 1;
  const turnCost = turn?.costUsd != null
    ? Number(turn.costUsd)
    : computeCost({ input, cacheRead, cacheWrite, output }, rates);
  total.costUsd += turnCost;
  const contextTokens = reportedContext > 0 ? reportedContext : granularPrompt;
  return {
    contextTokens,
    cachedPct: granularPrompt > 0
      ? Math.round((cacheRead / granularPrompt) * 100)
      : 0,
  };
}

export function fmtCount(n) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function formatMeterLine({ turn, contextTokens, contextWindow, cachedPct, totalCostUsd, elapsedMs }) {
  const ctx = contextWindow ? `${fmtCount(contextTokens)}/${fmtCount(contextWindow)}` : fmtCount(contextTokens);
  const cache = cachedPct > 0 ? ` (${cachedPct}% cached)` : "";
  const cost = totalCostUsd > 0 ? ` · $${totalCostUsd.toFixed(4)}` : "";
  const secs = `${(elapsedMs / 1000).toFixed(1)}s`;
  return `[meter t${turn} · ctx ${ctx}${cache}${cost} · ${secs}]`;
}

export function renderContextBar(contextTokens, contextWindow, width = 18) {
  if (!contextWindow || contextWindow <= 0) return "";
  const ratio = Math.max(0, Math.min(1, contextTokens / contextWindow));
  const filled = Math.round(ratio * width);
  const pct = Math.round(ratio * 100);
  return `[${"█".repeat(filled)}${"░".repeat(width - filled)}] ${pct}%`;
}
