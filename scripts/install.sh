#!/bin/sh
set -eu

REPO="michael-berardi/gauss"
INSTALL_ROOT="${GAUSS_INSTALL_DIR:-$HOME/.local/share/gauss/app}"
BIN_DIR="${GAUSS_BIN_DIR:-$HOME/.local/bin}"

need() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "gauss install: missing required command: $1" >&2
    exit 1
  fi
}

need node
need curl
need tar

NODE_MAJOR=$(node -p "process.versions.node.split('.')[0]")
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "gauss install: Node.js >= 22 required (found $(node -v))" >&2
  exit 1
fi

# Read-only lock & ownership preflight before downloading: never replace an active Gauss installation.
PREFLIGHT_ID=$(node - "$INSTALL_ROOT" <<'NODE'
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const { basename, dirname, join, resolve } = require('node:path');

const rawDir = resolve(process.argv[2]);
const parentRaw = dirname(rawDir);
if (!fs.existsSync(parentRaw)) process.exit(0);
const existing = fs.lstatSync(rawDir, { throwIfNoEntry: false });
if (!existing) process.exit(0);
if (existing.isSymbolicLink() || !existing.isDirectory()) {
  console.error(`gauss install: install destination is not a directory: ${rawDir}`);
  process.exit(1);
}
// Canonicalize the existing leaf itself (critical on case-insensitive filesystems like macOS APFS).
const lockTarget = fs.realpathSync.native(rawDir);
const parent = dirname(lockTarget);

function processStart(pid) {
  if (process.platform === 'win32') return null;
  try {
    const start = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], {
      env: { LC_ALL: 'C', TZ: 'UTC0' }, encoding: 'utf8', timeout: 250, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const time = Date.parse(`${start} UTC`);
    if (Number.isFinite(time)) return String(time);
  } catch { /* Unknown is not evidence of death. */ }
  return null;
}

function stale(pid, started) {
  if (!Number.isSafeInteger(pid) || pid > 0x7fffffff) return false;
  try { process.kill(pid, 0); }
  catch (err) { return err.code === 'ESRCH'; }
  if (!started || started === '0') return false;
  const actual = processStart(pid);
  return actual !== null && actual !== started;
}

const prefix = `${basename(lockTarget)}.`;
for (const name of fs.readdirSync(parent)) {
  if (!name.startsWith(prefix)) continue;
  const match = /^(session|updating|pruning)-([1-9]\d*)(?:-(\d+)-(\d+)-[a-f0-9-]+)?$/.exec(name.slice(prefix.length));
  if (!match) continue;
  const [, other, pid, started] = match;
  if (stale(Number(pid), started)) continue;
  const msg = other === 'session'
    ? 'Another Gauss session is running. Close it before updating.'
    : 'Another Gauss update or cleanup is in progress.';
  console.error(`gauss install: ${msg}`);
  process.exit(1);
}
process.stdout.write(`${existing.dev}:${existing.ino}`);
NODE
)

TMPDIR_WORK=$(mktemp -d)
trap 'rm -rf "$TMPDIR_WORK"' EXIT

TAG="${GAUSS_VERSION:-}"
if [ -z "$TAG" ]; then
  TAG=$(curl -fsSL -H "User-Agent: gauss-installer" "https://api.github.com/repos/$REPO/releases/latest" \
    | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.tag_name || "");')
fi
if [ -z "$TAG" ]; then
  echo "gauss install: could not resolve latest release tag" >&2
  exit 1
fi

ARCHIVE="gauss-${TAG}.tar.gz"
BASE_URL="https://github.com/$REPO/releases/download/$TAG"

curl -fsSL "$BASE_URL/$ARCHIVE" -o "$TMPDIR_WORK/$ARCHIVE"
curl -fsSL "$BASE_URL/SHA256SUMS" -o "$TMPDIR_WORK/SHA256SUMS"

EXPECTED=$(awk -v f="$ARCHIVE" '$2 == f || $2 == ("*" f) { print $1 }' "$TMPDIR_WORK/SHA256SUMS")
if [ -z "$EXPECTED" ]; then
  echo "gauss install: $ARCHIVE missing from SHA256SUMS" >&2
  exit 1
fi

