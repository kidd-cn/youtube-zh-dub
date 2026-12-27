# local-voice-clone-tts

本地语音克隆 TTS 服务（macOS Apple Silicon 专用，MPS 加速）：用你录制的参考音频克隆音色，为浏览器扩展的 YouTube 配音生成本地、免费、不出本机的语音。Windows/Linux/CPU 不受支持（见仓库设计文档）。首次运行需从 Hugging Face 下载约 4.2GB 模型权重（缓存在 `local-service/.models/`，之后离线可用）。参考音频录制建议：约 10 秒、环境安静、自然语速朗读，并逐字记录文字稿——`ref_text` 必须与音频逐字一致，克隆效果高度依赖它。

启动：`./run.sh`（默认监听 `127.0.0.1:8377`；缺 `.venv` 时自动用 uv 建环境，可选 `--port/--host/--device/--dtype`）。接口：`GET /health`、`POST /tts`（JSON：`text`、`language`、`ref_audio_b64`、`ref_text`，返回 `audio/wav`），见 `local_service/app.py`。
