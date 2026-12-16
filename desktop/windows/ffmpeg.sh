#!/usr/bin/env bash
# Cross-build FFmpeg for Windows from the same LGPL source as the macOS app.
set -euo pipefail
root="$PWD"
mkdir -p out/audio
cd out/audio
curl -fLsS --retry 3 https://ffmpeg.org/releases/ffmpeg-8.1.1.tar.xz -o ffmpeg.tar.xz
sha256sum -c "$root/scripts/ffmpeg.sha256"
tar -xf ffmpeg.tar.xz
cd ffmpeg-8.1.1
./configure --enable-cross-compile --arch=x86_64 --target-os=mingw32 --cross-prefix=x86_64-w64-mingw32- \
  --disable-autodetect --disable-network --disable-doc --disable-debug --disable-ffplay --disable-ffprobe \
  --disable-avdevice --disable-x86asm --disable-everything --enable-ffmpeg --enable-protocol=file,pipe \
  --enable-demuxer=wav,pcm_s16le,mp3,flac,mov,aac,ogg,matroska,asf,avi,amr,flv,aiff,mpegts,mpegps,caf,ac3 \
  --enable-decoder=aac,aac_latm,alac,flac,mp3,mp3float,mp2,opus,vorbis,wmav1,wmav2,wmapro,amrnb,amrwb,ac3,eac3,adpcm_ima_wav,adpcm_ms,'pcm_*' \
  --enable-parser=aac,aac_latm,mpegaudio,opus,vorbis,flac,ac3 --enable-bsf=aac_adtstoasc \
  --enable-encoder=aac,pcm_s16le --enable-muxer=wav,pcm_s16le,ipod,mov,mp4,mp3,ogg,flac,webm,matroska,adts \
  --enable-filter=aresample,aformat,atrim,anull,asetpts,volume,pan
make -j4 ffmpeg.exe > ../build.log || { tail -50 ../build.log; exit 1; }
cp ffmpeg.exe ../
cp COPYING.LGPLv2.1 ../FFmpeg-LICENSE.txt
cp "$root/desktop/windows/ffmpeg.sh" ../build-ffmpeg.sh
echo "FFmpeg 8.1.1 (LGPL 2.1 or later) https://ffmpeg.org/releases/ffmpeg-8.1.1.tar.xz" > ../FFmpeg-source.txt
