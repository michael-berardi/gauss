import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHECK_INTERVAL_MS, MAX_LOG_BYTES, ROLLBACK_MAX_AGE_MS,
  appendBoundedLog, checkForUpdate, cleanupStaleRollback, formatUpdateNotice,
  installVerifiedRelease, isStrictlyNewer, parseSha256Sums, parseStableSemver,
  recordNoticeShown, rollbackInstall, setAutoUpdate, setSkippedVersion,
  shouldCheckAutomatically, shouldShowNotice, updateCacheFile, updateLogFile,
} from "../src/updates.js";
import { loadConfig } from "../src/config.js";

test("semver comparison accepts only strictly newer stable x.y.z", () => {
  assert.deepEqual(parseStableSemver("v1.2.3"), [1, 2, 3]);
  assert.equal(parseStableSemver("1.2.3-rc.1"), null);
  assert.equal(parseStableSemver("garbage"), null);

  assert.equal(isStrictlyNewer("0.2.0", "0.1.0"), true);
  assert.equal(isStrictlyNewer("0.1.1", "0.1.0"), true);
  assert.equal(isStrictlyNewer("0.1.0", "0.1.0"), false);
  assert.equal(isStrictlyNewer("0.0.9", "0.1.0"), false);
  assert.equal(isStrictlyNewer("0.2.0-beta.1", "0.1.0"), false);
  assert.equal(isStrictlyNewer("not-a-ver", "0.1.0"), false);
});

