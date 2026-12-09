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

mkdir -p "$(dirname "$INSTALL_ROOT")" "$BIN_DIR"
PREV="${INSTALL_ROOT}.previous"
rm -rf "$PREV"
if [ -d "$INSTALL_ROOT" ]; then
  mv "$INSTALL_ROOT" "$PREV"
fi
mv "$TMPDIR_WORK/extract/gauss" "$INSTALL_ROOT"

for b in gauss gauss-claude gauss-agy; do
  chmod +x "$INSTALL_ROOT/bin/$b"
  ln -sf "$INSTALL_ROOT/bin/$b" "$BIN_DIR/$b"
done

echo "Installed gauss $TAG to $INSTALL_ROOT (linked in $BIN_DIR)."
