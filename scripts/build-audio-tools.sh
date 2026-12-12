#!/bin/bash
# Build a portable decoder/encoder using FFmpeg's built-in codecs.
set -euo pipefail
script_dir=$(cd "$(dirname "$0")" && pwd)
out=$1
mkdir -p "$out"
cd "$out"
version=8.1.1
export MACOSX_DEPLOYMENT_TARGET=15.0
curl --fail --location --retry 3 -o ffmpeg.tar.xz "https://ffmpeg.org/releases/ffmpeg-$version.tar.xz"
shasum -a 256 -c "$script_dir/ffmpeg.sha256"
tar -xf ffmpeg.tar.xz
cd "ffmpeg-$version"
if test -e ffbuild/config.mak; then make distclean >/dev/null; fi
./configure --disable-autodetect --disable-doc --disable-debug --disable-ffplay --disable-ffprobe --disable-network --disable-x86asm --disable-avdevice --disable-videotoolbox --disable-audiotoolbox
make -j8 ffmpeg