test("update check respects 24h cache, skip, auto toggle, non-TTY/CI/opt-out silence, and records errors", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-upd-"));
  const env = { GAUSS_CONFIG_DIR: join(dir, "cfg"), GAUSS_CACHE_DIR: join(dir, "cache"), GAUSS_DATA_DIR: join(dir, "data") };
  try {
    assert.equal(shouldCheckAutomatically({ env, isTty: false }), false);
    assert.equal(shouldCheckAutomatically({ env: { ...env, CI: "true" }, isTty: true }), false);
    assert.equal(shouldCheckAutomatically({ env: { ...env, GAUSS_NO_UPDATE_CHECK: "1" }, isTty: true }), false);
    assert.equal(shouldCheckAutomatically({ env, isTty: true, headless: true }), false);
    assert.equal(shouldCheckAutomatically({ env, isTty: true, jsonOutput: true }), false);
    assert.equal(shouldCheckAutomatically({ env, isTty: true }), true);

    let hits = 0;
    const okFetch = async (url, init) => {
      hits += 1;
      assert.equal(init.headers["user-agent"], "gauss-update-check");
      assert.match(url, /\/releases\/latest$/);
      return { ok: true, json: async () => ({ tag_name: "v0.2.0", draft: false, prerelease: false, body: "Fixes" }) };
    };

    const t0 = 1_700_000_000_000;
    const r1 = await checkForUpdate({ currentVersion: "0.1.0", nowMs: t0, env, slug: "org/gauss", fetchImpl: okFetch });
    assert.equal(r1.ok, true);
    assert.equal(r1.available, true);
    assert.equal(r1.latest, "0.2.0");
    assert.equal(hits, 1);

    // Within 24h: uses cache, zero network hits
    const r2 = await checkForUpdate({ currentVersion: "0.1.0", nowMs: t0 + 3600_000, env, slug: "org/gauss", fetchImpl: okFetch });
    assert.equal(r2.fromCache, true);
    assert.equal(hits, 1);

    // After 24h: re-checks
    await checkForUpdate({ currentVersion: "0.1.0", nowMs: t0 + CHECK_INTERVAL_MS + 1, env, slug: "org/gauss", fetchImpl: okFetch });
    assert.equal(hits, 2);

    // Notice frequency & skip
    assert.equal(shouldShowNotice({ latest: "0.2.0", current: "0.1.0", nowMs: t0, env }), true);
    recordNoticeShown("0.2.0", { nowMs: t0, env });
    assert.equal(shouldShowNotice({ latest: "0.2.0", current: "0.1.0", nowMs: t0 + 1000, env }), false);
    assert.equal(shouldShowNotice({ latest: "0.2.0", current: "0.1.0", nowMs: t0 + CHECK_INTERVAL_MS + 1, env }), true);

    setSkippedVersion("0.2.0", env);
    assert.equal(shouldShowNotice({ latest: "0.2.0", current: "0.1.0", nowMs: t0 + CHECK_INTERVAL_MS * 2, env }), false);
    assert.equal(shouldShowNotice({ latest: "0.3.0", current: "0.1.0", nowMs: t0 + CHECK_INTERVAL_MS * 2, env }), true);

    // Auto-update persists in config and cleans log when disabled
    setAutoUpdate(true, env);
    assert.equal(loadConfig(env).updates.auto, true);
    appendBoundedLog("test-entry", env);
    assert.equal(existsSync(updateLogFile(env)), true);
    setAutoUpdate(false, env);
    assert.equal(loadConfig(env).updates.auto, false);
    assert.equal(existsSync(updateLogFile(env)), false);

    // Failure is recorded in cache with cause
    const failFetch = async () => { throw new Error("network unreachable"); };
    const rf = await checkForUpdate({ currentVersion: "0.1.0", force: true, nowMs: t0 + 5, env, slug: "org/gauss", fetchImpl: failFetch });
    assert.equal(rf.ok, false);
    assert.match(rf.error, /network unreachable/);
    const cacheDoc = JSON.parse(readFileSync(updateCacheFile(env), "utf8"));
    assert.match(cacheDoc.error, /network unreachable/);

    // Notice format
    const notice = formatUpdateNotice({ latest: "0.2.0", current: "0.1.0" });
    assert.match(notice, /gauss 0\.2\.0 available \(you have 0\.1\.0\)/);
    assert.match(notice, /gauss update --auto on/);
    assert.match(notice, /gauss update --skip/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("verified install refuses checksum mismatch, performs atomic swap, rolls back, and bounds logs/debris", () => {
  const dir = mkdtempSync(join(tmpdir(), "gauss-inst-"));
  const env = { GAUSS_CONFIG_DIR: join(dir, "cfg"), GAUSS_CACHE_DIR: join(dir, "cache"), GAUSS_DATA_DIR: join(dir, "data") };
  try {
    const installDir = join(dir, "app");
    const v1Src = join(dir, "v1");
    const v2Src = join(dir, "v2");
    mkdirSync(installDir, { recursive: true });
    mkdirSync(v1Src, { recursive: true });
    mkdirSync(v2Src, { recursive: true });
    writeFileSync(join(installDir, "ver.txt"), "1.0.0");
    writeFileSync(join(v2Src, "ver.txt"), "2.0.0");

    const archive = join(dir, "gauss-2.0.0.tar.gz");
    writeFileSync(archive, "release-payload-bytes");
    const realHash = createHash("sha256").update("release-payload-bytes").digest("hex");
    const sums = parseSha256Sums(`${realHash}  gauss-2.0.0.tar.gz\n`);
    assert.equal(sums.get("gauss-2.0.0.tar.gz"), realHash);

    // Checksum mismatch refuses before touching installDir
    assert.throws(() => installVerifiedRelease({
      sourceDir: v2Src,
      archivePath: archive,
      expectedSha256: "0".repeat(64),
      installDir,
      env,
    }), /Checksum verification failed/);
    assert.equal(readFileSync(join(installDir, "ver.txt"), "utf8"), "1.0.0");

    // A swap error after moving the old directory restores it before propagating.
    assert.throws(() => installVerifiedRelease({
      extract: () => {}, archivePath: archive, expectedSha256: realHash, installDir,
    }), /ENOENT/);
    assert.equal(readFileSync(join(installDir, "ver.txt"), "utf8"), "1.0.0");
    assert.equal(existsSync(`${installDir}.previous`), false);

    // Valid checksum swaps atomically and retains rollback
    installVerifiedRelease({ sourceDir: v2Src, archivePath: archive, expectedSha256: realHash, installDir, env });
    assert.equal(readFileSync(join(installDir, "ver.txt"), "utf8"), "2.0.0");
    assert.equal(readFileSync(join(`${installDir}.previous`, "ver.txt"), "utf8"), "1.0.0");

    // Rollback restores 1.0.0
    rollbackInstall(installDir, env);
    assert.equal(readFileSync(join(installDir, "ver.txt"), "utf8"), "1.0.0");

    // Stale rollback cleanup after 7 days
    mkdirSync(`${installDir}.previous`, { recursive: true });
    const oldDate = new Date(Date.now() - ROLLBACK_MAX_AGE_MS - 10_000);
    utimesSync(`${installDir}.previous`, oldDate, oldDate);
    assert.equal(cleanupStaleRollback(installDir), true);
    assert.equal(existsSync(`${installDir}.previous`), false);

    // Log stays bounded under MAX_LOG_BYTES
    const bigLine = "x".repeat(40_000);
    for (let i = 0; i < 10; i++) appendBoundedLog(bigLine, env);
    assert.ok(readFileSync(updateLogFile(env)).length <= MAX_LOG_BYTES);
    appendBoundedLog("☃".repeat(MAX_LOG_BYTES), env);
    assert.ok(readFileSync(updateLogFile(env)).length <= MAX_LOG_BYTES);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
