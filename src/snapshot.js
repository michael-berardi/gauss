import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Lightweight per-turn workspace snapshots for interactive `/undo`.
 * Uses an isolated git index in the session directory (`GIT_INDEX_FILE` + `git write-tree`)
 * when the workspace is a git repo — instant, zero working-tree pollution, zero staging interference.
 */

export class SnapshotManager {
  constructor(cwd, sessionDir) {
    this.cwd = cwd;
    this.dir = join(sessionDir, "snapshots");
    this.manifestFile = join(this.dir, "manifest.json");
    this.isGit = this._checkGit();
  }

  _checkGit() {
    try {
      execFileSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: this.cwd, stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  }

  _readManifest() {
    try {
      return JSON.parse(readFileSync(this.manifestFile, "utf8"));
    } catch {
      return [];
    }
  }

  capture(label = "") {
    if (!this.isGit) return null;
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tempIndex = join(this.dir, `idx-${Date.now()}`);
    const env = { ...process.env, GIT_INDEX_FILE: tempIndex };
    try {
      execFileSync("git", ["add", "-A"], { cwd: this.cwd, env, stdio: "ignore" });
      const tree = execFileSync("git", ["write-tree"], { cwd: this.cwd, env, encoding: "utf8" }).trim();
      const list = this._readManifest();
      const entry = { id: list.length + 1, tree, label, at: new Date().toISOString() };
      list.push(entry);
      writeFileSync(this.manifestFile, `${JSON.stringify(list, null, 2)}\n`, { mode: 0o600 });
      return entry;
    } catch {
      return null;
    }
  }

  undo() {
    if (!this.isGit) return { ok: false, reason: "Workspace is not a git repository." };
    const list = this._readManifest();
    if (!list.length) return { ok: false, reason: "No snapshots captured yet." };
    const target = list.pop();
    try {
      execFileSync("git", ["read-tree", "--reset", "-u", target.tree], { cwd: this.cwd, stdio: "ignore" });
      writeFileSync(this.manifestFile, `${JSON.stringify(list, null, 2)}\n`, { mode: 0o600 });
      return { ok: true, restored: target };
    } catch (err) {
      return { ok: false, reason: err.message };
    }
  }

  list() {
    return this._readManifest();
  }
}
