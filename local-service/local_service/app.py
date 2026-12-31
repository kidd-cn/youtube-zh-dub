"""本地语音克隆 TTS 服务骨架：HTTP 层 + 请求校验 + 串行合成队列。

本模块不加载任何模型：engine 通过 `create_app(engine)` 注入（协议见 README/设计文档，
Task 4 之前测试用 FakeEngine）。职责边界：只有 HTTP、校验与串行化，模型代码在别处。
"""

import asyncio
import base64
import hashlib
import logging
import threading
from collections import OrderedDict
from io import BytesIO
from typing import Any, Dict

import soundfile as sf
from fastapi import Body, FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, Response
from starlette.concurrency import run_in_threadpool

logger = logging.getLogger(__name__)

# 校验边界（brief 逐字规定）
MIN_REF_SEC = 3.0
MAX_REF_SEC = 15.0
MAX_TEXT_CHARS = 1000
MAX_REF_TEXT_CHARS = 500
MAX_REF_B64_CHARS = 2_800_000
MAX_LANGUAGE_CHARS = 32  # language 字段长度上限（审查补充约束）
DEFAULT_MODEL_ID = "Qwen/Qwen3-TTS-12Hz-1.7B-Base"
MAX_WAITERS = 4  # 忙时最多排队的 /tts 请求数（不含正在合成的），超过立即 503
DISCONNECT_POLL_SEC = 0.2  # 等锁期间轮询客户端断连的周期
REF_CACHE_MAX_ENTRIES = 16  # /ref 参考音频 LRU 缓存条数上限（按内容 sha256 引用）

# /health 暴露的引擎标识
ENGINE_ID = "qwen3-tts-1.7b-base"


def _reject(message: str) -> JSONResponse:
    logger.warning("拒绝请求（400）：%s", message)
    return JSONResponse({"ok": False, "error": message}, status_code=400)


def _validate_duration(audio_bytes: bytes) -> JSONResponse | None:
    """用 soundfile 解码并检查时长 3–15 秒；越界/损坏返回 400，否则 None。"""
    try:
        info = sf.info(BytesIO(audio_bytes))
    except (sf.SoundFileError, ValueError):
        return _reject("参考音频无法解码或已损坏")
    duration = info.frames / info.samplerate
    if duration < MIN_REF_SEC:
        return _reject(f"参考音频时长不足 {MIN_REF_SEC:g} 秒")
    if duration > MAX_REF_SEC:
        return _reject(f"参考音频时长超过 {MAX_REF_SEC:g} 秒")
    return None


