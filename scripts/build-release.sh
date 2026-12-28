#!/bin/sh
# Builds the files of a release from the committed tree into <folder>; publishes nothing.
# Bundles `gauss` and the matching `clack` binary together in every platform archive.
# SKIP_LINUX=1 leaves out the Linux programs, for a trial: such a folder is not a release.
#   GAUSS_SIGN_IDENTITY="Developer ID Application: ..." scripts/build-release.sh <folder>
#   scripts/build-release.sh --check <binary>     only the checks a Mac binary has to pass
# 2.1.22 was built by hand without the target below, and started on macOS 27 only.
set -eu
MIN_MACOS=14.0
fail() { echo "build-release: $*" >&2; exit 1; }

check() {
  min=$(vtool -show-build "$1" 2>/dev/null | awk '$1 == "minos" { print $2; exit }')
  [ "$min" = "$MIN_MACOS" ] || fail "$1 needs macOS ${min:-unknown}, a release must start on $MIN_MACOS"
  if [ "${2:-gauss}" = clack ]; then
    if LC_ALL=C grep -aoE '/(Users|home)/[A-Za-z0-9._-]+/' "$1" 2>/dev/null | grep -qvx '/''home/linuxbrew/'; then
      fail "$1 holds a path of the home folder it was built in"
    fi
  else
    if LC_ALL=C grep -aqE '/(Users|home)/[A-Za-z0-9._-]+/' "$1"; then fail "$1 holds a path of the home folder it was built in"; fi
  fi
}

[ $# -ge 1 ] || fail "usage: build-release.sh <folder> | --check <binary>"
if [ "$1" = --check ]; then
  [ $# -eq 2 ] && [ -f "$2" ] || fail "--check needs a binary"
  check "$2"
  echo "$2 can be released"
  exit 0
fi

[ -n "${GAUSS_SIGN_IDENTITY:-}" ] || fail "set GAUSS_SIGN_IDENTITY to the signing identity"
[ "$(uname -s)-$(uname -m)" = Darwin-arm64 ] || fail "run this on a Mac with Apple silicon"
mkdir -p "$1"
OUT=$(cd "$1" && pwd)
cd "$(dirname "$0")/.."
[ -z "$(git status --porcelain)" ] || fail "commit your changes first"
VERSION=$(sed -n 's/^version = "\([0-9.]*\)".*/\1/p' clack.toml | head -n 1)
[ -n "$VERSION" ] || fail "cannot read the version from clack.toml"
for f in clack/clack.toml clack/src/j.cl; do
  grep -qF "\"$VERSION\"" "$f" || fail "$f is not at $VERSION"
done
CLACK_IS=$(clack --version | sed 's/^clack //')
grep -qF "clack_version() -> String { \"$CLACK_IS\" }" clack/src/j.cl || fail "clack/src/j.cl names another Clack than the installed $CLACK_IS"
grep -qF "## [$VERSION]" CHANGELOG.md || fail "CHANGELOG.md has no entry for $VERSION"

# A folder without a user name in its path: the compiler writes paths into the binary.
WORK=$(mktemp -d /tmp/gauss-release.XXXXXX)
trap 'rm -rf "$WORK"' EXIT
SOURCE="gauss-v$VERSION.tar.gz"
BINARY="gauss-$VERSION-macos-arm64.tar.gz"
git archive --format=tar --prefix=gauss/ HEAD | gzip -n > "$OUT/$SOURCE"
tar -xzf "$OUT/$SOURCE" -C "$WORK"

# Build the matching Clack binary cleanly inside $WORK so it carries no home paths and starts on $MIN_MACOS.
git clone -q --depth 1 --branch "v$CLACK_IS" "${CLACK_REPO:-https://github.com/michael-berardi/clack}" "$WORK/clack-src" 2>/dev/null ||
  fail "cannot fetch Clack v$CLACK_IS"
(
  cd "$WORK/clack-src"
  MACOSX_DEPLOYMENT_TARGET="$MIN_MACOS" \
  CFLAGS="-O2 -std=c11 -Wall -Wextra -Wno-unused-parameter -Wno-unused-function -pthread -mmacosx-version-min=$MIN_MACOS" \
  LDFLAGS="-lm -pthread -mmacosx-version-min=$MIN_MACOS" \
  ./build.sh >/dev/null
)
cp "$WORK/clack-src/build/clack" "$WORK/clack.signed"
strip -x "$WORK/clack.signed" 2>/dev/null || true
codesign --force --options runtime --timestamp --identifier clack --sign "$GAUSS_SIGN_IDENTITY" "$WORK/clack.signed"
codesign --verify --strict "$WORK/clack.signed"
check "$WORK/clack.signed" clack
[ "$("$WORK/clack.signed" --version)" = "clack $CLACK_IS" ] || fail "the bundled clack binary is not $CLACK_IS"

MACOSX_DEPLOYMENT_TARGET=$MIN_MACOS CLACK_CACHE_DIR="$WORK/cache" clack build --release -o "$WORK/bin" "$WORK/gauss"
mv "$WORK/bin" "$WORK/gauss.signed"
codesign --force --options runtime --timestamp --identifier gauss --sign "$GAUSS_SIGN_IDENTITY" "$WORK/gauss.signed"
codesign --verify --strict "$WORK/gauss.signed"
check "$WORK/gauss.signed"
[ "$("$WORK/gauss.signed" --version)" = "gauss $VERSION" ] || fail "the binary is not $VERSION"
mkdir "$WORK/pack"
mv "$WORK/gauss.signed" "$WORK/pack/gauss"
mv "$WORK/clack.signed" "$WORK/pack/clack"
COPYFILE_DISABLE=1 tar --uid 0 --gid 0 --uname root --gname root -C "$WORK/pack" -czf "$OUT/$BINARY" gauss clack
LINUX=""
if [ "${SKIP_LINUX:-}" != 1 ]; then
  scripts/build-linux.sh "$WORK/linux"
  for arch in arm64 x86_64; do
    name="gauss-$VERSION-linux-$arch.tar.gz"
    COPYFILE_DISABLE=1 tar --uid 0 --gid 0 --uname root --gname root -C "$WORK/linux/$arch" -czf "$OUT/$name" gauss clack
    LINUX="$LINUX $name"
  done
fi
cp scripts/install.sh "$OUT/"
# shellcheck disable=SC2086
(cd "$OUT" && shasum -a 256 "$BINARY" $LINUX "$SOURCE" install.sh > SHA256SUMS)
[ "${SKIP_LINUX:-}" != 1 ] || echo "SKIP_LINUX=1: a trial without Linux programs, do not publish it"
echo "gauss $VERSION (with bundled clack $CLACK_IS) from $(git rev-parse --short HEAD) is in $OUT"
