#!/usr/bin/env node
/**
 * Paired, interleaved A/B benchmark comparing Gauss against Pi (and optional Claude Code)
 * on identical fresh fixtures with hidden deterministic checkers.
 *
 * Provider-neutral: requires explicit --tasks-dir, --model, and optional --effort/--rates.
 */
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const NODE_GAUSS_BIN = join(ROOT, "bin", "gauss");

function parseBenchArgs(argv) {
  const opts = {
    tasksDir: "",
    model: "",
    effort: "medium",
    arms: ["gauss", "pi"],
    tasks: [],
    claudeConfigDir: process.env.CLAUDE_CONFIG_DIR || "",
    gaussBin: process.env.PB_GAUSS_BIN || NODE_GAUSS_BIN,
    piBin: process.env.PB_PI_BIN || "pi",
    piAgentDir: process.env.PB_PI_AGENT_DIR || join(homedir(), ".pi", "agent"),
    rates: { i: 2e-6, cr: 1e-7, cw: 2.5e-6, o: 1e-5 },
    timeoutMs: 180_000,
    outFile: "",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === "--tasks-dir") opts.tasksDir = resolve(next());
    else if (a === "--model") opts.model = next();
    else if (a === "--effort") opts.effort = next();
    else if (a === "--arms") opts.arms = next().split(",").filter(Boolean);
    else if (a === "--tasks") opts.tasks = next().split(",").filter(Boolean);
    else if (a === "--claude-config-dir") opts.claudeConfigDir = resolve(next());
    else if (a === "--gauss-bin") opts.gaussBin = resolve(next());
    else if (a === "--pi-bin") opts.piBin = next();
    else if (a === "--rates") opts.rates = JSON.parse(next());
    else if (a === "--timeout-ms") opts.timeoutMs = Number(next());
    else if (a === "--out") opts.outFile = resolve(next());
  }
  if (!opts.tasksDir || !opts.model) {
    process.stderr.write(
      "Usage: node scripts/bench-vs-pi.mjs --tasks-dir <dir> --model <id> [--effort medium] "
      + "[--arms gauss,pi] [--tasks t1,t2] [--claude-config-dir <dir>] [--gauss-bin <native binary>] [--rates '{\"i\":...}'] [--out results.json]\n",
    );
    process.exit(2);
  }
  return opts;
}

function runCmd(cmd, args, { cwd, env, timeoutMs }) {
  const t0 = performance.now();
  return new Promise((resolveRun) => {
    const child = spawn(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
    }, timeoutMs);
    timer.unref?.();
    child.once("close", (code) => {
      clearTimeout(timer);
      resolveRun({ code: code ?? (timedOut ? 124 : 1), stdout, stderr, durationMs: performance.now() - t0, timedOut });
    });
  });
}

function parsePiJson(stdout) {
  let agentEnd = null;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const ev = JSON.parse(line);
      if (ev?.type === "agent_end") agentEnd = ev;
    } catch { /* ignore */ }
  }
  if (!agentEnd) return { error: "missing agent_end event" };
  const assistants = (agentEnd.messages || []).filter((m) => m.role === "assistant");
  if (!assistants.length) return { error: "no assistant message" };
  if (assistants.at(-1)?.stopReason === "error") {
    return { error: `provider error: ${assistants.at(-1)?.errorMessage || "unknown"}` };
  }
  const usage = { i: 0, cr: 0, cw: 0, o: 0, turns: 0, tools: 0 };
  let text = "";
  for (const m of assistants) {
    const u = m.usage || {};
    usage.i += u.input || 0;
    usage.cr += u.cacheRead || 0;
    usage.cw += u.cacheWrite || 0;
    usage.o += u.output || 0;
    usage.turns += 1;
    for (const c of m.content || []) {
      if (["toolCall", "tool_call", "tool_use"].includes(c.type)) usage.tools += 1;
    }
    const t = (m.content || []).filter((c) => c.type === "text").map((c) => c.text || "").join("");
    if (t) text = t;
  }
  return { usage, text };
}