def create_app(engine) -> FastAPI:
    """构建 FastAPI 应用；engine 协议：ready -> bool、synthesize(...) -> WAV bytes。"""
    app = FastAPI(title="local-voice-clone-tts")
    # 串行队列：同一时刻只允许一个请求进入引擎。等待中的 /tts 请求数有界（MAX_WAITERS），
    # 超出立即 503——防止字幕密集时请求风暴占满线程池、饿死 /health（连续超时熔断的服务端一半）。
    lock = threading.Lock()
    state = {"waiters": 0}
    waiters_lock = threading.Lock()
    ref_cache: "OrderedDict[str, bytes]" = OrderedDict()
    ref_lock = threading.Lock()

    def _cache_ref(audio_bytes: bytes) -> str:
        ref_id = hashlib.sha256(audio_bytes).hexdigest()
        with ref_lock:
            if ref_id in ref_cache:
                ref_cache.move_to_end(ref_id)
            else:
                ref_cache[ref_id] = audio_bytes
                while len(ref_cache) > REF_CACHE_MAX_ENTRIES:
                    ref_cache.popitem(last=False)
        return ref_id

    def _lookup_ref(ref_id: str) -> bytes | None:
        with ref_lock:
            data = ref_cache.get(ref_id)
            if data is not None:
                ref_cache.move_to_end(ref_id)
            return data

    @app.exception_handler(RequestValidationError)
    async def _validation_error_to_400(request, exc):
        return JSONResponse(
            {"ok": False, "error": "请求体不是合法 JSON 或字段类型不正确"},
            status_code=400,
        )

    @app.get("/health")
    async def health():
        # async def：不占线程池——线程池被排队请求占满时 /health 仍能秒回
        return {
            "ok": True,
            "model_loaded": bool(engine.ready),
            "engine": getattr(engine, "model_id", ENGINE_ID),
        }

    @app.post("/ref")
    async def upload_ref(payload: Dict[str, Any] = Body(...)):
        """上传参考音频并返回内容 hash 引用；后续 /tts 只传 ref_id，避免每句重传大对象。"""
        ref_audio_b64 = payload.get("ref_audio_b64")
        if not isinstance(ref_audio_b64, str):
            return _reject("缺少必填字段：ref_audio_b64")
        if len(ref_audio_b64) > MAX_REF_B64_CHARS:
            return _reject(f"ref_audio_b64 超过 {MAX_REF_B64_CHARS:,} 字符上限")
        try:
            audio_bytes = base64.b64decode(ref_audio_b64, validate=True)
        except ValueError:
            return _reject("ref_audio_b64 不是合法的 base64")
        rejection = _validate_duration(audio_bytes)
        if rejection is not None:
            return rejection
        ref_id = _cache_ref(audio_bytes)
        return {"ok": True, "ref_id": ref_id, "bytes": len(audio_bytes)}

    @app.post("/tts")
    async def tts(request: Request, payload: Dict[str, Any] = Body(...)):
        text = payload.get("text")
        language = payload.get("language")
        ref_audio_b64 = payload.get("ref_audio_b64")
        ref_id = payload.get("ref_id")
        ref_text = payload.get("ref_text")

        # 1) 字段缺失/类型（ref_id 与 ref_audio_b64 二选一）
        for name, value in (
            ("text", text),
            ("language", language),
            ("ref_text", ref_text),
        ):
            if not isinstance(value, str):
                return _reject(f"缺少必填字段：{name}")
        if ref_id is None and not isinstance(ref_audio_b64, str):
            return _reject("缺少必填字段：ref_audio_b64")
        if ref_id is not None and not isinstance(ref_id, str):
            return _reject("ref_id 必须是字符串")
        if not text:
            return _reject("text 不能为空")
        if not language:
            return _reject("language 不能为空")
        if not ref_text:
            return _reject("ref_text 不能为空")

        # 2) 字段长度
        if len(text) > MAX_TEXT_CHARS:
            return _reject(f"text 超过 {MAX_TEXT_CHARS} 字上限")
        if len(language) > MAX_LANGUAGE_CHARS:
            return _reject(f"language 超过 {MAX_LANGUAGE_CHARS} 字上限")
        if len(ref_text) > MAX_REF_TEXT_CHARS:
            return _reject(f"ref_text 超过 {MAX_REF_TEXT_CHARS} 字上限")
        if ref_id is not None and len(ref_id) > 128:
            return _reject("ref_id 超过 128 字符上限")
        if ref_id is None and len(ref_audio_b64) > MAX_REF_B64_CHARS:
            return _reject(f"ref_audio_b64 超过 {MAX_REF_B64_CHARS:,} 字符上限")

        # 3) 参考音频：优先 ref_id（LRU 缓存命中），旧客户端回退 base64 内联
        if ref_id is not None:
            audio_bytes = _lookup_ref(ref_id)
            if audio_bytes is None:
                return _reject("参考音频引用不存在或已过期，请重新上传")
        else:
            try:
                audio_bytes = base64.b64decode(ref_audio_b64, validate=True)
            except ValueError:  # binascii.Error 是 ValueError 子类
                return _reject("ref_audio_b64 不是合法的 base64")

            # 4) 音频解码 + 时长边界
            rejection = _validate_duration(audio_bytes)
            if rejection is not None:
                return rejection

        # 5) 有界排队 + 断连驱逐：忙时最多 MAX_WAITERS 个等待，多余立即 503。
        # 等锁期间轮询客户端断连——扩展侧 deadline abort 后的「僵尸请求」不再占队列
        # 等名额、不再白烧 GPU 合成给已断开的连接。
        with waiters_lock:
            if state["waiters"] >= MAX_WAITERS:
                return JSONResponse(
                    {"ok": False, "error": "本地引擎忙，请稍后重试"},
                    status_code=503,
                )
            state["waiters"] += 1
        acquired = False
        try:
            while True:
                if await request.is_disconnected():
                    return JSONResponse({"ok": False, "error": "客户端已断开"}, status_code=499)
                if lock.acquire(blocking=False):
                    acquired = True
                    break
                await asyncio.sleep(DISCONNECT_POLL_SEC)
            if await request.is_disconnected():
                return JSONResponse({"ok": False, "error": "客户端已断开"}, status_code=499)
            try:
                wav_bytes = await run_in_threadpool(
                    engine.synthesize,
                    text=text,
                    language=language,
                    ref_audio_bytes=audio_bytes,
                    ref_text=ref_text,
                )
            except Exception:  # 引擎任何失败都转成 500，不让连接悬挂
                logger.exception("引擎合成失败，已返回 500")
                return JSONResponse(
                    {"ok": False, "error": "合成失败，服务内部错误"},
                    status_code=500,
                )
            # 合成完成后再次检查：客户端在合成期间断开时不再发送响应体。
            # 注意：已进入 run_in_threadpool 的 GPU 推理无法中断（残余风险，见文档）。
            if await request.is_disconnected():
                return JSONResponse({"ok": False, "error": "客户端已断开"}, status_code=499)
        finally:
            if acquired:
                lock.release()
            with waiters_lock:
                state["waiters"] -= 1

        return Response(content=wav_bytes, media_type="audio/wav")

    return app
