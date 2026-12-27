#!/usr/bin/env bash
# 本地语音克隆 TTS 服务启动脚本（仅 macOS Apple Silicon）。
set -euo pipefail
cd "$(dirname "$0")"
if [ ! -d .venv ]; then
  uv venv .venv --python 3.12
  uv pip install -p .venv/bin/python -q -r requirements.txt
fi
export HF_HOME="$PWD/.models"
# -I 隔离模式下 python -m 不会把 cwd 加入 sys.path，故显式把本目录
# （最后一个 argv 项）插入 sys.path，再交给 local_service.__main__。
exec .venv/bin/python -I -c 'import sys; sys.path.insert(0, sys.argv.pop()); from local_service.__main__ import main; main()' "$@" "$PWD"
