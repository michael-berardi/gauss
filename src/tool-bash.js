import { spawn } from "node:child_process";
import { createWriteStream, mkdirSync, statSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { binDirPath } from "./config.js";

const DEFAULT_TIMEOUT_S = 120;
const MIN_TIMEOUT_S = 1;
const MAX_TIMEOUT_S = 86400;
const DEFAULT_MAX_OUTPUT_CHARS = 12_000;
const MAX_DISK_READ_BYTES = 2_000_000;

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
    const head = cleaned.slice(0, headBudget);
    const tail = tailBudget > 0 ? cleaned.slice(-tailBudget) : "";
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
export async function runBashTool(args, {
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
  const argv = process.platform === "win32"
    ? ["/c", command]
    : ["--noprofile", "--norc", "-c", command];

  const t0 = performance.now();
  onStart?.(command, callIndex);

  return await new Promise((resolve) => {
    let stream = null;
    const chunks = [];
    let memBytes = 0;

    if (outPath) {
      stream = createWriteStream(outPath, { mode: 0o600 });
      stream.on("error", () => {}); // a full disk or a removed folder loses the saved output, not the host process
    }

    const child = spawn(shell, argv, {
      cwd,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });

    let timedOut = false;
    let aborted = false;
    let settled = false;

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

    const onData = (buf) => {
      if (stream) {
        stream.write(buf);
      } else if (memBytes < MAX_DISK_READ_BYTES) {
        chunks.push(buf);
        memBytes += buf.length;
      }
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);

    const finish = (code, errMsg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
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
            if (st.size <= MAX_DISK_READ_BYTES) {
              raw = readFileSync(outPath, "utf8");
            } else {
              // Read head and tail slices directly from disk without loading multi-GB files
              const fd = readFileSync(outPath, { encoding: null });
              raw = fd.subarray(0, maxOutputChars).toString("utf8")
                + `\n... [${st.size} bytes total; full output at ${outPath}] ...\n`
                + fd.subarray(Math.max(0, fd.length - Math.floor(maxOutputChars * 0.4))).toString("utf8");
            }
          } catch {
            raw = "";
          }
        } else {
          raw = Buffer.concat(chunks).toString("utf8");
        }
        const exitCode = code ?? (timedOut ? 124 : 1);
        const output = formatToolOutput(raw, { maxChars: maxOutputChars, outPath, exitCode, timedOut, timeoutS, durationMs });
        resolve({ output, exitCode, timedOut, durationMs, outPath, isError: exitCode !== 0 || timedOut });
      };

      if (stream) stream.end(finalize);
      else finalize();
    };

    child.once("error", (err) => finish(127, `bash spawn error: ${err.message}`));
    child.once("close", (code) => finish(code));
  });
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
