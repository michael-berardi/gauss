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
trap 'rm -rf "$TMPDIR_WORK"; rm -f "$BIN_DIR/.gauss.new.$$" "$BIN_DIR/.gauss.old.$$" "$BIN_DIR/.clack.new.$$"' EXIT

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
CACHE_DIR="${GAUSS_CACHE_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/gauss}"
if [ -n "$HOME" ] || [ -n "${GAUSS_CACHE_DIR:-}" ]; then
  mkdir -p "$CACHE_DIR" 2>/dev/null || true
  printf '%s\n' "$VER" > "$CACHE_DIR/.installed-version.$$" 2>/dev/null && chmod 600 "$CACHE_DIR/.installed-version.$$" 2>/dev/null && mv -f "$CACHE_DIR/.installed-version.$$" "$CACHE_DIR/installed-version" 2>/dev/null || rm -f "$CACHE_DIR/.installed-version.$$" 2>/dev/null || true
fi
ln -sfn "$BIN_DIR/gauss" "$BIN_DIR/gauss-agy"

# Install the bundled Clack binary alongside Gauss (keeping any strictly newer Clack already in $BIN_DIR).
SRC_CLACK=""
if [ -f "$TMPDIR_WORK/native/clack" ]; then
  SRC_CLACK="$TMPDIR_WORK/native/clack"
elif [ -f "$TMPDIR_WORK/native/bin/clack" ]; then
  SRC_CLACK="$TMPDIR_WORK/native/bin/clack"
fi
INSTALLED_CLACK=""
if [ -n "$SRC_CLACK" ]; then
  chmod 755 "$SRC_CLACK"
  CGOT=$("$SRC_CLACK" --version 2>/dev/null) || CGOT=""
  case "$CGOT" in
    "clack "*)
      CVER="${CGOT#clack }"
      KEEP_CLACK=0
      if [ -x "$BIN_DIR/clack" ]; then
        CHAD=$("$BIN_DIR/clack" --version 2>/dev/null) || CHAD=""
        case "$CHAD" in
          "clack "*)
            CHVER="${CHAD#clack }"
            if awk -v a="$CHVER" -v b="$CVER" 'BEGIN{na=split(a,A,"."); nb=split(b,B,"."); n=(na>nb?na:nb); for(i=1;i<=n;i++){va=A[i]+0; vb=B[i]+0; if(va>vb) exit 0; if(va<vb) exit 1} exit 1}'; then
              KEEP_CLACK=1
            fi
            ;;
        esac
      fi
      if [ "$KEEP_CLACK" = 0 ]; then
        TMP_CLACK="$BIN_DIR/.clack.new.$$"
        cp "$SRC_CLACK" "$TMP_CLACK"
        chmod 755 "$TMP_CLACK"
        mv -f "$TMP_CLACK" "$BIN_DIR/clack"
        INSTALLED_CLACK="$CVER"
      fi
      ;;
  esac
fi

if [ -n "$INSTALLED_CLACK" ]; then
  echo "Installed gauss $TAG and clack $INSTALLED_CLACK to $BIN_DIR."
else
  echo "Installed gauss $TAG to $BIN_DIR/gauss."
fi