ACTUAL=$(node -e '
const fs = require("fs"), crypto = require("crypto");
console.log(crypto.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"));
' "$TMPDIR_WORK/$ARCHIVE")

if [ "$ACTUAL" != "$EXPECTED" ]; then
  echo "gauss install: SHA-256 mismatch (expected $EXPECTED, got $ACTUAL)" >&2
  exit 1
fi

mkdir -p "$TMPDIR_WORK/extract"
tar -xzf "$TMPDIR_WORK/$ARCHIVE" -C "$TMPDIR_WORK/extract"

node - "$TMPDIR_WORK/extract/gauss" "$INSTALL_ROOT" "$BIN_DIR" "${TAG#v}" "$PREFLIGHT_ID" <<'NODE'
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const { basename, dirname, join, resolve } = require('node:path');
const [source, rawInstallDir, binDir, version, preflightId] = process.argv.slice(2).map((arg, i) => i < 3 ? resolve(arg) : arg);
const bins = ['gauss', 'gauss-claude', 'gauss-agy'];
const entry = (path) => fs.lstatSync(path, { throwIfNoEntry: false });
const stages = [];
const moves = [];
let preserveStages = false;
let writerMarker = null;

function parseSemver(raw) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(raw || '').trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function isStrictlyNewer(a, b) {
  const va = parseSemver(a);
  const vb = parseSemver(b);
  if (!va || !vb) return false;
  for (let i = 0; i < 3; i++) {
    if (va[i] > vb[i]) return true;
    if (va[i] < vb[i]) return false;
  }
  return false;
}

function stage(parent) {
  const path = fs.mkdtempSync(join(parent, '.gauss-install-'));
  stages.push(path);
  return path;
}

function move(from, to) {
  // Rename within one filesystem, without mv's implicit “move inside directory” behavior.
  fs.renameSync(from, to);
  moves.push([to, from]);
}

function processStart(pid) {
  if (process.platform === 'win32') return null;
  try {
    const start = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], {
      env: { LC_ALL: 'C', TZ: 'UTC0' }, encoding: 'utf8', timeout: 250, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const time = Date.parse(`${start} UTC`);
    if (Number.isFinite(time)) return String(time);
  } catch { /* Unknown is not evidence of death. */ }
  return null;
}

const origin = String(Math.trunc(performance.timeOrigin));

function stale(pid, started, instance) {
  if (pid === process.pid) return instance !== origin;
  if (!Number.isSafeInteger(pid) || pid > 0x7fffffff) return false;
  try { process.kill(pid, 0); }
  catch (err) { return err.code === 'ESRCH'; }
  if (!started || started === '0') return false;
  const actual = processStart(pid);
  return actual !== null && actual !== started;
}

function findConflict(lockTarget, marker) {
  const parent = dirname(lockTarget);
  const prefix = `${basename(lockTarget)}.`;
  for (const name of fs.readdirSync(parent)) {
    const file = join(parent, name);
    if (file === marker || !name.startsWith(prefix)) continue;
    const match = /^(session|updating|pruning)-([1-9]\d*)(?:-(\d+)-(\d+)-[a-f0-9-]+)?$/.exec(name.slice(prefix.length));
    if (!match) continue;
    const [, other, pid, started, instance] = match;
    if (stale(Number(pid), started, instance)) {
      try { fs.rmSync(file, { force: true }); } catch { /* Cleanup is best effort. */ }
    } else {
      return other;
    }
  }
  return null;
}

function readPkg(dir) {
  const manifest = join(dir, 'package.json');
  if (!entry(manifest)?.isFile()) return null;
  try { return JSON.parse(fs.readFileSync(manifest, 'utf8')); } catch { return { invalid: true }; }
}

try {
  const pkg = readPkg(source) || {};
  if (!entry(source)?.isDirectory() || pkg.name !== 'gauss-harness' || pkg.version !== version ||
      !['bin', 'src'].every(dir => entry(join(source, dir))?.isDirectory()) ||
      !['src/cli.js', ...bins.map(b => `bin/${b}`)].every(file => entry(join(source, file))?.isFile())) {
    throw new Error(`archive does not contain a complete Gauss ${version} app`);
  }

  fs.mkdirSync(dirname(rawInstallDir), { recursive: true });
  const installDir = rawInstallDir;
  const existingBeforeLock = entry(installDir);
  if (existingBeforeLock && (existingBeforeLock.isSymbolicLink() || !existingBeforeLock.isDirectory())) {
    throw new Error(`install destination is not a directory: ${installDir}`);
  }
  // Canonicalize the existing leaf itself so case-insensitive aliases (e.g. APP vs app) share one lock namespace.
  const lockTarget = existingBeforeLock
    ? fs.realpathSync.native(installDir)
    : join(fs.realpathSync.native(dirname(installDir)), basename(installDir));
  const previous = `${installDir}.previous`;

  for (const b of bins) {
    const link = join(binDir, b);
    if (entry(link)?.isDirectory()) throw new Error(`launcher destination is a directory: ${link}`);
  }
  fs.mkdirSync(binDir, { recursive: true });

  // Publish writer marker before scanning so concurrent sessions and updaters observe mutual exclusion.
  const ownStart = processStart(process.pid) || '0';
  writerMarker = `${lockTarget}.updating-${process.pid}-${ownStart}-${origin}-${randomUUID()}`;
  fs.writeFileSync(writerMarker, '', { mode: 0o600, flag: 'wx' });

  const busy = findConflict(lockTarget, writerMarker);
  if (busy === 'session') throw new Error('Another Gauss session is running. Close it before updating.');
  if (busy) throw new Error('Another Gauss update or cleanup is in progress.');

  const installedNow = entry(installDir);
  if (installedNow && (installedNow.isSymbolicLink() || !installedNow.isDirectory())) {
    throw new Error(`install destination is not a directory: ${installDir}`);
  }
  if (preflightId && (!installedNow || `${installedNow.dev}:${installedNow.ino}` !== preflightId)) {
    throw new Error('Gauss installation changed during download. Try again.');
  }
  if (!preflightId && installedNow) {
    throw new Error('Gauss installation appeared during download. Try again.');
  }

  let installedPkg = null;
  if (installedNow) {
    if (entry(join(installDir, '.git'))) {
      throw new Error(`Refusing to overwrite a git checkout at ${installDir}`);
    }
    installedPkg = readPkg(installDir);
    if (installedPkg && installedPkg.name !== 'gauss-harness') {
      throw new Error(`Refusing to overwrite unrecognized package at ${installDir}`);
    }
    if (!installedPkg && !entry(join(installDir, 'bin', 'gauss'))?.isFile()) {
      throw new Error(`Refusing to overwrite unrecognized directory at ${installDir}`);
    }
    if (installedPkg?.version && isStrictlyNewer(installedPkg.version, version) && process.env.GAUSS_ALLOW_DOWNGRADE !== '1') {
      throw new Error(`Refusing to downgrade Gauss ${installedPkg.version} to ${version} (set GAUSS_ALLOW_DOWNGRADE=1 to override).`);
    }
  }

  const prevStat = entry(previous);
  if (prevStat) {
    if (prevStat.isSymbolicLink() || !prevStat.isDirectory() || entry(join(previous, '.git'))) {
      throw new Error(`Refusing to replace unrecognized rollback directory: ${previous}`);
    }
    const prevPkg = readPkg(previous);
    if (!prevPkg || prevPkg.name !== 'gauss-harness' || !prevPkg.version) {
      throw new Error(`Refusing to replace unrecognized rollback directory: ${previous}`);
    }
  }

  // Same-version reinstall is idempotent: ensure launchers point at installDir without duplicating installDir into .previous.
  const sameVersion = Boolean(installedPkg?.version && installedPkg.version === version);

  const binStage = stage(binDir);
  for (const b of bins) {
    fs.symlinkSync(join(installDir, 'bin', b), join(binStage, b));
  }

  if (!sameVersion) {
    const appStage = stage(dirname(installDir));
    const candidate = join(appStage, 'app');
    fs.cpSync(source, candidate, { recursive: true });
    for (const b of bins) {
      const file = join(candidate, 'bin', b);
      fs.chmodSync(file, fs.statSync(file).mode | 0o111);
    }

    // Re-verify no session or writer appeared during staging before mutating app or launchers.
    const busyBeforeSwap = findConflict(lockTarget, writerMarker);
    if (busyBeforeSwap === 'session') throw new Error('Another Gauss session is running. Close it before updating.');
    if (busyBeforeSwap) throw new Error('Another Gauss update or cleanup is in progress.');

    if (installedNow) {
      if (prevStat) move(previous, join(appStage, 'old-rollback'));
      move(installDir, previous);
    }
    move(candidate, installDir);
  }

  for (const b of bins) {
    const link = join(binDir, b);
    if (entry(link)) move(link, join(binStage, `old-${b}`));
    move(join(binStage, b), link);
  }
} catch (error) {
  console.error(`gauss install: ${error.message}`);
  for (const [from, to] of moves.reverse()) {
    try {
      if (entry(to)) throw new Error(`destination is occupied: ${to}`);
      fs.renameSync(from, to);
    } catch (rollbackError) {
      preserveStages = true;
      console.error(`gauss install: cannot restore ${from} to ${to}: ${rollbackError.message}`);
    }
  }
  process.exitCode = 1;
} finally {
  if (writerMarker) {
    try { fs.rmSync(writerMarker, { force: true }); } catch { /* Best effort. */ }
  }
  for (const path of stages) {
    if (preserveStages) {
      console.error(`gauss install: preserved recovery files in ${path}`);
      continue;
    }
    try { fs.rmSync(path, { recursive: true, force: true }); }
    catch (error) { console.error(`gauss install: could not clean staging directory ${path}: ${error.message}`); }
  }
}
NODE

echo "Installed gauss $TAG to $INSTALL_ROOT (linked in $BIN_DIR)."
