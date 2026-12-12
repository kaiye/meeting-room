#!/bin/bash
# Called by the desktop server with serialized access to the runtime directory.
set -euo pipefail
cd "$(dirname "$0")"
while ! /usr/bin/shlock -f runtime-install.lock -p "$$"; do sleep 1; done
stage=
cleanup() {
  if test -n "$stage"; then rm -rf "$stage"; fi
  rm -f runtime-install.lock
}
trap cleanup EXIT
read -r digest size < runtime.lock
target="runtime-$digest"
if [[ ! -x "$target/bin/python3.11" ]]; then
  stage=$(mktemp -d "./install.XXXXXX")
  curl --fail --location --retry 3 --connect-timeout 20 --speed-time 90 --speed-limit 1024 --silent --show-error \
    https://github.com/kaiye/meeting-room/releases/download/v@VERSION@/asr-runtime-arm64.tar.gz -o "$stage/runtime.tar.gz"
  echo "$digest  $stage/runtime.tar.gz" | shasum -a 256 -c -
  mkdir "$stage/python"
  tar -xzf "$stage/runtime.tar.gz" -C "$stage/python"
  "$stage/python/bin/python3.11" -c 'from funasr import AutoModel; import mlx_audio, mlx.core, soundfile'
  mv "$stage/python" "$target"
fi
ln -sfn "$target" .venv.new
mv -fh .venv.new .venv
