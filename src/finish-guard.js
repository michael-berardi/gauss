import { readFileSync } from "node:fs";

/**
 * Finish guard: a turn may not end while the work the operator asked for is still open.
 *
 * Pure decision logic (no agent-loop imports; the only I/O is reading an optional settings
 * file in `finishGuardSettings`). `agent.js` wires it in at the no-tool completion point:
 * on a block it enqueues the verdict reason via `pendingNotes` and continues the loop,
 * bounded by both `maxPushes` (per operator message) and `maxTurns`.
 *
 * On by default (`enabled: true`, `maxPushes: 3`, capped at 20). Opt out with the
 * `GAUSS_FINISH_GUARD=0|false|off|no` env var, the `--no-finish-guard` CLI flag (or
 * `--finish-guard-max-pushes <n>`), config `finishGuard: { enabled, maxPushes, message }`,
 * or `new GaussAgent({ finishGuard: false | { enabled, maxPushes, message } })`.
 */

export const FINISH_GUARD_MARK = "FINISH GUARD";
/** Env var name; set it to 0|false|off|no to opt out. */
export const GAUSS_FINISH_GUARD = "GAUSS_FINISH_GUARD";
export const GAUSS_FINISH_GUARD_ENV = GAUSS_FINISH_GUARD;
export const FINISH_GUARD_ENV = GAUSS_FINISH_GUARD;
export const FINISH_GUARD_DEFAULT_MAX_PUSHES = 3;
export const FINISH_GUARD_DEFAULT_MESSAGE =
  "You are about to end the turn with requested work still open. Do not stop. Keep working until every item is done and verified. "
  + "Only a real external blocker may remain: then ask for exactly that one thing, with everything else finished.";
