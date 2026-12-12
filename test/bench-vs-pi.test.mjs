import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const bench = fileURLToPath(new URL("../scripts/bench-vs-pi.mjs", import.meta.url));

// Run the real driver with a synthetic Pi binary, no account files and no model calls.
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "bench-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const out = join(dir, "results.json");
  const pi = join(dir, "pi");
  mkdirSync(join(dir, "checks"));
  writeFileSync(join(dir, "tasks.json"), JSON.stringify({ yes: "a", no: "b", invalid: "c", error: "d", stop: "e" }));
  writeFileSync(join(dir, "gen_fixture.py"), `import os, sys
if sys.argv[1].endswith("-stop"): sys.exit(1)
os.mkdir(sys.argv[1])
`);
  writeFileSync(join(dir, "checks/check.py"), `import sys
if sys.argv[1] == "error":
    print("true")
    sys.exit(1)
print({"yes": "true", "no": "false", "invalid": "1"}[sys.argv[1]])
`);
  writeFileSync(pi, `#!/usr/bin/env node
console.log(JSON.stringify({ type: "agent_end", messages: [{role: "assistant", usage: {output: 1}}] }));
`, { mode: 0o700 });
  const run = (tasks) => spawnSync(process.execPath, [bench, "--tasks-dir", dir, "--tasks", tasks,
    "--arms", "pi", "--pi-bin", pi, "--model", "offline", "--out", out], {
    encoding: "utf8", env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, PB_PI_AGENT_DIR: join(dir, "empty") },
  });
  return { run, out };
}

test("benchmark only accepts a successful checker that emits JSON true", (t) => {
  const { run, out } = fixture(t);
  const result = run("yes,no,invalid,error");
  assert.equal(result.status, 0, result.stderr);
  const { rows, summary } = JSON.parse(readFileSync(out, "utf8"));
  assert.deepEqual(rows.map((row) => row.pass), [true, false, false, false]);
  assert.deepEqual(rows.map((row) => row.checkReason), ["", "checker returned false", "invalid checker output", "checker failed (1)"]);
  assert.equal(summary[0].passed, 1);
  assert.equal(summary[0].meanCost, 1e-5);
  assert.deepEqual(readFileSync(out + ".jsonl", "utf8").trim().split("\n").slice(1).map(JSON.parse), rows);
  const original = readFileSync(out);
  assert.notEqual(run("yes").status, 0);
  assert.deepEqual(readFileSync(out), original);
});

test("interrupted benchmark leaves completed rows intact and refuses to overwrite them", (t) => {
  const { run, out } = fixture(t);
  assert.notEqual(run("no,stop").status, 0);
  assert.equal(existsSync(out), false);
  const journal = readFileSync(out + ".jsonl", "utf8");
  const [{ meta }, row] = journal.trim().split("\n").map(JSON.parse);
  assert.deepEqual(meta.tasks, ["no", "stop"]);
  assert.equal(row.taskId, "no");
  assert.equal(row.pass, false);
  assert.notEqual(run("yes").status, 0);
  assert.equal(readFileSync(out + ".jsonl", "utf8"), journal);
});
