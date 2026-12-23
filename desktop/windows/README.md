# Meeting Room for Windows x64

[Download the Windows x64 installer](https://github.com/kaiye/meeting-room/releases/latest/download/Meeting-Room-Windows-x64-Setup.exe) · [Windows builds](https://github.com/kaiye/meeting-room/actions?query=branch%3Amain) · [中文说明](#windows-使用说明)

Run **Meeting-Room-Windows-x64-Setup.exe** as your usual Windows user (from GitHub Releases, or the **Windows-x64** artifact of a successful `main` workflow run). This unsigned preview targets Windows 10 version 2004 or later and Windows 11 on x64 PCs. Close the previous app before installing. A four-core CPU and 8 GB of RAM are the design target.

- **First launch** uses the system WebView2 runtime. On computers without it, the bundled Microsoft bootstrapper requires internet access to install it. The app includes the local web server and FFmpeg.
- **Remote transcription** only needs your service details in **Settings → Transcription**. You can move your meeting library, record, import and play audio without installing Python.
- **Local transcription** runs on the CPU. Choose **On device → Download**. This installs a private Python runtime and libraries from python.org and PyPI (about 50 MB), then SenseVoice Small INT8, Silero VAD and CAM++ from [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx/releases) (about 195 MB). The app checks sizes and SHA-256 hashes. Retry after a network failure to reuse verified downloads. Existing installed models from 0.2.3 can be reused after the new runtime is installed. Keep about 2 GB free for installation, plus space for recordings.
- **Recording** requires desktop microphone access in Windows privacy settings. **Mic + system audio** adds WASAPI loopback of the default playback device, including other apps and notifications. Use headphones to reduce echo and get permission to record.
- **Meeting notes** require a separate chat service in **Settings → Summary model**. When you request notes, that service receives the transcript and meeting context.
- **Storage** defaults to `%LOCALAPPDATA%\Meeting Room\Data`. Choose a new folder in **Settings → Storage** and restart to copy meetings, recordings and voice samples. The original folder remains as a backup. Models and their runtime stay in `%LOCALAPPDATA%\Meeting Room\Models`. Download updates manually.

## Windows 使用说明

从 GitHub Releases 或 `main` 分支成功的 Windows 构建任务（**Windows-x64** 产物）下载 **Meeting-Room-Windows-x64-Setup.exe**，用当前用户运行安装包。预览版尚未签名，适用于 Windows 10 2004 及以上版本和 Windows 11 的 x64 电脑，按四核 CPU、8 GB 内存设计。安装前请先关闭旧版。

1. 首次启动会使用系统的 WebView2。若电脑未安装，应用会调用微软安装程序，需保持联网。应用已包含本地服务和 FFmpeg。
2. 使用远程转录时，在「设置 → 转录服务」填写服务信息即可。录音、导入、回放和迁移会议目录均无需安装 Python。
3. 使用本机转录时，在「设置 → 转录服务 → 本机模型」点击下载。应用会先从 Python 官网及 PyPI 下载约 50 MB 的独立推理环境，再从 GitHub 下载约 195 MB 的 SenseVoice Small INT8、Silero VAD 和 CAM++ 模型。下载会校验大小和 SHA-256，失败重试时可复用已校验的文件。旧版已安装的模型可在补齐运行环境后复用。建议预留 2 GB 安装空间，另需录音存储空间。
4. 在 Windows 隐私设置中允许桌面应用访问麦克风。「麦克风 + 系统音频」通过 WASAPI 采集默认播放设备的声音，包含其他应用和通知。建议戴耳机并在取得同意后录音。
5. 自动生成纪要需要单独配置「纪要模型」，生成时会将转录文本和会议上下文发送给配置的服务。
6. 数据默认存放在 `%LOCALAPPDATA%\Meeting Room\Data`。在「设置 → 存储」选择新目录后重启，原目录会保留为备份。模型及推理环境存放在 `%LOCALAPPDATA%\Meeting Room\Models`。后续版本需手动更新。

## Build and checks

The [Windows workflow](../../.github/workflows/windows.yml) builds the audio helper on Ubuntu with MinGW and assembles the installer on Windows Server 2022. It uploads build artifacts to Actions. Publishing a release is a separate step.

- Run `bash desktop/windows/ffmpeg.sh` from the repository root on Linux. Transfer the resulting EXE, TXT and SH files from `out/audio` to the same directory on the Windows builder.
- On Windows, use Go 1.25.8, Node 24, pnpm 10, Python 3.12 x64, a .NET SDK with the .NET Framework 4.8 targeting pack, Visual Studio 2022 with the VC runtime, PowerShell and Inno Setup 6. In `frontend`, run `pnpm install --frozen-lockfile` and `pnpm build`. From the repository root run `python desktop/windows/build.py` with a clean output directory containing the audio tools.
- The pinned runtime manifest is in `internal/asr/windows-runtime.json`. Keep the CPython archive first. Update the exact x64 or pure Python wheels and their sizes and SHA-256 values when updating dependencies. The runtime cache is keyed by the manifest.
- Only run `desktop/windows/smoke.py` on a disposable Windows profile. It installs the software and creates shortcuts. CI uses public audio and a simulated microphone. Verify physical loopback separately by playing audio while recording, switching outputs, pausing, resuming and listening to the saved recording.
