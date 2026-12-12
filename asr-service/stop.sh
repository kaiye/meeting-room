#!/bin/bash
# 停止服务并释放模型占用的内存。
pattern="funasr_openai_server[.]py[[:space:]].*--port ${PORT:-8100}([[:space:]]|$)"
if pgrep -f "$pattern" >/dev/null; then
  pkill -f "$pattern" && echo "✅ 已停止"
else
  echo "ℹ️  服务本来就没在运行"
fi