// The native binary prints one JSON object with the totals of the run. Claude Code runs the model loop, so model turns are not reported.
function parseNativeJson(stdout) {
  try {
    const { usage: u, text, error } = JSON.parse(stdout.trim());
    if (error || !u) return { error: error || "no usage in the result" };
    return { usage: { i: u.input || 0, cr: u.cacheRead || 0, cw: u.cacheWrite || 0, o: u.output || 0, turns: 0, tools: 0 }, text: text || "" };
  } catch (err) {
    return { error: err.message };
  }
}

function parseClaudeJson(stdout) {
  try {
    const j = JSON.parse(stdout.trim());
    if (!j || typeof j !== "object" || !j.usage || j.is_error) {
      return { error: j?.result || "invalid claude json" };
    }
    const u = j.usage;
    return {
      usage: {
        i: u.input_tokens || 0,
        cr: u.cache_read_input_tokens || 0,
        cw: u.cache_creation_input_tokens || 0,
        o: u.output_tokens || 0,
        turns: j.num_turns || 1,
        tools: 0,
      },
      text: j.result || "",
    };
  } catch (err) {
    return { error: err.message };
  }
}

function costOf(u, rates) {
  return (u.i * rates.i) + (u.cr * rates.cr) + (u.cw * rates.cw) + (u.o * rates.o);
}

function setupPiAgentDir(workDir, srcAgentDir) {
  const ad = join(workDir, "pi-agent");
  mkdirSync(ad, { recursive: true, mode: 0o700 });
  for (const name of ["auth.json", "models.json"]) {
    const src = join(srcAgentDir, name);
    if (existsSync(src)) cpSync(src, join(ad, name));
  }
  let packages = [];
  try {
    const raw = JSON.parse(readFileSync(join(srcAgentDir, "settings.json"), "utf8"));
    for (const entry of raw.packages || []) {
      if (typeof entry !== "string") continue;
      const abs = entry.startsWith(".") ? resolve(srcAgentDir, entry) : entry;
      if (existsSync(join(abs, "package.json"))) {
        const pkg = JSON.parse(readFileSync(join(abs, "package.json"), "utf8"));
        if (pkg.name === "steak-pi") packages.push(abs);
      }
    }
  } catch { /* ignore */ }
  writeFileSync(join(ad, "settings.json"), JSON.stringify({ quietStartup: true, packages }), { mode: 0o600 });
  const localDir = join(srcAgentDir, "local");
  if (existsSync(localDir)) symlinkSync(localDir, join(ad, "local"));
  return ad;
}

