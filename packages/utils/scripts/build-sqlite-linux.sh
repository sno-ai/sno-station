#!/usr/bin/env bash
# Build both Linux architectures with Docker on x86_64 after npm ci.
set -Eeuo pipefail

case "${1-}" in
	-h|--help) printf 'Usage: %s (after npm ci, with Docker on Linux x86_64)\n' "${0##*/}"; exit 0 ;;
	"") ;;
	*) printf 'Unexpected argument: %s (see --help)\n' "$1" >&2; exit 2 ;;
esac

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
if [[ ! -f "$root/node_modules/better-sqlite3-multiple-ciphers/deps/defines.gypi" ]]; then
	printf 'SQLite sources missing in %s/node_modules. Run npm ci first.\n' "$root" >&2
	exit 1
fi

timeout 290 docker run --rm -i --name sno-ol-sqlite -v "$root:/src" \
	-e "OWNER=$(id -u):$(id -g)" debian:buster bash -s <<'BUILD'
set -Eeuo pipefail
driver=/src/node_modules/better-sqlite3-multiple-ciphers
bindings=/src/packages/utils/sqlite-bindings
extensions=/src/packages/memory/sqlite-extensions
printf '%s\n' 'deb http://archive.debian.org/debian buster main' \
	'deb http://archive.debian.org/debian-security buster/updates main' > /etc/apt/sources.list
timeout 60 apt-get update
timeout 90 apt-get install -y --no-install-recommends ca-certificates curl git make g++ g++-aarch64-linux-gnu

cd /tmp
curl -fsSL --max-time 60 https://github.com/Kitware/CMake/releases/download/v3.31.6/cmake-3.31.6-linux-x86_64.tar.gz | tar xz
curl -fsSL --max-time 60 https://nodejs.org/dist/v24.24.0/node-v24.24.0-headers.tar.gz | tar xz
curl -fsSL --max-time 60 https://codeload.github.com/wangfenjin/simple/tar.gz/refs/tags/v0.7.1 | tar xz
export PATH="/tmp/cmake-3.31.6-linux-x86_64/bin:$PATH"

# Keep the installed driver's SQLite feature flags and Node-API configuration.
mapfile -t defines < <(sed -n "s/^ *'\\([^']*\\)',$/-D\\1/p" "$driver/deps/defines.gypi")
link=(-s -static-libstdc++ -static-libgcc -Wl,--exclude-libs,ALL)
mkdir -p "$bindings"
cp "$driver/LICENSE" "$bindings/LICENSE-better-sqlite3-multiple-ciphers"
cp "/src/node_modules/node-addon-api/LICENSE.md" "$bindings/LICENSE-node-addon-api"

build() {
	local platform="$1" cc="$2" cxx="$3" simple="$extensions/$1/glibc-2.28"
	printf 'Building %s from %s\n' "$platform" "$driver" >&2
	"$cc" -std=c99 -DNDEBUG -O2 -fPIC -w "${defines[@]}" -c "$driver/deps/sqlite3/sqlite3.c" -o sqlite3.o
	"$cxx" -std=c++2a -DNDEBUG -O2 -fPIC -fvisibility=hidden -fvisibility-inlines-hidden \
		-DNAPI_VERSION=10 -DNAPI_DISABLE_CPP_EXCEPTIONS -DNODE_API_SWALLOW_UNTHROWABLE_EXCEPTIONS \
		-I node-v24.24.0/include/node -I "/src/node_modules/node-addon-api" -I "$driver/deps/sqlite3" \
		-shared "${link[@]}" -Wl,-Bsymbolic "$driver/src/better_sqlite3.cpp" sqlite3.o -ldl -lm -pthread \
		-o "$bindings/$platform.node.next"
	mv "$bindings/$platform.node.next" "$bindings/$platform.node"

	CC="$cc" CXX="$cxx" cmake -S simple-0.7.1 -B "$platform" -DCMAKE_BUILD_TYPE=Release \
		-DBUILD_SQLITE3=OFF -DBUILD_TEST_EXAMPLE=OFF -DCMAKE_SHARED_LINKER_FLAGS="${link[*]}"
	timeout 90 cmake --build "$platform" --parallel 3
	mkdir -p "$simple"
	install -m 0755 "$platform/src/libsimple.so" "$simple/libsimple.so.next"
	mv "$simple/libsimple.so.next" "$simple/libsimple.so"
}

build linux-x64 gcc g++
printf 'Built 1/2 architectures in %ss. About %ss remaining.\n' "$SECONDS" "$SECONDS" >&2
build linux-arm64 aarch64-linux-gnu-gcc aarch64-linux-gnu-g++
chown -R "$OWNER" "$bindings" "$extensions"/linux-{x64,arm64}/glibc-2.28
BUILD
