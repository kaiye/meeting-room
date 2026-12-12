# Meeting Room for macOS

Download the Apple Silicon DMG from GitHub Releases, open it, and drag Meeting Room into Applications. This release uses an ad-hoc signature. If macOS blocks the first launch, open System Settings → Privacy & Security and select Open Anyway after trying to launch the app.

The app includes the web interface, its own loopback server and FFmpeg. Its data lives in ~/Library/Application Support/Meeting Room. Choose microphone or microphone plus system audio when starting a recording. The latter includes audio playing from all applications and requires macOS system audio recording permission.

Remote transcription and summarization use the service address, model and API key you supply. Downloading a local model from Settings first installs the checksum-verified Apple Silicon inference runtime from the matching GitHub release. Model files come from Hugging Face or ModelScope. An internet connection is required for the first download.

## Build

On Apple Silicon, install Xcode Command Line Tools, Go, Node.js, pnpm, and uv. Run these commands from the project root.

```sh
pnpm --dir frontend install --frozen-lockfile
bash scripts/build-desktop-runtime.sh
bash scripts/build-desktop.sh
```

Publish the DMG and its matching asr-runtime-arm64.tar.gz together. The DMG contains the archive size and SHA-256. FFmpeg 8.1.1 is built from unmodified upstream source with the options in scripts/build-audio-tools.sh. Source: https://ffmpeg.org/releases/ffmpeg-8.1.1.tar.xz.
