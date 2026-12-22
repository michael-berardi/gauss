#!/bin/sh
set -eu

REPO="michael-berardi/gauss"
INSTALL_ROOT="${GAUSS_INSTALL_DIR:-$HOME/.local/share/gauss/app}"
BIN_DIR="${GAUSS_BIN_DIR:-$HOME/.local/bin}"
case "$BIN_DIR" in /*) ;; *) BIN_DIR="$PWD/$BIN_DIR" ;; esac

need() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "gauss install: missing required command: $1" >&2
    exit 1
  fi
}

need curl
need tar

# Read-only preflight before downloading (runs when Node is present and a legacy
# versioned install directory exists). Running Gauss sessions never block an
# install; only a concurrent update or cleanup blocks.
if command -v node >/dev/null 2>&1 && [ -d "$(dirname "$INSTALL_ROOT")" ]; then
node - "$INSTALL_ROOT" <<'NODE'
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const { basename, dirname, join, resolve } = require('node:path');

const VERSION = /^\d+\.\d+\.\d+$/;
const entry = (path) => fs.lstatSync(path, { throwIfNoEntry: false });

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

// On-disk spelling of a path (case-insensitive file systems accept any case):
// resolve the nearest existing ancestor natively, keep an existing leaf's own
// entry name (it may be the `app` link, which must not be followed), and append
// components that do not exist yet. Must match canonicalPath in update-install.js.
function canonicalPath(path) {
  const rest = [];
  let dir = resolve(path);
  while (!entry(dir)) {
    const up = dirname(dir);
    if (up === dir) return resolve(path);
    rest.unshift(basename(dir));
    dir = up;
  }
  try {
    if (rest.length || dirname(dir) === dir) return join(fs.realpathSync.native(dir), ...rest);
    const parent = fs.realpathSync.native(dirname(dir));
    const name = basename(dir);
    let names = [];
    try { names = fs.readdirSync(parent); } catch { /* Keep the given name. */ }
    if (names.includes(name)) return join(parent, name);
    const want = entry(dir);
    const same = names.find((other) => {
      const st = entry(join(parent, other));
      return st && st.dev === want.dev && st.ino === want.ino;
    });
    return join(parent, same || name);
  } catch {
    return resolve(path);
  }
}

// An installation named `app` keeps <data>/versions, install.json and install.*
// markers; any other name gets <data>/<name>.versions, <name>.install.json and
// <name>.install.* so sibling custom installs never share state. Must match
// installLayout in update-install.js.
function layout(installDir) {
  const app = canonicalPath(installDir);
  const data = dirname(app);
  const name = basename(app);
  const ns = name === 'app' ? '' : `${name}.`;
  return {
    data, app, name,
    versions: join(data, `${ns}versions`),
    lock: join(data, `${ns}install`),
    stateFile: join(data, `${ns}install.json`),
    trash: name === 'app' ? '.gauss-trash-' : `.gauss-trash.${name}-`,
  };
}

// `name` is a `<base>.<role>-...` marker; the prefix matches without regard to
// case (a session started through a differently spelled path names it that way).
function markerOf(name, base) {
  const prefix = `${basename(base)}.`;
  if (name.length <= prefix.length || name.slice(0, prefix.length).toLowerCase() !== prefix.toLowerCase()) return null;
  return /^(session|updating|pruning)-([1-9]\d*)(?:-(\d+)-(\d+)-[a-f0-9-]+)?$/.exec(name.slice(prefix.length));
}

// First live `${base}.<role>-...` marker with a role in `roles`; provably stale
// markers are removed when `reap` is set (never by the read-only preflight).
function scan(base, roles, own, reap) {
  let names;
  try { names = fs.readdirSync(dirname(base)); } catch { return null; }
  for (const name of names) {
    const file = join(dirname(base), name);
    if (own && own.includes(file)) continue;
    const match = markerOf(name, base);
    if (!match || !roles.includes(match[1])) continue;
    const [, role, pid, started, instance] = match;
    if (stale(Number(pid), started, instance)) {
      if (reap) { try { fs.rmSync(file, { force: true }); } catch { /* Best effort. */ } }
    } else {
      return role;
    }
  }
  return null;
}

