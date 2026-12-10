import { spawn } from "node:child_process";
import {
  closeSync, createWriteStream, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { binDirPath } from "./config.js";
import { headChars, tailChars } from "./text.js";

const DEFAULT_TIMEOUT_S = 120;
const MIN_TIMEOUT_S = 1;
const MAX_TIMEOUT_S = 86400;
const DEFAULT_MAX_OUTPUT_CHARS = 12_000;
const MAX_DISK_READ_BYTES = 2_000_000;
/** Longest command passed as an argument: Linux refuses a single argument of 128 KB, macOS about 1 MB in all. */
const MAX_ARG_BYTES = 100_000;
/** After the shell ends, output still in its pipes arrives at once; a pipe that stays open belongs to a background process. */
const DRAIN_IDLE_MS = 400;
const DRAIN_MAX_MS = 1_500;
const DISK_BUFFER_BYTES = 4 * 1024 * 1024;

/**
 * Smart head+tail output truncation:
 * - Zero `$ command` echo waste (the model already wrote the command).
 * - Small output returned verbatim.
 * - Large output shows 60% head + 40% tail + exact total bytes/lines + saved path.
 */
export function formatToolOutput(rawText, { maxChars = DEFAULT_MAX_OUTPUT_CHARS, outPath = "", exitCode = 0, timedOut = false, timeoutS = 0, durationMs = 0 } = {}) {
  const cleaned = String(rawText ?? "").replace(/\r\n/g, "\n").replace(/\n+$/, "");
  const totalBytes = Buffer.byteLength(cleaned, "utf8");
  const totalLines = cleaned ? cleaned.split("\n").length : 0;

  let body = cleaned;
  if (cleaned.length > maxChars) {
    const headBudget = Math.floor(maxChars * 0.6);
    const tailBudget = Math.max(0, maxChars - headBudget - 120);
    const head = headChars(cleaned, headBudget);
    const tail = tailChars(cleaned, tailBudget);
    const omitted = cleaned.length - head.length - tail.length;
    const saved = outPath ? ` · full output (${totalLines} lines, ${totalBytes}B): ${outPath}` : "";
    body = `${head}\n... [${omitted} chars omitted${saved}] ...\n${tail}`;
  }

  const secs = (durationMs / 1000).toFixed(2);
  if (timedOut) {
    const footer = `[timeout ${timeoutS}s · killed · ${secs}s${outPath ? ` · ${outPath}` : ""}]`;
    return body ? `${body}\n${footer}` : footer;
  }
  if (exitCode !== 0) {
    const footer = `[exit ${exitCode} · ${secs}s]`;
    return body ? `${body}\n${footer}` : footer;
  }
  // Exit 0: zero-noise when output is non-empty; crisp confirmation when silent.
  return body || "[exit 0]";
}

/** Output too large to load: its two ends, read straight from the file, within `maxChars`. */
function readEnds(file, size, maxChars) {
  const marker = `\n... [${size} bytes total, middle omitted · full output: ${file}] ...\n`;
  const headBudget = Math.floor(maxChars * 0.6);
  const tailBudget = Math.max(0, maxChars - headBudget - marker.length);
  const fd = openSync(file, "r");
  try {
    const read = (bytes, at) => {
      const buf = Buffer.alloc(Math.min(bytes, size));
      return buf.subarray(0, readSync(fd, buf, 0, buf.length, at)).toString("utf8");
    };
    const tail = tailBudget > 0 ? read(tailBudget * 4, Math.max(0, size - tailBudget * 4)).replace(/\n+$/, "") : "";
    return `${headChars(read(headBudget * 4, 0), headBudget)}${marker}${tailChars(tail, tailBudget)}`;
  } finally {
    closeSync(fd);
  }
}

function killProcessGroup(pid, sig = "SIGKILL") {
  if (!pid || pid <= 0) return;
  try {
    if (process.platform !== "win32") process.kill(-pid, sig);
    else process.kill(pid, sig);
  } catch {
    try { process.kill(pid, sig); } catch { /* already exited */ }
  }
}

export function validateBashArgs(args, defaultTimeoutS = DEFAULT_TIMEOUT_S) {
  if (!args || typeof args !== "object") {
    return { error: "bash: arguments must be a JSON object with `command`" };
  }
  const command = args.command;
  if (typeof command !== "string" || !command.trim()) {
    return { error: "bash: `command` must be a non-empty string" };
  }
  if (command.includes("\0")) return { error: "bash: `command` must not contain NUL characters" };
  let timeoutS = defaultTimeoutS;
  if (args.timeout_s !== undefined && args.timeout_s !== null) {
    const n = Number(args.timeout_s);
    if (!Number.isFinite(n) || n < MIN_TIMEOUT_S || n > MAX_TIMEOUT_S) {
      return { error: `bash: timeout_s must be between ${MIN_TIMEOUT_S} and ${MAX_TIMEOUT_S}, got ${JSON.stringify(args.timeout_s)}` };
    }
    timeoutS = Math.floor(n);
  }
  return { command, timeoutS };
}

/**
 * Execute a single bash command using fast non-login bash (`--noprofile --norc`).
 * Writes raw stdout+stderr directly to `outPath` so huge outputs never OOM Node.
 */
export async function runBashTool(args, opts = {}) {
  try {
    return await runBash(args, opts);
  } catch (err) {
    // A command that cannot even be started is that call's result; it must not end the turn.
    return { output: `bash: could not run the command: ${err.message}`, exitCode: 127, timedOut: false, durationMs: 0, outPath: "", isError: true };
  }
}

async function runBash(args, {
  cwd,
  outDir,
  turn = 1,
  callIndex = 0,
  defaultTimeoutS = DEFAULT_TIMEOUT_S,
  maxOutputChars = DEFAULT_MAX_OUTPUT_CHARS,
  sessionDir = "",
  transcriptPath = "",
  env = process.env,
  signal,
  onStart,
} = {}) {
  const checked = validateBashArgs(args, defaultTimeoutS);
  if (checked.error) {
    return { output: checked.error, exitCode: 2, timedOut: false, durationMs: 0, outPath: "", isError: true };
  }
  const { command, timeoutS } = checked;
  // Already stopped: a command that is started and then killed may still have done its work.
  if (signal?.aborted) {
    return { output: "[cancelled]", exitCode: 130, timedOut: false, durationMs: 0, outPath: "", isError: true, cancelled: true };
  }

  mkdirSync(cwd, { recursive: true });
  let outPath = "";
  if (outDir) {
    mkdirSync(outDir, { recursive: true, mode: 0o700 });
    outPath = join(outDir, `t${String(turn).padStart(3, "0")}_c${callIndex}.txt`);
  }

  const binPath = binDirPath();
  const childEnv = {
    ...env,
    PATH: env.PATH ? `${binPath}:${env.PATH}` : binPath,
  };
  // The pane's UI transcript belongs to Gauss itself; a tool must never write into it.
  delete childEnv.ULTRATERM_UI_TRANSCRIPT_FILE;
  delete childEnv.ULTRATERM_UI_SESSION_ID;
  delete childEnv.ULTRATERM_MAIN_SCREEN;
  if (sessionDir) childEnv.GAUSS_SESSION = sessionDir;
  if (transcriptPath) childEnv.GAUSS_TRANSCRIPT = transcriptPath;

  const shell = process.platform === "win32" ? (env.COMSPEC || "cmd.exe") : "/bin/bash";
  let scriptDir = "";
  let argv = ["--noprofile", "--norc", "-c", command];
  if (process.platform === "win32") {
    argv = ["/c", command];
  } else if (Buffer.byteLength(command) > MAX_ARG_BYTES) {
    scriptDir = mkdtempSync(join(tmpdir(), "gauss-cmd-"));
    const script = join(scriptDir, "command.sh");
    writeFileSync(script, command, { mode: 0o600 });
    argv = ["--noprofile", "--norc", script];
  }
  try {
    return await spawnBash();
  } finally {
    if (scriptDir) rmSync(scriptDir, { recursive: true, force: true });
  }

  async function spawnBash() {

  const t0 = performance.now();
  onStart?.(command, callIndex);

  return await new Promise((resolve) => {
    let stream = null;
    const chunks = [];
    let memBytes = 0;
    let paused = false;

    const child = spawn(shell, argv, {
      cwd,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });

    const resume = () => {
      paused = false;
      child.stdout?.resume();
      child.stderr?.resume();
    };
    if (outPath) {
      stream = createWriteStream(outPath, { mode: 0o600, highWaterMark: DISK_BUFFER_BYTES });
      // A full disk or a removed folder loses the saved copy, not the host process; what follows is kept in memory.
      stream.on("error", () => { stream = null; outPath = ""; resume(); });
      stream.on("drain", resume);
    }

    let timedOut = false;
    let aborted = false;
    let settled = false;
    let shellExit = null; // set once the shell itself has ended
    let drainTimer = null;
    let drainUntil = 0;
    let arrivals = 0;

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessGroup(child.pid, "SIGKILL");
    }, timeoutS * 1000);
    timer.unref?.();

    const onAbort = () => {
      aborted = true;
      killProcessGroup(child.pid, "SIGKILL");
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });

    // The shell has ended but its pipes are open: wait while output still arrives, then leave the rest to the background
    // process that holds them. Waiting for it would hang the call until the timeout, which then killed that process.
    const armDrain = () => {
      clearTimeout(drainTimer);
      const seen = arrivals;
      drainTimer = setTimeout(() => {
        // A busy host runs timers before it reads: look at the pipes once more before deciding they are idle.
        setImmediate(() => setImmediate(() => {
          if (settled) return;
          if ((arrivals !== seen || paused) && performance.now() < drainUntil) armDrain();
          else finish(shellExit.code, "", { held: true });
        }));
      }, Math.max(0, Math.min(DRAIN_IDLE_MS, drainUntil - performance.now())));
    };

    const onData = (buf) => {
      arrivals += 1;
      if (stream) {
        // Output faster than the disk waits in the pipe, not in memory.
        if (!stream.write(buf) && !paused) {
          paused = true;
          child.stdout?.pause();
          child.stderr?.pause();
        }
      } else if (!settled && memBytes < MAX_DISK_READ_BYTES) {
        chunks.push(buf);
        memBytes += buf.length;
      }
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);

    const finish = (code, errMsg, { held = false } = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(drainTimer);
      signal?.removeEventListener("abort", onAbort);
      const durationMs = performance.now() - t0;

      const finalize = () => {
        if (aborted) {
          resolve({ output: "[cancelled]", exitCode: 130, timedOut: false, durationMs, outPath, isError: true, cancelled: true });
          return;
        }
        let raw = "";
        if (errMsg) {
          raw = errMsg;
        } else if (outPath) {
          try {
            const st = statSync(outPath);
            raw = st.size <= MAX_DISK_READ_BYTES ? readFileSync(outPath, "utf8") : readEnds(outPath, st.size, maxOutputChars);
          } catch (err) {
            raw = `[the output could not be read back: ${err.message}]`;
          }
        } else {
          raw = Buffer.concat(chunks).toString("utf8");
        }
        const exitCode = code ?? (timedOut ? 124 : 1);
        let output = formatToolOutput(raw, { maxChars: maxOutputChars, outPath, exitCode, timedOut, timeoutS, durationMs });
        if (held && !timedOut) output += `\n[a background process is still running${outPath ? `; its further output goes to ${outPath}` : ""}]`;
        resolve({ output, exitCode, timedOut, durationMs, outPath, isError: exitCode !== 0 || timedOut });
      };

      if (!stream) finalize();
      else if (held) stream.write("", finalize);
      else stream.end(finalize);
    };

    child.once("error", (err) => finish(127, `bash spawn error: ${err.message}`));
    child.once("exit", (code) => {
      shellExit = { code };
      drainUntil = performance.now() + DRAIN_MAX_MS;
      armDrain();
    });
    child.once("close", (code) => {
      clearTimeout(drainTimer);
      if (settled) stream?.end();
      else finish(code);
    });
  });
  }
}

/**
 * Execute multiple bash tool calls concurrently (up to `maxConcurrency`),
 * returning results in the exact order of `calls`.
 */
export async function runBashBatch(calls, opts = {}) {
  const maxConcurrency = Math.max(1, Number(opts.maxConcurrency || 6));
  if (calls.length <= 1) {
    if (!calls.length) return [];
    const c = calls[0];
    return [await runBashTool(c.args, { ...opts, callIndex: 0 })];
  }
  const results = new Array(calls.length);
  let cursor = 0;
  async function worker() {
    while (cursor < calls.length) {
      const idx = cursor++;
      results[idx] = await runBashTool(calls[idx].args, { ...opts, callIndex: idx });
    }
  }
  const workers = Array.from({ length: Math.min(maxConcurrency, calls.length) }, () => worker());
  await Promise.all(workers);
  return results;
}
