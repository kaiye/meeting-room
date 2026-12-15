# Meeting Room for macOS

Download the Apple Silicon DMG from GitHub Releases, open it, and drag Meeting Room into Applications. This release uses an ad-hoc signature. If macOS blocks the first launch, open System Settings → Privacy & Security and select Open Anyway after trying to launch the app.

The app includes the web interface, its own loopback server and FFmpeg. Its data lives in ~/Library/Application Support/Meeting Room. Choose microphone or microphone plus system audio when starting a recording. The latter includes audio playing from all applications and requires macOS system audio recording permission.

Remote transcription and summarization use the service address, model and API key you supply. Downloading a local model from Settings first installs the checksum-verified Apple Silicon inference runtime from the matching GitHub release. Model files come from Hugging Face or ModelScope. An internet connection is required for the first download.

In **Settings → About**, check the installed version and manage updates. Sparkle checks the signed GitHub feed daily by default. Automatic downloading and installation on quit are opt-in. Quit with ⌘Q after your meeting and processing tasks finish. Closing the window leaves the app running in the menu bar.

## Build

On Apple Silicon, install Xcode Command Line Tools, Go, Node.js, pnpm, and uv. Run these commands from the project root.

```sh
pnpm --dir frontend install --frozen-lockfile
bash scripts/build-desktop-runtime.sh
bash scripts/build-desktop.sh
```

The normal build downloads and verifies the pinned Sparkle SDK and needs no signing key. A fork should configure its own bundle identifier, feed URL, public key and release URLs before distributing a build. The DMG contains the archive size and SHA-256. FFmpeg 8.1.1 is built from unmodified upstream source with the options in scripts/build-audio-tools.sh. [FFmpeg source](https://ffmpeg.org/releases/ffmpeg-8.1.1.tar.xz)

## Publish a macOS release

1. Set the same release version in `desktop/Info.plist` and `frontend/package.json`. Increase `CFBundleVersion`, update `desktop/release-notes.html` and rebuild the tracked web assets.
2. Commit the release and build from a clean checkout with `bash scripts/build-desktop.sh --release`. The Sparkle Ed25519 key in the macOS login keychain must match `SUPublicEDKey`. The account name is the bundle identifier. Allow the Sparkle tools to sign the release when prompted. Keep the signing key securely backed up and out of the repository. Existing clients depend on this key to authenticate future releases.
3. Tag the commit as `v<version>`. Upload all three files to the same draft GitHub release and verify their digests before marking it Latest.
   - `desktop/build/v<version>/Meeting-Room-macOS-arm64.dmg`
   - `desktop/build/v<version>/appcast.xml`
   - `desktop/build/asr-runtime-arm64.tar.gz`
4. Verify that [the public feed](https://github.com/kaiye/meeting-room/releases/latest/download/appcast.xml) exactly matches the signed XML. Editing it or rebuilding the DMG requires signing again.

The app checks the feed and the DMG signatures before extracting an update. These signatures are independent of Apple Developer ID signing and notarization.
