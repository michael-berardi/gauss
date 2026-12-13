import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync,
  readdirSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { binDirPath, homeDir, loadConfig, packageVersion, readJsonSafe, repoSlug, writeJsonAtomic } from "./config.js";
import {
  USER_AGENT, appendBoundedLog, cleanupStaleRollback, defaultInstallDir, installVerifiedRelease,
  isStrictlyNewer, logCleanupFailure, parseSha256Sums, retiredSlots, retryRetired, rollbackInstall,
  setSkippedVersion, shouldCheckAutomatically, updateCacheFile,
} from "./updates.js";

const root = dirname(binDirPath());
const bins = ["gauss", "gauss-claude", "gauss-agy"];

// A data-directory override, an npm dependency, or a checkout must never grant
// permission to replace an installation. Match the actual executing package AND launcher.
export function installKind(env) {
  if (existsSync(join(root, ".git"))) return "source";
  const path = root.replaceAll("\\", "/");
  if (/\/Cellar\/gauss\/[^/]+(?:\/|$)/.test(path)) return "brew";
  if (/\/lib\/node_modules\/gauss-harness$/.test(path) ||
      (process.platform === "win32" && /\/node_modules\/gauss-harness$/.test(path))) return "npm";
  if (/\/(?:node_modules|Cellar|Homebrew)\//.test(path)) return "managed";
  try {
    const target = defaultInstallDir(env);
    if (lstatSync(target).isSymbolicLink() || realpathSync(target) !== root) return "source";
    if (process.platform === "win32") {
      const dir = env.GAUSS_BIN_DIR || join(env.LOCALAPPDATA, "Gauss", "bin");
      const shim = readFileSync(join(dir, "gauss.cmd"), "utf8");
      if (shim.includes(`node "${join(target, "bin", "gauss")}" %*`)) return "direct";
    } else {
      const shim = join(env.GAUSS_BIN_DIR || join(homeDir(env), ".local", "bin"), "gauss");
      if (lstatSync(shim).isSymbolicLink() && realpathSync(shim) === join(root, "bin", "gauss")) return "direct";
    }
  } catch { /* Missing launcher or unknown layout: never guess ownership. */ }
  return "source";
}

function validateApp(dir, version) {
  const manifest = join(dir, "package.json");
  const pkg = lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() && lstatSync(manifest, { throwIfNoEntry: false })?.isFile()
    ? readJsonSafe(manifest, {}) : {};
  if (existsSync(join(dir, ".git")) || pkg?.name !== "gauss-harness" ||
      !pkg.version || (version && pkg.version !== version) ||
      !["src/cli.js", ...bins.map(b => `bin/${b}`)].every(file => lstatSync(join(dir, file), { throwIfNoEntry: false })?.isFile())) {
    throw new Error(`Not a valid Gauss ${version || "rollback"} package: ${dir}`);
  }
}

// Compare process identities, never marker age: even an old session can be live.
// Where ps is unavailable, signal 0 can prove death but not PID reuse.
function processStart(pid) {
  if (process.platform === "win32") return null;
  try {
    const start = execFileSync("/bin/ps", ["-p", String(pid), "-o", "lstart="], {
      env: { LC_ALL: "C", TZ: "UTC0" }, encoding: "utf8", timeout: 250, stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const time = Date.parse(`${start} UTC`);
    if (Number.isFinite(time)) return String(time);
  } catch { /* Unknown is not evidence of death. */ }
  return null;
}

const origin = String(Math.trunc(performance.timeOrigin));
let ownStart;
function stale(pid, started, instance, conflicting) {
  // A PID-only marker for this process predates this invocation. New markers
  // carry a separate nonce per owner, including overlapping calls in one CLI.
  if (pid === process.pid) return instance !== origin;
  if (!Number.isSafeInteger(pid) || pid > 0x7fffffff) return false;
  try { process.kill(pid, 0); }
  catch (err) { return err.code === "ESRCH"; }
  if (!conflicting || !started || started === "0") return false;
  const actual = processStart(pid);
  return actual !== null && actual !== started;
}

function findConflict(role, marker) {
  for (const name of readdirSync(dirname(root))) {
    const file = join(dirname(root), name);
    if (file === marker || !file.startsWith(`${root}.`)) continue;
    const match = /^(session|updating|pruning)-([1-9]\d*)(?:-(\d+)-(\d+)-[a-f0-9-]+)?$/.exec(file.slice(root.length + 1));
    if (!match) continue;
    const [, other, pid, started, instance] = match;
    const busy = other === "updating" || role === "updating" || (role === "pruning" && other === "pruning");
    if (stale(Number(pid), started, instance, busy)) {
      if (!marker) continue; // The download preflight is read-only.
      try { rmSync(file, { force: true }); } catch { /* Cleanup is best effort. */ }
    } else if (busy) return other;
  }
}

class UpdateBusy extends Error {}

function assertIdle(busy) {
  if (busy === "session") throw new UpdateBusy("Another Gauss session is running. Close it before updating.");
  if (busy) throw new UpdateBusy("Another Gauss update or cleanup is in progress.");
}

// Publish before scanning: either a new reader sees the writer or the writer
// sees the reader. Unique names also keep concurrent stale cleanup from ever
// unlinking a replacement owner's marker. Pruning only touches .previous.
function register(role) {
  ownStart ??= processStart(process.pid) || "0";
  const marker = `${root}.${role}-${process.pid}-${ownStart}-${origin}-${randomUUID()}`;
  writeFileSync(marker, "", { mode: 0o600, flag: "wx" });
  let closed = false;
  function close() {
    if (!closed) rmSync(marker, { force: true });
    closed = true;
  }
  return { conflict: () => findConflict(role, marker), close };
}

export async function startSession(env) {
  // A swap can temporarily remove the launcher target between renames.
  // Never mistake that gap for an unmanaged checkout and run unprotected.
  const before = lstatSync(root, { throwIfNoEntry: false });
  if (before && installKind(env) !== "direct") {
    const after = lstatSync(root, { throwIfNoEntry: false });
    if (before.dev === after?.dev && before.ino === after.ino) return () => {};
  }
  const { conflict, close } = register("session");
  try {
    const deadline = performance.now() + 2000;
    while (conflict()) {
      if (performance.now() >= deadline) throw new Error("Another Gauss update is still in progress. Try again shortly.");
      await delay(50);
    }
    if (installKind(env) !== "direct") throw new Error("Gauss installation changed during startup. Try again.");
    return close;
  } catch (err) {
    close();
    throw err;
  }
}

function withWriter(env, role, action, automatic = false) {
  if (installKind(env) !== "direct") {
    // An automatic worker already proved direct ownership before download.
    // If a concurrent activation obscures that identity, leave the swap alone
    // even if the other worker has finished and removed its marker by now.
    if (automatic) throw new UpdateBusy("Gauss installation changed during download.");
    // An overlapping writer can be between the two activation renames.
    if (role === "updating" && !lstatSync(root, { throwIfNoEntry: false })) assertIdle(findConflict(role));
    throw new Error("Only direct Gauss installations support this operation.");
  }
  const { conflict, close } = register(role);
  try {
    const busy = conflict();
    if (busy && role === "pruning") return;
    assertIdle(busy);
    if (installKind(env) !== "direct") throw new Error("Gauss installation changed before update.");
    retryRetired(root, env);
    if (lstatSync(`${root}.previous`, { throwIfNoEntry: false })) validateApp(`${root}.previous`);
    return action();
  } finally {
    close();
  }
}

export function rollback(env) {
  const removed = packageVersion();
  withWriter(env, "updating", () => {
    validateApp(root, removed);
    return rollbackInstall(root, env, () => {
      if (loadConfig(env).updates.auto === true) setSkippedVersion(removed, env);
    });
  });
}

export function pruneRollback(env, successfulVersion) {
  if (installKind(env) !== "direct") return;
  try {
    if (!existsSync(`${root}.previous`) && !retiredSlots(root).length) return;
    withWriter(env, "pruning", () => {
      const current = packageVersion();
      validateApp(root, current);
      cleanupStaleRollback(root, Date.now(), successfulVersion === current, env);
    });
  } catch (err) { logCleanupFailure(err, env); }
}

function extractRelease(archive, stage, latest) {
  const tar = flag => execFileSync("tar", [flag, archive], {
    cwd: stage, encoding: "utf8", timeout: 30_000, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
  });
  // Reject links, special files, and entries outside the installer archive root before extraction.
  const names = tar("-tzf").trimEnd().split(/\r?\n/);
  const listing = tar("-tvzf").trimEnd().split(/\r?\n/);
  if (names.length !== listing.length || listing.some(line => !/^[-d]/.test(line)) ||
      names.some(name => !name.startsWith("gauss/") || /[\\:]/.test(name) || name.split("/").includes(".."))) {
    throw new Error("Unexpected entries in Gauss release archive");
  }
  tar("-xzf");
  const app = join(stage, "gauss");
  validateApp(app, latest);
  for (const bin of bins) chmodSync(join(app, "bin", bin), 0o755);
}

async function download(url, limit) {
  const res = await fetch(url, { headers: { "user-agent": USER_AGENT }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`Download failed for ${basename(url)}: HTTP ${res.status}`);
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    if ((size += chunk.length) > limit) throw new Error(`${basename(url)} exceeds download limit`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function installRelease({ current, latest }, env, automatic = false) {
  if (!isStrictlyNewer(latest, current) || !/^\d+\.\d+\.\d+$/.test(latest)) throw new Error("Expected a newer stable Gauss release");
  const kind = installKind(env);
  if (!automatic && (kind === "brew" || kind === "npm")) {
    const brew = kind === "brew";
    // Run the npm CLI shipped alongside this Node installation on Windows.
    // The ownership probe and upgrade use the same absolute paths, without a shell.
    const windowsNpm = !brew && process.platform === "win32";
    const nodeHome = dirname(process.execPath);
    const npmCli = join(nodeHome, "node_modules", "npm", "bin", "npm-cli.js");
    const run = (args, options) => windowsNpm
      ? execFileSync(process.execPath, [npmCli, ...args], { ...options, cwd: nodeHome })
      : execFileSync(kind, args, options);
    const prefix = () => realpathSync(run(brew ? ["--prefix", "gauss"] : ["root", "-g"], { env, encoding: "utf8" }).trim());
    const base = prefix();
    if (brew ? !/^.*\/Cellar\/gauss\/[^/]+$/.test(base) || !(root === base || root.startsWith(`${base}/`))
      : root !== join(base, "gauss-harness")) throw new Error(`This installation does not belong to ${kind} on PATH`);
    run(brew ? ["upgrade", "gauss"] : ["install", "-g", `gauss-harness@${latest}`], { env, stdio: "inherit" });
    if (brew) {
      // A successful command can mean "already installed". Resolve the new
      // keg and check the actual package at the same keg-relative location.
      const keg = prefix();
      const manifest = join(keg, root.slice(base.length + 1), "package.json");
      if (dirname(keg) !== dirname(base) || !lstatSync(manifest, { throwIfNoEntry: false })?.isFile() ||
          realpathSync(manifest) !== manifest) throw new Error(`Cannot verify Homebrew installation of Gauss ${latest}`);
      const installed = readJsonSafe(manifest, null);
      if (installed?.name !== "gauss-harness" || installed.version !== latest) {
        throw new Error(`Homebrew did not install Gauss ${latest}. Check the formula and try again later.`);
      }
    }
    return;
  }
  if (kind !== "direct") throw new Error("Not a direct Gauss installation. Update using the original installation method.");
  // Avoid downloading while busy. Only the registered writer can authorize a swap.
  assertIdle(findConflict("updating"));
  const asset = `gauss-v${latest}.tar.gz`;
  const base = `https://github.com/${repoSlug()}/releases/download/v${latest}`;
  const sums = await download(`${base}/SHA256SUMS`, 1024 * 1024);
  const expectedSha256 = parseSha256Sums(sums.toString()).get(asset);
  if (!expectedSha256) throw new Error(`${asset} missing from SHA256SUMS`);
  const dir = mkdtempSync(join(tmpdir(), "gauss-download-"));
  try {
    const archivePath = join(dir, asset);
    writeFileSync(archivePath, await download(`${base}/${asset}`, 64 * 1024 * 1024), { mode: 0o600 });
    return installVerifiedRelease({ archivePath, expectedSha256, installDir: root, env,
      extract: (file, stage) => extractRelease(file, stage, latest),
      swap: commit => withWriter(env, "updating", () => {
        if (automatic && !autoAllowed(latest, env)) throw new Error("Automatic update cancelled");
        if (automatic && packageVersion() === latest) return validateApp(root, latest);
        validateApp(root, current);
        return commit();
      }, automatic),
    });
  } finally {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
    catch (err) { logCleanupFailure(err, env); }
  }
}

function autoAllowed(latest, env) {
  const cfg = loadConfig(env).updates;
  const cached = readJsonSafe(updateCacheFile(env), {});
  const failedVersion = cached.autoFailedVersion ?? (cached.autoFailed ? cached.latest : null);
  return cfg.auto === true && cfg.skippedVersion !== latest && cached.latest === latest && !cached.error &&
    failedVersion !== latest && shouldCheckAutomatically({ env, isTty: true }) && installKind(env) === "direct";
}

function autoFailure(latest, err, env) {
  if (loadConfig(env).updates.auto !== true) return;
  const file = updateCacheFile(env);
  const cached = readJsonSafe(file, {});
  if (cached.latest === latest) writeJsonAtomic(file, { ...cached, autoFailedVersion: latest, lastNoticeAt: 0 });
  appendBoundedLog(`Failed to install ${latest}: ${err.message}`, env);
}

export async function queueAutoUpdate({ latest }, env) {
  if (!autoAllowed(latest, env)) return false;
  const worker = fileURLToPath(new URL("./update-worker.js", import.meta.url));
  try {
    const child = spawn(process.execPath, [worker, latest], { detached: true, stdio: "ignore", windowsHide: true, env });
    await new Promise((done, fail) => child.once("spawn", done).once("error", fail));
    child.unref();
    return true;
  } catch (err) {
    autoFailure(latest, err, env);
    return false;
  }
}

export async function runAutoUpdate(latest, env) {
  if (!autoAllowed(latest, env)) return;
  try {
    const current = packageVersion();
    if (current === latest) return validateApp(root, latest);
    const installed = await installRelease({ latest, current }, env, true);
    if (installed) appendBoundedLog(`installed Gauss ${latest}`, env);
  } catch (err) {
    if (err instanceof UpdateBusy) return; // Retry on the next eligible session exit.
    autoFailure(latest, err, env);
  }
}
