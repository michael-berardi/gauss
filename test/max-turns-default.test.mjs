import test from "node:test";
import assert from "node:assert/strict";
import { effectiveMaxTurns, parseArgs } from "../src/cli.js";
import { loadConfig } from "../src/config.js";

test("an interactive session has no step cap unless one is set; unattended runs keep the default", () => {
  const cfg = loadConfig({ HOME: "/nonexistent-home-for-test" });
  assert.equal(effectiveMaxTurns(parseArgs([]), cfg), Infinity);
  assert.equal(effectiveMaxTurns(parseArgs(["-p", "hi"]), cfg), cfg.maxTurns);
  assert.equal(effectiveMaxTurns(parseArgs(["--max-turns", "40"]), cfg), 40);
  const pinned = loadConfig({ HOME: "/nonexistent-home-for-test", GAUSS_MAX_TURNS: "300" });
  assert.equal(effectiveMaxTurns(parseArgs([]), pinned), 300);
});
