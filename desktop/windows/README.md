# Meeting Room for Windows x64

[Download the 0.2.3 installer](https://github.com/kaiye/meeting-room/releases/download/v0.2.3/Meeting-Room-Windows-x64-Setup.exe) · [中文说明](#windows-使用说明)

Run the installer as your usual Windows user. This unsigned preview targets Windows 10 version 2004 or later and Windows 11 on x64 PCs. A four-core CPU and 8 GB RAM are the design target. Allow about 2 GB of free disk space for installation and local models, plus space for recordings.

1. Open **Settings → Transcription**. Choose **On device → Download** to install SenseVoice Small INT8, Silero VAD and CAM++ from [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx/releases). The app verifies about 195 MB of downloads. After installation, transcription runs locally on the CPU. You can also configure a remote transcription service.
2. Choose **Microphone only** or **Mic + system audio**. Allow desktop microphone access in Windows privacy settings. System audio includes other apps and notifications. Use headphones to reduce echo and get permission to record.
3. For generated notes, configure **Settings → Summary model** separately. The configured service receives the transcript and meeting context when you request notes. SenseVoice handles speech recognition. It does not run a chat model or use the macOS MLX models.
4. Meetings and voice samples start in `%LOCALAPPDATA%\Meeting Room\Data`. To change the folder, use **Settings → Storage** and restart the app. The original folder remains as a backup. Download updates manually from [Releases](https://github.com/kaiye/meeting-room/releases).

## Windows 使用说明

适用于 Windows 10 2004 及以上版本和 Windows 11 的 x64 电脑，按四核 CPU、8 GB 内存设计。建议预留 2 GB 安装及模型空间，另需录音存储空间。安装包尚未签名。请从本项目 Release 下载，核对 SHA-256。

1. 安装后打开设置，在右上角选择中文。进入「转录服务 → 本机模型」，下载约 195 MB 的模型。首次下载需要能访问 GitHub，完成校验后可以离线转录。也可配置远程转录服务。
2. 在 Windows 隐私设置中允许桌面应用访问麦克风。选择「仅麦克风」或「麦克风 + 系统音频」。后者会收录其他应用和通知声音。建议戴耳机，并在取得同意后录音。
3. 自动生成纪要需要另配「纪要模型」。生成时会将转录文本和会议上下文发送给所配置的服务。本机使用 SenseVoice Small INT8 识别语音，不需要独立显卡。当前版本不支持 macOS 的 MLX 模型和自动更新。
4. 数据默认存放在 `%LOCALAPPDATA%\Meeting Room\Data`。在「设置 → 存储」里选择新目录后重启，原目录保留为备份。后续可从 Releases 手动下载更新。

## Build and checks

The [Windows workflow](../../.github/workflows/windows.yml) builds the audio helper on Ubuntu with MinGW and assembles the installer on Windows Server 2022. It only uploads build artifacts to Actions. Publishing a release remains a separate step.

- Run `bash desktop/windows/ffmpeg.sh` from the repository root on Linux. Transfer only the resulting EXE, TXT and SH files from `out/audio` to the same directory on the Windows builder.
- On Windows, use Go 1.25.8, Node 24, pnpm 10, Python 3.12 x64, Visual Studio 2022 with its VC runtime, and Inno Setup 6. In `frontend`, run `pnpm install --frozen-lockfile` and `pnpm build`. From the repository root run `python desktop/windows/build.py` with a clean output directory containing the audio tools.
- CI uses the upstream sample for the CPU benchmark and the installed-app test. Run the latter only on a disposable Windows profile because it installs the software and creates shortcuts. The tests simulate the microphone. A physical speaker loopback check still requires a Windows audio device.
