#!/bin/bash
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
build="$root/desktop/build"
mkdir -p "$build"
stage=$(mktemp -d "$build/runtime.XXXXXX")
trap 'rm -rf "$stage"' EXIT
export UV_PYTHON_INSTALL_DIR="$stage/python"
export UV_PYTHON_BIN_DIR="$stage/bin"
uv python install 3.11.14
prefix=$(dirname "$(dirname "$(uv python find --managed-python 3.11.14)")")
mv "$prefix" "$stage/runtime"
python="$stage/runtime/bin/python3.11"
uv pip install --break-system-packages --python "$python" --require-hashes --default-index https://pypi.org/simple -r "$root/desktop/runtime/requirements.txt"
"$python" -c 'from mlx_audio.stt import load; from funasr import AutoModel; import mlx_audio, mlx.core, librosa, soundfile, torch, uvicorn, fastapi; print(mlx.core.array([1]))'
# Keep generated console scripts usable after relocation and omit build caches.
"$python" - "$stage/runtime" <<'PYTHON'
import pathlib, sys
root = pathlib.Path(sys.argv[1])
for command in (root / 'bin').iterdir():
    if command.is_symlink() or not command.is_file():
        continue
    data = command.read_bytes()
    first, separator, rest = data.partition(b'\n')
    if first.startswith(b'#!') and b'python' in first and b'/bin/' in first:
        command.write_bytes(b'#!/usr/bin/env python3' + separator + rest)
PYTHON
find "$stage/runtime" -name '*.pyc' -delete
COPYFILE_DISABLE=1 tar -czf "$build/asr-runtime-arm64.tar.gz" -C "$stage/runtime" .
shasum -a 256 "$build/asr-runtime-arm64.tar.gz"