const rawDir = resolve(process.argv[2]);
if (!fs.existsSync(dirname(rawDir))) process.exit(0);
const { data, app, versions, lock } = layout(rawDir);
const existing = entry(app);
if (existing && (existing.isSymbolicLink()
  ? (() => { const to = resolve(data, fs.readlinkSync(app)); return dirname(to) !== versions || !VERSION.test(basename(to)); })()
  : !existing.isDirectory())) {
  console.error(`gauss install: install destination is not a directory: ${rawDir}`);
  process.exit(1);
}
if (scan(lock, ['updating', 'pruning']) || scan(app, ['updating', 'pruning'])) {
  console.error('gauss install: Another Gauss update or cleanup is in progress.');
  process.exit(1);
}
NODE
fi

TMPDIR_WORK=$(mktemp -d)
trap 'rm -rf "$TMPDIR_WORK"; rm -f "$BIN_DIR/.gauss.new.$$" "$BIN_DIR/.gauss.old.$$"' EXIT

TAG="${GAUSS_VERSION:-}"
if [ -z "$TAG" ]; then
  TAG=$(curl -fsSL -H "User-Agent: gauss-installer" "https://api.github.com/repos/$REPO/releases/latest" \
    | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)
fi
if [ -z "$TAG" ]; then
  echo "gauss install: could not resolve latest release tag" >&2
  exit 1
fi

BASE_URL="${GAUSS_BASE_URL:-https://github.com/$REPO/releases/download/$TAG}"
curl -fsSL "$BASE_URL/SHA256SUMS" -o "$TMPDIR_WORK/SHA256SUMS"

# Native zero-Node Clack binary fast path when the release publishes an asset for this platform.
VER="${TAG#v}"
OS_RAW=$(uname -s | tr '[:upper:]' '[:lower:]')
ARCH_RAW=$(uname -m)
OS_TAG=""
ARCH_TAG=""
case "$OS_RAW" in
  darwin) OS_TAG="macos" ;;
  linux) OS_TAG="linux" ;;
esac
case "$ARCH_RAW" in
  arm64|aarch64) ARCH_TAG="arm64" ;;
  x86_64|amd64) ARCH_TAG="x86_64" ;;
esac
NATIVE_ARCHIVE=""
if [ -n "$OS_TAG" ] && [ -n "$ARCH_TAG" ]; then
  NATIVE_ARCHIVE="gauss-${VER}-${OS_TAG}-${ARCH_TAG}.tar.gz"
fi
EXPECTED_NATIVE=""
if [ "${GAUSS_INSTALL_MODE:-auto}" != "node" ] && [ -n "$NATIVE_ARCHIVE" ]; then
  EXPECTED_NATIVE=$(awk -v f="$NATIVE_ARCHIVE" '$2 == f || $2 == ("*" f) { print $1; exit }' "$TMPDIR_WORK/SHA256SUMS")
fi

