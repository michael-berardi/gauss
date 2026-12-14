import { BASH_TOOL } from "./prompt.js";
import { createTodoTool, hasActiveTodoPlan } from "./todo.js";
import { createUsapManager } from "./usap.js";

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
  description: "Load plan (todo) and parallel subagent (USAP) tools for multi-step or parallel work.",
  parameters: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
});

const HEAVY_PROMPT_RE = new RegExp(
  "\\b(?:usap|sub-?agents?|delegat\\w*|in parallel|parallel(?:ly)? (?:workers?|tasks?|agents?|waves?|work)|fan[- ]?out|" +
  "dispatch (?:the )?(?:tasks?|work|agents?|workers?|sub-?agents?)|spawn (?:\\w+ )?(?:agents?|workers?)|" +
  "to-?do (?:list|tool)|todo (?:list|tool)|task (?:list|tracking)|track (?:the |these |your |each )?(?:tasks|steps|progress|plan))\\b",
  "i",
);

export function promptAsksForHeavyTools(text) {
  return HEAVY_PROMPT_RE.test(String(text || ""));
}

export function createLazyToolset({
  getSessionDir,
  persistSession = true,
  preload = false,
  createWorkerAgent,
  getWorkerDefaults,
  onTodoChange,
  onUsapChange,
} = {}) {
  const todoTool = createTodoTool({ getSessionDir, persistSession, onChange: onTodoChange });
  const usap = createUsapManager({ createAgent: createWorkerAgent, getDefaults: getWorkerDefaults, onChange: onUsapChange });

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
    async execute() {
      activate("loader");
      return {
        output: [
          "Tools now available from your next step: todo, usap_subagents, usap_hub.",
          "- todo: phased plan tracker (op: init|start|done|drop|rm|block|unblock|append|view) — init uses list:[{phase, items:[\"...\"]}]; updates use task (substring, \"1\", or \"1.2\"), phase, or items; updates the pinned TUI plan panel.",
          "- usap_subagents: run independent tasks concurrently with bounded headless worker agents (goal, tasks:[{label, task}], background?:true; poll via usap_hub).",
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
      if (toolCalls >= LAZY_CALL_THRESHOLD) return activate("calls");
      return false;
    },
    syncSession() {
      const st = todoTool.getState();
      if (!loaded && st.phases.length > 0) activate("existing_plan");
      try { onTodoChange?.(st); } catch { /* ignore */ }
    },
    getTools() {
      return loaded
        ? [BASH_TOOL, todoTool, usap.dispatchTool, usap.hubTool]
        : [BASH_TOOL, loadToolsTool];
    },
    async close() {
      await usap.cancelAll();
    },
  };
}
