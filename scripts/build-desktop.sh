#!/bin/bash
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
test "$(uname -m)" = arm64
build="$root/desktop/build"
mkdir -p "$build"
sdk=$(bash scripts/fetch-sparkle.sh)
version=$(plutil -extract CFBundleShortVersionString raw desktop/Info.plist)
if [[ ${1:-} == --release ]]; then
  if [[ $(node -p "require('./frontend/package.json').version") != "$version" ]]; then
    echo "The desktop and web versions must match for release builds." >&2
    exit 1
  fi
  account=$(plutil -extract CFBundleIdentifier raw desktop/Info.plist)
  publicKey=$(plutil -extract SUPublicEDKey raw desktop/Info.plist)
  if [[ $("$sdk/bin/generate_keys" --account "$account" -p) != "$publicKey" ]]; then
    echo "The Sparkle signing key for $account is missing or does not match Info.plist." >&2
    exit 1
  fi
  mkdir -p "$build/v$version"
fi
archive="$build/asr-runtime-arm64.tar.gz"
test -s "$archive" || bash scripts/build-desktop-runtime.sh
audio="$build/audio/ffmpeg-8.1.1"
test -x "$audio/ffmpeg" || bash scripts/build-audio-tools.sh "$build/audio"
stage=$(mktemp -d "$build/dmg.XXXXXX")
trap 'rm -rf "$stage"' EXIT
bundle="$stage/Meeting Room.app"
contents="$bundle/Contents"
res="$contents/Resources"
mkdir -p "$contents/MacOS" "$res/asr-service" "$res/licenses" "$contents/Frameworks"
ditto "$sdk/Sparkle.framework" "$contents/Frameworks/Sparkle.framework"
cp "$sdk/LICENSE" "$res/licenses/Sparkle.txt"
export MACOSX_DEPLOYMENT_TARGET=15.0
GOCACHE="$build/cache/go" go build -trimpath -o "$res/meeting-room-server" ./cmd/server
(cd frontend && ./node_modules/.bin/tsc --noEmit && ./node_modules/.bin/vite build --outDir "$res/web")
swiftc -target arm64-apple-macos15 -swift-version 5 -O -parse-as-library -module-cache-path "$build/cache/swift" \
  -F "$sdk" -framework Sparkle -Xlinker -rpath -Xlinker @executable_path/../Frameworks \
  desktop/{App,DesktopUpdates,LiveRecorder,RecordingAudio,SystemAudio,SummaryExport,MeetingStorage}.swift -o "$contents/MacOS/MeetingRoom"
cp desktop/Info.plist "$contents"
node scripts/desktop-icon.cjs "$res/MeetingRoom.icns"
cp "$audio/ffmpeg" "$res"
cp "$audio/COPYING.LGPLv2.1" "$res/licenses/FFmpeg.txt"
cp LICENSE "$res/licenses/MeetingRoom.txt"
cp asr-service/{funasr_openai_server.py,install_model.py,start.sh,stop.sh} desktop/download_snapshot.py "$res/asr-service/"
sed "s/@VERSION@/$version/g" desktop/install-runtime.sh > "$res/asr-service/install-runtime.sh"
digest=$(shasum -a 256 "$archive" | cut -d' ' -f1)
echo "$digest $(stat -f %z "$archive")" > "$res/asr-service/runtime.lock"
codesign --force --sign - "$res/meeting-room-server"
codesign --force --sign - "$res/ffmpeg"
codesign --force --sign - "$bundle"
codesign --verify --deep --strict "$bundle"
ln -s /Applications "$stage/Applications"
if [[ ${1:-} == --release ]]; then
  feed=$(mktemp -d "$build/appcast.XXXXXXXX")
  trap 'rm -rf "$stage" "$feed"' EXIT
  image="$feed/Meeting-Room-macOS-arm64.dmg"
else
  image="${DESKTOP_DMG_PATH:-$build/Meeting-Room-macOS-arm64.dmg}"
fi
hdiutil create -ov -format UDZO -fs HFS+ -volname 'Meeting Room' -srcfolder "$stage" "$image"
hdiutil verify "$image"
if [[ ${1:-} == --release ]]; then
  # Generate in an isolated folder so previous releases and the ASR archive
  # can never be picked up as candidates. Sign both the DMG and the feed.
  cp desktop/release-notes.html "$feed/Meeting-Room-macOS-arm64.html"
  release=https://github.com/kaiye/meeting-room/releases
  "$sdk/bin/generate_appcast" --account "$account" --maximum-deltas 0 --embed-release-notes \
    --download-url-prefix "$release/download/v$version/" --link "$release/tag/v$version" "$feed"
  "$sdk/bin/sign_update" --account "$account" --verify "$feed/appcast.xml"
  signature=$(xmllint --xpath 'string(//enclosure/@*[local-name()="edSignature"])' "$feed/appcast.xml")
  "$sdk/bin/sign_update" --account "$account" --verify "$image" "$signature"
  mv "$image" "$feed/appcast.xml" "$build/v$version/"
  echo "Verified release files in $build/v$version/"
fi