if [ -n "$EXPECTED_NATIVE" ]; then
  curl -fsSL "$BASE_URL/$NATIVE_ARCHIVE" -o "$TMPDIR_WORK/$NATIVE_ARCHIVE"
  if command -v shasum >/dev/null 2>&1; then
    ACTUAL_NATIVE=$(shasum -a 256 "$TMPDIR_WORK/$NATIVE_ARCHIVE" | awk '{print $1}')
  else
    ACTUAL_NATIVE=$(sha256sum "$TMPDIR_WORK/$NATIVE_ARCHIVE" | awk '{print $1}')
  fi
  if [ "$ACTUAL_NATIVE" != "$EXPECTED_NATIVE" ]; then
    echo "gauss install: SHA-256 mismatch (expected $EXPECTED_NATIVE, got $ACTUAL_NATIVE)" >&2
    exit 1
  fi
  mkdir -p "$TMPDIR_WORK/native" "$BIN_DIR"
  tar -xzf "$TMPDIR_WORK/$NATIVE_ARCHIVE" -C "$TMPDIR_WORK/native"
  SRC_BIN=""
  if [ -f "$TMPDIR_WORK/native/gauss" ]; then
    SRC_BIN="$TMPDIR_WORK/native/gauss"
  elif [ -f "$TMPDIR_WORK/native/bin/gauss" ]; then
    SRC_BIN="$TMPDIR_WORK/native/bin/gauss"
  fi
  if [ -z "$SRC_BIN" ]; then
    echo "gauss install: native archive missing gauss binary" >&2
    exit 1
  fi
  chmod 755 "$SRC_BIN"
  GOT=$("$SRC_BIN" --version 2>/dev/null) || GOT=""
  if [ "$GOT" != "gauss $VER" ]; then
    echo "gauss install: the downloaded program does not start here as gauss $VER, so nothing was changed" >&2
    exit 1
  fi
  TMP_BIN="$BIN_DIR/.gauss.new.$$"
  cp "$SRC_BIN" "$TMP_BIN"
  chmod 755 "$TMP_BIN"
  # One earlier version stays, for `gauss update --rollback`. The copy is looked at, not the program itself: a `gauss update` at
  # the same time then changes nothing in what is kept.
  OLD_COPY="$BIN_DIR/.gauss.old.$$"
  HAD=""
  TRIES=0
  while [ -f "$BIN_DIR/gauss" ]; do
    rm -f "$OLD_COPY"
    cp -pP "$BIN_DIR/gauss" "$OLD_COPY"
    HAD=$("$OLD_COPY" --version 2>/dev/null) || HAD=""
    if cmp -s "$BIN_DIR/gauss" "$OLD_COPY"; then break; fi
    TRIES=$((TRIES + 1))
    if [ "$TRIES" -ge 9 ]; then
      echo "gauss install: $BIN_DIR/gauss keeps changing" >&2
      exit 1
    fi
  done
  if [ -n "$HAD" ] && [ "$HAD" != "gauss $VER" ]; then
    mv -f "$OLD_COPY" "$BIN_DIR/gauss.previous"
  fi
  mv -f "$TMP_BIN" "$BIN_DIR/gauss"
  ln -sfn "$BIN_DIR/gauss" "$BIN_DIR/gauss-claude"
  ln -sfn "$BIN_DIR/gauss" "$BIN_DIR/gauss-agy"
  echo "Installed gauss $TAG (native) to $BIN_DIR/gauss."
  exit 0
fi

# Fallback: Node.js SDK archive (for platforms without a prebuilt native binary or GAUSS_INSTALL_MODE=node).
need node
NODE_MAJOR=$(node -p "process.versions.node.split('.')[0]")
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "gauss install: Node.js >= 22 required for SDK fallback (found $(node -v))" >&2
  exit 1
fi

ARCHIVE="gauss-${TAG}.tar.gz"
curl -fsSL "$BASE_URL/$ARCHIVE" -o "$TMPDIR_WORK/$ARCHIVE"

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

node - "$TMPDIR_WORK/extract/gauss" "$INSTALL_ROOT" "$BIN_DIR" "${TAG#v}" <<'NODE'
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const { basename, dirname, join, resolve } = require('node:path');
const [source, rawInstallDir, binDir, version] = process.argv.slice(2).map((arg, i) => i < 3 ? resolve(arg) : arg);
const bins = ['gauss', 'gauss-claude', 'gauss-agy'];
const stages = [];
const undo = [];
let preserveStages = false;
let writerMarkers = [];
let L = null;
const FIRST_VERSIONED = '0.11.11';

const VERSION = /^\d+\.\d+\.\d+$/;
const entry = (path) => fs.lstatSync(path, { throwIfNoEntry: false });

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

