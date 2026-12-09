import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadConfig, requireRoute } from "../src/config.js";

const ROOT = resolve(new URL("..", import.meta.url).pathname);

function walk(dir, acc = []) {
  for (const name of readdirSync(dir)) {
    if (name === ".git" || name === "node_modules" || name === ".gauss-bench") continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, acc);
    else acc.push(p);
  }
  return acc;
}

test("provider neutrality: zero built-in default models, providers, or runtime dependencies", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  assert.equal(pkg.dependencies, undefined, "Gauss must have zero runtime dependencies");

  const cfg = loadConfig({ GAUSS_CONFIG_DIR: "/nonexistent-gauss-cfg" });
  assert.equal(cfg.provider, "");
  assert.equal(cfg.model, "");
  assert.throws(() => requireRoute(cfg), /No provider configured/);
});

test("provider neutrality: zero personal/client/internal names or hardcoded proprietary model IDs in src/ and bin/", () => {
  const forbidden = [
    /private-user/i,
    /private-client-a/i,
    /private-client-b/i,
    /private-client-c/i,
    /private-project/i,
    /claude-(opus|sonnet|haiku|fable)-/i,
    /gpt-\d/i,
    /gemini-\d/i,
    /deepseek-v\d/i,
    /qwen\d/i,
  ];
  const files = [...walk(join(ROOT, "src")), ...walk(join(ROOT, "bin"))];
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    for (const rx of forbidden) {
      assert.equal(rx.test(text), false, `Forbidden pattern ${rx} found in ${file}`);
    }
  }
});
