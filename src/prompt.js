import { readdirSync } from "node:fs";
import { basename } from "node:path";

/**
 * Minimal purely descriptive runtime prompt (~125 words).
 * No prescribed workflows, no checklist bloat, no mandatory tool description tax.
 * Leaves strategy, batching, verification, and context pruning to the model.
 */
export const BASE_SYSTEM_PROMPT = [
  "You are a coding agent in a minimal runtime: one loop sends this conversation to you, runs any `bash` calls you emit (concurrently when you emit several), and returns their output. Nothing else is prescribed; approach the task as efficiently and accurately as you see fit.",
  "",
  "Tool: `bash(command, timeout_s?)` runs in the workspace directory via non-login bash. Multiple `bash` calls in one turn execute in parallel. Long outputs are truncated with a saved file path for slicing. Detached jobs can run via `nohup CMD > LOG 2>&1 &`; they are stopped when this Gauss process exits unless started as `GAUSS_KEEP_JOB=1 nohup CMD …`.",
  "",
  "Context: your conversation is stored as JSON in `$GAUSS_TRANSCRIPT` and reloaded whenever it changes. You can inspect or prune it directly or with `gauss ctx stat|prune`. To view an image, add `{\"type\":\"image\",\"path\":\"/abs/path.png\"}` in a user message or read it on the next turn.",
  "",
  "When the task is complete, reply without calling a tool.",
].join("\n");

/**
 * Lean single-tool schema: zero mandatory `description` parameter tax.
 * Saves both schema input tokens and per-tool-call output tokens vs FreeHand.
 */
export const BASH_TOOL = Object.freeze({
  name: "bash",
  description:
    "Run a bash command in the workspace. Returns stdout+stderr; process group is killed after timeout_s seconds.",
  parameters: {
    type: "object",
    properties: {
      command: { type: "string", description: "Shell command to execute" },
      timeout_s: { type: "integer", description: "Optional timeout in seconds (1..86400)" },
    },
    required: ["command"],
    additionalProperties: false,
  },
});

const SNAPSHOT_IGNORE = new Set([
  ".git", "node_modules", "__pycache__", ".venv", "venv", ".pytest_cache", ".mypy_cache", ".DS_Store",
]);

/**
 * Compact 1-line workspace metadata snapshot for Turn 1 (zero file reads).
 * Eliminates the wasted Turn-1 `ls` round-trip on most coding tasks while keeping
 * the system prompt byte-for-byte immutable for prompt caching.
 */
export function buildWorkspaceHeader(workdir, transcriptPath, { includeSnapshot = true, maxEntries = 30 } = {}) {
  const parts = [`cwd=${workdir}`, ...(transcriptPath ? [`transcript=${transcriptPath}`] : [])];
  if (includeSnapshot) {
    try {
      const entries = readdirSync(workdir, { withFileTypes: true })
        .filter((d) => !SNAPSHOT_IGNORE.has(d.name))
        .sort((a, b) => a.name.localeCompare(b.name));
      if (entries.length > 0) {
        const shown = entries
          .slice(0, maxEntries)
          .map((d) => (d.isDirectory() ? `${d.name}/` : d.name));
        const extra = entries.length > maxEntries ? `, +${entries.length - maxEntries} more` : "";
        parts.push(`entries=[${shown.join(", ")}${extra}]`);
      }
    } catch {
      // Unreadable cwd; omit snapshot cleanly
    }
  }
  return `[env ${parts.join(" | ")}]`;
}

const EPHEMERAL_SYSTEM_PROMPT = BASE_SYSTEM_PROMPT.replace(
  /\n\nContext: your conversation is stored as JSON in `\$GAUSS_TRANSCRIPT`[^\n]*/,
  "",
);

export function buildSystemPrompt({ customPrompt, appendPrompt, extraContext, persistSession = true } = {}) {
  let prompt = customPrompt ? String(customPrompt) : (persistSession === false ? EPHEMERAL_SYSTEM_PROMPT : BASE_SYSTEM_PROMPT);
  if (extraContext) prompt += `\n\n${extraContext}`;
  if (appendPrompt) prompt += `\n\n${appendPrompt}`;
  return prompt;
}

export function workspaceName(workdir) {
  return basename(workdir) || workdir;
}