// On-disk spelling of a path (case-insensitive file systems accept any case):
// resolve the nearest existing ancestor natively, keep an existing leaf's own
// entry name (it may be the `app` link, which must not be followed), and append
// components that do not exist yet. Must match canonicalPath in update-install.js.
function canonicalPath(path) {
  const rest = [];
  let dir = resolve(path);
  while (!entry(dir)) {
    const up = dirname(dir);
    if (up === dir) return resolve(path);
    rest.unshift(basename(dir));
    dir = up;
  }
  try {
    if (rest.length || dirname(dir) === dir) return join(fs.realpathSync.native(dir), ...rest);
    const parent = fs.realpathSync.native(dirname(dir));
    const name = basename(dir);
    let names = [];
    try { names = fs.readdirSync(parent); } catch { /* Keep the given name. */ }
    if (names.includes(name)) return join(parent, name);
    const want = entry(dir);
    const same = names.find((other) => {
      const st = entry(join(parent, other));
      return st && st.dev === want.dev && st.ino === want.ino;
    });
    return join(parent, same || name);
  } catch {
    return resolve(path);
  }
}

// An installation named `app` keeps <data>/versions, install.json and install.*
// markers; any other name gets <data>/<name>.versions, <name>.install.json and
// <name>.install.* so sibling custom installs never share state. Must match
// installLayout in update-install.js.
function layout(installDir) {
  const app = canonicalPath(installDir);
  const data = dirname(app);
  const name = basename(app);
  const ns = name === 'app' ? '' : `${name}.`;
  return {
    data, app, name,
    versions: join(data, `${ns}versions`),
    lock: join(data, `${ns}install`),
    stateFile: join(data, `${ns}install.json`),
    trash: name === 'app' ? '.gauss-trash-' : `.gauss-trash.${name}-`,
  };
}

// `name` is a `<base>.<role>-...` marker; the prefix matches without regard to
// case (a session started through a differently spelled path names it that way).
function markerOf(name, base) {
  const prefix = `${basename(base)}.`;
  if (name.length <= prefix.length || name.slice(0, prefix.length).toLowerCase() !== prefix.toLowerCase()) return null;
  return /^(session|updating|pruning)-([1-9]\d*)(?:-(\d+)-(\d+)-[a-f0-9-]+)?$/.exec(name.slice(prefix.length));
}

// First live `${base}.<role>-...` marker with a role in `roles`; provably stale
// markers are removed when `reap` is set (never by the read-only preflight).
function scan(base, roles, own, reap) {
  let names;
  try { names = fs.readdirSync(dirname(base)); } catch { return null; }
  for (const name of names) {
    const file = join(dirname(base), name);
    if (own && own.includes(file)) continue;
    const match = markerOf(name, base);
    if (!match || !roles.includes(match[1])) continue;
    const [, role, pid, started, instance] = match;
    if (stale(Number(pid), started, instance)) {
      if (reap) { try { fs.rmSync(file, { force: true }); } catch { /* Best effort. */ } }
    } else {
      return role;
    }
  }
  return null;
}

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

function readPkg(dir) {
  const manifest = join(dir, 'package.json');
  if (!entry(manifest)?.isFile()) return null;
  try { return JSON.parse(fs.readFileSync(manifest, 'utf8')); } catch { return { invalid: true }; }
}

function validApp(dir, expected) {
  const pkg = entry(dir)?.isDirectory() && readPkg(dir);
  return Boolean(pkg && pkg.name === 'gauss-harness' && VERSION.test(pkg.version || '') && (!expected || pkg.version === expected) &&
    !entry(join(dir, '.git')) && ['src/cli.js', ...bins.map(b => `bin/${b}`)].every(file => entry(join(dir, file))?.isFile()));
}

