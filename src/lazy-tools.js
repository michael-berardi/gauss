import { BASH_TOOL } from "./prompt.js";
import { createTodoTool, hasActiveTodoPlan } from "./todo.js";
import { createUsapManager, USAP_DISPATCH_HINT } from "./usap.js";

/**
 * Zero-cost lazy loader for Gauss interactive sessions (and opt-in --long).
 * Starts with only `bash` + tiny `load_tools` (~25 tokens, zero prompt bloat).
 * Activates `todo`, `usap_subagents`, and `usap_hub` together in one shot when:
 *   1. The model calls `load_tools`,
 *   2. The prompt explicitly requests delegation, parallel workers, USAP, or todo/plan tracking,
 *   3. The session already has an active `todo.json` plan on disk,
 *   4. Long work crosses `LAZY_CALL_THRESHOLD` (10 tool calls), or
 *   5. The operator passes `--long` (`preload: true`).
 */

export const LOAD_TOOLS_NAME = "load_tools";
export const LAZY_CALL_THRESHOLD = 10;

export const LOAD_TOOLS_SCHEMA = Object.freeze({
  name: LOAD_TOOLS_NAME,
  description: "Load plan (todo) and USAP parallel subagent tools (usap_subagents, usap_hub). Always prefer USAP over spawning raw CLI subagents via bash.",
  parameters: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
});

const LITERAL_TOOL_RE = /\b(?:usap_subagents|usap_hub|load_tools)\b/i;
const CONCURRENCY_RE = new RegExp(
  "\\b(?:usaps?|sub[- ]?agents?|fan[- ]?out|paralleliz\\w*|in parallel|"
  + "parallel(?:ly)?(?:\\s+[\\w.-]+){0,3}\\s+(?:workers?|tasks?|sub[- ]?agents?|agents?|waves?|work)|"
  + "dispatch\\s+(?:the\\s+)?(?:tasks?|work|sub[- ]?agents?|agents?|workers?)|"
  + "spawn\\s+(?:[\\w.-]+\\s+){0,3}(?:sub[- ]?agents?|agents?|workers?))\\b",
  "i",
);
const PLAN_RE = /\b(?:to[- ]?do\s+(?:list|tool)|todo\s+(?:list|tool)|task\s+(?:list|tracking)|track\s+(?:the\s+|these\s+|your\s+|each\s+)?(?:tasks|steps|progress|plan))\b/i;
const DELEGATE_RE = /\bdelegat\w*\b/gi;
const DELEGATE_NEGATED_RE = /\b(?:do not|don'?t|never|avoid|without|not to)\s+$/i;
const DELEGATE_CODE_NOUN_RE = /^\s+(?:method|function|class|handler|pattern|interface|prop|property|event|listener|callback|type|protocol)\b/i;

export function promptAsksForHeavyTools(text) {
  const normalized = String(text || "").replace(/\s+/g, " ").trim();
  if (!normalized) return false;
  if (LITERAL_TOOL_RE.test(normalized) || CONCURRENCY_RE.test(normalized) || PLAN_RE.test(normalized)) {
    return true;
  }
  for (const m of normalized.matchAll(DELEGATE_RE)) {
    const before = normalized.slice(Math.max(0, m.index - 24), m.index);
    const after = normalized.slice(m.index + m[0].length, m.index + m[0].length + 24);
    if (DELEGATE_NEGATED_RE.test(before)) continue;
    if (DELEGATE_CODE_NOUN_RE.test(after)) continue;
    return true;
  }
  return false;
}

export function createLazyToolset({
  getSessionDir,
  persistSession = true,
  preload = false,
  createWorkerAgent,
  getWorkerDefaults,
  checkRoute,
  onTodoChange,
  onUsapChange,
  onAutoActivate,
} = {}) {
  const todoTool = createTodoTool({ getSessionDir, persistSession, onChange: onTodoChange });
  const usap = createUsapManager({ createAgent: createWorkerAgent, getDefaults: getWorkerDefaults, checkRoute, onChange: onUsapChange });

  let loaded = Boolean(preload) || (persistSession && hasActiveTodoPlan(getSessionDir?.()));
  let reason = loaded ? (preload ? "preload" : "existing_plan") : "";
  let toolCalls = 0;

  function activate(why) {
    if (loaded) return false;
    loaded = true;
    reason = why;
    return true;
  }

  const loadToolsTool = {
    ...LOAD_TOOLS_SCHEMA,
    _gaussLazyUsap: true,
    async execute() {
      activate("loader");
      return {
        output: [
          "Tools now available from your next step: todo, usap_subagents, usap_hub.",
          "- todo: phased plan tracker (op: init|start|done|drop|rm|block|unblock|append|view) — init uses list:[{phase, items:[\"...\"]}] (or listJson on bridges that strip nested arrays); updates use task (substring, \"1\", or \"1.2\"), phase, or items; updates the pinned TUI plan panel.",
          "- usap_subagents: run independent tasks concurrently with bounded headless worker agents (goal, tasks:[{label, task}] or tasksJson, background?:true; poll via usap_hub). Always prefer usap_subagents over spawning raw CLI subagents via bash.",
          USAP_DISPATCH_HINT,
        ].join("\n"),
        isError: false,
      };
    },
  };

  return {
    todoTool,
    usap,
    get loaded() { return loaded; },
    get reason() { return reason; },
    activate,
    maybeActivateFromPrompt(text) {
      if (!loaded && promptAsksForHeavyTools(text)) return activate("prompt");
      return false;
    },
    onToolCompleted(toolName) {
      if (loaded || toolName === LOAD_TOOLS_NAME) return false;
      toolCalls += 1;
      if (toolCalls >= LAZY_CALL_THRESHOLD) {
        const changed = activate("calls");
        if (changed) {
          try { onAutoActivate?.("calls"); } catch { /* ignore */ }
        }
        return changed;
      }
      return false;
    },
    syncSession() {
      const st = todoTool.getState();
      if (!loaded && st.phases.length > 0) activate("existing_plan");
      try { onTodoChange?.(st); } catch { /* ignore */ }
    },
    async resetSession({ clearTodo = false, resetLoaded = false } = {}) {
      await usap.cancelAll({ clear: true });
      toolCalls = 0;
      if (clearTodo || !persistSession) todoTool.reset();
      if (resetLoaded) {
        loaded = Boolean(preload) || (persistSession && hasActiveTodoPlan(getSessionDir?.()));
        reason = loaded ? (preload ? "preload" : "existing_plan") : "";
      }
      this.syncSession();
    },
    getTools() {
      return loaded
        ? [BASH_TOOL, todoTool, usap.dispatchTool, usap.hubTool]
        : [BASH_TOOL, loadToolsTool];
    },
    async close() {
      await usap.close();
    },
  };
}