const SCAN_LIMIT = 32_000;
const MAX_MESSAGE = 2_000;
const MAX_PUSH_CAP = 20;
const MAX_LISTED = 20;
const oneLine = (text) => String(text ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
export const FINISH_GUARD_MAX_PUSH_CAP = MAX_PUSH_CAP;

/** A blocker an agent cannot solve itself: 2FA, an approval, a missing credential, payment, legal sign-off. */
const EXTERNAL_BLOCKER = /\b(?:2fa|two[- ]factor|otp|verification code|credential|credentials|password|api key|token expired|missing (?:credential|api key|password|token)|log ?in|sign[- ]in|payment|billing|spend|paid route|legal|sign-?off|approval card|operator approval|user (?:confirmation|approval)|confirmation (?:required|needed|from)|approval (?:required|needed|from)|awaiting (?:user |operator )?(?:confirmation|approval)|(?:he|she|user|operator|client) confirms|they confirm|consent|physical|hardware)\b/i;
/** Explicit external wait/pacing blocker on a blocked todo: must name both a non-negated external wait/rate-limit/detached job and validated positive time/PID/duration evidence. */
const EXTERNAL_WAIT_SUBJECT = /\b(?:rate[- ]limit(?:ed|ing)?|(?:out of|over) quota|quota (?:reached|exceeded|exhausted|used up|resets?|returns)|usage limit|limit resets?|cooldown|external wait|external pacing|pacing window|scheduled window|detached\b[^\n]{0,60}\b(?:running|job|capture|worker)|running detached|external job)\b/i;
const EXTERNAL_WAIT_NEGATED = /\b(?:no|not|without|none)\s+(?:rate[- ]limit(?:ed|ing)?|(?:out of|over) quota|quota (?:reached|exceeded|exhausted|used up|resets?|returns)|usage limit|cooldown|external wait|external pacing|pacing window|scheduled window|detached\b|external job)\b|\b(?:no|unknown|tbd|n\/a|without|none|unspecified)\s+(?:eta|pid|retry|time|window)\b|\b(?:eta|pid|retry[- ]?(?:at|after))\s*(?:[:=]|is)?\s*(?:unknown|tbd|n\/a|none|unspecified)\b/i;
const WAIT_PID_RE = /\bpid\s*[:#=]?\s*(\d+)\b/gi;
const WAIT_DURATION_RE = /(?:^|[^\w.-])(-?\d+(?:\.\d+)?)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?)\b/gi;
const WAIT_CLOCK_RE = /\b(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(am|pm|utc|gmt|z))?\b/gi;
const WAIT_DATE_RE = /\b(\d{4})-(\d{2})-(\d{2})\b/g;

function hasPositiveWaitEvidence(text) {
  WAIT_PID_RE.lastIndex = 0;
  let m;
  while ((m = WAIT_PID_RE.exec(text)) !== null) {
    if (Number(m[1]) > 0) return true;
  }
  WAIT_DURATION_RE.lastIndex = 0;
  while ((m = WAIT_DURATION_RE.exec(text)) !== null) {
    if (Number(m[1]) > 0) return true;
  }
  WAIT_CLOCK_RE.lastIndex = 0;
  while ((m = WAIT_CLOCK_RE.exec(text)) !== null) {
    const hh = Number(m[1]);
    const mm = Number(m[2]);
    const ss = m[3] !== undefined ? Number(m[3]) : 0;
    const ampm = /^(?:am|pm)$/i.test(m[4] || "");
    const hourOk = ampm ? (hh >= 1 && hh <= 12) : (hh >= 0 && hh <= 23);
    if (hourOk && mm >= 0 && mm <= 59 && ss >= 0 && ss <= 59) return true;
  }
  WAIT_DATE_RE.lastIndex = 0;
  while ((m = WAIT_DATE_RE.exec(text)) !== null) {
    const yr = Number(m[1]);
    const mo = Number(m[2]);
    const dy = Number(m[3]);
    const dt = new Date(Date.UTC(yr, mo - 1, dy));
    if (dt.getUTCFullYear() === yr && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === dy) return true;
  }
  return false;
}

const WORK = "(?:fixed|fix|finished|finish|done|shipped|ship|verified|verify|published|publish|released|release|deployed|deploy|installed|install|built|build|tested|test|merged|merge|pushed|push)";
/** "Remaining items: none" reports that nothing is open. */
const NOT_NONE = "(?!\\s*(?:[-•–—]\\s*)*(?:none|nothing|nil|zero|n/a|no|0)\\b)";

/** Wording that reports unfinished work instead of doing it (matched without emphasis marks, quotes and code). */
const OPEN_WORK = [
  /\bstill (?:not done|open|to do|left|pending|failing|unfixed|unresolved|broken)\b/gi,
  /\bnot (?:done|fixed|finished|resolved|shipped|verified|published|released|deployed|installed|built|tested|merged|pushed) yet\b/gi,
  new RegExp(`\\b(?:haven'?t|have not)(?: yet)? ${WORK}\\b`, "gi"),
  // "The old code did not release the lock" describes the bug: the past tense counts only as the agent's own report.
  new RegExp(
    "(?:(?=did)(?<=(?:^|[\\n.!?])\\s*(?:[-•]\\s*|\\d+[.)]\\s*)?)|\\b(?:i|we) (?:also |still |just )?|\\b(?:i|we)\\b[^.!?\\n]{0,80}\\b(?:but|and) (?:also |still )?)"
    + `(?:didn'?t|did not) ${WORK}\\b`,
    "gi",
  ),
  // The noun phrase alone also appears when describing things; it reports open work only as a list header or when the
  // reply says it has some.
  new RegExp(`\\b(?:remaining|open|outstanding|unfinished) (?:items|work|tasks|issues)\\s*:${NOT_NONE}`, "gi"),
  /\b(?:still (?:have|has|got)|there (?:is|are)(?: still)?|we have|i have)\s+(?:some |a few |several |[1-9]\d* )?(?:remaining|open|outstanding|unfinished) (?:items|work|tasks|issues)\b/gi,
  /\bleft to do\b/gi,
  // "Clicking Continue opens the next step" is not a report; use horizontal whitespace so a compound
  // heading followed by a bullet ("### Actions taken & next step\n- Done") does not misread "-" as inline punctuation.
  new RegExp(`\\bnext step(?=[ \\t]*(?::${NOT_NONE}|[-–—][ \\t]|,[ \\t]*(?:i|we)\\b|[ \\t]+(?:is|will|would)\\b${NOT_NONE}))`, "gi"),
  /(?<=^|\n)#{1,6}[ \t]+next steps?[ \t]*\n(?:[ \t]*\n)?[ \t]*(?:[-*+]|\d+[.)])[ \t]+/gi,
  /\bnext,? (?:i'?ll|i will)\b/gi,
  /(?<=^|\n)\W{0,20}next\W{0,20}:\W{0,20}(?:i'?ll|i will|i'?m)\b/gi,
  /\b(?:i'?m|i am) (?:fixing|working on|finishing|building|adding|shipping) (?:it|that|this|them) now\b/gi,
  /\b(?:gap|issue|bug|part) (?:i'?m|i am) (?:fixing|working on|finishing) now\b/gi,
  /\bstill needs? (?:a |the |an )?(?:test|tests|build|release|fix|review|deploy|install|verification)\b/gi,
  new RegExp(`\\bwhat'?s left\\b(?!\\s*(?::|is)${NOT_NONE.replace("(?!", "(?:")})`, "gi"),
  /\bnot yet (?:fixed|done|addressed)\b/gi,
];

/** Right before a phrase: it denies the open work ("nothing left to do") or only supposes it ("if it's still failing"). */
const DENIED = /\b(?:no|none|nothing|neither|nor|never|without|zero|0|isn't|aren't|wasn't|weren't|if|whether|unless|in case|when|whenever|until)(?:'s)?(?: (?!(?:and|but|so|yet|because)\b)[\w'/-]+){0,5} $/i;

/** In the same sentence: the agent left it out because the operator did not want it. */
const LEFT_OUT = /\b(?:as (?:you )?(?:asked|requested|instructed)|per your (?:request|instructions?)|you (?:asked|told) me not|you (?:didn't|did not|haven't|never) ask(?:ed)?|(?:not|never|wasn't|weren't) (?:asked|requested|authori[sz]ed)|(?:out of|outside(?: the)?) scope|on purpose|intentionally|deliberately)\b/i;

/** The operator told the agent to stop or hold, or only wanted an answer: never force more work. */
const OPERATOR_STOP = /^\W*(?:(?:please|pls|ok|okay|no|hey|now|wait)\b[\s,.!:;–—-]*)*(?:hold|stop|pause)\b|\b(?:just|only) answer\b|\banswer only\b|\b(?:don'?t|do not) (?:do|change|touch|edit|modify) (?:anything|any (?:code|files?))\b|\b(?:don'?t|do not) make (?:any )?changes\b|\bno (?:code |file )?changes\b/i;
/** The operator ruled out shipping: "I haven't pushed it" is then the result they asked for. */
const OPERATOR_NO_SHIP = /\b(?:don'?t|do not|never|without)\b[^.,;:!?\n]{0,40}\b(?:push|publish|releas|deploy|merg|ship|install)/i;
const SHIP_PHRASE = /\b(?:publish|releas|deploy|merg|ship|install|push)/i;
const SYSTEM_REMINDER = /<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/gi;
/** The turn-1 workspace header: a line of its own, or (from another host) brackets in front of the prompt. */
const ENV_LINE = /^\s*\[env\b[^\n]*\][^\S\n]*\n(?=\s*\S)/;
const ENV_INLINE = /^\s*\[env\b(?:[^[\]\n]|\[(?:[^[\]\n]|\[[^[\]\n]*\])*\])*\]/;
const DONE_STATUS = new Set(["done", "completed", "complete", "finished", "resolved", "closed", "skipped", "dropped", "cancelled", "canceled"]);
/** Stop reasons that are not an answer: the model failed, was stopped, or declined. Pushing on would only repeat it. */
const NO_ANSWER_STOP = new Set(["error", "failed", "aborted", "cancelled", "canceled", "refusal", "content_filter"]);

/** Typographic apostrophes as plain ones, so "haven’t" reads like "haven't". */
const plainApostrophes = (text) => text.replace(/[‘’ʼ]/g, "'");

/** Text of a message `content`: a string, or the text parts of a part list. */
export function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const part of content) {
    if (part && part.type === "text" && typeof part.text === "string") out = out ? `${out}\n${part.text}` : part.text;
  }
  return out;
}

/**
 * The operator's own words: harness reminders and attached context are not the operator talking.
 * Strips `<system-reminder>...</system-reminder>` blocks and a leading turn-1 `[env ...]` header.
 */
export function operatorText(text) {
  const own = String(text || "").replace(SYSTEM_REMINDER, "");
  return own.replace(ENV_LINE.test(own) ? ENV_LINE : ENV_INLINE, "").trim();
}

export function isOperatorStop(text) {
  return OPERATOR_STOP.test(plainApostrophes(operatorText(text)));
}

const blockedReasonOf = (item) => item?.blockedReason || item?.reason || "";

/** True when the text (or a todo's blocked reason) names a real external blocker. */
export function isExternalBlocker(reasonOrItem) {
  const text = typeof reasonOrItem === "string"
    ? reasonOrItem
    : blockedReasonOf(reasonOrItem || {});
  if (!text) return false;
  if (EXTERNAL_BLOCKER.test(text)) return true;
  return EXTERNAL_WAIT_SUBJECT.test(text) && !EXTERNAL_WAIT_NEGATED.test(text) && hasPositiveWaitEvidence(text);
}

/** Items that still need work. `blocked` stays open unless its reason is a real external blocker. */
export function openTodos(items) {
  if (!Array.isArray(items)) return [];
  return items.filter((item) => {
    if (!item || typeof item !== "object") return false;
    const status = String(item.status || "").trim().toLowerCase();
    if (DONE_STATUS.has(status)) return false;
    return !(status === "blocked" && isExternalBlocker(blockedReasonOf(item)));
  });
}

/**
 * Words being cited or shown are not the reply's own report: code blocks (also one still open at the end), `code`,
 * blockquotes and quoted spans.
 */
const CODE_BLOCKS = [
  /(?<=^|\n)[ \t>]*(?:(?:[-*+]|\d+[.)])[ \t]+)?(`{3,})[^`\n]*(?:\n[\s\S]*?)??(?:\n[ \t>]*\1`*[ \t]*(?=\n|$)|$)/g,
  /(?<=^|\n)[ \t>]*(?:(?:[-*+]|\d+[.)])[ \t]+)?(~{3,})[^\n]*(?:\n[\s\S]*?)??(?:\n[ \t>]*\1~*[ \t]*(?=\n|$)|$)/g,
];
const QUOTED = [
  /<(pre|code)\b[^>\n]*>[\s\S]{0,4000}?<\/\1>/gi,
  /(?<!`)(`+)(?!`)[^\n]*?(?<!`)\1(?!`)/g,
  /(?<=^|\n)[ \t]*>[^\n]*/g,
  /"[^"\n]{0,200}"|“[^”\n]{0,200}”|«[^»\n]{0,200}»|‘(?:[^’\n]|(?<=\w)’(?=\w)){0,200}’(?!\w)/g,
];
const SINGLE_QUOTED = /(?<![\w'])'(?=\S)(?:[^'\n]|(?<=\w)'(?=\w)){1,200}(?<=\S)'(?![\w'])/g;

const INLINE_CODE_SPAN = /(?<!`)(`+)(?!`)([^\n]*?)(?<!`)\1(?!`)/g;
const TEST_OR_BUILD_CMD = /\b(?:npm|pnpm|yarn|bun|npx|node|vitest|jest|mocha|pytest|cargo|go|make|tsc|eslint|lint|typecheck|test|tests|build|ci|verify|check)\b/i;
const INTENTIONAL_FAIL_BEFORE = /\b(?:recognize|recognizing|count|counting|accept|accepting|allow|allowing|pass|passing|succeed|succeeding|exit|exiting|return|returning|treat|treating|keep|keeping)\b/i;
const INTENTIONAL_FAIL_NONZERO_BEFORE = /\b(?:updated|changed|fixed|patched|modified|adjusted|added|recognize|recognizing|count|counting|handle|handling|exit|exiting|return|returning|accept|accepting|allow|allowing|pass|passing|succeed|succeeding|treat|treating|keep|keeping)\b/i;
const INTENTIONAL_FAIL_NONZERO_AFTER = /^[ \t,]+(?:non-?zero\b|with[ \t]+(?:exit|non-?zero)\b|on[ \t]+(?:real|actual|genuine|invalid|bad|malformed|unexpected|error|crash))/i;
const INTENTIONAL_FAIL_CODE_AFTER = /^[ \t,]+__CODE_DATA__\b/i;
// Strip markdown emphasis without erasing line-leading list bullets ("* item")
const INLINE_EMPHASIS = /(?<!^[ \t]*)(?<!\n[ \t]*)\*+|__+/g;

/** The reply's own words, for the wording checks: no citations or code, no emphasis marks, plain apostrophes. */
function ownWords(text, { codePlaceholder = " " } = {}) {
  let out = String(text || "");
  // Blocks first, on the whole reply: cutting a long one inside a block would turn code into prose and prose into code.
  for (const pattern of CODE_BLOCKS) out = out.replace(pattern, " ");
  if (out.length > SCAN_LIMIT) out = out.slice(-SCAN_LIMIT);
  if (codePlaceholder !== " ") {
    out = out.replace(INLINE_CODE_SPAN, (_m, _ticks, inner) => (
      TEST_OR_BUILD_CMD.test(inner) ? " __CODE_CMD__ " : " __CODE_DATA__ "
    ));
  }
  for (const pattern of QUOTED) out = out.replace(pattern, " ");
  const stripped = plainApostrophes(out).replace(SINGLE_QUOTED, " ");
  return codePlaceholder === " "
    ? stripped.replace(INLINE_EMPHASIS, "")
    : stripped.replace(/(?<!^[ \t]*)(?<!\n[ \t]*)\*+/g, "");
}

/** The sentence around a match. */
function sentenceAt(text, start, end) {
  const before = /[^.!?\n]*$/.exec(text.slice(Math.max(0, start - 300), start))[0];
  const after = /^[^.!?\n]*/.exec(text.slice(end, end + 300))[0];
  return before + text.slice(start, end) + after;
}

/**
 * Narrow exclusion for intentional error-preservation clauses like
 * "updated X to recognize Y while still failing `0 pages read`" or "(while still failing non-zero on real crashes)".
 * Does NOT exempt unresolved failures ("the tests are still failing", "updated the parser while still failing `npm test`").
 */
function isIntentionalFailureClause(textWithPlaceholders, occurrenceIndex) {
  const re = /\bwhile[ \t]+still[ \t]+failing\b/gi;
  const matches = [...textWithPlaceholders.matchAll(re)];
  const m = matches[occurrenceIndex];
  if (!m) return false;
  const before = /[^.!?\n]*$/.exec(textWithPlaceholders.slice(Math.max(0, m.index - 240), m.index))[0];
  const after = textWithPlaceholders.slice(m.index + m[0].length, m.index + m[0].length + 120);
  if (INTENTIONAL_FAIL_NONZERO_BEFORE.test(before) && INTENTIONAL_FAIL_NONZERO_AFTER.test(after)) return true;
  if (INTENTIONAL_FAIL_BEFORE.test(before) && INTENTIONAL_FAIL_CODE_AFTER.test(after)) return true;
  return false;
}

export function openWorkPhrases(text) {
  const found = [];
  if (!text) return found;
  const scan = ownWords(text);
  let scanWithCode = null;
  for (const pattern of OPEN_WORK) {
    for (const match of scan.matchAll(pattern)) {
      const end = match.index + match[0].length;
      if (DENIED.test(scan.slice(Math.max(0, match.index - 100), match.index))) continue;
      if (LEFT_OUT.test(sentenceAt(scan, match.index, end))) continue;
      if (match[0].trim().toLowerCase() === "still failing") {
        const beforeMatch = scan.slice(Math.max(0, match.index - 16), match.index);
        if (/\bwhile[ \t]+$/i.test(beforeMatch)) {
          if (scanWithCode === null) scanWithCode = ownWords(text, { codePlaceholder: " __CODE__ " });
          const occIdx = [...scan.slice(0, match.index).matchAll(/\bwhile[ \t]+still[ \t]+failing\b/gi)].length;
          if (isIntentionalFailureClause(scanWithCode, occIdx)) continue;
        }
      }
      found.push(match[0].trim());
      break;
    }
  }
  return found;
}

/** The reply asks the operator for something only they can give (a code, a credential, an approval). */
const ASKS_OPERATOR = /\b(?:you|your|operator|waiting|awaiting|blocked (?:on|by)|please (?:send|provide|enter|paste|share|give|approve|confirm|log|sign))\b/i;
function asksForBlocker(text) {
  return ownWords(text).split(/(?<=[.!?])\s+|\n+/).some((sentence) => EXTERNAL_BLOCKER.test(sentence) && ASKS_OPERATOR.test(sentence));
}

/** Tools whose calls and results carry the plan; another tool's `details.items` is its own business. */
const TODO_TOOL = /^(?:.*__)?(?:todos?|todo[_-]?(?:write|read|list|update)|(?:write|update|set|manage)[_-]?todos?(?:[_-]?list)?)$/i;
export function isTodoTool(name) {
  return TODO_TOOL.test(String(name || ""));
}

function normalizeTodoItem(item) {
  if (typeof item === "string") return { content: item, status: "pending" };
  if (!item || typeof item !== "object") return null;
  const finished = item.done === true || item.completed === true; // a checkbox list instead of a status
  return {
    content: String(item.content ?? item.text ?? item.title ?? ""),
    status: String(item.status ?? item.state ?? (finished ? "completed" : "")),
    ...(typeof item.reason === "string" ? { reason: item.reason } : {}),
    ...(typeof item.blockedReason === "string" ? { blockedReason: item.blockedReason } : {}),
  };
}

/** Normalize a todo list (items may use content/text/title and status/state); undefined when not a list. */
export function normalizeTodos(items) {
  if (!Array.isArray(items)) return undefined;
  const out = [];
  for (const item of items) {
    const normalized = normalizeTodoItem(item);
    if (normalized) out.push(normalized);
  }
  return out;
}

/** Flatten a todo tool's `state.phases` into items; undefined when the value is not a phase list. */
export function todosOfPhases(phases) {
  if (!Array.isArray(phases)) return undefined;
  const items = [];
  for (const phase of phases) {
    if (!phase || !Array.isArray(phase.items)) continue;
    for (const item of phase.items) {
      const normalized = normalizeTodoItem(item);
      if (normalized) items.push(normalized);
    }
  }
  return items;
}

/**
 * Todos carried by a custom `todo` tool result's `details`: `details.state.phases`,
 * `details.phases`, `details.todos`, `details.state.todos`, or `details.items`.
 * Undefined when the details carry no todo list.
 */
export function todosOfDetails(details) {
  if (!details || typeof details !== "object") return undefined;
  if (Array.isArray(details)) return normalizeTodos(details);
  const fromPhases = todosOfPhases(details.state?.phases) ?? todosOfPhases(details.phases);
  if (fromPhases) return fromPhases;
  return normalizeTodos(details.todos)
    ?? normalizeTodos(details.state?.todos)
    ?? normalizeTodos(details.items);
}

/**
 * A provider/CLI failure printed as ordinary reply text: a `⚠` or `Error:` banner at the start of a reply that used
 * zero tokens. Provider-neutral: only the shape counts, never a model or a vendor name. A reply with unknown usage
 * is not one, and since some providers report zero instead of unknown, wording an agent uses itself
 * ("Failed to ...") is not one either.
 */
const PROVIDER_BANNER = /^(?:⚠|error:)/i;
/** Explicit API/gRPC status-code banner (e.g. `⚠ INVALID_ARGUMENT (code 400): ...`): an error whatever the usage. */
const EXPLICIT_PROVIDER_BANNER = /^⚠️?\s*([A-Z][A-Z0-9_]+)\s*\(code\s+(\d+)\)(?=:|[ \t]|\r?\n|$)/;
const EXPLICIT_BANNER_ANYWHERE = /(?:^|\n)⚠️?\s*([A-Z][A-Z0-9_]+)\s*\(code\s+(\d+)\)(?=:|[ \t]|\r?\n|$)/g;
const NON_ERROR_STATUS_NAME = /^(?:OK|SUCCESS|INFO|NOTE|NOTICE|WARNING)$/i;
const isFailureStatusBanner = (name, code) =>
  !NON_ERROR_STATUS_NAME.test(String(name || "")) && ((code >= 400 && code < 600) || (code >= 1 && code <= 16));
export function isProviderErrorBanner(text, usageTokens) {
  const trimmed = (text ?? "").trim();
  if (trimmed.includes("⚠")) {
    const own = ownWords(trimmed).trim();
    EXPLICIT_BANNER_ANYWHERE.lastIndex = 0;
    let m;
    while ((m = EXPLICIT_BANNER_ANYWHERE.exec(own)) !== null) {
      if (isFailureStatusBanner(m[1], Number(m[2]))) return true;
    }
    const startMatch = EXPLICIT_PROVIDER_BANNER.exec(trimmed);
    if (startMatch && !isFailureStatusBanner(startMatch[1], Number(startMatch[2]))) return false;
  }
  if (usageTokens !== 0) return false;
  return PROVIDER_BANNER.test(trimmed);
}

/**
 * The turn ended in an error, an abort, a refusal or a provider banner instead of an answer: the guard must never push
 * on it, because the model never got to speak. Unknown fields (undefined) never count as an error.
 */
export function isErrorTurn(turn) {
  if (!turn || typeof turn !== "object") return false;
  if (turn.assistantError === true) return true;
  if (turn.errorMessage && String(turn.errorMessage).trim()) return true;
  if (NO_ANSWER_STOP.has(String(turn.lastStopReason ?? "").toLowerCase())) return true;
  return isProviderErrorBanner(turn.finalText ?? turn.text ?? "", turn.usageTokens);
}

/**
 * Largest token count in a harness usage record, 0 only when all are 0: `{ input, output, cacheRead, cacheWrite,
 * totalTokens }` or `{ input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens }`.
 * Undefined when omitted.
 */
export function usageTokensOf(usage) {
  if (!usage || typeof usage !== "object") return undefined;
  const keys = ["totalTokens", "input", "output", "cacheRead", "cacheWrite", "input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"];
  let max = 0;
  let seen = false;
  for (const key of keys) {
    const value = usage[key];
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    seen = true;
    max = Math.max(max, value);
  }
  return seen ? max : undefined;
}

/**
 * Decide whether the turn may end. `continuations` counts how often the guard already pushed this operator
 * request on; at `maxPushes` the turn ends anyway (no endless loop) and the agent must name the real blocker.
 */
export function finishVerdict(opts) {
  const o = opts || {};
  const continuations = o.continuations ?? o.pushes ?? 0;
  const maxPushes = o.maxPushes ?? FINISH_GUARD_DEFAULT_MAX_PUSHES;
  if (continuations >= maxPushes) return { block: false, reason: "push cap reached" };
  if (isErrorTurn(o)) return { block: false, reason: "the turn ended in an error, not an answer" };
  const reply = o.finalText ?? o.text ?? "";
  const request = o.lastUserText ?? o.userText ?? o.operatorText ?? "";
  const open = openTodos(o.todos || []);
  let phrases = openWorkPhrases(reply);
  if (phrases.length && OPERATOR_NO_SHIP.test(plainApostrophes(operatorText(request)))) {
    phrases = phrases.filter((phrase) => !SHIP_PHRASE.test(phrase));
  }
  if (!open.length && !phrases.length) return { block: false, reason: "nothing open" };
  if (isOperatorStop(request)) return { block: false, reason: "operator asked to stop or only answer" };
  // A push asks for "exactly that one thing"; a reply that does so must not be pushed for saying it.
  if (continuations > 0 && !open.length && asksForBlocker(reply)) return { block: false, reason: "waiting on an external blocker" };
  const lines = [`${FINISH_GUARD_MARK}: ${o.message || FINISH_GUARD_DEFAULT_MESSAGE}`];
  if (open.length) {
    lines.push("Open todo items:");
    for (const item of open.slice(0, MAX_LISTED)) {
      const why = blockedReasonOf(item);
      lines.push(`- [${item.status}] ${oneLine(item.content)}${why ? ` (blocked: ${oneLine(why)})` : ""}`);
    }
    if (open.length > MAX_LISTED) lines.push(`- ... and ${open.length - MAX_LISTED} more`);
    lines.push("A 'blocked' item counts as open unless its reason is a real external blocker (2FA, credential, payment/spend approval, legal sign-off, or an explicit external rate-limit/quota/cooldown/detached wait with retry-at, ETA, or PID).");
    lines.push("Update completed items with todo (op: done|start|block|drop|view).");
  }
  if (phrases.length) {
    lines.push(`Your reply reports unfinished work instead of doing it: ${phrases.map((phrase) => `"${oneLine(phrase)}"`).join(", ")}.`);
    // A push must never read as permission to publish or deploy something the operator kept back.
    lines.push("Never do what the operator ruled out or did not ask for: if only that is left, say so and end.");
  }
  return { block: true, reason: lines.join("\n") };
}

const OFF_VALUES = new Set(["0", "false", "off", "no"]);
/** `false`, `0`, or one of the words for it (what `gauss config set finishGuard off` stores). */
const isOff = (value) => value != null && typeof value !== "object" && OFF_VALUES.has(String(value).trim().toLowerCase());

function isEnvLike(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value)
    && (GAUSS_FINISH_GUARD in value || "PATH" in value) && !("enabled" in value) && !("maxPushes" in value) && !("finishGuard" in value));
}

/**
 * Operator settings, on by default. Accepts (in any combination):
 * - a boolean, an off word or `{ enabled, maxPushes, message }` object (the constructor / config value),
 * - a settings object wrapping it under `finishGuard`,
 * - a path to a JSON file holding `finishGuard` (missing/malformed keeps the defaults),
 * - an env object as the first or second argument.
 * `GAUSS_FINISH_GUARD=0|false|off|no` turns it off whatever the other inputs say.
 */
export function finishGuardSettings(input, envOrOpts) {
  const settings = { enabled: true, maxPushes: FINISH_GUARD_DEFAULT_MAX_PUSHES, message: FINISH_GUARD_DEFAULT_MESSAGE };
  let env = process.env;
  let raw = input;
  if (envOrOpts && typeof envOrOpts === "object") {
    env = envOrOpts.env && typeof envOrOpts.env === "object" ? envOrOpts.env : envOrOpts;
  }
  if (isEnvLike(raw)) {
    env = raw;
    raw = undefined;
  }
  if (isOff(raw)) raw = false;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(readFileSync(raw, "utf8"))?.finishGuard;
    } catch {
      raw = undefined; // Missing or malformed settings keep the defaults.
    }
  }
  if (raw && typeof raw === "object" && "finishGuard" in raw) raw = raw.finishGuard;
  if (isOff(raw)) settings.enabled = false;
  else if (raw && typeof raw === "object") {
    if (raw.enabled === false) settings.enabled = false;
    if (Number.isInteger(raw.maxPushes) && raw.maxPushes >= 0) settings.maxPushes = Math.min(raw.maxPushes, MAX_PUSH_CAP);
    if (typeof raw.message === "string" && raw.message.trim()) settings.message = raw.message.trim().slice(0, MAX_MESSAGE);
  }
  if (isOff(env?.[GAUSS_FINISH_GUARD])) settings.enabled = false;
  return settings;
}
