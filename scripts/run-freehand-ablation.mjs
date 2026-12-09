#!/usr/bin/env node
/**
 * Controlled ablation driver replicating the Microsoft FreeHand model-facing design
 * over the exact same Claude Code relay transport so token/cost/latency differences
 * against Gauss are strictly attributable to harness design choices:
 * - FreeHand's ~200-word prompt
 * - FreeHand's mandatory `description` parameter on `bash` (~180-word schema + per-call output)
 * - No Turn-1 workspace snapshot
 * - Sequential `bash -lc` execution with `$ command` output echo
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createClaudeCodeProvider } from "../src/providers/claude-code/index.js";
import { formatPiAgentEnd } from "../src/compat/formats.js";
import { addTurnUsage, emptyUsage } from "../src/meter.js";
import { TranscriptStore } from "../src/transcript.js";

const FREEHAND_PROMPT = `You are a coding agent. You run inside a minimal framework: one loop that sends this conversation to you, executes the tools you call, and appends their results. Nothing else is decided for you. How you approach the task, how you use your context, and so on are all yours to manage. We do not restrict how you complete the task; your goal is to complete it as efficiently and accurately as possible, giving it your best effort.

Tool: bash.

Your editable context is stored in {transcript_path}. The framework writes it after every turn. You can edit it to remove, shorten or reorganize anything; if the file changes, your version is what gets sent next. Good context management should reduce overhead and remove irrelevant information from the context so you can stay more focused and do better work.

After each turn the framework appends one line with the turn number, the current context size, tokens and cost so far, and elapsed time. When the task is done, reply without calling a tool: that reply ends the task, so say what was produced and where.`;

const FREEHAND_TOOL = {
  name: "bash",
  description:
    "Run a bash command (bash -lc) in the workdir. Returns combined stdout+stderr and the exit code; the process group is killed after timeout_s seconds. For a job that should keep running, start it detached and log to a file: nohup CMD > LOG 2>&1 & then read LOG later.",
  parameters: {
    type: "object",
    properties: {
      command: { type: "string" },
      timeout_s: { type: "integer", description: "seconds before the command is killed" },
      description: {
        type: "string",
        description:
          "Required: a clear, concise description of what this command does, in active voice and in the person's language. Never use words like 'complex' or 'risk'; just describe what it does. Use plain words, not internal reasoning. Do not echo the command's text, flags or file paths: the person often reads this description without seeing the command. For simple commands (git, npm, standard CLI tools), keep it brief (about 5-10 English words): ls -> 'List files in current directory'; git status -> 'Show working tree status'; npm install -> 'Install package dependencies'. For commands harder to parse at a glance (pipes, obscure flags, etc.), add enough context to clarify what they do.",
      },
    },
    required: ["command", "description"],
    additionalProperties: false,
  },
};

function runLoginBash(cmd, cwd, timeoutS = 120) {
  const t0 = performance.now();
  return new Promise((resolveRun) => {
    const child = spawn("/bin/bash", ["-lc", cmd], { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let out = `$ ${cmd}\n`;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { out += d; });
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, timeoutS * 1000);
    child.once("close", (code) => {
      clearTimeout(timer);
      const dur = ((performance.now() - t0) / 1000).toFixed(2);
      if (out.length > 16000) out = `${out.slice(0, 8000)}\n...[truncated]...\n${out.slice(-6000)}`;
      resolveRun({ output: `${out}\n[exit ${code ?? 1} in ${dur}s]`, exitCode: code ?? 1 });
    });
  });
}

let model = "";
let effort = "medium";
let cwd = process.cwd();
let prompt = "";
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (a === "--model") model = process.argv[++i];
  else if (a === "--effort") effort = process.argv[++i];
  else if (a === "--cwd") cwd = resolve(process.argv[++i]);
  else if (a === "-p") prompt = process.argv[++i];
}

const sessDir = mkdtempSync(join(tmpdir(), "fh-abl-"));
const store = new TranscriptStore(sessDir);
const provider = createClaudeCodeProvider({ env: process.env });
const sys = FREEHAND_PROMPT.replace("{transcript_path}", store.file);
const usage = emptyUsage();
const tStart = Date.now();

try {
  store.messages.push({ role: "user", content: [{ type: "text", text: prompt }] });
  let finalText = "";
  for (let step = 0; step < 30; step++) {
    const resp = await provider.complete({ systemPrompt: sys, messages: store.messages, tools: [FREEHAND_TOOL], model, effort });
    addTurnUsage(usage, resp.usage || {});
    store.messages.push({ role: "assistant", content: resp.content || [] });
    const text = (resp.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");
    if (text) finalText = text;
    const calls = (resp.content || []).filter((b) => b.type === "tool_use");
    if (!calls.length) break;
    // Sequential bash -lc (FreeHand behavior)
    for (let i = 0; i < calls.length; i++) {
      const c = calls[i];
      usage.tools += 1;
      const r = await runLoginBash(String(c.input?.command || ""), cwd, Number(c.input?.timeout_s || 120));
      const meter = i === calls.length - 1
        ? `\n[turn ${usage.turns} | context ${usage.input + usage.cacheRead + usage.cacheWrite} tokens | elapsed ${((Date.now() - tStart) / 1000).toFixed(1)}s]`
        : "";
      store.messages.push({ role: "tool", tool_use_id: c.id, name: "bash", content: r.output + meter, is_error: r.exitCode !== 0 });
    }
    store.save({ good: true });
  }
  process.stdout.write(`${formatPiAgentEnd({ text: finalText, usage, turns: usage.turns, messages: store.messages })}\n`);
} finally {
  await provider.close();
  rmSync(sessDir, { recursive: true, force: true });
}
