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

node - "$TMPDIR_WORK/extract/gauss" "$INSTALL_ROOT" "$BIN_DIR" "${TAG#v}" <<'NODE'
const fs = require('node:fs');
const { dirname, join, resolve } = require('node:path');
const [source, installDir, binDir, version] = process.argv.slice(2).map((arg, i) => i < 3 ? resolve(arg) : arg);
const bins = ['gauss', 'gauss-claude', 'gauss-agy'];
const entry = (path) => fs.lstatSync(path, { throwIfNoEntry: false });
const previous = `${installDir}.previous`;
const stages = [];
const moves = [];
let preserveStages = false;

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

try {
  const manifest = join(source, 'package.json');
  const pkg = entry(manifest)?.isFile() ? JSON.parse(fs.readFileSync(manifest, 'utf8')) : {};
  if (!entry(source)?.isDirectory() || pkg.name !== 'gauss-harness' || pkg.version !== version ||
      !['bin', 'src'].every(dir => entry(join(source, dir))?.isDirectory()) ||
      !['src/cli.js', ...bins.map(b => `bin/${b}`)].every(file => entry(join(source, file))?.isFile())) {
    throw new Error(`archive does not contain a complete Gauss ${version} app`);
  }

  const installed = entry(installDir);
  if (installed && !installed.isDirectory()) throw new Error(`install destination is not a directory: ${installDir}`);
  for (const b of bins) {
    const link = join(binDir, b);
    if (entry(link)?.isDirectory()) throw new Error(`launcher destination is a directory: ${link}`);
  }
  fs.mkdirSync(dirname(installDir), { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  const appStage = stage(dirname(installDir));
  const binStage = stage(binDir);
  const candidate = join(appStage, 'app');
  fs.cpSync(source, candidate, { recursive: true });
  for (const b of bins) {
    const file = join(candidate, 'bin', b);
    fs.chmodSync(file, fs.statSync(file).mode | 0o111);
    fs.symlinkSync(join(installDir, 'bin', b), join(binStage, b));
  }

  if (installed) {
    if (entry(previous)) move(previous, join(appStage, 'old-rollback'));
    move(installDir, previous);
  }
  move(candidate, installDir);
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