// True when a launcher or the `app` link refers into `dir` (link text or resolved path).
function referenced(L, dir, binDir) {
  const inside = (path) => path === dir || path.startsWith(`${dir}/`);
  for (const link of [...bins.map((b) => join(binDir, b)), L.app]) {
    if (!entry(link)?.isSymbolicLink()) continue;
    try { if (inside(resolve(dirname(link), fs.readlinkSync(link)))) return true; } catch { /* Gone. */ }
    try { if (inside(fs.realpathSync.native(link))) return true; } catch { /* Dangling. */ }
  }
  return false;
}

// Rename a prepared symlink over the old path: it always resolves to old or new.
function relink(target, link, parent) {
  const tmp = join(parent, `.gauss-link-${process.pid}-${randomUUID()}`);
  fs.symlinkSync(target, tmp);
  try { fs.renameSync(tmp, link); } catch (err) { fs.rmSync(tmp, { force: true }); throw err; }
}

// Rename out of sight first (a partial delete never leaves a half-valid version
// visible), but never a directory a launcher or the `app` link still uses.
function discard(L, dir, binDir) {
  if (referenced(L, dir, binDir)) throw new Error(`kept ${dir} because a launcher still uses it`);
  const trash = join(L.data, `${L.trash}${randomUUID()}`);
  fs.renameSync(dir, trash);
  try { fs.rmSync(trash, { recursive: true, force: true }); }
  catch (error) { console.error(`gauss install: could not remove ${trash}: ${error.message}`); }
}

