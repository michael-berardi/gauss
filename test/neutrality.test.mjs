import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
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

test("provider neutrality: zero hardcoded proprietary model IDs in src/ and bin/", () => {
  const forbidden = [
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

// Private names never stand in this public file: they come from a list outside the repository, and a hit names the file only.
function privateTerms(path = process.env.OSS_PRIVATE_TERMS ?? join(homedir(), ".config/oss-audit/names.txt")) {
  let content;
  try {
    content = readFileSync(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  return content.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith("#")).map((term) => {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`${/^\w/.test(term) ? "\\b" : ""}${escaped}${/\w$/.test(term) ? "\\b" : ""}`, "i");
  });
}

// A home folder of a real person; the placeholders of the docs and tests are fine.
const HOME_PATH = /\/(?:Users|home)\/(?!(?:you|user|me|name|example|test|alice|bob|runner|shared)\b)[a-z][\w.-]*\//i;

function privateHits(files, terms) {
  return files.filter((file) => {
    const text = readFileSync(file, "latin1");
    return HOME_PATH.test(text) || terms.some((term) => term.test(text));
  });
}

test("private names: none in any file of the repository, tests and compiled leftovers included", () => {
  let files;
  try {
    files = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
      .split("\0").filter(Boolean).map((name) => join(ROOT, name)).filter((file) => existsSync(file));
  } catch {
    files = walk(ROOT); // an unpacked release has no git
  }
  assert.deepEqual(privateHits(files, privateTerms()).map((file) => relative(ROOT, file)), []);
  assert.deepEqual(files.filter((file) => /\.pyc$|\.clack-out\//.test(file)).map((file) => relative(ROOT, file)), []);
});

test("private names: a listed name and a home path are both found", () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-names-"));
  try {
    const list = join(dir, "terms");
    writeFileSync(list, "# comment\n\nAcme Bakery\n");
    writeFileSync(join(dir, "a"), "a call with acme bakery today");
    writeFileSync(join(dir, "b"), ["", "Users", "somebody", "dev"].join("/"));
    writeFileSync(join(dir, "c"), "nothing private");
    const found = privateHits(["a", "b", "c"].map((name) => join(dir, name)), privateTerms(list));
    assert.deepEqual(found, [join(dir, "a"), join(dir, "b")]);
    assert.deepEqual(privateTerms(join(dir, "missing")), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
