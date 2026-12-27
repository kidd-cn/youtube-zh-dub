"""服务启动入口：argparse + 加载顺序，无 HTTP 代码。

启动顺序：打印加载提示 -> engine.load()（首次含约 4.2GB 下载）-> 打印就绪 -> uvicorn。
模型缓存目录由 run.sh 设置的 HF_HOME 环境变量控制；本模块不改动环境变量。
"""

import argparse

import uvicorn

from .app import create_app
from .engine import DEFAULT_MODEL_ID, QwenEngine

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8377


def main() -> None:
    ap = argparse.ArgumentParser(description="本地语音克隆 TTS 服务")
    ap.add_argument("--host", default=DEFAULT_HOST)
    ap.add_argument("--port", type=int, default=DEFAULT_PORT)
    ap.add_argument("--device", default="mps")
    ap.add_argument("--dtype", default="bf16", choices=["bf16", "fp32"])
    ap.add_argument(
        "--model",
        default=DEFAULT_MODEL_ID,
        help="HF 模型 ID。1.7B（默认）音色更佳；0.6B 更快：Qwen/Qwen3-TTS-12Hz-0.6B-Base",
    )
    args = ap.parse_args()

    engine = QwenEngine(model_id=args.model, device=args.device, dtype=args.dtype)
    app = create_app(engine)

    print(f"模型加载中：{args.model}（首次运行含权重下载）", flush=True)
    engine.load()
    print(f"模型就绪，监听 http://{args.host}:{args.port}", flush=True)
    uvicorn.run(app, host=args.host, port=args.port, log_level="info")


if __name__ == "__main__":
    main()