try {
  const pkg = readPkg(source) || {};
  if (!entry(source)?.isDirectory() || pkg.name !== 'gauss-harness' || pkg.version !== version || !VERSION.test(version) ||
      !['bin', 'src'].every(dir => entry(join(source, dir))?.isDirectory()) ||
      !['src/cli.js', ...bins.map(b => `bin/${b}`)].every(file => entry(join(source, file))?.isFile())) {
    throw new Error(`archive does not contain a complete Gauss ${version} app`);
  }

  // Releases before this one register no per-version session markers, so their
  // sessions could be pruned under them: never activate one in this layout.
  if (isStrictlyNewer(FIRST_VERSIONED, version)) {
    throw new Error(`Gauss ${version} predates versioned installs (${FIRST_VERSIONED}) and cannot be installed by this installer. ` +
      `Keep the current version, or install ${version} with a plain install (that release's own scripts/install.sh, into an empty GAUSS_INSTALL_DIR).`);
  }

  fs.mkdirSync(dirname(rawInstallDir), { recursive: true });
  // Canonicalize (on-disk spelling) so aliases and case variants share one lock namespace.
  L = layout(rawInstallDir);
  const { data, app, versions, lock, stateFile } = L;

  for (const b of bins) {
    const link = join(binDir, b);
    if (entry(link)?.isDirectory()) throw new Error(`launcher destination is a directory: ${link}`);
  }
  fs.mkdirSync(binDir, { recursive: true });

  // `app` is either the versions compatibility link, absent, or a legacy real
  // directory from an older single-directory install.
  const appStat = entry(app);
  let legacyPkg = null;
  if (appStat?.isSymbolicLink()) {
    const to = resolve(data, fs.readlinkSync(app));
    if (dirname(to) !== versions || !VERSION.test(basename(to))) throw new Error(`install destination is not a directory: ${app}`);
  } else if (appStat) {
    if (!appStat.isDirectory()) throw new Error(`install destination is not a directory: ${app}`);
    if (entry(join(app, '.git'))) throw new Error(`Refusing to overwrite a git checkout at ${app}`);
    legacyPkg = readPkg(app);
    if (legacyPkg && legacyPkg.name !== 'gauss-harness') throw new Error(`Refusing to overwrite unrecognized package at ${app}`);
    if (!legacyPkg && !entry(join(app, 'bin', 'gauss'))?.isFile()) throw new Error(`Refusing to overwrite unrecognized directory at ${app}`);
  }

  // Publish the writer marker before scanning so concurrent updaters exclude each other.
  // While a legacy directory exists, older Gauss versions look for app.<role> markers.
  const suffix = `updating-${process.pid}-${processStart(process.pid) || '0'}-${origin}-${randomUUID()}`;
  for (const marker of [`${lock}.${suffix}`, ...(appStat && !appStat.isSymbolicLink() ? [`${app}.${suffix}`] : [])]) {
    fs.writeFileSync(marker, '', { mode: 0o600, flag: 'wx' });
    writerMarkers.push(marker);
  }
  if (scan(lock, ['updating', 'pruning'], writerMarkers, true) || scan(app, ['updating', 'pruning'], writerMarkers, true)) {
    throw new Error('Another Gauss update or cleanup is in progress.');
  }

  // Where the launchers point now (versions/<x> or the legacy app directory).
  let state = {};
  try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')) || {}; } catch { /* No state yet. */ }
  let from = null;
  try {
    const dir = dirname(dirname(fs.realpathSync.native(join(binDir, 'gauss'))));
    if (dirname(dir) === versions && VERSION.test(basename(dir))) from = basename(dir);
    else if (dir === app && legacyPkg && VERSION.test(legacyPkg.version || '')) from = legacyPkg.version;
  } catch { /* No launcher yet. */ }
  const installed = from || (legacyPkg?.version) || (VERSION.test(state.current || '') ? state.current : null);
  if (installed && isStrictlyNewer(installed, version) && process.env.GAUSS_ALLOW_DOWNGRADE !== '1') {
    throw new Error(`Refusing to downgrade Gauss ${installed} to ${version} (set GAUSS_ALLOW_DOWNGRADE=1 to override).`);
  }

  const previous = `${app}.previous`;
  const prevStat = entry(previous);
  if (prevStat) {
    const prevPkg = readPkg(previous);
    if (prevStat.isSymbolicLink() || !prevStat.isDirectory() || entry(join(previous, '.git')) ||
        !prevPkg || prevPkg.name !== 'gauss-harness' || !prevPkg.version) {
      throw new Error(`Refusing to replace unrecognized rollback directory: ${previous}`);
    }
  }

  // 1. Place the immutable release directory (reuse an identical existing one).
  fs.mkdirSync(versions, { recursive: true, mode: 0o755 });
  const dest = join(versions, version);
  if (entry(dest)) {
    if (!validApp(dest, version)) throw new Error(`Refusing to replace unrecognized directory: ${dest}`);
  } else {
    const appStage = stage(data);
    const candidate = join(appStage, 'gauss');
    fs.cpSync(source, candidate, { recursive: true });
    for (const b of bins) {
      const file = join(candidate, 'bin', b);
      fs.chmodSync(file, fs.statSync(file).mode | 0o111);
    }
    fs.renameSync(candidate, dest);
    undo.push(() => { if (!preserveStages) discard(L, dest, binDir); }); // Never strand a launcher.
  }

  // 2. Repoint each launcher atomically; restore the exact old entries on failure.
  const binStage = stage(binDir);
  for (const b of bins) {
    const link = join(binDir, b);
    const old = entry(link);
    fs.symlinkSync(join(dest, 'bin', b), join(binStage, b));
    if (old?.isSymbolicLink()) {
      const target = fs.readlinkSync(link);
      fs.renameSync(join(binStage, b), link);
      undo.push(() => relink(target, link, binStage));
    } else {
      if (old) {
        fs.renameSync(link, join(binStage, `old-${b}`));
        undo.push(() => fs.renameSync(join(binStage, `old-${b}`), link));
      }
      fs.renameSync(join(binStage, b), link);
      undo.push(() => fs.rmSync(link, { force: true }));
    }
  }

  // 3. Point the compatibility link and record the versions.
  if (!entry(app) || entry(app).isSymbolicLink()) relink(join(basename(versions), version), app, data);
  const prior = from && from !== version ? from : (state.previous !== version && VERSION.test(state.previous || '') ? state.previous : null);
  const tmpState = `${stateFile}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpState, `${JSON.stringify({ current: version, previous: prior, updatedAt: new Date().toISOString() }, null, 2)}\n`, { mode: 0o644 });
  fs.renameSync(tmpState, stateFile);
  undo.length = 0; // Activated: everything below is best-effort cleanup.

  // 4. Migrate the legacy directory once no session runs from it (they resolve app/src/...).
  try {
    if (entry(app)?.isDirectory() && !scan(app, ['session'], null, true) && validApp(app)) {
      const legacyVersion = readPkg(app).version;
      const slot = join(versions, legacyVersion);
      if (!entry(slot) || validApp(slot, legacyVersion)) {
        const away = entry(slot) ? join(data, `${L.trash}${randomUUID()}`) : slot;
        const link = join(data, `.gauss-link-${process.pid}-${randomUUID()}`);
        fs.symlinkSync(join(basename(versions), version), link);
        try {
          fs.renameSync(app, away);
          try { fs.renameSync(link, app); }
          catch (err) { fs.renameSync(away, app); throw err; }
        } finally { fs.rmSync(link, { force: true }); }
        if (away !== slot) fs.rmSync(away, { recursive: true, force: true });
        if (!prior && legacyVersion !== version) {
          fs.writeFileSync(tmpState, `${JSON.stringify({ current: version, previous: legacyVersion, updatedAt: new Date().toISOString() }, null, 2)}\n`, { mode: 0o644 });
          fs.renameSync(tmpState, stateFile);
        }
      }
    }
  } catch (error) { console.error(`gauss install: legacy directory kept: ${error.message}`); }

  // 5. Remove unused releases and single-directory leftovers (never live or foreign ones).
  let finalState = {};
  try { finalState = JSON.parse(fs.readFileSync(stateFile, 'utf8')) || {}; } catch { /* Best effort. */ }
  const keep = new Set([version, finalState.previous].filter(Boolean));
  for (const name of fs.readdirSync(versions)) {
    const dir = join(versions, name);
    if (!VERSION.test(name) || keep.has(name) || referenced(L, dir, binDir) || !validApp(dir, name) || scan(dir, ['session'], null, true)) continue;
    try { discard(L, dir, binDir); } catch (error) { console.error(`gauss install: could not remove ${dir}: ${error.message}`); }
  }
  if (!entry(app)?.isDirectory()) {
    for (const name of fs.readdirSync(data)) {
      const dir = join(data, name);
      const rollbackPrefix = `${basename(app)}.rollback-`;
      const leftover = name === `${basename(app)}.previous` || (name.startsWith(rollbackPrefix) && /^\d+$/.test(name.slice(rollbackPrefix.length)));
      if (!leftover || !entry(dir)?.isDirectory() || entry(join(dir, '.git')) || readPkg(dir)?.name !== 'gauss-harness') continue;
      try { discard(L, dir, binDir); } catch (error) { console.error(`gauss install: could not remove ${dir}: ${error.message}`); }
    }
  }
} catch (error) {
  console.error(`gauss install: ${error.message}`);
  for (const step of undo.reverse()) {
    try { step(); } catch (rollbackError) {
      preserveStages = true;
      console.error(`gauss install: cannot restore previous state: ${rollbackError.message}`);
    }
  }
  process.exitCode = 1;
} finally {
  for (const marker of writerMarkers) {
    try { fs.rmSync(marker, { force: true }); } catch { /* Best effort. */ }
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

INSTALL_NAME=$(basename "$INSTALL_ROOT")
if [ "$INSTALL_NAME" = app ]; then VERSIONS_NAME=versions; else VERSIONS_NAME="$INSTALL_NAME.versions"; fi
echo "Installed gauss $TAG to $(dirname "$INSTALL_ROOT")/$VERSIONS_NAME/${TAG#v} (linked in $BIN_DIR)."
