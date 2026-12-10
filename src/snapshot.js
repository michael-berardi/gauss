import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * Lightweight per-turn workspace snapshots for interactive `/undo`.
 * Uses an isolated git index in the session directory (`GIT_INDEX_FILE` + `git write-tree`)
 * when the workspace is a git repo: zero working-tree pollution, zero staging interference.
 *
 * The index starts as a copy of the repository's own and is kept between turns, so git compares file times instead of
 * reading every file again before each prompt.
 */

export class SnapshotManager {
  constructor(cwd, sessionDir) {
    this.cwd = cwd;
    this.dir = join(sessionDir, "snapshots");
    this.manifestFile = join(this.dir, "manifest.json");
    this.indexFile = join(this.dir, "index");
    this._repo = undefined;
  }

  /** The workspace's git index path, or null outside a work tree. Asked once, on first use: starting up needs no git. */
  _repoIndex() {
    if (this._repo === undefined) {
      try {
        const out = execFileSync("git", ["rev-parse", "--is-inside-work-tree", "--git-path", "index"], {
          cwd: this.cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
        }).split("\n");
        this._repo = out[0].trim() === "true" ? resolve(this.cwd, out[1].trim()) : null;
      } catch {
        this._repo = null;
      }
    }
    return this._repo;
  }

  get isGit() { return this._repoIndex() !== null; }

  _git(args) {
    return execFileSync("git", args, {
      cwd: this.cwd,
      env: { ...process.env, GIT_INDEX_FILE: this.indexFile },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  }

  _readManifest() {
    try {
      const list = JSON.parse(readFileSync(this.manifestFile, "utf8"));
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  _seedIndex() {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    if (existsSync(this.indexFile)) return;
    for (const name of readdirSync(this.dir)) {
      if (/^idx-\d+$/.test(name)) rmSync(join(this.dir, name), { force: true }); // one whole index per turn, left by older versions
    }
    try { copyFileSync(this._repoIndex(), this.indexFile); } catch { /* a repository without an index yet */ }
  }

  _dropIndex() {
    for (const f of [this.indexFile, `${this.indexFile}.lock`]) rmSync(f, { force: true });
  }

  /** The workspace as it is now, as a git tree. */
  _currentTree() {
    try {
      this._seedIndex();
      this._git(["add", "-A"]);
      return this._git(["write-tree"]);
    } catch {
      this._dropIndex(); // an unreadable index, or a lock a killed git left behind: start over once
      this._seedIndex();
      this._git(["add", "-A"]);
      return this._git(["write-tree"]);
    }
  }

  capture(label = "") {
    if (!this.isGit) return null;
    try {
      const tree = this._currentTree();
      const list = this._readManifest();
      const entry = { id: list.length + 1, tree, label, at: new Date().toISOString() };
      list.push(entry);
      writeFileSync(this.manifestFile, `${JSON.stringify(list, null, 2)}\n`, { mode: 0o600 });
      return entry;
    } catch {
      return null;
    }
  }

  /**
   * Put the workspace back as the last snapshot had it: edits reverted, deleted files back, files made since removed.
   * Ignored files and the user's own staging area are left alone. The state undone stays in git as tree `undone`.
   */
  undo() {
    if (!this.isGit) return { ok: false, reason: "Workspace is not a git repository." };
    const list = this._readManifest();
    if (!list.length) return { ok: false, reason: "No snapshots captured yet." };
    const target = list.pop();
    try {
      const undone = this._currentTree();
      this._git(["read-tree", "--reset", "-u", target.tree]);
      writeFileSync(this.manifestFile, `${JSON.stringify(list, null, 2)}\n`, { mode: 0o600 });
      return { ok: true, restored: target, undone };
    } catch (err) {
      return { ok: false, reason: err.message };
    }
  }

  list() {
    return this._readManifest();
  }
}
