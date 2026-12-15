#!/bin/bash
# Fetch a pinned upstream release, including the matching appcast signing tools.
set -euo pipefail
build=$(cd "$(dirname "$0")/.." && pwd)/desktop/build
version=2.11.0
sha256=34940e60a4f8a0b1c3bcbb8a6ecc15a0708b55d0b667e9a3bfc732df354bb89e
sdk="$build/Sparkle-$version"
if [[ ! -x "$sdk/bin/generate_appcast" ]]; then
  mkdir -p "$build"
  tmp=$(mktemp -d "$build/sparkle.XXXXXXXX")
  trap 'rm -rf "$tmp"' EXIT
  curl -fsSL --retry 3 "https://github.com/sparkle-project/Sparkle/releases/download/$version/Sparkle-$version.tar.xz" -o "$tmp/sdk.tar.xz"
  echo "$sha256  $tmp/sdk.tar.xz" | shasum -a 256 -c - >&2
  mkdir "$tmp/sdk"
  tar -xJf "$tmp/sdk.tar.xz" -C "$tmp/sdk"
  mv "$tmp/sdk" "$sdk"
fi
codesign --verify --strict --deep "$sdk/Sparkle.framework"
printf '%s\n' "$sdk"
