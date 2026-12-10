#!/usr/bin/env node
/**
 * Verify downstream Carl compatibility against this Gauss checkout.
 *
 * Runs Gauss's Carl contract suite (`test/carl-contract.test.mjs`), and when a local Carl checkout exists (default
 * `../carl`, or `--carl-dir <path>` / `CARL_DIR` / `CARL_REPO_DIR`), runs Carl's `npm run verify` with `gauss-harness` resolved to this
 * checkout (scripts/carl-gauss-hook.mjs), not to whatever version Carl has installed.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const gaussRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const argIdx = process.argv.indexOf("--carl-dir");
const named = (argIdx >= 0 && process.argv[argIdx + 1]) || process.env.CARL_DIR || process.env.CARL_REPO_DIR;
const carlDir = resolve(named || resolve(gaussRoot, "..", "carl"));

console.log("[verify:carl] Running Gauss -> Carl contract tests...");
const contract = spawnSync(process.execPath, ["--test", resolve(gaussRoot, "test/carl-contract.test.mjs")], {
  cwd: gaussRoot,
  stdio: "inherit",
});
if (contract.status !== 0) process.exit(contract.status ?? 1);

if (!existsSync(resolve(carlDir, "package.json"))) {
  if (named) {
    console.error(`[verify:carl] No Carl checkout at ${carlDir}.`);
    process.exit(1);
  }
  console.log(`[verify:carl] Local Carl checkout not found at ${carlDir}; only the contract tests ran.`);
  process.exit(0);
}

const hook = pathToFileURL(resolve(gaussRoot, "scripts/carl-gauss-hook.mjs")).href;
const env = {
  ...process.env,
  GAUSS_LOCAL_PATH: gaussRoot,
  NODE_OPTIONS: `${process.env.NODE_OPTIONS ? `${process.env.NODE_OPTIONS} ` : ""}--import=${hook}`,
};

// A green run proves nothing if Carl quietly loaded another copy of Gauss: check before running it.
const probe = spawnSync(process.execPath, ["--input-type=module", "-e", "process.stdout.write(import.meta.resolve('gauss-harness'))"], {
  cwd: carlDir, env, encoding: "utf8",
});
const want = pathToFileURL(resolve(gaussRoot, "src/index.js")).href;
if (probe.stdout !== want) {
  console.error(`[verify:carl] Carl would load ${probe.stdout || "no Gauss"} instead of this checkout (${want}); Node 22.15 or newer is needed.`);
  process.exit(1);
}

console.log(`[verify:carl] Running Carl verify suite at ${carlDir} against ${gaussRoot}...`);
const res = spawnSync("npm", ["run", "verify"], { cwd: carlDir, stdio: "inherit", env });
process.exit(res.status ?? 1);
