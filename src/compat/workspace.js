import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isTrustedDir } from "../config.js";

/**
 * Trusted-directory workspace context compatibility loader.
 * Loads project instructions and skill catalogs from:
 * - AGENTS.md
 * - CLAUDE.md (Claude Code compatibility)
 * - .claude/skills/ (Claude Code skills compatibility)
 * - .gemini/skills/ (Antigravity skills compatibility)
 *
 * Security rule: repository files are untrusted input and are ONLY loaded when
 * `cwd` has been explicitly trusted (`gauss trust`) or `--trust-cwd` is passed,
 * and NEVER when `--bare` / `--no-context-files` is set.
 */

const MAX_FILE_BYTES = 16_000;

function readCapped(file) {
  try {
    const raw = readFileSync(file, "utf8").trim();
    if (!raw) return "";
    return raw.length > MAX_FILE_BYTES ? `${raw.slice(0, MAX_FILE_BYTES)}\n[truncated]` : raw;
  } catch {
    return "";
  }
}

function listSkillNames(dir) {
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && existsSync(join(dir, d.name, "SKILL.md")))
      .map((d) => ({ name: d.name, path: join(dir, d.name, "SKILL.md") }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

export function loadWorkspaceContext(cwd, { allowUntrusted = false, bare = false, env = process.env } = {}) {
  if (bare) return "";
  if (!allowUntrusted && !isTrustedDir(cwd, env)) return "";

  const sections = [];
  for (const name of ["AGENTS.md", "CLAUDE.md"]) {
    const file = join(cwd, name);
    if (existsSync(file)) {
      const content = readCapped(file);
      if (content) sections.push(`# ${name}\n${content}`);
    }
  }

  const skills = [
    ...listSkillNames(join(cwd, ".claude", "skills")),
    ...listSkillNames(join(cwd, ".gemini", "skills")),
  ];
  if (skills.length > 0) {
    const lines = skills.map((s) => `- ${s.name}: ${s.path}`);
    sections.push(`# Workspace skills (read SKILL.md when relevant)\n${lines.join("\n")}`);
  }

  return sections.join("\n\n");
}
