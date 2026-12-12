#!/bin/bash
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
test "$(uname -m)" = arm64
build="$root/desktop/build"
mkdir -p "$build"
archive="$build/asr-runtime-arm64.tar.gz"
test -s "$archive" || bash scripts/build-desktop-runtime.sh
audio="$build/audio/ffmpeg-8.1.1"
test -x "$audio/ffmpeg" || bash scripts/build-audio-tools.sh "$build/audio"
stage=$(mktemp -d "$build/dmg.XXXXXX")
trap 'rm -rf "$stage"' EXIT
bundle="$stage/Meeting Room.app"
contents="$bundle/Contents"
res="$contents/Resources"
mkdir -p "$contents/MacOS" "$res/asr-service" "$res/licenses"
export MACOSX_DEPLOYMENT_TARGET=15.0
GOCACHE="$build/cache/go" go build -trimpath -o "$res/meeting-room-server" ./cmd/server
(cd frontend && ./node_modules/.bin/tsc --noEmit && ./node_modules/.bin/vite build --outDir "$res/web")
swiftc -target arm64-apple-macos15 -swift-version 5 -O -parse-as-library -module-cache-path "$build/cache/swift" \
  desktop/{App,LiveRecorder,SystemAudio,SummaryExport,MeetingStorage}.swift -o "$contents/MacOS/MeetingRoom"
cp desktop/Info.plist "$contents"
node scripts/desktop-icon.cjs "$res/MeetingRoom.icns"
cp "$audio/ffmpeg" "$res"
cp "$audio/COPYING.LGPLv2.1" "$res/licenses/FFmpeg.txt"
cp LICENSE "$res/licenses/MeetingRoom.txt"
cp asr-service/{funasr_openai_server.py,install_model.py,start.sh,stop.sh} desktop/download_snapshot.py "$res/asr-service/"
version=$(plutil -extract CFBundleShortVersionString raw desktop/Info.plist)
sed "s/@VERSION@/$version/g" desktop/install-runtime.sh > "$res/asr-service/install-runtime.sh"
digest=$(shasum -a 256 "$archive" | cut -d' ' -f1)
echo "$digest $(stat -f %z "$archive")" > "$res/asr-service/runtime.lock"
codesign --force --sign - "$res/meeting-room-server"
codesign --force --sign - "$res/ffmpeg"
codesign --force --sign - "$bundle"
codesign --verify --deep --strict "$bundle"
ln -s /Applications "$stage/Applications"
image="${DESKTOP_DMG_PATH:-$build/Meeting-Room-macOS-arm64.dmg}"
hdiutil create -ov -format UDZO -fs HFS+ -volname 'Meeting Room' -srcfolder "$stage" "$image"
hdiutil verify "$image"
