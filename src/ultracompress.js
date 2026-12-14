import {
  appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { headChars } from "./text.js";
import { estimateMessageChars } from "./transcript.js";
import { toolText } from "./providers/content.js";

/**
 * Built-in UltraCompress engine for Gauss:
 * - Deterministic VCC semantic brief (zero LLM calls, zero runtime deps, sub-millisecond).
 * - Cross-harness tool classification (`bash`, `edit`, `write`, `read`, `patch`, etc.) plus
 *   conservative shell-command file/commit extraction for Gauss's bash-first loop.
 * - Bounded iterative merge across repeated compactions (sticky sections dedup and keep newest;
 *   volatile outstanding state replaces; chronological transcript rolls within budget).
 * - Lossless pre-compaction JSONL archive (owner-only, size-bounded) + BM25 recall with
 *   rarest-term centered excerpts.
 */

export const ULTRACOMPRESS_MARK = "[compacted: UltraCompress";
export const ARCHIVE_FILENAME = "ultracompress-archive.jsonl";
export const DEFAULT_ARCHIVE_MAX_BYTES = 32 * 1024 * 1024; // 32 MiB bounded local storage

const FOLD_MARK = "[compacted:";
const REQUEST_MARK = "[earlier user message]\n";

const MAX_GOAL = 6;
const MAX_FILES_MODIFIED = 32;
const MAX_FILES_CREATED = 16;
const MAX_FILES_READ = 16;
const MAX_COMMITS = 12;
const MAX_PREFERENCES = 8;
const MAX_KEY_FACTS = 16;
const MAX_OUTSTANDING = 6;
const MAX_FACTS_PER_RESULT = 4;

// Diagnostic scanning stays O(1) per tool result even on megabyte dumps.
const FACT_SCAN_CHARS = 32 * 1024;
const FACT_HEAD_CHARS = FACT_SCAN_CHARS / 2;
const FACT_TAIL_CHARS = FACT_SCAN_CHARS - FACT_HEAD_CHARS;
const FACT_LINE_MAX = 240;

const BM25_K1 = 1.2;
const BM25_B = 0.75;

const EDIT_TOOLS = new Set([
  "edit", "multiedit", "multi_edit", "notebookedit", "patch", "apply_patch",
  "str_replace", "str_replace_editor", "str_replace_based_edit_tool", "edit_file", "replace",
]);
const WRITE_TOOLS = new Set(["write", "write_file", "create_file", "create"]);
const READ_TOOLS = new Set(["read", "read_file", "view", "view_file", "cat", "readfile", "read_file_content"]);
const SHELL_TOOLS = new Set([
  "bash", "shell", "terminal", "execute", "exec", "run_command", "run_terminal_cmd", "execute_command", "powershell",
]);

function toolKind(name) {
  const n = String(name || "").trim().toLowerCase();
  if (EDIT_TOOLS.has(n)) return "edit";
  if (WRITE_TOOLS.has(n)) return "write";
  if (READ_TOOLS.has(n)) return "read";
  if (SHELL_TOOLS.has(n)) return "shell";
  return "other";
}

function oneLine(text, max = 180) {
  return headChars(String(text ?? "").replace(/\s+/g, " ").trim(), max);
}

/** Insert or refresh `item` so the list stays ordered oldest-to-newest touch. */
function touch(list, item) {
  const val = String(item || "").trim();
  if (!val) return;
  const idx = list.indexOf(val);
  if (idx >= 0) list.splice(idx, 1);
  list.push(val);
}

function touchCaseInsensitive(list, item) {
  const val = String(item || "").trim();
  if (!val) return;
  const key = val.toLowerCase();
  const idx = list.findIndex((x) => x.toLowerCase() === key);
  if (idx >= 0) list.splice(idx, 1);
  list.push(val);
}

function keepNewest(list, max) {
  if (list.length > max) list.splice(0, list.length - max);
}

function messageTexts(msg) {
  if (!msg) return [];
  if (typeof msg.content === "string") return msg.content ? [msg.content] : [];
  if (!Array.isArray(msg.content)) return [];
  const out = [];
  for (const p of msg.content) {
    if (p?.type === "text" && typeof p.text === "string" && p.text) out.push(p.text);
  }
  return out;
}

function stripEnvHeader(text) {
  return String(text || "").replace(/^\s*\[env\b[^\n]*\][^\S\n]*\n?/, "").trim();
}

function cleanPathToken(raw) {
  if (!raw) return "";
  let p = String(raw).trim().replace(/^['"`(]+|['"`),;]+$/g, "");
  if (!p || p.length > 220) return "";
  if (p.startsWith("-") || p.startsWith("$") || p.startsWith("http://") || p.startsWith("https://")) return "";
  if (p === "/dev/null" || p === "." || p === ".." || p.startsWith("/dev/") || p.startsWith("/proc/")) return "";
  if (/[*?<>{}|&`\\]/.test(p)) return "";
  // Must look like a file path (contains / or a file extension)
  if (!p.includes("/") && !/\.[a-zA-Z0-9]{1,8}$/.test(p)) return "";
  return p;
}

function extractShellPaths(cmd, sections) {
  const s = String(cmd || "");
  if (!s) return;
  // Redirections & tees -> created/modified
  const writePatterns = [
    /(?:^|[;&|\n])\s*(?:cat|printf|echo)\b[^\n|;&]*?>>?\s*([^\s;&|<>'"]+|'[^']+'|"[^"]+")/g,
    /\btee\s+(?:-[a-zA-Z]+\s+)*([^\s;&|<>'"]+|'[^']+'|"[^"]+")/g,
    /\btouch\s+([^\s;&|<>'"]+|'[^']+'|"[^"]+")/g,
  ];
  for (const rx of writePatterns) {
    for (const m of s.matchAll(rx)) {
      const p = cleanPathToken(m[1]);
      if (p) touch(sections.filesModified, p);
    }
  }
  // In-place edits
  for (const m of s.matchAll(/\bsed\s+(?:-[a-zA-Z]*i[^\s]*\s+)(?:'[^']*'|"[^"]*"|\S+)\s+([^\s;&|<>'"]+|'[^']+'|"[^"]+")/g)) {
    const p = cleanPathToken(m[1]);
    if (p) touch(sections.filesModified, p);
  }
  // git add <paths>
  for (const m of s.matchAll(/\bgit\s+add\s+([^\n;&|]+)/g)) {
    for (const tok of m[1].trim().split(/\s+/)) {
      const p = cleanPathToken(tok);
      if (p) touch(sections.filesModified, p);
    }
  }
  // Read commands (only when simple single-file reads)
  for (const m of s.matchAll(/(?:^|[;&|\n])\s*(?:cat|head|tail|less|bat)\s+(?:-[a-zA-Z0-9]+\s+(?:\d+\s+)?)*([^\s;&|<>'"]+|'[^']+'|"[^"]+")/g)) {
    // Skip if redirected for writing (cat > file)
    if (m[0].includes(">")) continue;
    const p = cleanPathToken(m[1]);
    if (p) touch(sections.filesRead, p);
  }
}

const COMMIT_OUT_RX = /^\[([A-Za-z0-9_./-]+(?:\s+\([^)]+\))?)\s+([0-9a-f]{7,40})\]\s+(.+)$/gm;
const FACT_RX = /\b(?:TypeError|SyntaxError|ReferenceError|RangeError|URIError|EvalError|AssertionError|AggregateError|Error|Exception|Panic|PANIC|FATAL|Fatal|ENOENT|EACCES|EPERM|ECONNREFUSED|EADDRINUSE|ETIMEDOUT|ERR_[A-Z0-9_]+|FAIL(?:ED)?|exit(?:ed)?\s+(?:with\s+)?code\s+[1-9]\d*|status\s+(?:4\d\d|5\d\d))\b|(?:^|\s)(?:error|fatal|panic)\s*:/i;
const PREFERENCE_RX = /\b(?:never|always|don'?t|do not|must(?: not)?|only touch|keep .* (?:neutral|clean|minimal|backward)|do not break)\b/i;

function scanDiagnosticFacts(text, isError) {
  const s = String(text || "");
  if (!s) return [];
  const slice = s.length > FACT_SCAN_CHARS
    ? `${s.slice(0, FACT_HEAD_CHARS)}\n${s.slice(-FACT_TAIL_CHARS)}`
    : s;
  const facts = [];
  const seen = new Set();
  for (const rawLine of slice.split("\n")) {
    if (rawLine.length > FACT_LINE_MAX) continue;
    const line = rawLine.trim();
    if (!line || line.length < 6) continue;
    if (line.startsWith("[meter ") || line.startsWith("[compacted:") || line.startsWith("at ")) continue;
    if (!FACT_RX.test(line)) continue;
    const norm = oneLine(line, 180);
    const key = norm.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    facts.push(norm);
    if (facts.length >= MAX_FACTS_PER_RESULT) break;
  }
  if (facts.length === 0 && isError) {
    const first = slice.split("\n").find((l) => l.trim() && l.length <= FACT_LINE_MAX && !l.startsWith("[meter "));
    if (first) facts.push(oneLine(first, 180));
  }
  return facts;
}

function scanCommits(text, commits) {
  const s = String(text || "");
  if (!s || !s.includes("[") || !s.includes("]")) return;
  const slice = s.length > FACT_SCAN_CHARS ? s.slice(-FACT_SCAN_CHARS) : s;
  for (const m of slice.matchAll(COMMIT_OUT_RX)) {
    const sha = m[2].slice(0, 10);
    const subject = oneLine(m[3], 120);
    if (subject) touchCaseInsensitive(commits, `${sha} ${subject}`);
  }
}

/**
 * Parse a previously rendered UltraCompress VCC brief structurally so repeated
 * compactions merge sticky sections without string-splicing drift.
 */
export function parsePreviousVccBrief(text) {
  const s = String(text || "");
  if (!s.includes("[Files And Changes]") && !s.includes("[Session Goal]") && !s.includes("[Key Facts]") && !s.includes("[Commits]") && !s.includes(ULTRACOMPRESS_MARK)) {
    return null;
  }
  const ps = {
    goal: [],
    filesModified: [],
    filesCreated: [],
    filesRead: [],
    commits: [],
    preferences: [],
    keyFacts: [],
  };
  let current = "";
  for (const raw of s.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("---")) continue;
    if (line.startsWith("[") && line.endsWith("]") && !line.startsWith(FOLD_MARK)) {
      current = line.slice(1, -1);
      continue;
    }
    const item = line.startsWith("- ") ? line.slice(2).trim() : line;
    if (!item) continue;
    switch (current) {
      case "Session Goal": ps.goal.push(item); break;
      case "Files And Changes":
        if (item.startsWith("Modified: ")) ps.filesModified.push(item.slice("Modified: ".length).trim());
        else if (item.startsWith("Created: ")) ps.filesCreated.push(item.slice("Created: ".length).trim());
        else if (item.startsWith("Read: ")) ps.filesRead.push(item.slice("Read: ".length).trim());
        break;
      case "Commits": ps.commits.push(item); break;
      case "User Preferences": ps.preferences.push(item); break;
      case "Key Facts": ps.keyFacts.push(item); break;
      default: break;
    }
  }
  const total = ps.goal.length + ps.filesModified.length + ps.filesCreated.length
    + ps.filesRead.length + ps.commits.length + ps.preferences.length + ps.keyFacts.length;
  return total > 0 ? ps : null;
}

/** Merge a parsed previous VCC brief with newly extracted sections under bounded caps. */
export function mergeVccSections(prev, next) {
  const out = {
    goal: [],
    filesModified: [],
    filesCreated: [],
    filesRead: [],
    commits: [],
    preferences: [],
    keyFacts: [],
    outstanding: [...(next?.outstanding || [])],
  };
  const mergeList = (a, b, target, ci = false) => {
    for (const item of [...(a || []), ...(b || [])]) {
      if (ci) touchCaseInsensitive(target, item);
      else touch(target, item);
    }
  };
  mergeList(prev?.goal, next?.goal, out.goal, true);
  mergeList(prev?.filesModified, next?.filesModified, out.filesModified, false);
  mergeList(prev?.filesCreated, next?.filesCreated, out.filesCreated, false);
  mergeList(prev?.filesRead, next?.filesRead, out.filesRead, false);
  mergeList(prev?.commits, next?.commits, out.commits, true);
  mergeList(prev?.preferences, next?.preferences, out.preferences, true);
  mergeList(prev?.keyFacts, next?.keyFacts, out.keyFacts, true);

  // Drop read entries that were later modified/created to avoid redundancy.
  const written = new Set([...out.filesModified, ...out.filesCreated]);
  out.filesRead = out.filesRead.filter((p) => !written.has(p));

  keepNewest(out.goal, MAX_GOAL);
  keepNewest(out.filesModified, MAX_FILES_MODIFIED);
  keepNewest(out.filesCreated, MAX_FILES_CREATED);
  keepNewest(out.filesRead, MAX_FILES_READ);
  keepNewest(out.commits, MAX_COMMITS);
  keepNewest(out.preferences, MAX_PREFERENCES);
  keepNewest(out.keyFacts, MAX_KEY_FACTS);
  keepNewest(out.outstanding, MAX_OUTSTANDING);
  return out;
}

/** Extract deterministic VCC semantic sections from a message slice. */
export function extractVccSections(messages, { skipUserTexts = null } = {}) {
  const sections = {
    goal: [],
    filesModified: [],
    filesCreated: [],
    filesRead: [],
    commits: [],
    preferences: [],
    keyFacts: [],
    outstanding: [],
  };
  const skipSet = skipUserTexts instanceof Set ? skipUserTexts : null;
  const tailStart = Math.max(0, (messages?.length || 0) - 8);

  for (let i = 0; i < (messages?.length || 0); i += 1) {
    const m = messages[i];
    if (!m) continue;

    if (m.role === "user") {
      for (const raw of messageTexts(m)) {
        const text = stripEnvHeader(raw);
        if (!text || text.startsWith(FOLD_MARK) || text.startsWith("[harness]")) continue;
        const clean = text.startsWith(REQUEST_MARK) ? text.slice(REQUEST_MARK.length).trim() : text;
        if (!clean) continue;
        // Avoid duplicating requests that are already carried verbatim in `[earlier user message]`
        if (skipSet && skipSet.has(clean)) continue;
        const first = oneLine(clean.split("\n")[0], 160);
        if (first && sections.goal.length < MAX_GOAL) touchCaseInsensitive(sections.goal, first);
        for (const ln of clean.split("\n")) {
          if (ln.length <= 200 && PREFERENCE_RX.test(ln)) {
            touchCaseInsensitive(sections.preferences, oneLine(ln, 160));
          }
        }
      }
      continue;
    }

    if (m.role === "assistant" && Array.isArray(m.content)) {
      for (const b of m.content) {
        if (b?.type !== "tool_use") continue;
        const kind = toolKind(b.name);
        const inp = b.input && typeof b.input === "object" ? b.input : {};
        const pathArg = cleanPathToken(inp.file_path || inp.path || inp.file || inp.target_file || inp.filename);
        if (kind === "edit" && pathArg) touch(sections.filesModified, pathArg);
        else if (kind === "write" && pathArg) touch(sections.filesCreated, pathArg);
        else if (kind === "read" && pathArg) touch(sections.filesRead, pathArg);
        else if (kind === "shell" && inp.command) {
          extractShellPaths(inp.command, sections);
          const commitMatch = /\bgit\s+commit\b[^;\n]*?-m\s+(?:"([^"]{2,120})"|'([^']{2,120})')/.exec(String(inp.command));
          if (commitMatch) {
            const subj = oneLine(commitMatch[1] || commitMatch[2], 120);
            if (subj) touchCaseInsensitive(sections.commits, subj);
          }
        }
      }
      continue;
    }

    if (m.role === "tool") {
      const content = typeof m.content === "string" ? m.content : messageTexts(m).join("\n");
      if (!content || content.startsWith(FOLD_MARK)) continue;
      scanCommits(content, sections.commits);
      const facts = scanDiagnosticFacts(content, Boolean(m.is_error));
      for (const f of facts) {
        touchCaseInsensitive(sections.keyFacts, f);
        if (i >= tailStart && m.is_error) touchCaseInsensitive(sections.outstanding, f);
      }
    }
  }

  const written = new Set([...sections.filesModified, ...sections.filesCreated]);
  sections.filesRead = sections.filesRead.filter((p) => !written.has(p));
  keepNewest(sections.goal, MAX_GOAL);
  keepNewest(sections.filesModified, MAX_FILES_MODIFIED);
  keepNewest(sections.filesCreated, MAX_FILES_CREATED);
  keepNewest(sections.filesRead, MAX_FILES_READ);
  keepNewest(sections.commits, MAX_COMMITS);
  keepNewest(sections.preferences, MAX_PREFERENCES);
  keepNewest(sections.keyFacts, MAX_KEY_FACTS);
  keepNewest(sections.outstanding, MAX_OUTSTANDING);
  return sections;
}

/** Build rolling chronological transcript lines with `#N` tool call/result refs. */
export function buildVccTranscript(messages, { maxLines = 40, maxLineChars = 140, skipUserTexts = null } = {}) {
  const skipSet = skipUserTexts instanceof Set ? skipUserTexts : null;
  const entries = [];
  const callIndex = new Map();
  let refNo = 0;

  for (const m of messages || []) {
    if (!m) continue;
    if (m.role === "user") {
      for (const raw of messageTexts(m)) {
        const text = stripEnvHeader(raw);
        if (!text || text.startsWith(FOLD_MARK) || text.startsWith("[harness]")) continue;
        const clean = text.startsWith(REQUEST_MARK) ? text.slice(REQUEST_MARK.length).trim() : text;
        if (!clean || (skipSet && skipSet.has(clean))) continue;
        entries.push(`[user] ${oneLine(clean, maxLineChars)}`);
      }
    } else if (m.role === "assistant") {
      const parts = Array.isArray(m.content) ? m.content : typeof m.content === "string" ? [{ type: "text", text: m.content }] : [];
      for (const b of parts) {
        if (b?.type === "text" && b.text && b.text.trim()) {
          entries.push(`[assistant] ${oneLine(b.text, maxLineChars)}`);
        } else if (b?.type === "tool_use") {
          refNo += 1;
          const ref = `#${refNo}`;
          const inp = b.input && typeof b.input === "object" ? b.input : {};
          const detail = inp.command
            ? oneLine(String(inp.command).split("\n", 1)[0], 80)
            : inp.file_path || inp.path
              ? oneLine(inp.file_path || inp.path, 80)
              : oneLine(JSON.stringify(inp), 60);
          const idx = entries.length;
          entries.push(`${ref} ${b.name || "tool"}: ${detail}`);
          if (b.id) callIndex.set(b.id, idx);
        }
      }
    } else if (m.role === "tool") {
      const idx = m.tool_use_id ? callIndex.get(m.tool_use_id) : undefined;
      if (idx !== undefined) {
        const status = m.is_error ? "error" : "ok";
        const content = typeof m.content === "string" ? m.content : "";
        const errSnippet = m.is_error && content && !content.startsWith(FOLD_MARK)
          ? `: ${oneLine(content.split("\n")[0], 60)}`
          : "";
        entries[idx] = headChars(`${entries[idx]} -> ${status}${errSnippet}`, maxLineChars);
      }
    }
  }

  const total = entries.length;
  const kept = total > maxLines ? entries.slice(-maxLines) : entries;
  return { lines: kept, omitted: total - kept.length, total };
}

function renderSections(sections, transcriptLines, { header, recallHint = false } = {}) {
  const blocks = [];
  if (header) blocks.push(header);
  if (sections.goal.length) {
    blocks.push(`[Session Goal]\n${sections.goal.map((g) => `- ${g}`).join("\n")}`);
  }
  const fileLines = [
    ...sections.filesModified.map((f) => `- Modified: ${f}`),
    ...sections.filesCreated.map((f) => `- Created: ${f}`),
    ...sections.filesRead.map((f) => `- Read: ${f}`),
  ];
  if (fileLines.length) blocks.push(`[Files And Changes]\n${fileLines.join("\n")}`);
  if (sections.commits.length) {
    blocks.push(`[Commits]\n${sections.commits.map((c) => `- ${c}`).join("\n")}`);
  }
  if (sections.preferences.length) {
    blocks.push(`[User Preferences]\n${sections.preferences.map((p) => `- ${p}`).join("\n")}`);
  }
  if (sections.keyFacts.length) {
    blocks.push(`[Key Facts]\n${sections.keyFacts.map((f) => `- ${f}`).join("\n")}`);
  }
  if (sections.outstanding.length) {
    blocks.push(`[Outstanding Context]\n${sections.outstanding.map((o) => `- ${o}`).join("\n")}`);
  }
  if (transcriptLines.length) {
    blocks.push(`[Transcript]\n${transcriptLines.join("\n")}`);
  }
  if (recallHint) {
    blocks.push(`Recall folded history: gauss ctx recall "<query>"`);
  }
  return blocks.join("\n\n");
}

/**
 * Build a budget-bounded deterministic UltraCompress VCC brief for `droppedMessages`.
 * Automatically merges any previous VCC brief found inside `droppedMessages`, keeps
 * newest transcript lines when trimming to `maxChars`, and stays surrogate-safe.
 */
export function buildVccBrief(droppedMessages, {
  maxChars = 4000,
  recallHint = false,
  skipUserTexts = null,
} = {}) {
  let prev = null;
  for (const m of droppedMessages || []) {
    if (m?.role !== "user") continue;
    for (const t of messageTexts(m)) {
      const parsed = parsePreviousVccBrief(t);
      if (parsed) prev = prev ? mergeVccSections(prev, parsed) : parsed;
    }
  }

  const extracted = extractVccSections(droppedMessages, { skipUserTexts });
  const merged = prev ? mergeVccSections(prev, extracted) : extracted;
  const transcript = buildVccTranscript(droppedMessages, { maxLines: 32, maxLineChars: 130, skipUserTexts });
  const header = `${ULTRACOMPRESS_MARK} VCC · ${droppedMessages.length} earlier messages folded]`;

  // Trim oldest transcript lines first, then Read files, then cap cleanly if budget is very tight.
  let lines = transcript.lines.slice();
  let sections = merged;
  let rendered = renderSections(sections, lines, { header, recallHint });

  if (rendered.length > maxChars && lines.length > 0) {
    while (lines.length > 0 && rendered.length > maxChars) {
      lines = lines.slice(Math.max(1, Math.ceil(lines.length / 3)));
      rendered = renderSections(sections, lines, { header, recallHint });
    }
  }
  if (rendered.length > maxChars && sections.filesRead.length > 0) {
    sections = { ...sections, filesRead: [] };
    rendered = renderSections(sections, lines, { header, recallHint });
  }
  if (rendered.length > maxChars) {
    rendered = headChars(rendered, Math.max(80, maxChars - 4)) + (maxChars > 84 ? " […]" : "");
  }

  return {
    text: rendered,
    sections,
    transcriptLines: lines.length,
    mergedPrevious: Boolean(prev),
  };
}

// ---- Lossless pre-compaction archive & BM25 recall -------------------------------------------

export function archivePathFor(sessionDir) {
  return join(sessionDir, ARCHIVE_FILENAME);
}

/**
 * Append folded messages to `<sessionDir>/ultracompress-archive.jsonl` (owner-only 0600,
 * bounded to `maxBytes` by trimming oldest whole lines). Best-effort: never throws into the loop.
 */
export function appendArchive(sessionDir, messages, { maxBytes = DEFAULT_ARCHIVE_MAX_BYTES } = {}) {
  if (!sessionDir || !Array.isArray(messages) || messages.length === 0) return { written: 0, file: "" };
  const file = archivePathFor(sessionDir);
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const now = Date.now();
    const lines = [];
    for (const m of messages) {
      if (!m || typeof m !== "object") continue;
      // Skip synthetic previous compaction briefs so the archive holds raw history only.
      if (m.role === "user" && messageTexts(m).every((t) => t.startsWith(FOLD_MARK))) continue;
      lines.push(JSON.stringify({ archivedAt: now, message: m }));
    }
    if (lines.length === 0) return { written: 0, file };
    appendFileSync(file, `${lines.join("\n")}\n`, { mode: 0o600 });
    try { chmodSync(file, 0o600); } catch { /* ignore */ }
    if (maxBytes > 0) {
      const sz = statSync(file).size;
      if (sz > maxBytes) trimArchiveFile(file, maxBytes);
    }
    return { written: lines.length, file };
  } catch {
    return { written: 0, file };
  }
}

function trimArchiveFile(file, maxBytes) {
  try {
    const buf = readFileSync(file);
    if (buf.length <= maxBytes) return;
    let start = buf.length - maxBytes;
    const nl = buf.indexOf(0x0a, start);
    start = nl >= 0 && nl + 1 < buf.length ? nl + 1 : buf.lastIndexOf(0x0a, buf.length - 2) + 1;
    const trimmed = start > 0 && start < buf.length ? buf.subarray(start) : buf.subarray(buf.length - maxBytes);
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, trimmed, { mode: 0o600 });
    renameSync(tmp, file);
    try { chmodSync(file, 0o600); } catch { /* ignore */ }
  } catch {
    // Best-effort trim
  }
}

export function loadArchive(sessionDir) {
  const file = archivePathFor(sessionDir);
  if (!existsSync(file)) return { messages: [], warnings: 0, file };
  const messages = [];
  let warnings = 0;
  try {
    const raw = readFileSync(file, "utf8");
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const rec = JSON.parse(trimmed);
        const msg = rec?.message && typeof rec.message === "object" ? rec.message : rec;
        if (msg && typeof msg === "object" && msg.role) messages.push(msg);
      } catch {
        warnings += 1;
      }
    }
  } catch {
    warnings += 1;
  }
  return { messages, warnings, file };
}

function flattenMessageForSearch(msg) {
  if (!msg) return "";
  if (typeof msg.content === "string") return msg.content;
  if (!Array.isArray(msg.content)) return "";
  const parts = [];
  for (const b of msg.content) {
    if (!b || typeof b !== "object") continue;
    if (b.type === "text" && b.text) parts.push(String(b.text));
    else if (b.type === "thinking" && b.thinking) parts.push(String(b.thinking));
    else if (b.type === "tool_use") {
      parts.push(`${b.name || "tool"} ${typeof b.input === "string" ? b.input : JSON.stringify(b.input || {})}`);
    }
  }
  return parts.join("\n");
}

function tokenize(text) {
  return String(text || "")
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((t) => t.length >= 2);
}

/** Surrogate-safe excerpt centered on `anchorIdx` (rarest matched term or regex match). */
function centeredSnippet(text, anchorIdx, maxChars) {
  const s = String(text || "");
  if (s.length <= maxChars) return s;
  const half = Math.floor(maxChars / 2);
  let start = Math.max(0, anchorIdx - half);
  let end = Math.min(s.length, start + maxChars);
  if (end - start < maxChars) start = Math.max(0, end - maxChars);
  // Avoid splitting surrogate pairs at boundaries
  if (start > 0 && s.charCodeAt(start) >= 0xdc00 && s.charCodeAt(start) <= 0xdfff) start += 1;
  if (end < s.length && s.charCodeAt(end - 1) >= 0xd800 && s.charCodeAt(end - 1) <= 0xdbff) end -= 1;
  const prefix = start > 0 ? "…" : "";
  const suffix = end < s.length ? "…" : "";
  return `${prefix}${s.slice(start, end)}${suffix}`;
}

/**
 * Lossless BM25 (or regex) search over raw messages (archived + live).
 * Centers each snippet around the rarest matched term (highest IDF).
 */
export function recallMessages(entries, query, {
  regex = false,
  role = "",
  toolName = "",
  page = 1,
  perPage = 5,
  snippetChars = 600,
  maxOutputChars = 8000,
} = {}) {
  const q = String(query || "").trim();
  const safePage = Math.max(1, Number(page) || 1);
  const safePerPage = Math.max(1, Math.min(50, Number(perPage) || 5));
  if (!q) {
    return { query: q, hits: [], total: 0, page: safePage, pageCount: 0, searched: 0 };
  }

  const docs = [];
  for (let i = 0; i < (entries?.length || 0); i += 1) {
    const item = entries[i];
    const msg = item?.message && item.source ? item.message : item;
    const source = item?.source || "live";
    if (!msg || !msg.role) continue;
    if (role && msg.role !== role) continue;
    if (toolName) {
      const hasTool = (msg.role === "tool" && msg.name === toolName)
        || (msg.role === "assistant" && Array.isArray(msg.content) && msg.content.some((b) => b?.type === "tool_use" && b.name === toolName));
      if (!hasTool) continue;
    }
    const text = flattenMessageForSearch(msg);
    if (!text) continue;
    docs.push({ index: i, source, msg, text, lower: text.toLowerCase() });
  }

  const scored = [];
  if (regex) {
    let rx;
    try {
      rx = new RegExp(q, "gi");
    } catch (err) {
      throw new Error(`Invalid recall regex: ${err.message}`);
    }
    for (const d of docs) {
      rx.lastIndex = 0;
      const first = rx.exec(d.text);
      if (!first) continue;
      let count = 1;
      while (count < 50 && rx.exec(d.text)) count += 1;
      scored.push({
        index: d.index,
        source: d.source,
        role: d.msg.role,
        name: d.msg.name || undefined,
        score: count,
        matchedTerms: [first[0]],
        snippet: centeredSnippet(d.text, first.index, snippetChars),
        timestamp: d.msg.timestamp,
      });
    }
  } else {
    const terms = [...new Set(tokenize(q))];
    if (terms.length === 0) {
      // Fallback substring search for punctuation/symbol queries (e.g. "=>" or "404")
      const needle = q.toLowerCase();
      for (const d of docs) {
        const at = d.lower.indexOf(needle);
        if (at < 0) continue;
        scored.push({
          index: d.index,
          source: d.source,
          role: d.msg.role,
          name: d.msg.name || undefined,
          score: 1,
          matchedTerms: [q],
          snippet: centeredSnippet(d.text, at, snippetChars),
          timestamp: d.msg.timestamp,
        });
      }
    } else {
      const N = docs.length || 1;
      const docTokens = docs.map((d) => tokenize(d.text));
      const avgdl = docTokens.reduce((sum, t) => sum + t.length, 0) / N || 1;
      const df = new Map();
      const tfs = docTokens.map((toks) => {
        const map = new Map();
        for (const t of toks) map.set(t, (map.get(t) || 0) + 1);
        for (const t of terms) {
          if (map.has(t)) df.set(t, (df.get(t) || 0) + 1);
        }
        return map;
      });
      const idf = new Map();
      for (const t of terms) {
        const n = df.get(t) || 0;
        idf.set(t, Math.log(1 + (N - n + 0.5) / (n + 0.5)));
      }
      for (let i = 0; i < docs.length; i += 1) {
        const tfMap = tfs[i];
        const dl = docTokens[i].length || 1;
        let score = 0;
        const matched = [];
        for (const t of terms) {
          const tf = tfMap.get(t) || 0;
          if (!tf) continue;
          matched.push(t);
          const termIdf = idf.get(t) || 0;
          score += termIdf * ((tf * (BM25_K1 + 1)) / (tf + BM25_K1 * (1 - BM25_B + BM25_B * (dl / avgdl))));
        }
        if (score <= 0) continue;
        // Reward query-term coverage so a full match beats a tiny partial-match stub.
        score *= 0.5 + 0.5 * (matched.length / terms.length);
        // Center snippet around the rarest matched term (highest IDF).
        matched.sort((a, b) => (idf.get(b) || 0) - (idf.get(a) || 0));
        const anchorTerm = matched[0];
        const anchorIdx = Math.max(0, docs[i].lower.indexOf(anchorTerm));
        scored.push({
          index: docs[i].index,
          source: docs[i].source,
          role: docs[i].msg.role,
          name: docs[i].msg.name || undefined,
          score: Number(score.toFixed(4)),
          matchedTerms: matched,
          snippet: centeredSnippet(docs[i].text, anchorIdx, snippetChars),
          timestamp: docs[i].msg.timestamp,
        });
      }
    }
  }

  scored.sort((a, b) => b.score - a.score || b.index - a.index);
  const total = scored.length;
  const pageCount = total === 0 ? 0 : Math.ceil(total / safePerPage);
  const offset = (safePage - 1) * safePerPage;
  const slice = scored.slice(offset, offset + safePerPage);

  // Respect total output char budget cleanly.
  const hits = [];
  let used = 0;
  for (const h of slice) {
    if (used + h.snippet.length > maxOutputChars && hits.length > 0) break;
    used += h.snippet.length;
    hits.push(h);
  }

  return {
    query: q,
    hits,
    total,
    page: safePage,
    pageCount,
    searched: docs.length,
  };
}

/** Recall across both a session's archived folded turns and its live transcript. */
export function recallSession(sessionDirOrTranscript, query, opts = {}) {
  const isFile = String(sessionDirOrTranscript || "").endsWith(".json");
  const sessionDir = isFile ? dirname(sessionDirOrTranscript) : sessionDirOrTranscript;
  const transcriptFile = isFile ? sessionDirOrTranscript : join(sessionDir, "transcript.json");

  const entries = [];
  const archived = loadArchive(sessionDir);
  for (const m of archived.messages) entries.push({ source: "archive", message: m });

  if (existsSync(transcriptFile)) {
    try {
      const parsed = JSON.parse(readFileSync(transcriptFile, "utf8"));
      const live = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.messages) ? parsed.messages : [];
      for (const m of live) entries.push({ source: "live", message: m });
    } catch { /* ignore unreadable live transcript */ }
  }

  return {
    ...recallMessages(entries, query, opts),
    warnings: archived.warnings,
    archiveCount: archived.messages.length,
  };
}

// ---- Automatic topic/task-shift detection (UltraCompress auto-compress) ----------------------

export const DEFAULT_AUTO_COMPRESS = Object.freeze({
  enabled: true,
  minPriorTokens: 1500,
  minPriorTurns: 1,
  threshold: 0.65,
  minNewPromptTokens: 3,
  maxWeightedContainment: 0.20,
  minSavingsPct: 25,
  summaryMaxChars: 8192,
});

const TS_MAX_SCAN_CHARS = 8192;
const TS_RECENT_WINDOW = 8;

const TS_STOPWORDS = new Set([
  "a", "an", "the", "and", "or", "but", "if", "then", "else", "for", "of", "to", "in", "on", "at",
  "by", "with", "from", "as", "is", "are", "was", "were", "be", "been", "being", "am", "do", "does",
  "did", "done", "have", "has", "had", "having", "will", "would", "shall", "should", "can", "could",
  "may", "might", "must", "that", "this", "these", "those", "it", "its", "they", "them", "their",
  "we", "us", "our", "you", "your", "me", "my", "mine", "he", "she", "his", "her", "who", "what",
  "which", "when", "where", "why", "how", "not", "no", "nor", "so", "too", "very", "just", "only",
  "also", "even", "still", "now", "here", "there", "all", "any", "some", "each", "every", "both",
  "few", "more", "most", "other", "such", "than", "into", "onto", "over", "under", "about", "above",
  "below", "between", "through", "during", "before", "after", "again", "out", "up", "down", "off",
  "please", "thanks", "thank", "hey", "hi", "hello", "want", "need", "like", "let", "lets", "give",
  "tell", "sure", "really", "actually", "basically", "maybe", "probably", "quickly", "quick",
  "simple", "small", "short", "good", "best", "well", "right", "one", "two", "three", "first",
  "second", "last", "next", "way", "thing", "things", "stuff", "something", "anything", "nothing",
  "everything", "someone", "anyone", "same", "different", "unrelated", "separate", "fresh", "gears",
  "topic", "note", "forget", "ignore", "switch", "switching", "pivot", "pivoting", "nevermind",
  "instead",
]);

const TS_GENERIC_CODING = new Set([
  "code", "file", "files", "fix", "bug", "error", "errors", "test", "tests", "testing", "add",
  "update", "check", "run", "build", "write", "create", "edit", "change", "changes", "function",
  "method", "class", "script", "app", "project", "repo", "repository", "issue", "problem", "feature",
  "implement", "refactor", "debug", "review", "explain", "show", "list", "find", "search", "work",
  "working", "task", "new", "use", "using", "used", "make", "get", "set", "help", "line", "lines",
  "output", "input", "data", "value", "values", "type", "types", "name", "names", "path", "paths",
  "dir", "directory", "folder", "command", "cli", "tool", "tools", "config", "option", "options",
  "setting", "settings", "mode", "system", "support", "handle", "return", "print", "read", "save",
  "load", "start", "stop", "open", "close", "move", "copy", "remove", "delete", "clean", "install",
  "deploy", "version", "release", "commit", "push", "branch", "merge", "diff", "log", "logs",
  "status", "format", "parse", "string", "number", "array", "object", "json", "text", "message",
  "messages", "user", "response", "request", "server", "client", "api", "example", "examples",
  "result", "results", "step", "steps", "verify", "confirm", "ensure", "current", "existing",
  "default", "local", "global", "custom", "auto", "manual", "enable", "disable", "true", "false",
  "null", "none", "flag", "flags", "time", "timeout", "header", "headers",
]);

const TS_SHORT_DOMAIN = new Set([
  "go", "py", "js", "ts", "rs", "rb", "sh", "db", "ci", "cd", "ui", "ux", "ai", "ml", "os", "ip",
  "vm", "pr", "mr", "qa", "k8", "s3", "d1", "r2", "kv", "cf",
]);

const TS_GENERIC_FILENAMES = new Set([
  "index.js", "index.ts", "index.tsx", "main.rs", "main.py", "main.go", "main.ts", "main.js",
  "lib.rs", "mod.rs", "app.js", "app.ts", "app.tsx", "readme.md", "package.json", "cargo.toml",
  "tsconfig.json", "dockerfile", "makefile", ".env", ".gitignore",
]);

const TS_GENERIC_KEBAB = new Set([
  "non-empty", "read-only", "real-time", "built-in", "end-to-end", "step-by-step", "command-line",
  "open-source", "follow-up", "one-shot", "full-stack", "front-end", "back-end", "re-run", "dry-run",
  "no-op", "well-known", "high-level", "low-level", "long-running", "multi-turn", "multi-stage",
  "multi-term", "single-line", "multi-line", "dark-mode", "light-mode", "utf-8", "x86-64", "arm-64",
  "node-js", "pinch-to-zoom", "b-trees", "lsm-trees", "retry-after", "max-time",
]);

const TS_GENERIC_ECOSYSTEM = new Set([
  "typescript", "javascript", "python", "golang", "rust", "java", "swift", "kotlin", "ruby",
  "bash", "shell", "linux", "macos", "windows", "github", "http", "https", "json", "yaml",
  "html", "css", "sql", "csv", "xml", "utf8", "ascii", "node", "nodejs",
]);

const TS_DOMAINS = new Map([
  ...["auth", "oauth", "oauth2", "jwt", "login", "logout", "signin", "signup", "cookie", "cookies", "credential", "credentials", "bearer", "rbac", "sso", "passkey", "csrf", "revocation", "revoke", "revoked"].map((w) => [w, "auth"]),
  ...["css", "scss", "tailwind", "navbar", "footer", "sidebar", "modal", "dropdown", "hero", "responsive", "styling", "react", "nextjs", "astro", "vue", "svelte", "aria", "a11y", "accessibility", "accessible", "typography", "gradient"].map((w) => [w, "frontend_ui"]),
  ...["sql", "postgres", "postgresql", "mysql", "sqlite", "prisma", "drizzle", "migration", "migrations", "mongodb", "duckdb", "parquet"].map((w) => [w, "database"]),
  ...["rust", "rustc", "cargo", "crate", "crates", "clippy", "tokio", "serde", "borrow", "lifetime", "lifetimes"].map((w) => [w, "rust"]),
  ...["python", "pytest", "pip", "venv", "pandas", "numpy", "matplotlib", "fastapi", "django", "flask", "asyncio", "beautifulsoup", "celery"].map((w) => [w, "python"]),
  ...["docker", "dockerfile", "kubernetes", "k8s", "helm", "terraform", "nginx", "cloudfront", "ansible", "autoscaler", "rabbitmq"].map((w) => [w, "devops"]),
  ...["stripe", "billing", "invoice", "invoices", "checkout", "subscription", "refund"].map((w) => [w, "payments"]),
  ...["bm25", "tfidf", "ranking", "recall", "tokenizer", "stemmer", "inverted", "excerpt", "snippet"].map((w) => [w, "search_ir"]),
  ...["swift", "swiftui", "ios", "xcode", "android", "kotlin", "flutter"].map((w) => [w, "mobile"]),
  ...["ffmpeg", "video", "audio", "webp", "cwebp", "subtitles", "srt", "codec", "mp4", "mov", "transcode", "hls"].map((w) => [w, "media"]),
]);

const TS_POLITE_CLOSURE_RE = /^(?:(?:awesome|great|nice|cool|perfect|thanks|thank you|thx|got it|sounds good|lgtm|ok|okay)(?:,\s*(?:thanks|thank you|that worked|that works|worked|work|looks good|good))?(?:\s+(?:that worked|that works|for that|so much|a lot|work))?[!.]+)\s+/i;
const TS_BTW_RE = /^(?:by the way|btw)[,:]?\s+/i;
const TS_EXPLICIT_SWITCH_RE = /\b(new task|unrelated|completely unrelated|totally unrelated|separate (?:task|question|topic|issue|problem|thing)|different (?:task|topic|project|repo|question)|completely different|totally different|(?:switch|chang)(?:ing)? gears|switch over to|ganz anderes thema|anderes thema|mudando de assunto|cambiando de tema|changement de sujet|autre sujet|let'?s switch to|switch to (?:writing|building|working on|a new|another)|change of (?:topic|subject|plans?)|changing (?:topics?|subjects?)|mov(?:e|ing) on to|on (?:another|a different|a separate) note|new question|forget (?:about )?(?:that|the previous|everything above|the above|what we were doing)|ignore (?:the )?(?:previous|above|prior)|start(?:ing)? fresh|fresh (?:task|topic|start)|new topic|next task|pivot(?:ing)? to|done with that|something (?:completely |totally )?(?:else|different|unrelated))\b|\b(?:forget|ignore|never\s?mind)\b[^.!?\n]{0,40}[,;.]\s*(?:let'?s|now|can you|please|instead|do|help|write|build|fix|check|explain|switch)/i;
const TS_DISMISS_RE = /^(?:ok(?:ay)?[,.]?\s+)?(?:forget|ignore|never\s?mind|done with|skip|drop)[^,!?\n;:]{0,80}(?:\.\s+|[!?\n;:,]\s*)/i;
const TS_HARD_CONT_RE = /^(?:yes|yeah|yep|yup|no|nope|nah|ok|okay|sure|great|nice|cool|good|perfect|awesome|thanks|thank you|thx|lgtm|sounds good|go ahead|proceed|continue|keep going|carry on|do it|ship it|commit it|push it|merge it|apply it|try again|retry|revert|undo|stop|hold on|also|and also|plus|and then|what about|how about|can you also|could you also|please also|one more(?: thing)?|another thing|one question|speaking of|regarding|about that|about the|for that|on that|with that|still|actually|wait|instead|make sure|ensure (?:that )?|don'?t forget|be sure to|did that|does that|is that|was that|can you explain that|explain that|pero|y qu[eé]|qu[eé] pasa|y si|ahora|tambi[eé]n|adem[aá]s|haz que|muestra un|agrega|a[nñ]ade|e se|et si|was wenn|pourquoi (?:le|la|les|ce|cette)|warum (?:schl[aä]gt|gibt|ist|wird|funktioniert))\b|^(?:it|they)\s+[a-z]|^pourquoi l'[a-z]/i;
const TS_TRAILING_ADDITIVE_RE = /\b(?:too|as well)\s*[.!?]?\s*$|\b(?:tambi[eé]n|tamb[eé]m|aussi)\b/i;
const TS_SOFT_CONT_RE = /^(?:now|next|then|and|so|after that|from there)\b[,:\s]/i;
const TS_IMPLICIT_FOLLOWUP_RE = /\b(?:can we|could we|should we|do we|did we|are we|will we|would we|if we|when we|so we|how do we|how should we|what if we|we (?:don'?t|do|can|could|should|need|have|are|want|already|currently|just)|our (?:nodes?|app|api|code|codebase|repo|service|services|server|servers|db|database|users?|clients?|tests?|ci|pipeline|build|deploy|system|endpoint|endpoints|workers?|cluster|pods?|primary|brand|theme|design|default|existing|current|main|staging|prod|production|backend|frontend))\b|\b(?:in the repo|in this repo|in the codebase|across the codebase|in the workspace|rest of the workspace|in the docs|to the docs|in the readme|manpage docs|help text|in production|in staging|en ci\b)\b|\b(?:pr description|pull request description|changelog entry|commit message|jsdoc|docstrings?|release notes|breaking (?:api )?changes?)\b|\b(?:what edge cases|any edge cases|remaining places|other places|still catching|still cause|still fail|still break|still work|still return|still need|started failing|started breaking|started throwing|started returning|instead of|backwards compatibility|backward compatibility)\b|\bit\s+(?:should|must|needs|still|now|currently|always|never|doesn'?t|won'?t|can'?t|isn'?t|wasn'?t)\b|^(?:what happens (?:during|when|if|on|with|for|under|to|in|after|before)\b|what if\b|are there any\b|are all\b|any [a-z]+ [a-z]+ changes\b|won'?t\b|wouldn'?t\b|doesn'?t\b|isn'?t\b|aren'?t\b|can'?t\b|check performance\b|rename\b|wire up\b|hook up\b|tighten\b|nudge\b|tweak\b|adjust\b|make the\b|change the\b|if the\b|when the\b|distinguish\b|(?:write|add)\s+(?:[a-z-]+\s+){0,2}(?:unit|integration|regression|e2e)\s+tests?\b|add\s+(?:an?\s+|the\s+)?(?:option|flag|parameter|arg|argument|field|column|prop|subcommand|fallback|validation|logging|metric|metrics)\b)|\bcould [a-z][a-z0-9_-]{2,}(?:\s+[a-z0-9_-]+){0,3}\s+cause\b|\b(?:otro formato|en producci[oó]n|ya est[aá]n|podemos|deber[ií]amos|k[oö]nnen wir|sollten wir|peut-on|devrait-on|pouvons-nous)\b/i;
const TS_EXPLAIN_CMD_RE = /^(?:explain|expl[ií]came|what does|what causes|how does|why does|can you explain|what'?s wrong with)\b/i;
const TS_WE_OR_REPO_RE = /\b(?:can we|could we|should we|do we|our (?:app|api|code|repo|service|nodes?|db)|in the repo|in this repo|in the codebase)\b/i;
const TS_HOW_TO_RE = /^(?:in [a-z0-9._-]+,?\s+)?how do i\b/i;
const TS_CREATE_STANDALONE_RE = /^(?:write|build|create|generate|implement|draft|compose|design)\s+(?:a|an)\b/i;
const TS_QUOTED_SPAN_RE = /(?:'[^']{12,}'|"[^"]{12,}")/g;
const TS_QUOTED_PAYLOAD_RE = /:\s*(?:'[^']{20,}'|"[^"]{20,}")/;
const TS_LONG_INLINE_CODE_RE = /`[^`]{25,}`/;
const TS_NEW_TASK_INIT_RE = /^(?:write|build|create|generate|implement|set up|setup|draft|compose|plan|design|convert|calculate|compute|recommend|suggest|summarize|translate|proofread|give me|show me|help me|can you|could you|would you|please|i need|i want|let'?s (?:write|build|create|make|set up|plan|draft|compare)|i'?m making |explain|how do i|how does|how to|what is|what are|what does|what causes|what'?s the|difference between|compare|list|find me|make an?|necesito|escribe|crea|expl[ií]came|c[oó]mo|qu[eé] es|dame|ay[uú]dame|schreib|erstell|erkl[aä]r|wie|was ist|[eé]cris|cr[eé]e|explique|comment|qu'?est-ce|escreva|crie|como|qual)\b|\?\s*$/i;
const TS_ANAPHORA_RE = /\b(?:above|earlier|previous(?:ly)?|last time|just now|you just|you wrote|you mentioned|you suggested|you said|your (?:changes?|edits?|fix|code|solution|reply|answer|suggestion|implementation|patch|output)|the same (?:thing|way|file|error|bug|test|approach|pattern)|option\s*[1-9]|choice\s*[1-9]|the (?:first|second|third) one|both of them|all of them|either one)\b|\b(?:will|would|could|should|can|may|might|does|did|do)\s+(?:that|it|they|those|these)\b|^(?:is|was|are|were)\s+(?:it|that|this|they|those|these)\b|\b(?:is|was|are|were)\s+(?:that|those|these)\b|\b(?:for|of|with|to|from|on|about|into|using|against|around)\s+(?:this|that|it|them|those|these)(?:\s*$|[.!?,;]|\s+(?:for|in|on|to|with|at|from|as|if|when|so|and|or|but|into|over|under|by)\b)|\b(?:fix|explain|debug|test|run|check|verify|apply|commit|push|merge|revert|undo|redo|refactor|rewrite|split|wrap|inline|extract|replace|rename|memoize|benchmark|profile|migrate|integrate|expose|disable|enable|clean up|optimize|improve|review|deploy|ship|update|extend|expand|simplify|polish|retry|re-?run|format|lint|document)\s+(?:it|that|them|those)\b|\b(?:why|how|what|where)\s+(?:did|does|is|was|were|do)\s+(?:it|that|they|those|these)\b|\b(?:make|keep|leave|change|turn|convert|move|put|pass|give|show|send|add|remove|delete|throw|respect|use|call|wire|return|handle|support)\s+(?:that|them|those)\b|\b[a-z\u00e0-\u00ff]{4,}(?:-(?:le|la|les)|(?:ar|er|ir)(?:lo|la|los|las))\b/i;
const TS_AUX_THIS_RE = /\b(?:is|was|will|would|could|should|does|did|can|may|might)\s+this\b/i;
const TS_S1_PRONOUN_RE = /\b(?:fix|explain|debug|test|run|check|verify|apply|commit|push|merge|revert|undo|redo|refactor|optimize|improve|review|deploy|ship|update|extend|simplify|polish|retry|format|lint|document|make|keep|leave|change|turn|convert|move|put|pass|give|show|send|add|remove|delete|throw|respect|use|call|wire|return|handle|support)\s+(?:it|this|these)(?:\s*$|[.!?,;\s])/gi;
const TS_DEMONSTRATIVE_RE = /\b(the|that|this|those|these)\s+(?:[a-z0-9_-]+\s+){0,2}?(error|bug|issue|failure|crash|exception|warning|fix|patch|diff|change|changes|pr|commit|branch|test|tests|spec|output|log|logs|result|results|file|files|function|method|class|module|component|endpoint|query|script|command|build|ci|pipeline|stack\s?trace|traceback|implementation|refactor|code|snippet|image|container|service|worker|route|page|table|hook|migration|schema|package|crate|plugin|workflow|job|queue|cache|helper|handler|middleware|validator|parser|app|repo|project|workspace|timeout)\b/gi;
const TS_PATH_RE = /(?:~|\/|\.\.?\/)?(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+|\b[A-Za-z0-9_-]+\.(?:rs|ts|tsx|js|jsx|mjs|cjs|py|go|rb|java|kt|swift|c|cc|cpp|h|hpp|cs|php|sql|toml|yaml|yml|json|jsonl|md|sh|bash|zsh|css|scss|html|astro|vue|svelte|dockerfile|tf|proto|graphql|csv|parquet|env)\b/g;
const TS_DOMAIN_RE = /\b(?:https?:\/\/)?([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:com|org|net|io|dev|ai|app|co|gov|edu|ar|uk|de|es|fr))\b/gi;
const TS_TICKET_RE = /\b(?:[A-Z]{1,6}-\d{2,6}|#[1-9]\d{1,6})\b/g;
const TS_IDENT_RE = /`([A-Za-z0-9_./:-]{3,64})`|\b([a-z]+[A-Z][A-Za-z0-9]*|[A-Z][a-z]+[A-Z][A-Za-z0-9]*|[a-zA-Z][a-zA-Z0-9]*_[a-zA-Z0-9_]+|[a-zA-Z][a-zA-Z0-9]*-[a-zA-Z0-9-]+|[A-Za-z]{2,12}\d+[A-Za-z0-9]*)\b/g;
const TS_PROPER_RE = /\b([A-Z][a-z]{3,24}|[A-Z]{3,8})\b/g;
const TS_PROJECT_RE = /(?:(?:~|\/Users\/[^/\s]+|\/home\/[^/\s]+)\/(?:dev|projects|code|src|repos|work)\/|\b[Ii]n\s+)([a-z][a-z0-9_]*-[a-z0-9_-]+)(?:[/\s.,:;!?]|$)/g;

function tsClip(text, maxChars) {
  const s = String(text ?? "");
  if (s.length <= maxChars) return s;
  const half = Math.floor(maxChars / 2);
  return `${s.slice(0, half)}\n${s.slice(s.length - (maxChars - half))}`;
}

function tsRound3(v) {
  return Math.round(v * 1000) / 1000;
}

function tsFirstSentence(text) {
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\n") return text.slice(0, i);
    if (ch === "." || ch === "!" || ch === "?") {
      const next = text[i + 1];
      if (next === undefined || /\s/.test(next)) return text.slice(0, i + 1);
    }
  }
  return text;
}

function tsHasPastedPayload(text) {
  if (text.includes("```") || TS_LONG_INLINE_CODE_RE.test(text) || TS_QUOTED_PAYLOAD_RE.test(text)) return true;
  const nl = text.indexOf("\n");
  return nl >= 0 && text.slice(nl + 1).trim().length >= 30;
}

function tsHasImplicitFollowup(text) {
  const fence = text.indexOf("```");
  const rawProse = fence >= 0 ? text.slice(0, fence) : text;
  const prose = rawProse.replace(TS_QUOTED_SPAN_RE, " ");
  if (TS_EXPLAIN_CMD_RE.test(prose) && (prose.includes("`") || text.includes("```"))) {
    return TS_WE_OR_REPO_RE.test(prose);
  }
  if (TS_HOW_TO_RE.test(prose)) {
    return TS_IMPLICIT_FOLLOWUP_RE.test(prose.replace(/instead of/gi, " "));
  }
  if (TS_CREATE_STANDALONE_RE.test(prose)) {
    const s1 = tsFirstSentence(prose);
    if (s1.length < prose.length) {
      return TS_IMPLICIT_FOLLOWUP_RE.test(s1) || TS_WE_OR_REPO_RE.test(prose.slice(s1.length));
    }
  }
  return TS_IMPLICIT_FOLLOWUP_RE.test(prose);
}

function tsStem(w) {
  if (w.length <= 3) return w;
  if (w.endsWith("ation") && w.length >= 8) return w.slice(0, -5);
  if (w.endsWith("tion") && w.length >= 7) return w.slice(0, -4);
  if (w.endsWith("ment") && w.length >= 7) return w.slice(0, -4);
  if (w.endsWith("ing") && w.length >= 6) {
    const s = w.slice(0, -3);
    return s.length >= 4 && s[s.length - 1] === s[s.length - 2] ? s.slice(0, -1) : s;
  }
  if (w.endsWith("ies") && w.length >= 5) return `${w.slice(0, -3)}y`;
  if (w.endsWith("ed") && w.length >= 5) {
    const s = w.slice(0, -2);
    return s.length >= 4 && s[s.length - 1] === s[s.length - 2] ? s.slice(0, -1) : s;
  }
  if (w.endsWith("es") && w.length >= 5 && /(?:sh|ch|[sxz])$/.test(w.slice(0, -2))) return w.slice(0, -2);
  if (w.endsWith("s") && w.length >= 4 && !w.endsWith("ss") && !w.endsWith("us")) return w.slice(0, -1);
  if (w.endsWith("ly") && w.length >= 6) return w.slice(0, -2);
  return w;
}

function tsTokenize(text) {
  const out = [];
  const matches = String(text ?? "").match(/[A-Za-z0-9_]+/g);
  if (!matches) return out;
  for (const word of matches) {
    const lower = word.toLowerCase();
    if (lower.length >= 2 && !/^\d+$/.test(lower)) out.push(lower);
    const parts = word.replace(/([a-z])([A-Z])/g, "$1_$2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2").split("_");
    if (parts.length > 1) {
      for (const p of parts) {
        const sub = p.toLowerCase();
        if (sub.length >= 2 && sub !== lower && !/^\d+$/.test(sub)) out.push(sub);
      }
    }
  }
  return out;
}

function tsExtractWeightedTokens(text) {
  const seen = new Set();
  const weighted = [];
  let specificCount = 0;
  let contentCount = 0;
  for (const tok of tsTokenize(text)) {
    if (TS_STOPWORDS.has(tok) || seen.has(tok)) continue;
    seen.add(tok);
    contentCount += 1;
    const st = tsStem(tok);
    let weight;
    if (TS_GENERIC_CODING.has(tok) || TS_GENERIC_CODING.has(st)) {
      weight = 0.15;
    } else if (tok.length >= 6) {
      specificCount += 1;
      weight = 1.25;
    } else if (tok.length >= 3 || TS_SHORT_DOMAIN.has(tok)) {
      specificCount += 1;
      weight = 1.0;
    } else {
      weight = 0.25;
    }
    weighted.push([tok, st, weight]);
  }
  return { weighted, specificCount, contentCount };
}

function tsExtractProjectRoots(text) {
  const out = new Set();
  for (const m of String(text ?? "").matchAll(TS_PROJECT_RE)) {
    const name = (m[1] || "").toLowerCase();
    if (name.length >= 2) out.add(name);
  }
  return out;
}

function tsExtractAnchors(text) {
  const s = String(text ?? "");
  const out = new Set();
  for (const m of s.matchAll(TS_PATH_RE)) {
    const raw = m[0].replace(/^['"`(,;)]+|['"`(,;)]+$/g, "");
    if (raw.length < 3 || raw.startsWith("http") || raw.includes("://")) continue;
    const lower = raw.toLowerCase();
    if (lower.includes("/")) {
      if (/^[\d/]+$/.test(lower)) continue;
      out.add(`path:${lower}`);
      const base = lower.split("/").pop() || "";
      if (base.length >= 4 && base.includes(".") && !TS_GENERIC_FILENAMES.has(base)) out.add(`file:${base}`);
    } else if (!TS_GENERIC_FILENAMES.has(lower) && !/\.(?:com|org|io)$/.test(lower)) {
      out.add(`file:${lower}`);
    }
  }
  for (const m of s.matchAll(TS_DOMAIN_RE)) {
    const dom = (m[1] || "").toLowerCase();
    if (dom && dom !== "example.com" && dom !== "localhost.com") out.add(`domain:${dom}`);
  }
  for (const m of s.matchAll(TS_TICKET_RE)) {
    out.add(`ticket:${m[0].toUpperCase()}`);
  }
  for (const m of s.matchAll(TS_IDENT_RE)) {
    const raw = m[1] || m[2] || "";
    if (raw.length < 3) continue;
    if (raw.startsWith("--")) {
      const lower = raw.toLowerCase();
      if (!TS_GENERIC_KEBAB.has(lower.replace(/^-+/, ""))) out.add(`flag:${lower}`);
      continue;
    }
    if (raw.startsWith("-")) continue;
    const lower = raw.toLowerCase();
    if (TS_GENERIC_KEBAB.has(lower) || TS_GENERIC_ECOSYSTEM.has(lower) || TS_STOPWORDS.has(lower) || TS_GENERIC_CODING.has(lower)) continue;
    out.add(`sym:${lower}`);
  }
  for (const m of s.matchAll(TS_PROPER_RE)) {
    const raw = m[1] || "";
    const lower = raw.toLowerCase();
    if (TS_STOPWORDS.has(lower) || TS_GENERIC_CODING.has(lower) || TS_GENERIC_ECOSYSTEM.has(lower)) continue;
    const isAllCaps = /^[A-Z]+$/.test(raw);
    if (!isAllCaps) {
      const before = s.slice(0, m.index).trimEnd();
      if (!before || /[.!?\n:]$/.test(before)) continue;
    }
    out.add(`ent:${lower}`);
  }
  for (const r of tsExtractProjectRoots(s)) out.add(`proj:${r}`);
  return out;
}

function tsHasDanglingAnaphora(text) {
  const fence = text.indexOf("```");
  const prose = fence >= 0 ? text.slice(0, fence) : text;
  const hasPasted = tsHasPastedPayload(text);

  if (TS_ANAPHORA_RE.test(prose)) return true;
  if (!hasPasted && TS_AUX_THIS_RE.test(prose)) return true;

  const s1 = tsFirstSentence(prose);
  for (const m of s1.matchAll(TS_S1_PRONOUN_RE)) {
    const beforeS1 = s1.slice(0, m.index).toLowerCase();
    if (beforeS1.includes(" and ") && (beforeS1.includes(" a ") || beforeS1.includes(" an "))) continue;
    const matched = m[0].trimEnd().toLowerCase();
    const afterInText = text.slice(m.index + m[0].length).trimStart();
    if (matched.endsWith("this") || matched.endsWith("these") || matched.endsWith("this?") || matched.endsWith("this:")) {
      const cataphoric =
        hasPasted ||
        afterInText.startsWith(":") ||
        afterInText.startsWith("{") ||
        afterInText.startsWith("[") ||
        afterInText.startsWith("`") ||
        (!matched.endsWith("?") && !matched.endsWith(".") && afterInText.length > 0);
      if (cataphoric) continue;
    }
    return true;
  }

  for (const m of prose.matchAll(TS_DEMONSTRATIVE_RE)) {
    const det = (m[1] || "").toLowerCase();
    const after = prose.slice(m.index + m[0].length).trimStart();
    if (det === "the") {
      const noun = m[2] || "";
      const middle = m[0].slice(det.length, m[0].length - noun.length).trim().toLowerCase();
      if (middle && !/\b(?:same|last|previous|prior|old|earlier|other|above|new|existing|current)\b/.test(middle)) continue;
      if (noun && prose.slice(0, m.index).toLowerCase().includes(noun.toLowerCase())) continue;
      const al = after.toLowerCase();
      if (/^(?:in|for|of|to|from|that|which|when|where)\s/.test(al) || /^[:`"'`]/.test(after)) continue;
      return true;
    }
    if (det === "this" || det === "these") {
      if (after.startsWith(":") || hasPasted || /^(?:```|`|"|')/.test(after)) continue;
    }
    return true;
  }
  return false;
}

function tsIsBriefMessage(m) {
  if (!m || (m.role !== "user" && m.role !== "system")) return false;
  const parts = Array.isArray(m.content) ? m.content : [{ type: "text", text: m.content }];
  for (const p of parts) {
    if (p?.type !== "text") continue;
    const t = String(p.text ?? "").trimStart();
    if (t.startsWith("[compacted:") || t.startsWith("[Session Goal]") || t.startsWith("[Context compacted")) return true;
  }
  return false;
}

function tsMessageScanText(m) {
  if (!m) return "";
  if (m.role === "tool") return `${m.name || "tool"} ${tsClip(toolText(m.content), 2048)}`;
  if (typeof m.content === "string") return tsClip(m.content, TS_MAX_SCAN_CHARS);
  if (!Array.isArray(m.content)) return "";
  const parts = [];
  for (const b of m.content) {
    if (b?.type === "text" && b.text) parts.push(tsClip(b.text, TS_MAX_SCAN_CHARS));
    else if (b?.type === "tool_use") parts.push(`${b.name || ""} ${tsClip(JSON.stringify(b.input || {}), 1024)}`);
  }
  return parts.join("\n");
}

function tsHasPrefixMatch(tok, st, priorTokens) {
  const base = st.length >= 4 ? st : tok;
  if (base.length < 4) return false;
  for (const p of priorTokens) {
    if (p.length < 4 || TS_GENERIC_CODING.has(p)) continue;
    if (p.startsWith(base) || base.startsWith(p)) {
      if (Math.min(p.length, base.length) >= 4) return true;
    }
    if (base.length >= 5 && p.length >= 5 && (p.includes(base) || base.includes(p))) return true;
  }
  return false;
}

function tsComputeContainment(query, priorTokens, priorStems) {
  let totalW = 0;
  let hitW = 0;
  let specTotalW = 0;
  let specHitW = 0;
  for (const [tok, st, w] of query) {
    totalW += w;
    const isSpec = w >= 1.0;
    if (isSpec) specTotalW += w;
    let m = 0;
    if (priorTokens.has(tok) || priorStems.has(st)) m = 1.0;
    else if (isSpec && tok.length >= 4 && tsHasPrefixMatch(tok, st, priorTokens)) m = 0.75;
    hitW += w * m;
    if (isSpec) specHitW += w * m;
  }
  const weighted = totalW > 0 ? hitW / totalW : 0;
  const specific = specTotalW > 0 ? specHitW / specTotalW : weighted;
  return { weighted, specific };
}

/**
 * Deterministic zero-LLM topic/task-shift detector for UltraCompress auto-compress.
 * Decides whether `newPrompt` starts an unrelated new task where folding prior
 * messages into a compact VCC brief saves tokens without losing helpful context.
 */
export function detectTopicShift(messages, newPrompt, opts = {}) {
  const cfg = { ...DEFAULT_AUTO_COMPRESS, ...opts };
  const makeNo = (reason, priorTokensEst = 0, priorTurns = 0, confidence = 0, similarity = 0, signals = {}) => ({
    shouldCompress: false,
    confidence: tsRound3(Math.max(0, Math.min(1, confidence))),
    reason,
    similarity: tsRound3(Math.max(0, Math.min(1, similarity))),
    priorTokensEst,
    priorTurns,
    signals,
  });

  if (!cfg.enabled) return makeNo("disabled");
  const trimmed = String(newPrompt ?? "").trim();
  if (!trimmed || trimmed.startsWith("/")) return makeNo("empty_or_command");
  if (!Array.isArray(messages) || messages.length === 0) return makeNo("insufficient_history");

  let priorUserTurns = 0;
  let priorAssistantTurns = 0;
  let uncompactedChars = 0;
  let totalChars = 0;
  for (const m of messages) {
    const chars = estimateMessageChars(m);
    totalChars += chars;
    if (!tsIsBriefMessage(m)) {
      uncompactedChars += chars;
      if (m?.role === "user") priorUserTurns += 1;
      else if (m?.role === "assistant") priorAssistantTurns += 1;
    }
  }

  const uncompactedTokens = Math.ceil(uncompactedChars / 4);
  const priorTokensEst =
    typeof cfg.tokensBefore === "number" && cfg.tokensBefore > 0 && uncompactedChars > 0 && totalChars > 0
      ? Math.max(uncompactedTokens, Math.round(cfg.tokensBefore * (uncompactedChars / totalChars)))
      : uncompactedTokens;

  if (priorUserTurns < cfg.minPriorTurns || priorAssistantTurns === 0) {
    return makeNo("insufficient_history", priorTokensEst, priorUserTurns);
  }
  if (priorTokensEst < cfg.minPriorTokens) {
    return makeNo("below_min_tokens", priorTokensEst, priorUserTurns);
  }

  // Strip standalone polite acknowledgment sentence ("Thanks! ...", "Cool. ...")
  let afterPolite = trimmed;
  let hadPoliteClosure = false;
  const politeMatch = trimmed.match(TS_POLITE_CLOSURE_RE);
  if (politeMatch) {
    const rest = trimmed.slice(politeMatch[0].length).trim();
    if (rest) {
      afterPolite = rest;
      hadPoliteClosure = true;
    }
  }
  if (!afterPolite) return makeNo("continuation_cue", priorTokensEst, priorUserTurns);

  const explicitSwitch = TS_EXPLICIT_SWITCH_RE.test(tsClip(trimmed, 260)) || TS_EXPLICIT_SWITCH_RE.test(tsClip(afterPolite, 260));

  let candidateClause = afterPolite;
  let hadBtw = false;
  const btwMatch = afterPolite.match(TS_BTW_RE);
  if (btwMatch && afterPolite.slice(btwMatch[0].length).trim()) {
    candidateClause = afterPolite.slice(btwMatch[0].length).trim();
    hadBtw = true;
  }

  let effectiveText = candidateClause;
  if (explicitSwitch) {
    const dm = candidateClause.match(TS_DISMISS_RE);
    if (dm && candidateClause.slice(dm[0].length).trim().length >= 10) {
      effectiveText = candidateClause.slice(dm[0].length).trim();
    }
  }

  const { weighted: qTokens, specificCount: qSpecCount, contentCount: qContentCount } =
    tsExtractWeightedTokens(effectiveText);
  const newAnchors = tsExtractAnchors(effectiveText);
  const newProjects = tsExtractProjectRoots(effectiveText);
  const newDomains = new Set();
  for (const [tok, st] of qTokens) {
    const d = TS_DOMAINS.get(tok) || TS_DOMAINS.get(st);
    if (d) newDomains.add(d);
  }

  const priorAllTokens = new Set();
  const priorAllStems = new Set();
  const priorRecentTokens = new Set();
  const priorRecentStems = new Set();
  const priorAnchors = new Set();
  const priorProjects = new Set();

  const recentStart = Math.max(0, messages.length - TS_RECENT_WINDOW);
  for (let i = 0; i < messages.length; i++) {
    const text = tsMessageScanText(messages[i]);
    if (!text) continue;
    for (const tok of tsTokenize(text)) {
      if (TS_STOPWORDS.has(tok)) continue;
      const st = tsStem(tok);
      priorAllTokens.add(tok);
      priorAllStems.add(st);
      if (i >= recentStart) {
        priorRecentTokens.add(tok);
        priorRecentStems.add(st);
      }
    }
    for (const a of tsExtractAnchors(text)) priorAnchors.add(a);
    for (const p of tsExtractProjectRoots(text)) priorProjects.add(p);
  }

  const priorDomains = new Set();
  for (const tok of priorAllTokens) {
    const d = TS_DOMAINS.get(tok);
    if (d) priorDomains.add(d);
  }
  const sharedDomains = [...newDomains].filter((d) => priorDomains.has(d));
  const sharedAnchors = [...newAnchors].filter((a) => priorAnchors.has(a));
  const projectConflict =
    newProjects.size > 0 && priorProjects.size > 0 && [...newProjects].every((p) => !priorProjects.has(p));

  const { weighted: weightedContainment, specific: specificContainment } =
    tsComputeContainment(qTokens, priorAllTokens, priorAllStems);
  const { weighted: recentContainment } =
    tsComputeContainment(qTokens, priorRecentTokens, priorRecentStems);

  const softContinuation = !explicitSwitch && !hadPoliteClosure && TS_SOFT_CONT_RE.test(effectiveText);
  const hasDisjointNewDomain = [...newDomains].some((d) => !priorDomains.has(d));
  const domainContinuity = sharedDomains.length > 0 && !projectConflict && !explicitSwitch && !hasDisjointNewDomain;

  const signals = {
    weightedContainment: tsRound3(weightedContainment),
    recentContainment: tsRound3(recentContainment),
    specificContainment: tsRound3(specificContainment),
    specificTokenCount: qSpecCount,
    contentTokenCount: qContentCount,
    sharedAnchors,
    sharedDomains,
    projectConflict,
    explicitSwitch,
    softContinuation,
  };

  const domainBoost = domainContinuity ? 0.35 : 0;
  const similarity = Math.min(
    1,
    Math.max(specificContainment, 0.7 * weightedContainment + 0.3 * recentContainment) + domainBoost,
  );

  if (!explicitSwitch && qContentCount < cfg.minNewPromptTokens) {
    return makeNo("too_short_likely_followup", priorTokensEst, priorUserTurns, 0, similarity, signals);
  }
  if (!explicitSwitch && (TS_HARD_CONT_RE.test(effectiveText) || TS_TRAILING_ADDITIVE_RE.test(effectiveText))) {
    return makeNo("continuation_cue", priorTokensEst, priorUserTurns, 0, similarity, signals);
  }
  if (!explicitSwitch && !projectConflict && tsHasImplicitFollowup(effectiveText)) {
    return makeNo("implicit_followup", priorTokensEst, priorUserTurns, 0, similarity, signals);
  }
  if (!explicitSwitch && tsHasDanglingAnaphora(effectiveText)) {
    return makeNo("anaphoric_reference", priorTokensEst, priorUserTurns, 0, similarity, signals);
  }
  if (sharedAnchors.length > 0) {
    return makeNo("shared_anchor", priorTokensEst, priorUserTurns, (1 - similarity) * 0.35, Math.max(similarity, 0.5), signals);
  }
  if (!explicitSwitch && qSpecCount < 2) {
    return makeNo("generic_followup", priorTokensEst, priorUserTurns, 0, similarity, signals);
  }
  const effectiveMaxContainment =
    projectConflict || explicitSwitch ? Math.min(0.55, cfg.maxWeightedContainment + 0.30) : cfg.maxWeightedContainment;
  if (specificContainment > effectiveMaxContainment || domainContinuity) {
    return makeNo("related_context", priorTokensEst, priorUserTurns, 1 - similarity, similarity, signals);
  }

  const hasInitiation =
    explicitSwitch || projectConflict || tsHasPastedPayload(effectiveText) || TS_NEW_TASK_INIT_RE.test(effectiveText);
  if (!hasInitiation) {
    return makeNo("no_new_task_signal", priorTokensEst, priorUserTurns, (1 - similarity) * 0.45, similarity, signals);
  }

  let score = 1 - similarity;
  if (explicitSwitch) score += 0.30;
  if (projectConflict) score += 0.25;
  if (qSpecCount >= 3 && effectiveText.length >= 20) score += 0.05;
  if (softContinuation) score -= 0.45;
  if (hadBtw && !explicitSwitch && !projectConflict && qSpecCount < 4) score -= 0.25;
  if (qSpecCount < 2 && explicitSwitch) score -= 0.15;
  const confidence = Math.max(0, Math.min(1, score));

  if (confidence >= cfg.threshold) {
    const reason = explicitSwitch ? "explicit_topic_switch" : projectConflict ? "project_switch" : "unrelated_task";
    return {
      shouldCompress: true,
      confidence: tsRound3(confidence),
      reason,
      similarity: tsRound3(similarity),
      priorTokensEst,
      priorTurns: priorUserTurns,
      signals,
    };
  }
  return makeNo("below_threshold", priorTokensEst, priorUserTurns, confidence, similarity, signals);
}
