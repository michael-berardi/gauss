#!/bin/sh
# Builds the Linux programs of a release into <out>/arm64 and <out>/x86_64. They are static, so each file runs on any
# distribution (musl/Alpine and glibc/Debian/Ubuntu). Bundles both `gauss` and the matching static `clack` binary.
# Uses native Alpine musl containers per architecture (Linack arm64 + Rosetta amd64 on Mac, or Docker).
# The Clack compiler is built inside each container from the tag that matches the local one.
# Usage: scripts/build-linux.sh <out>
# Runs in Linack on a Mac when installed, else in a running Docker. Environment: CLACK_BIN, CLACK_REPO,
# LINUX_RUNNER (linack or docker), ALPINE_MIRROR (an https address to use when the Alpine CDN is slow; apk checks the
# signature of every package).
set -eu
cd "$(dirname "$0")/.."
NAME=gauss
PACKAGE=.
IMAGE=alpine:3.20
die() { printf 'build-linux: %s\n' "$*" >&2; exit 1; }

[ $# = 1 ] || die "usage: scripts/build-linux.sh <out>"
# Linack on a Mac when it is installed, else Docker. LINUX_RUNNER=docker or linack chooses.
RUNNER="${LINUX_RUNNER:-}"
if [ -z "$RUNNER" ]; then
  RUNNER=docker
  if [ "$(uname -s)" = Darwin ] && command -v linack >/dev/null 2>&1; then RUNNER=linack; fi
fi
case "$RUNNER" in
  linack) command -v linack >/dev/null 2>&1 || die "LINUX_RUNNER=linack, but linack is not installed" ;;
  docker) docker info >/dev/null 2>&1 || die "Docker is not running (start it, or on a Mac install Linack)" ;;
  *) die "LINUX_RUNNER must be linack or docker, not $RUNNER" ;;
esac
CLACK="${CLACK_BIN:-$(command -v clack)}" || die "needs clack (or set CLACK_BIN)"
TAG="v$("$CLACK" --version | sed -n 's/^clack \([0-9.]*\)$/\1/p')"
[ "$TAG" != v ] || die "cannot read the version of $CLACK"
mkdir -p "$1"; OUT=$(cd "$1" && pwd -P)

# A Docker on a Mac may share the home folder only, not the temporary one.
WORK=$(mktemp -d "$PWD/.linux-build.XXXXXX")
trap 'rm -rf "$WORK"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
mkdir "$WORK/src" "$WORK/out"
git archive HEAD | tar -x -C "$WORK/src"
git clone -q --depth 1 --branch "$TAG" "${CLACK_REPO:-https://github.com/michael-berardi/clack}" "$WORK/clack" 2>/dev/null ||
  die "cannot fetch Clack $TAG"

cat > "$WORK/cc" <<'CC'
#!/bin/sh
# Wrap gcc so static libcurl pulls in its static dependencies cleanly on Alpine musl.
has_curl=0
is_compile=0
for a in "$@"; do
  case "$a" in
    -lcurl) has_curl=1 ;;
    -c) is_compile=1 ;;
  esac
done
if [ "$is_compile" = 0 ] && [ "$has_curl" = 1 ]; then
  # shellcheck disable=SC2046
  exec /usr/bin/gcc "$@" $(pkg-config --static --libs libcurl) -static
fi
exec /usr/bin/gcc "$@"
CC

cat > "$WORK/build" <<'BUILD'
set -eu
[ -z "${ALPINE_MIRROR:-}" ] || sed -i "s|https://dl-cdn.alpinelinux.org/alpine|$ALPINE_MIRROR|g" /etc/apk/repositories
apk add -q --no-cache gcc make musl-dev linux-headers bash pkgconf \
  curl-dev curl-static openssl-dev openssl-libs-static zlib-static \
  nghttp2-static brotli-static zstd-static libidn2-static libunistring-static \
  c-ares-static libpsl-static
cp -r /work/clack /work/src /root/
(cd /root/clack && LDFLAGS="-static -lm -pthread" ./build.sh && strip -s build/clack) >/tmp/clack.log 2>&1 || { tail -20 /tmp/clack.log; exit 1; }
mkdir -p /usr/local/bin /usr/local/share/clack/runtime
install -m 755 /root/clack/build/clack /usr/local/bin/clack
cp /root/clack/runtime/clack_* /usr/local/share/clack/runtime/
install -m 755 /usr/local/bin/clack "/out/$OUT_ARCH-clack"
"/out/$OUT_ARCH-clack" --version
mkdir -p /opt/static-cc; install -m 755 /work/cc /opt/static-cc/cc
export CC=/opt/static-cc/cc
cd /root/src
if [ "$RUN_TESTS" = 1 ]; then
  clack test "$PACKAGE"
fi
clack build --release --strip -o "/out/$OUT_ARCH" "$PACKAGE"
"/out/$OUT_ARCH" --version
BUILD

for pair in arm64:linux/arm64:1 x86_64:linux/amd64:0; do
  arch=${pair%%:*}
  rest=${pair#*:}
  plat=${rest%%:*}
  run_t=${rest##*:}
  set --
  if [ "$RUNNER" = linack ]; then set -- --memory 6g; fi
  "$RUNNER" run --rm --platform "$plat" "$@" \
    -v "$WORK:/work:ro" -v "$WORK/out:/out" \
    -e PACKAGE="$PACKAGE" -e OUT_ARCH="$arch" -e RUN_TESTS="$run_t" -e ALPINE_MIRROR="${ALPINE_MIRROR:-}" \
    "$IMAGE" sh /work/build
  built="$WORK/out/$arch"
  built_clack="$WORK/out/$arch-clack"
  file -b "$built" | grep -q 'statically linked' || die "the $arch gauss program is not static"
  file -b "$built_clack" | grep -q 'statically linked' || die "the $arch clack program is not static"
  if LC_ALL=C grep -aoE '/(Users|home)/[A-Za-z0-9._-]+/' "$built" 2>/dev/null | grep -qvx '/''home/buildozer/'; then
    die "$built holds a personal home path"
  fi
  if LC_ALL=C grep -aoE '/(Users|home)/[A-Za-z0-9._-]+/' "$built_clack" 2>/dev/null | grep -qvE '^/''home/(linuxbrew|buildozer)/$'; then
    die "$built_clack holds a personal home path"
  fi
  mkdir -p "$OUT/$arch"
  mv -f "$built" "$OUT/$arch/$NAME"; chmod 755 "$OUT/$arch/$NAME"
  mv -f "$built_clack" "$OUT/$arch/clack"; chmod 755 "$OUT/$arch/clack"
done