async function runArm(arm, taskId, prompt, workDir, opts, piAgentDir) {
  const fixtureDir = join(workDir, `fix-${arm}-${taskId}`);
  execFileSync("python3", [join(opts.tasksDir, "gen_fixture.py"), fixtureDir], { stdio: "ignore" });

  const baseEnv = { ...process.env };
  if (opts.claudeConfigDir) {
    baseEnv.CLAUDE_CONFIG_DIR = opts.claudeConfigDir;
    baseEnv.GAUSS_CLAUDE_CODE_CONFIG_DIR = opts.claudeConfigDir;
    baseEnv.PI_CLAUDE_CODE_CONFIG_DIR = opts.claudeConfigDir;
  }

  let res;
  let parsed;
  if (arm === "gauss" && opts.gaussBin !== NODE_GAUSS_BIN) {
    res = await runCmd(opts.gaussBin, [
      "--provider", "claude-code", "--model", opts.model, "--effort", opts.effort,
      "--json", "--no-persist", "--cwd", fixtureDir, "-p", prompt,
    ], { cwd: fixtureDir, env: baseEnv, timeoutMs: opts.timeoutMs });
    parsed = parseNativeJson(res.stdout);
  } else if (arm === "gauss") {
    res = await runCmd(opts.gaussBin, [
      "--provider", "claude-code",
      "--model", opts.model,
      "--effort", opts.effort,
      "--mode", "json",
      "--no-session",
      "--bare",
      "--cwd", fixtureDir,
      "-p", prompt,
    ], { cwd: fixtureDir, env: baseEnv, timeoutMs: opts.timeoutMs });
    parsed = parsePiJson(res.stdout);
  } else if (arm === "pi") {
    res = await runCmd(opts.piBin, [
      "-p", "--mode", "json", "--no-session",
      "--model", `claude-code/${opts.model}`,
      "--thinking", opts.effort,
      prompt,
    ], { cwd: fixtureDir, env: { ...baseEnv, PI_CODING_AGENT_DIR: piAgentDir }, timeoutMs: opts.timeoutMs });
    parsed = parsePiJson(res.stdout);
  } else if (arm === "freehand-design") {
    // Controlled ablation replicating Microsoft FreeHand's exact model-facing surface:
    // ~200-word prompt, mandatory `description` parameter on bash, no turn-1 workspace snapshot, sequential bash -lc.
    res = await runCmd("node", [
      join(ROOT, "scripts", "run-freehand-ablation.mjs"),
      "--model", opts.model,
      "--effort", opts.effort,
      "--cwd", fixtureDir,
      "-p", prompt,
    ], { cwd: fixtureDir, env: baseEnv, timeoutMs: opts.timeoutMs });
    parsed = parsePiJson(res.stdout);
  } else if (arm === "claude-code") {
    res = await runCmd("claude", [
      "-p", "--model", opts.model, "--effort", opts.effort,
      "--no-session-persistence", "--setting-sources", "", "--disable-slash-commands",
      "--strict-mcp-config", "--no-chrome", "--permission-mode", "acceptEdits",
      "--allowedTools", "Bash,Read,Edit,Write,Glob,Grep", "--output-format", "json",
      prompt,
    ], { cwd: fixtureDir, env: baseEnv, timeoutMs: opts.timeoutMs });
    parsed = parseClaudeJson(res.stdout);
  } else {
    throw new Error(`Unknown arm: ${arm}`);
  }

  if (res.code !== 0 || parsed.error) {
    return {
      arm, taskId, ok: false, pass: false,
      error: parsed.error || `exit ${res.code}: ${res.stderr.slice(-200)}`,
      durationMs: res.durationMs,
      cost: 0,
      usage: { i: 0, cr: 0, cw: 0, o: 0, turns: 0, tools: 0 },
    };
  }

  const ansFile = join(workDir, `ans-${arm}-${taskId}.txt`);
  writeFileSync(ansFile, parsed.text || "", "utf8");
  let pass = false;
  let checkReason = "";
  try {
    const verdict = execFileSync("python3", [join(opts.tasksDir, "checks", "check.py"), taskId, ansFile], {
      cwd: fixtureDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    // ParetoBench exits zero for both verdicts. Only the JSON literal true is a pass.
    pass = verdict.trim() === "true";
    if (!pass) checkReason = verdict.trim() === "false" ? "checker returned false" : "invalid checker output";
  } catch (err) {
    checkReason = `checker failed (${err.status ?? err.code ?? "unknown"})`;
    if (err.stderr?.trim()) checkReason += ": " + err.stderr.trim().slice(-200);
  }

  rmSync(fixtureDir, { recursive: true, force: true });
  return {
    arm,
    taskId,
    ok: true,
    pass,
    checkReason,
    durationMs: res.durationMs,
    cost: costOf(parsed.usage, opts.rates),
    usage: parsed.usage,
  };
}

function summarize(rows, arm) {
  const mine = rows.filter((r) => r.arm === arm);
  const ok = mine.filter((r) => r.ok);
  const passed = mine.filter((r) => r.pass).length;
  const meanMs = ok.length ? ok.reduce((s, r) => s + r.durationMs, 0) / ok.length : 0;
  const meanCost = ok.length ? ok.reduce((s, r) => s + r.cost, 0) / ok.length : 0;
  const totalCost = ok.reduce((s, r) => s + r.cost, 0);
  const meanTurns = ok.length ? ok.reduce((s, r) => s + (r.usage.turns || 0), 0) / ok.length : 0;
  const meanOut = ok.length ? ok.reduce((s, r) => s + (r.usage.o || 0), 0) / ok.length : 0;
  const meanCW = ok.length ? ok.reduce((s, r) => s + (r.usage.cw || 0), 0) / ok.length : 0;
  const meanCR = ok.length ? ok.reduce((s, r) => s + (r.usage.cr || 0), 0) / ok.length : 0;
  return { arm, n: mine.length, passed, errors: mine.length - ok.length, meanMs, meanCost, totalCost, meanTurns, meanOut, meanCW, meanCR };
}

async function main() {
  const opts = parseBenchArgs(process.argv.slice(2));
  const tasksMap = JSON.parse(readFileSync(join(opts.tasksDir, "tasks.json"), "utf8"));
  const taskIds = opts.tasks.length ? opts.tasks : Object.keys(tasksMap);
  const meta = {
    model: opts.model, effort: opts.effort, arms: opts.arms, tasks: taskIds,
    rates: opts.rates, timeoutMs: opts.timeoutMs, startedAt: new Date().toISOString(),
    gaussVersion: opts.gaussBin === NODE_GAUSS_BIN
      ? JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version
      : execFileSync(opts.gaussBin, ["--version"], { encoding: "utf8" }).trim(),
  };
  // Keep full-precision evidence even if a later arm is interrupted. Reserve a fresh path before any calls.
  const journal = opts.outFile && opts.outFile + ".jsonl";
  if (journal) {
    if (existsSync(opts.outFile)) throw new Error(`Output already exists: ${opts.outFile}`);
    writeFileSync(journal, JSON.stringify({ meta }) + "\n", { flag: "wx", mode: 0o600 });
  }

  const workDir = mkdtempSync(join(tmpdir(), "gauss-bench-"));
  const piAgentDir = opts.arms.includes("pi") ? setupPiAgentDir(workDir, opts.piAgentDir) : "";
  const rows = [];

  try {
    process.stdout.write(`Running ${taskIds.length} task(s) across [${opts.arms.join(", ")}] on ${opts.model} (${opts.effort})...\n`);
    for (let idx = 0; idx < taskIds.length; idx++) {
      const taskId = taskIds[idx];
      const prompt = tasksMap[taskId];
      // Alternate arm order per task to cancel temporal drift
      const order = idx % 2 === 0 ? opts.arms : [...opts.arms].reverse();
      for (const arm of order) {
        const row = await runArm(arm, taskId, prompt, workDir, opts, piAgentDir);
        if (journal) appendFileSync(journal, JSON.stringify(row) + "\n");
        rows.push(row);
        const tag = row.pass ? "PASS" : row.ok ? `FAIL(${row.checkReason.slice(0, 40)})` : `ERR(${row.error.slice(0, 50)})`;
        process.stdout.write(
          `  ${taskId.padEnd(4)} ${arm.padEnd(11)} ${tag.padEnd(20)} ${(row.durationMs / 1000).toFixed(2).padStart(6)}s  $${row.cost.toFixed(5)}  t=${row.usage.turns}  in=${row.usage.i} cw=${row.usage.cw} cr=${row.usage.cr} out=${row.usage.o}\n`,
        );
      }
    }

    const summary = opts.arms.map((arm) => summarize(rows, arm));
    process.stdout.write("\n=== SUMMARY ===\n");
    for (const s of summary) {
      process.stdout.write(
        `${s.arm.padEnd(12)} ${s.passed}/${s.n} pass (err=${s.errors}) | mean ${(s.meanMs / 1000).toFixed(2)}s | mean $${s.meanCost.toFixed(5)} (total $${s.totalCost.toFixed(4)}) | turns=${s.meanTurns.toFixed(2)} cw=${Math.round(s.meanCW)} cr=${Math.round(s.meanCR)} out=${Math.round(s.meanOut)}\n`,
      );
    }

    const gaussS = summary.find((s) => s.arm === "gauss");
    const piS = summary.find((s) => s.arm === "pi");
    if (gaussS && piS && piS.meanCost > 0 && piS.meanMs > 0) {
      process.stdout.write(
        `\nGauss vs Pi: cost ${(gaussS.meanCost / piS.meanCost).toFixed(3)}x (${((1 - gaussS.meanCost / piS.meanCost) * 100).toFixed(1)}% cheaper), `
        + `time ${(gaussS.meanMs / piS.meanMs).toFixed(3)}x (${((1 - gaussS.meanMs / piS.meanMs) * 100).toFixed(1)}% faster)\n`,
      );
    }

    if (opts.outFile) {
      writeFileSync(opts.outFile, JSON.stringify({ meta: { ...meta, at: new Date().toISOString() }, summary, rows }, null, 2) + "\n",
        { flag: "wx", mode: 0o600 });
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

await main();
