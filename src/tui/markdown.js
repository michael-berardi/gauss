import { wrapSegs } from "./term.js";

/**
 * Line-at-a-time Markdown-lite renderer: headings, lists, quotes, fences, rules, inline code/bold/links.
 * Stateful only for fenced code blocks, so streamed text can be committed one completed line at a time.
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

  /** Render one logical line into wrapped segment rows. */
  function line(raw, width, { peek = false } = {}) {
    const text = raw.replace(/\t/g, "  ");
    const fence = text.match(/^\s*```/);
    if (fence) {
      if (!peek) inFence = !inFence;
      return [[...margin, [text.trim(), P.dim]]];
    }
    if (inFence) {
      return wrapSegs([[text, P.code]], width, { first: [...margin, ["  ", ""]], rest: [...margin, ["  ", ""]] });
    }
    if (!text.trim()) return [[]];
    let m;
    if ((m = text.match(/^(#{1,6})\s+(.*)$/))) {
      return wrapSegs(inlineSegs(m[2], P, `${P.bold}${P.bright}`), width, { first: margin, rest: margin });
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(text)) {
      return [[...margin, ["─".repeat(Math.max(3, Math.min(width - 2, 48))), P.rule]]];
    }
    if ((m = text.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/))) {
      const indent = " ".repeat(Math.min(m[1].length, 8));
      const bullet = /\d/.test(m[2]) ? m[2] : "-";
      const lead = `${indent}${bullet} `;
      return wrapSegs(inlineSegs(m[3], P, P.text), width, {
        first: [...margin, [indent, ""], [`${bullet} `, P.dim]],
        rest: [...margin, [" ".repeat(lead.length), ""]],
      });
    }
    if ((m = text.match(/^>\s?(.*)$/))) {
      return wrapSegs(inlineSegs(m[1], P, P.muted), width, { first: [...margin, ["│ ", P.rule]], rest: [...margin, ["│ ", P.rule]] });
    }
    return wrapSegs(inlineSegs(text, P, P.text), width, { first: margin, rest: margin });
  }

  return {
    line,
    reset() { inFence = false; },
    get inFence() { return inFence; },
  };
}
