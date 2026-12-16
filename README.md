# Meeting Room

**English** · [简体中文](README.zh-CN.md)

Record a meeting or import an audio file, review a timestamped transcript by speaker, and generate meeting notes. Meeting Room is available for macOS, Windows x64 and self-hosted web servers. You can transcribe locally and choose a separate model for notes.

## Install on macOS

**[Download Meeting Room for Apple Silicon](https://github.com/kaiye/meeting-room/releases/latest/download/Meeting-Room-macOS-arm64.dmg)** · [Release notes](https://github.com/kaiye/meeting-room/releases/latest)

Requires macOS 15 or later. Open the DMG, drag **Meeting Room** into **Applications**, then launch it. The current release is ad-hoc signed and has not been notarized by Apple. If macOS blocks the first launch, open **System Settings → Privacy & Security → Open Anyway** after trying to open the app.

The macOS installer is about 23 MB and includes FFmpeg and the web server. You can use a remote provider immediately with your credentials. The first local model download also installs the shared inference runtime (about 327 MB). The app handles both downloads without a separate Python or Homebrew installation.

**Upgrading from 0.2.0 or earlier?** Quit Meeting Room and replace the app in Applications with the one from the DMG. Starting with 0.2.1, **Settings → About** shows the version, release notes and update controls. The desktop app checks GitHub daily by default without a login. You can enable automatic downloads and installation on quit. Updates wait for recordings and processing tasks to finish. Your meeting library and downloaded models stay in place.

## Install on Windows

**[Windows x64 preview builds](https://github.com/kaiye/meeting-room/actions?query=branch%3Abuild%2Fwindows-webview2)** · [Windows guide](desktop/windows/README.md)

The unsigned preview supports Windows 10 version 2004 or later and Windows 11 on x64 PCs. Download the **Windows-x64** artifact from a successful run, unzip it and run the installer as your usual user. First launch installs Microsoft WebView2 if needed. Remote transcription works without Python. For local CPU transcription, **Settings → Transcription** downloads the runtime (about 50 MB) and SenseVoice Small INT8 with its supporting models (about 195 MB).

## Transcribe your first meeting

1. Open **Settings → Transcription**. Choose a local model or a remote transcription service. One model handles both live recordings and imported files.
   - **Local:** On Apple Silicon, the recommended model is **Qwen3-ASR-1.7B** (8-bit, about 2.47 GB plus supporting models). Download it in Settings and select it for use. **Fun-ASR-Nano** and **Paraformer (Chinese)** are also available. Weights come from Hugging Face or ModelScope.
   - **Remote:** Enter your provider’s OpenAI-compatible base URL, model name, and API key if required. Choose a model that supports transcription with speaker segments. Test the connection and save.
2. Start a microphone recording or import an existing audio file. On macOS and Windows, **Mic + system audio** also captures playback from all apps, including Zoom, Teams, and browsers. Grant the requested recording permissions. In the web app, supported browsers can include audio from a tab you choose to share.
3. Open the meeting in **History** to play the audio, review speaker segments, or transcribe it again. To generate notes, configure **Settings → Summary model** with an OpenAI-compatible chat service, then choose a notes template in the meeting. You can revise the notes and download them as Markdown.

The interface defaults to English. Switch to Chinese in **Settings → Interface language**. Transcription language and file/live chunk lengths are separate options under **Transcription → Advanced settings**.

## Revise meeting notes

Select text in the transcript or notes to correct, delete, or comment on it. Corrections select all exact matches by default. Uncheck any you want to keep. In a narrow window, open **Revisions** from the meeting toolbar.

Choose **Apply revisions** to update the current notes. Corrections and deletions run locally. Comments and notes send the corrected minutes and suggestions to your configured summary model for targeted edits. Expand **Applied revisions** to review earlier changes. **Revision log** keeps the latest 50 attempts per meeting locally, including model prompts, inputs, and responses when available.

## Meeting context and data

- Add or remove participants in the live transcript header, even while paused. Changes save automatically. The next request uses the selected members’ available voiceprints and leaves earlier segments unchanged. Select **ⓘ** to edit the context used for notes and AI titles.
- Select a speaker label and confirm the name to add that person to the meeting. Each member keeps up to five distinct samples from your most recent annotations. Use a clear 2–10 second clip with one speaker. If a clip is too short, mostly silent or distorted, choose **Label only**. **Voiceprints** shows usable samples and why others were filtered. Select the status to review or delete individual clips. Only members with usable samples get a fingerprint icon. Manage terminology in the **Glossary**.
- Local transcription caches CAM++ voiceprints on the device and combines usable samples, giving more weight to annotations from this meeting. Suspected overlap reduces a sample’s weight when clearer speech is available. Compatible remote diarization services receive one clip per selected speaker, prioritizing clear speech, then this meeting and audio quality. The app keeps the vectors on your device.
- Local transcription requires a similarity score above 0.36 to assign a name. Weak or ambiguous matches keep a letter such as A, B or C. Letters only identify speakers within one audio chunk. Open **View transcription requests** in a meeting to see the candidates, combined sample counts, skipped references, scores and matching decisions.
- Subscribe to an iCal (.ics) calendar in **Settings → Calendar** to start from a scheduled meeting. Built-in notes templates follow the interface language, and you can create templates with your own prompts.
- Meeting data defaults to `~/Library/Application Support/Meeting Room` on macOS and `%LOCALAPPDATA%\Meeting Room\Data` on Windows. In **Settings → Storage**, choose a new location and relaunch to copy the database, recordings and voice samples. The old folder is kept as a backup. Source deployments use `./data/` by default. A remote transcription provider receives audio, and the configured summary provider receives transcript and meeting context. For local processing of both, use a local transcription model and a locally hosted chat service.

## Self-host the web app

Install **Go 1.25 or later** and **FFmpeg**. From the repository root, run:

```sh
go build -o meeting-room ./cmd/server
MEETING_ROOM_ADDR=127.0.0.1:8090 ./meeting-room
```

Open [localhost:8090](http://localhost:8090). The repository includes the built interface in `frontend/dist/`. To use remote transcription, configure the service in Settings. To run local inference from source, install Python 3.10–3.12 and run `(cd asr-service && ./install.sh)`, then download the model in Settings. Qwen uses MLX on Apple Silicon. [Local service details](asr-service/README.md)

For Docker, run `docker compose up --build` from the repository root. Compose runs the web server and FFmpeg with a named data volume. Configure a separate transcription endpoint in Settings. To reach a service on the Docker host, use a host-reachable address such as `http://host.docker.internal:8100/v1` and configure that service to accept container connections.

## Development and API

After editing the frontend, rebuild it with `pnpm --dir frontend install --frozen-lockfile` and `pnpm --dir frontend build`. [macOS build instructions](desktop/README.md)

The REST API is under `/api/v1`. To import an audio file on the local server:

```sh
curl -F file=@meeting.wav -F language=en http://localhost:8090/api/v1/meetings/import
```

The response contains the meeting and its queued job. Use `GET /api/v1/meetings/{id}` for status and `GET /api/v1/meetings/{id}/transcript` for speaker segments and timestamps. If `MEETING_ROOM_API_TOKEN` is set, send `Authorization: Bearer <token>` on API calls. [Routes](internal/api/router.go) · [Deployment settings](.env.example)

## License

Meeting Room is released under the [MIT License](LICENSE). Model weights have their own licenses. [Qwen3-ASR 8-bit](https://huggingface.co/mlx-community/Qwen3-ASR-1.7B-8bit) · [Fun-ASR-Nano](https://modelscope.cn/models/FunAudioLLM/Fun-ASR-Nano-2512) · [FunASR](https://github.com/modelscope/FunASR)
