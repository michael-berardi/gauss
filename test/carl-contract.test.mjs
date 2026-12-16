import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as gauss from "../src/index.js";

test("public index exports the full Carl contract surface", () => {
  const required = [
    "GaussAgent", "newSessionId", "resolveSessionDir", "loadImageParts", "extractAssistantText",
    "BASE_SYSTEM_PROMPT", "BASH_TOOL", "buildSystemPrompt", "buildWorkspaceHeader",
    "TranscriptStore", "estimateMessageChars", "estimateTokens", "validateMessages",
    "compactDeterministic", "compactOverflow",
    "emptyUsage", "computeCost", "addTurnUsage", "fmtCount", "formatMeterLine",
    "runBashTool", "runBashBatch", "validateBashArgs", "formatToolOutput",
    "SUPPORTED_PROVIDERS", "createProvider",
    "createAnthropicProvider", "toAnthropicMessages", "toAnthropicTools",
    "createOpenAiChatProvider", "createOpenAiResponsesProvider", "toChatMessages",
    "createGeminiProvider", "createClaudeCodeProvider", "createAgyProvider",
    "applyDefaultCacheBreakpoints", "capCacheBreakpoints",
    "DEFAULT_CONTEXT_WINDOW", "contextWindowsCachePath", "lookupModelContextWindow", "resolveModelContextWindow", "recordLearnedContextWindow",
  ];
  for (const name of required) {
    assert.ok(name in gauss, `missing export ${name} from src/index.js`);
  }
});

test("GaussAgent supports custom tools, parallel execution, beforeToolCall block/mutate, afterToolResult, and persistSession:false", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "gauss-carl-contract-"));
  const ghostDir = join(scratch, "never-created");
  try {
    let step = 0;
    const provider = {
      name: "mock",
      async complete({ messages }) {
        step += 1;
        if (step === 1) {
          return {
            content: [
              { type: "tool_use", id: "t1", name: "slow_echo", input: { value: "a" } },
              { type: "tool_use", id: "t2", name: "slow_echo", input: { value: "b" } },
              { type: "tool_use", id: "t3", name: "blocked_tool", input: { x: 1 } },
            ],
            stopReason: "tool_use",
            usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
          };
        }
        const toolMsgs = messages.filter((m) => m.role === "tool");
        return {
          content: [{ type: "text", text: toolMsgs.map((m) => `${m.name}:${m.content}`).join("|") }],
          stopReason: "end_turn",
          usage: { input: 20, output: 10, cacheRead: 0, cacheWrite: 0 },
        };
      },
    };

    let active = 0;
    let peak = 0;
    const tools = [
      {
        name: "slow_echo",
        description: "echo after delay",
        parameters: { type: "object", properties: { value: { type: "string" } } },
        async execute(_id, args) {
          active += 1;
          peak = Math.max(peak, active);
          await new Promise((r) => setTimeout(r, 40));
          active -= 1;
          return { output: `echo:${args.value}${args.tagged ? ":tagged" : ""}` };
        },
      },
      {
        name: "blocked_tool",
        description: "always blocked",
        parameters: { type: "object", properties: {} },
        async execute() {
          throw new Error("should never execute");
        },
      },
    ];

    const agent = new gauss.GaussAgent({
      provider,
      model: "mock-1",
      cwd: scratch,
      sessionDir: ghostDir,
      persistSession: false,
      workspaceHeader: false,
      meter: false,
      tools,
      beforeToolCall: async (tc) => {
        if (tc.name === "blocked_tool") return { block: true, reason: "denied by guard" };
        if (tc.name === "slow_echo") return { input: { ...tc.input, tagged: true } };
      },
      afterToolResult: async (tc, res) => {
        if (tc.name === "slow_echo") return { ...res, output: `[capped]${res.output}` };
      },
    });

    const out = await agent.runTurn("run both");
    assert.equal(peak, 2, "custom tools must execute concurrently");
    assert.equal(existsSync(ghostDir), false, "persistSession:false must not create session dir");
    assert.match(out.text, /slow_echo:\[capped\]echo:a:tagged/);
    assert.match(out.text, /slow_echo:\[capped\]echo:b:tagged/);
    assert.match(out.text, /blocked_tool:denied by guard/);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("GaussAgent supports steer() mid-turn injection and abort() clean cancellation", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "gauss-carl-steer-"));
  try {
    let calls = 0;
    const seen = [];
    let agentRef;
    const provider = {
      name: "mock",
      async complete({ messages }) {
        calls += 1;
        seen.push(messages.map((m) => m.role));
        if (calls === 1) {
          return {
            content: [{ type: "tool_use", id: "c1", name: "work", input: {} }],
            stopReason: "tool_use",
            usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0 },
          };
        }
        const steered = messages.at(-1)?.content?.[0]?.text || "";
        return {
          content: [{ type: "text", text: `heard:${steered}` }],
          stopReason: "end_turn",
          usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0 },
        };
      },
    };
    agentRef = new gauss.GaussAgent({
      provider,
      model: "mock-1",
      cwd: scratch,
      persistSession: false,
      workspaceHeader: false,
      meter: false,
      tools: [{
        name: "work",
        description: "work",
        parameters: { type: "object", properties: {} },
        async execute() {
          agentRef.steer("change of plans");
          return { output: "ok" };
        },
      }],
    });
    const res = await agentRef.runTurn("start");
    assert.equal(res.text, "heard:change of plans");
    assert.equal(res.aborted, false);
    assert.deepEqual(seen[1], ["user", "assistant", "tool", "user"]);

    // Abort during slow provider call
    const slowProvider = {
      name: "mock-slow",
      complete({ signal }) {
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          }, { once: true });
        });
      },
    };
    const abortAgent = new gauss.GaussAgent({
      provider: slowProvider,
      model: "mock-1",
      cwd: scratch,
      persistSession: false,
      workspaceHeader: false,
      meter: false,
    });
    setTimeout(() => abortAgent.abort(), 25);
    const abortedRes = await abortAgent.runTurn("hang");
    assert.equal(abortedRes.aborted, true);
    assert.equal(abortedRes.stopReason, "aborted");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("toChatMessages replays reasoning fields only for the matching model and supports reasoning_details", () => {
  const thought = "Plan step 1";
  for (const field of ["reasoning_content", "reasoning", "reasoning_text"]) {
    const msgs = gauss.toChatMessages("sys", [
      { role: "user", content: [{ type: "text", text: "hi" }] },
      { role: "assistant", model: "reasoner-a", content: [{ type: "thinking", thinking: thought, thinkingField: field, signature: field }, { type: "text", text: "ok" }] },
    ], { targetModel: "reasoner-a" });
    assert.equal(msgs[2][field], thought);

    const cross = gauss.toChatMessages("sys", [
      { role: "user", content: [{ type: "text", text: "hi" }] },
      { role: "assistant", model: "reasoner-b", content: [{ type: "thinking", thinking: thought, thinkingField: field, signature: field }, { type: "text", text: "ok" }] },
    ], { targetModel: "reasoner-a" });
    assert.equal(cross[2][field], undefined, "must not replay reasoning across different models");
  }

  const details = [{ type: "reasoning.text", text: thought, format: "unknown", index: 0 }];
  const withDetails = gauss.toChatMessages("sys", [
    { role: "user", content: [{ type: "text", text: "hi" }] },
    { role: "assistant", model: "or-model", content: [{ type: "thinking", thinking: thought, reasoningDetails: details, signature: JSON.stringify(details) }, { type: "text", text: "ok" }] },
  ], { targetModel: "or-model" });
  assert.deepEqual(withDetails[2].reasoning_details, details);
});
