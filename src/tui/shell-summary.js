import { oneLine } from "./term.js";

/**
 * Pure, provider-neutral bash command unwrapping and classification for the Gauss TUI.
 * Classifies commands as read-only exploration ("explore"), file mutations ("file"),
 * or general execution ("command"), and strips noisy shell preambles/tails for display.
 */

const SHELL_PREAMBLE_LINE_RE = /^(?:set\s+-[A-Za-z0-9o\s-]+|export\s+[A-Za-z_][A-Za-z0-9_]*=.*|cd\s+\S+)(?:\s*;)?\s*$/;
const SHELL_PREAMBLE_CHAIN_RE = /^(?:set\s+-[A-Za-z0-9o\s-]+|export\s+[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S+)|cd\s+(?:'[^']*'|"[^"]*"|\S+))\s*(?:&&|;)\s*/;

const READ_ONLY_HEADS = new Set([
  "cat", "head", "tail", "nl", "less", "more",
  "grep", "egrep", "fgrep", "rg", "ag", "ack",
  "ls", "ll", "la", "tree", "stat", "file", "wc", "du", "df",
  "pwd", "which", "type", "command", "whoami", "id", "uname", "env", "printenv",
  "diff", "cmp", "comm", "readlink", "realpath", "basename", "dirname",
  "jq", "yq", "ps", "lsof", "test", "[",
  "echo", "printf", "true", "sort", "uniq", "cut", "tr", "rev", "fold", "column",
]);

const READ_ONLY_GIT_SUBS = new Set([
  "status", "diff", "log", "show", "branch", "tag",
  "rev-parse", "ls-files", "ls-tree", "blame", "shortlog", "describe", "worktree", "remote",
]);

function shortPath(raw, maxLen = 40) {
  const clean = String(raw || "").replace(/^['"]|['"]$/g, "").trim();
  if (!clean) return "";
  if (clean.length <= maxLen) return clean;
  const parts = clean.split("/").filter(Boolean);
  if (parts.length <= 2) return `…${clean.slice(-(maxLen - 1))}`;
  let out = parts.at(-1);
  for (let i = parts.length - 2; i >= 0; i--) {
    const cand = `${parts[i]}/${out}`;
    if (cand.length + 2 > maxLen) break;
    out = cand;
  }
  return `…/${out}`;
}

function splitShellSegments(cmd) {
  const out = [];
  let cur = "";
  let quote = "";
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) {
      cur += ch;
      if (ch === "\\" && quote === '"' && i + 1 < cmd.length) { cur += cmd[++i]; continue; }
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; cur += ch; continue; }
    if (ch === "\\" && i + 1 < cmd.length) { cur += ch + cmd[++i]; continue; }
    const two = cmd.slice(i, i + 2);
    if (two === "&&" || two === "||") {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
      i += 1;
      continue;
    }
    if (ch === "|" || ch === ";") {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

export function unwrapShellCommand(rawCommand) {
  const raw = String(rawCommand || "").replace(/\r\n?/g, "\n").trim();
  if (!raw) return { head: "", displayHead: "", extraLines: 0, heredocTarget: "" };

  const allLines = raw.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  if (!allLines.length) return { head: oneLine(raw), displayHead: oneLine(raw), extraLines: 0, heredocTarget: "" };

  while (allLines.length > 1 && SHELL_PREAMBLE_LINE_RE.test(allLines[0])) {
    allLines.shift();
  }

  let line = allLines[0];
  let extraLines = Math.max(0, allLines.length - 1);

  for (let i = 0; i < 4; i++) {
    const stripped = line.replace(SHELL_PREAMBLE_CHAIN_RE, "").trim();
    if (stripped === line) break;
    line = stripped;
    if (!line && extraLines > 0) {
      allLines.shift();
      while (allLines.length > 1 && SHELL_PREAMBLE_LINE_RE.test(allLines[0])) allLines.shift();
      line = allLines[0] || "";
      extraLines = Math.max(0, allLines.length - 1);
    }
  }

  // Heredoc file write: `cat <<'EOF' > path` or `cat > path <<'EOF'`
  const heredoc = line.match(/^cat\s+<<-?\s*['"]?[A-Za-z0-9_]+['"]?\s*(>>?)\s*(\S+)/)
    || line.match(/^cat\s+(>>?)\s*(\S+)\s+<<-?\s*['"]?[A-Za-z0-9_]+['"]?/);
  if (heredoc) {
    const target = heredoc[2].replace(/^['"]|['"]$/g, "");
    const label = `${heredoc[1] === ">>" ? "append" : "write"} ${shortPath(target)}`;
    return { head: label, displayHead: label, extraLines: 0, heredocTarget: target };
  }

  // Inline script: `node -e '...'`, `python3 -c '...'`
  const inlineScript = line.match(/^(python3?|node|ruby|perl)\s+-(?:c|e)\s+['"]?(.*)/);
  if (inlineScript && (extraLines > 0 || line.length > 72)) {
    const firstStmt = inlineScript[2].replace(/['"]$/, "").trim();
    const hint = firstStmt && firstStmt.length <= 36 && !firstStmt.includes("{") ? ` ${firstStmt}` : "";
    const label = `${inlineScript[1]} script${hint}`;
    return { head: label, displayHead: label, extraLines, heredocTarget: "" };
  }

  const head = oneLine(line);
  let displayHead = head;
  for (let i = 0; i < 3; i++) {
    const stripped = displayHead
      .replace(/\s*\|\s*(?:tail|head)(?:\s+(?:-[ncqvb]+\s*\d*|-\d+|\d+))*\s*$/i, "")
      .replace(/\s+2>&1\s*$/, "")
      .replace(/\s+2>\s*\/dev\/null\s*$/, "")
      .trim();
    if (!stripped || stripped === displayHead) break;
    displayHead = stripped;
  }
  return { head, displayHead, extraLines, heredocTarget: "" };
}

function detectFileMutationPath(rawCommand, unwrapped) {
  if (unwrapped.heredocTarget) return unwrapped.heredocTarget;
  const head = unwrapped.head;
  if (!head) return "";

  // `sed -i ... <file>`
  const sedInPlace = head.match(/\bsed\b[^|;&]*\s(?:-i\S*|--in-place(?:=\S*)?)\b[^|;&]*\s([^\s|;&'"-][^\s|;&'"]*)\s*$/);
  if (sedInPlace) return sedInPlace[1].replace(/^['"]|['"]$/g, "");

  // `tee [-a] <file>`
  const teeMatch = head.match(/\btee\s+(?:-a\s+)?([^\s|;&'"-][^\s|;&'"]*)/);
  if (teeMatch && teeMatch[1] !== "/dev/null") return teeMatch[1].replace(/^['"]|['"]$/g, "");

  // Direct output redirect `> path` or `>> path` (excluding /dev/null and fd dups)
  const withoutQuoted = head.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, "");
  const withoutSafe = withoutQuoted.replace(/\b2>&1\b/g, "").replace(/\b[12]?>\s*\/dev\/null\b/g, "");
  const redir = withoutSafe.match(/(?:^|[^0-9&])>>?\s*([^\s|;&<>'"]+)/);
  if (redir && redir[1] !== "/dev/null" && !redir[1].startsWith("&")) return redir[1];
  return "";
}

export function isReadOnlyBashCommand(rawCommand, unwrapped = unwrapShellCommand(rawCommand)) {
  const clean = String(rawCommand || "").replace(/\r\n?/g, "\n").trim();
  if (!clean) return false;
  const withoutQuoted = clean.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, "");
  const withoutSafe = withoutQuoted
    .replace(/\b2>&1\b/g, "")
    .replace(/\b[12]?>\s*\/dev\/null\b/g, "");
  if (/(?:^|[^0-9])>>?(?!&)/.test(withoutSafe)) return false;

  if (unwrapped.heredocTarget || !unwrapped.head || unwrapped.extraLines > 0) return false;
  const segments = splitShellSegments(unwrapped.head);
  if (!segments.length) return false;

  for (const segment of segments) {
    const tokens = segment.trim().split(/\s+/);
    let idx = 0;
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) idx += 1;
    if (tokens[idx] === "timeout" && idx + 1 < tokens.length) idx += 2;
    const cmd = tokens[idx];
    if (!cmd) return false;
    if (cmd === "sed") {
      if (tokens.slice(idx + 1).some((t) => /^-i/.test(t) || t === "--in-place")) return false;
      continue;
    }
    if (cmd === "find") {
      if (tokens.slice(idx + 1).some((t) => /^-(?:delete|exec|execdir|ok|okdir|fls|fprint|fprint0|fprintf)$/.test(t))) {
        return false;
      }
      continue;
    }
    if (cmd === "git") {
      let subIdx = idx + 1;
      while (subIdx < tokens.length && (tokens[subIdx] === "-C" || tokens[subIdx] === "--git-dir")) subIdx += 2;
      const sub = tokens[subIdx];
      if (!sub || !READ_ONLY_GIT_SUBS.has(sub)) return false;
      if (sub === "branch" && tokens.slice(subIdx + 1).some((t) => /^-([dDmM]|-delete|-move)/.test(t))) return false;
      if (sub === "tag" && tokens.slice(subIdx + 1).some((t) => /^-([aAdDf]|-delete)/.test(t))) return false;
      if (sub === "worktree" && tokens[subIdx + 1] !== "list") return false;
      if (sub === "remote") {
        const arg = tokens[subIdx + 1];
        if (arg && arg !== "-v" && arg !== "--verbose" && arg !== "show" && arg !== "get-url") return false;
      }
      continue;
    }
    if (cmd === "awk") {
      if (/\bsystem\s*\(|>>|(?:\bprint(?:f)?\b)[^;}\n]*(?:>(?!=)|\|\s*['"])/.test(segment)) return false;
      continue;
    }
    if (!READ_ONLY_HEADS.has(cmd)) return false;
  }
  return true;
}

export function isGrepNoMatch(rawCommand, { exit, isError, err, output } = {}, unwrapped = unwrapShellCommand(rawCommand)) {
  if (!isError) return false;
  if (exit !== undefined && exit !== 1) return false;
  const segments = splitShellSegments(unwrapped.head || "");
  const hasGrep = segments.some((seg) => {
    const tokens = seg.trim().split(/\s+/);
    let idx = 0;
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) idx += 1;
    if (tokens[idx] === "timeout" && idx + 1 < tokens.length) idx += 2;
    return /^(?:e|f)?grep$|^rg$|^ag$|^ack$/.test(tokens[idx] || "");
  });
  if (!hasGrep) return false;
  const body = String(err || output || "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !/^\[(exit \d+|timeout|cancelled)/.test(l))
    .join(" ");
  return body.length === 0;
}

export function normalizeCommandKey(rawCommand, unwrapped = unwrapShellCommand(rawCommand)) {
  return (unwrapped.head || oneLine(rawCommand)).replace(/\s+/g, " ").trim().toLowerCase().slice(0, 120);
}

export function classifyBashCall(call) {
  const raw = String(call?.command || "");
  const unwrapped = unwrapShellCommand(raw);
  const mutatedPath = detectFileMutationPath(raw, unwrapped);
  let category = "command";
  if (mutatedPath) category = "file";
  else if (isReadOnlyBashCommand(raw, unwrapped)) category = "explore";
  return {
    category,
    mutatedPath,
    commandKey: normalizeCommandKey(raw, unwrapped),
    displayHead: unwrapped.displayHead || oneLine(raw),
    extraLines: unwrapped.extraLines,
    isGrepNoMatch: isGrepNoMatch(raw, call, unwrapped),
  };
}
