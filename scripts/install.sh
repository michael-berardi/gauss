#!/bin/sh
set -eu

REPO="michael-berardi/gauss"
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

VER="${TAG#v}"
case "$(uname -s)" in Darwin) OS_TAG=macos ;; Linux) OS_TAG=linux ;; *) OS_TAG="" ;; esac
case "$(uname -m)" in arm64|aarch64) ARCH_TAG=arm64 ;; x86_64|amd64) ARCH_TAG=x86_64 ;; *) ARCH_TAG="" ;; esac
if [ -z "$OS_TAG" ] || [ -z "$ARCH_TAG" ] || [ "$OS_TAG-$ARCH_TAG" = macos-x86_64 ]; then
  echo "gauss install: no build for $(uname -s) $(uname -m); Gauss runs on Macs with Apple silicon and on Linux (arm64, x86_64)" >&2
  exit 1
fi
NATIVE_ARCHIVE="gauss-${VER}-${OS_TAG}-${ARCH_TAG}.tar.gz"
EXPECTED_NATIVE=$(awk -v f="$NATIVE_ARCHIVE" '$2 == f || $2 == ("*" f) { print $1; exit }' "$TMPDIR_WORK/SHA256SUMS")
if [ -z "$EXPECTED_NATIVE" ]; then
  echo "gauss install: release $TAG has no $NATIVE_ARCHIVE" >&2
  exit 1
fi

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
echo "Installed gauss $TAG to $BIN_DIR/gauss."

# Install Clack automatically when absent on supported platforms so Gauss can use `clack -e` out of the box.
# Fails soft if offline or on platforms without a prebuilt Clack archive: Gauss works standalone either way.
install_clack_optional() {
  [ "${GAUSS_NO_CLACK:-0}" != "1" ] || return 0
  if command -v clack >/dev/null 2>&1 || [ -x "$BIN_DIR/clack" ]; then return 0; fi
  [ "$OS_TAG-$ARCH_TAG" = "macos-arm64" ] || return 0
  CLACK_REPO="michael-berardi/clack"
  CLACK_TAG="${GAUSS_CLACK_VERSION:-}"
  if [ -z "$CLACK_TAG" ]; then
    CLACK_TAG=$(curl -fsSL -m 15 -H "User-Agent: gauss-installer" "https://api.github.com/repos/$CLACK_REPO/releases/latest" \
      | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1) || return 1
  fi
  [ -n "$CLACK_TAG" ] || return 1
  case "$CLACK_TAG" in v*) CLACK_VER="${CLACK_TAG#v}" ;; *) CLACK_VER="$CLACK_TAG"; CLACK_TAG="v$CLACK_TAG" ;; esac
  CLACK_BASE="${GAUSS_CLACK_BASE_URL:-https://github.com/$CLACK_REPO/releases/download/$CLACK_TAG}"
  CLACK_ARCH="clack-${CLACK_VER}-macos-arm64.tar.gz"
  CLACK_WORK="$TMPDIR_WORK/clack"
  mkdir -p "$CLACK_WORK"
  curl -fsSL -m 15 "$CLACK_BASE/SHA256SUMS" -o "$CLACK_WORK/SHA256SUMS" || return 1
  EXP_C=$(awk -v f="$CLACK_ARCH" '$2 == f || $2 == ("*" f) { print $1; exit }' "$CLACK_WORK/SHA256SUMS")
  [ -n "$EXP_C" ] || return 1
  curl -fsSL -m 60 "$CLACK_BASE/$CLACK_ARCH" -o "$CLACK_WORK/$CLACK_ARCH" || return 1
  if command -v shasum >/dev/null 2>&1; then
    ACT_C=$(shasum -a 256 "$CLACK_WORK/$CLACK_ARCH" | awk '{print $1}')
  else
    ACT_C=$(sha256sum "$CLACK_WORK/$CLACK_ARCH" | awk '{print $1}')
  fi
  [ "$ACT_C" = "$EXP_C" ] || return 1
  mkdir -p "$CLACK_WORK/unpacked"
  tar -xzf "$CLACK_WORK/$CLACK_ARCH" -C "$CLACK_WORK/unpacked" || return 1
  PKG_C="$CLACK_WORK/unpacked/clack-$CLACK_VER"
  SRC_C="$PKG_C/bin/clack"
  [ -f "$SRC_C" ] || SRC_C="$CLACK_WORK/unpacked/bin/clack"
  [ -f "$SRC_C" ] || return 1
  chmod 755 "$SRC_C"
  [ "$("$SRC_C" --version 2>/dev/null || true)" = "clack $CLACK_VER" ] || return 1
  RT_DIR="$(dirname "$BIN_DIR")/share/clack/runtime"
  mkdir -p "$RT_DIR" || return 1
  if [ -d "$PKG_C/share/clack/runtime" ]; then
    cp -f "$PKG_C/share/clack/runtime"/clack_* "$RT_DIR/" || return 1
  fi
  cp "$SRC_C" "$BIN_DIR/.clack.new.$$" || return 1
  chmod 755 "$BIN_DIR/.clack.new.$$" || return 1
  mv -f "$BIN_DIR/.clack.new.$$" "$BIN_DIR/clack" || return 1
  echo "Installed clack $CLACK_TAG to $BIN_DIR/clack."
}
install_clack_optional || echo "gauss install: optional Clack setup skipped (Gauss works standalone without it)." >&2
