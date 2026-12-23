# Meeting Room

[English](README.md) · **简体中文**

录制会议或导入音频，按说话人和时间戳回听转录，再生成会议纪要。Meeting Room 提供 macOS 和 Windows x64 客户端，也支持自部署 Web 版。转录可以在本机完成，纪要模型可以单独配置。

## 安装 macOS 客户端

**[下载 Apple Silicon 安装包](https://github.com/kaiye/meeting-room/releases/latest/download/Meeting-Room-macOS-arm64.dmg)** · [版本说明](https://github.com/kaiye/meeting-room/releases/latest)

需要 macOS 15 或更新版本。打开 DMG，将 **Meeting Room** 拖入「应用程序」后启动。当前版本采用临时签名，未经 Apple 公证。如果首次启动被系统拦截，请在尝试打开应用后，进入「系统设置 → 隐私与安全性」，选择「仍要打开」。

macOS 安装包约 23 MB，内含 FFmpeg 和 Web 服务。使用远程转录时，填好服务配置即可开始。首次下载本地模型时，应用还会自动安装共用的推理运行时（约 327 MB），无需另装 Python 或 Homebrew。

**从 0.2.0 或更早版本升级**，请先退出 Meeting Room，再用 DMG 中的应用替换「应用程序」里的旧版。从 0.2.1 起，可在「设置 → 关于」查看版本、更新日志并检查更新。桌面端默认每天检查一次，无需登录 GitHub。可按需开启「自动下载并在退出时安装」。更新会等待录音和处理任务完成，保留会议数据和已下载的模型。

## 安装 Windows 客户端

**[下载 Windows x64 安装包](https://github.com/kaiye/meeting-room/releases/latest/download/Meeting-Room-Windows-x64-Setup.exe)** · [Windows 使用说明](desktop/windows/README.md#windows-使用说明)

预览版适用于 Windows 10 2004 及以上版本和 Windows 11 的 x64 电脑。安装包尚未签名，使用当前用户安装即可。首次启动时，若系统缺少 Microsoft WebView2，应用会联网安装。远程转录无需 Python。使用本地 CPU 转录时，在「设置 → 转录服务」下载推理环境（约 50 MB）和 SenseVoice Small INT8 及辅助模型（约 195 MB）。后续更新请从 GitHub Releases 手动下载安装。

## 完成第一次会议转录

1. 打开「设置 → 转录服务」，选择本地模型或远程转录服务。实时录音和文件转录共用所选模型。
   - **本地模型**：Apple Silicon 推荐 **Qwen3-ASR-1.7B**（8 位量化，权重约 2.47 GB，另有辅助模型）。在设置中下载并选用，也可以按需安装 **Fun-ASR-Nano** 或 **Paraformer 中文**。权重来自 Hugging Face 或 ModelScope。
   - **远程服务**：填写兼容 OpenAI 接口的服务地址、模型名，以及服务需要的 API Key。选择支持按说话人返回转录片段的模型，测试连接后保存。
2. 开始麦克风录音，或导入已有音频。macOS 和 Windows 客户端可以选择「麦克风 + 系统音频」，同时录入 Zoom、Teams、浏览器等所有应用播放的声音，首次使用时按系统提示授权。Web 版则可在支持的浏览器中录入所选标签页共享的声音。
3. 从历史记录打开会议，可以回听录音、查看各说话人的转录片段，也可以重新转录。生成纪要前，先在「设置 → 纪要模型」配置兼容 OpenAI 的对话服务，再到会议详情选择纪要模板。生成后可改写纪要并下载 Markdown 文件。

界面默认使用英文，在 **Settings → Interface language** 可切换为中文。识别语言、文件分块时长和实时分块时长可在「转录服务 → 高级设置」单独调整。

## 修订会议纪要

选中转录或纪要中的文字即可改写、删除或评论。改写时默认勾选所有相同内容，可以逐处取消。窗口较窄时，点击会议工具栏的「修订」打开面板。

点击「应用修订」更新当前纪要。改写和删除在本机完成。有评论或备注时，应用会将修正后的纪要和建议发给已配置的纪要模型，按需局部调整。展开「已应用的修订」可以回看历史。「修订调试记录」在本机保留每场会议最近 50 次应用记录，调用模型时还会记录提示词、输入和回复。

## 会议上下文与数据

- 录音或暂停时，可在实时转录标题栏增删参会人。名单自动保存，下一段转录会使用所选成员已有的声纹，已转录的片段保持不变。点击右上角的「ⓘ」可编辑会议背景，供生成纪要和 AI 命名使用。
- 点击转录中的说话人并确认姓名，即可将对方加入参会人。请选一段清晰的单人发言，系统会截取开头 2–10 秒，每人保留最近 5 条不同的合格样本。遇到过短、静音、明显噪声或失真的发言时，可选「仅标注姓名」。「成员声纹」显示可用数量和过滤原因，点击状态可逐条试听或删除。只有存在可用样本的参会人才会显示指纹图标。在「名词表」中可维护术语及其常见误写。
- 本地转录会在设备上缓存 CAM++ 声纹向量，并融合合格样本，本场标注的权重更高。疑似重叠发言的样本仍会保留，有清晰样本时降低权重。支持声纹的远程转录服务只会收到每位入选参会人的一条参考录音，优先选择清晰发言，再按本场标注和音质挑选。声纹向量留在本机。
- 本地转录只在相似度高于 0.36 时使用姓名。分数太低或无法区分时，显示 A、B、C 等临时标签。字母仅在当前音频块内有效。在会议详情打开「查看转录请求记录」，可查看候选人、融合样本数量、未传入的原因、相似度及匹配原因。
- 在「设置 → 日历」添加 iCal（.ics）订阅地址，可以从当天的日程开始录音。内置纪要模板随界面语言切换，也可以创建模板并编写自己的提示词。
- 会议数据库和录音在 macOS 上默认保存在 `~/Library/Application Support/Meeting Room`，在 Windows 上默认保存在 `%LOCALAPPDATA%\Meeting Room\Data`。可到「设置 → 存储」选择新位置，下次启动时会复制数据库、录音和声纹样本，原目录保留为备份。源码部署默认保存在 `./data/`。远程转录服务会收到音频，纪要服务会收到转录和会议上下文。如果希望两步都在本机完成，请选择本地转录模型，并为纪要配置本机运行的对话服务。

## 自部署 Web 版

安装 **Go 1.25 或更新版本**及 **FFmpeg**，然后在仓库根目录执行：

```sh
go build -o meeting-room ./cmd/server
MEETING_ROOM_ADDR=127.0.0.1:8090 ./meeting-room
```

打开 [localhost:8090](http://localhost:8090)。仓库中的 `frontend/dist/` 已包含构建好的界面。使用远程转录时，在设置中配置服务即可。若要从源码运行本地推理，请安装 Python 3.10–3.12，执行 `(cd asr-service && ./install.sh)`，再到设置中下载模型。Qwen 通过 MLX 在 Apple Silicon 上运行。[本地转录服务说明](asr-service/README.md)

使用 Docker 时，在仓库根目录执行 `docker compose up --build`。Compose 运行 Web 服务和 FFmpeg，数据保存在命名卷中。请在设置中配置独立的转录服务；若服务运行在宿主机，可填写容器能访问的地址，如 `http://host.docker.internal:8100/v1`，并确保该服务允许来自容器的连接。

## 开发与 API

修改前端后，依次运行 `pnpm --dir frontend install --frozen-lockfile` 和 `pnpm --dir frontend build` 重新构建界面。[macOS 客户端打包说明](desktop/README.md)

REST API 使用 `/api/v1` 前缀。在本机服务上导入一份音频：

```sh
curl -F file=@meeting.wav -F language=zh http://localhost:8090/api/v1/meetings/import
```

响应包含会议及排队中的任务。使用 `GET /api/v1/meetings/{id}` 查询状态，使用 `GET /api/v1/meetings/{id}/transcript` 获取带说话人和时间戳的片段。如果已设置 `MEETING_ROOM_API_TOKEN`，API 请求需携带 `Authorization: Bearer <token>`。[完整路由](internal/api/router.go) · [部署配置](.env.example)

## 许可证

Meeting Room 采用 [MIT 许可证](LICENSE)。模型权重各自适用发布方的许可条款。[Qwen3-ASR 8 位量化版](https://huggingface.co/mlx-community/Qwen3-ASR-1.7B-8bit) · [Fun-ASR-Nano](https://modelscope.cn/models/FunAudioLLM/Fun-ASR-Nano-2512) · [FunASR](https://github.com/modelscope/FunASR)
