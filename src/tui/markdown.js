import { fitSegs, wrapSegs } from "./term.js";

/**
 * Line-at-a-time Markdown-lite renderer: headings, lists, quotes, fences, rules, inline code/bold/links.
 * Stateful only for fenced code blocks, so streamed text can be committed one completed line at a time.
 * Every emitted row is guaranteed to fit within `width` columns.
 */

export function inlineSegs(text, P, base) {
  const segs = [];
  const re = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\[[^\]]+\]\([^)\s]+\))/g;
  let last = 0;
  let m;
  while ((m = re.exec(text))) {
    if (m.index > last) segs.push([text.slice(last, m.index), base]);
    if (m[1]) segs.push([m[1].slice(1, -1), P.code]);
    else if (m[2]) segs.push([m[2].slice(2, -2), `${P.bold}${P.bright}`]);
    else {
      const lm = m[3].match(/^\[([^\]]+)\]\(([^)]+)\)$/);
      segs.push([lm[1], P.bright]);
      segs.push([` (${lm[2]})`, P.dim]);
    }
    last = re.lastIndex;
  }
  if (last < text.length) segs.push([text.slice(last), base]);
  return segs;
}

export function createMarkdown(P) {
  let inFence = false;
  const margin = [[" ", ""]];

  /** Render one logical line into wrapped segment rows, each guaranteed <= width. */
  function line(raw, width, { peek = false } = {}) {
    const w = Math.max(1, Math.floor(width || 1));
    const text = String(raw ?? "").replace(/\t/g, "  ");
    const fence = text.match(/^\s*```/);
    if (fence) {
      if (!peek) inFence = !inFence;
      return [fitSegs([...margin, [text.trim(), P.dim]], w, P.dim)];
    }
    if (inFence) {
      const pad = w >= 5 ? [...margin, ["  ", ""]] : w >= 2 ? margin : [];
      return wrapSegs([[text, P.code]], w, { first: pad, rest: pad });
    }
    if (!text.trim()) return [[]];
    let m;
    if ((m = text.match(/^(#{1,6})\s+(.*)$/))) {
      const pad = w >= 2 ? margin : [];
      return wrapSegs(inlineSegs(m[2], P, `${P.bold}${P.bright}`), w, { first: pad, rest: pad });
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(text)) {
      const ruleW = Math.max(1, Math.min(Math.max(1, w - 2), 48));
      const pad = w >= 3 ? margin : [];
      return [fitSegs([...pad, ["─".repeat(ruleW), P.rule]], w, P.rule)];
    }
    if ((m = text.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/))) {
      const maxIndent = Math.max(0, Math.min(8, w - 6));
      const indent = " ".repeat(Math.min(m[1].length, maxIndent));
      const bullet = /\d/.test(m[2]) ? m[2] : "-";
      const lead = `${indent}${bullet} `;
      const pad = w >= 2 ? margin : [];
      const first = [...pad, ...(indent ? [[indent, ""]] : []), [`${bullet} `, P.dim]];
      const rest = [...pad, [" ".repeat(lead.length), ""]];
      return wrapSegs(inlineSegs(m[3], P, P.text), w, { first, rest });
    }
    if ((m = text.match(/^>\s?(.*)$/))) {
      const pad = w >= 5 ? [...margin, ["│ ", P.rule]] : w >= 3 ? [["│ ", P.rule]] : [];
      return wrapSegs(inlineSegs(m[1], P, P.muted), w, { first: pad, rest: pad });
    }
    const pad = w >= 2 ? margin : [];
    return wrapSegs(inlineSegs(text, P, P.text), w, { first: pad, rest: pad });
  }

  return {
    line,
    reset() { inFence = false; },
    get inFence() { return inFence; },
  };
}
