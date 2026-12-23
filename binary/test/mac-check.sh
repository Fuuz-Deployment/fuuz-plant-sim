#!/bin/bash
# On a Mac: checks a release's macOS executables before it is published (they are built on Linux, which cannot start them).
#   mac-check.sh <folder with fuuz-sim-darwin-arm64 and fuuz-sim-darwin-x64> <version>
# Apple silicon with Rosetta 2, which runs the Intel one. Then `node test/smoke.mjs <file>` for the full check.
set -euo pipefail
dir=$1; version=$2; home=$(mktemp -d); trap 'rm -rf "$home"' EXIT
for t in arm64 x64; do
  exe="$dir/fuuz-sim-darwin-$t"; arch=$t; [ "$t" = x64 ] && arch=x86_64
  chmod +x "$exe"
  codesign --verify --strict "$exe"
  [ "$(lipo -archs "$exe")" = "$arch" ] || { echo "$exe is not $arch"; exit 1; }
  got=$(FUUZ_SIM_HOME="$home/$t" arch "-$arch" "$exe" --version)
  [ "$got" = "$version" ] || { echo "$exe says it is version '$got', not $version"; exit 1; }
  FUUZ_SIM_HOME="$home/$t" arch "-$arch" "$exe" types --json | grep -q '"id"' || { echo "$exe lists no plants"; exit 1; }
  echo "ok $t: signature, version $got, plant types"
done
