import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const script = new URL("../scripts/build-release.sh", import.meta.url).pathname;
const tools = process.platform === "darwin" && ["cc", "vtool"].every(t => spawnSync("which", [t]).status === 0);

test("a Mac binary for a newer macOS, or with a home folder in it, is not released", { skip: !tools && "needs the Xcode tools" }, t => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-release-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const check = (name, target, text) => {
    writeFileSync(join(dir, `${name}.c`), `#include <stdio.h>\nint main(void) { puts("${text}"); return 0; }\n`);
    execFileSync("cc", [`-mmacosx-version-min=${target}`, "-o", join(dir, name), join(dir, `${name}.c`)], { stdio: "pipe" });
    return spawnSync("sh", [script, "--check", join(dir, name)], { encoding: "utf8" });
  };
  const good = check("good", "14.0", "hello");
  assert.equal(good.status, 0, good.stderr);
  const late = check("late", "15.0", "hello");
  assert.equal(late.status, 1);
  assert.match(late.stderr, /needs macOS 15\.0, a release must start on 14\.0/);
  const named = check("named", "14.0", "/Users/" + "someone/.cache/x");
  assert.equal(named.status, 1);
  assert.match(named.stderr, /home folder/);
});
