"""Task 1：本地服务骨架测试（全部用 FakeEngine，绝不加载真模型）。"""

import base64
import re
import threading
import warnings
from io import BytesIO

import numpy as np
import pytest
import soundfile as sf
from starlette.exceptions import StarletteDeprecationWarning

# fastapi TestClient 复用 starlette testclient，导入时会发一条「用 httpx2」弃用提示；
# brief 固定用 httpx，这里屏蔽该条以保持测试输出干净。
warnings.filterwarnings(
    "ignore",
    message=r"Using `httpx` with `starlette\.testclient` is deprecated.*",
    category=StarletteDeprecationWarning,
)

from fastapi.testclient import TestClient  # noqa: E402

from local_service.app import create_app

SR = 16000


# ---------- 夹具助手 ----------

def make_wav_bytes(seconds: float, sr: int = SR) -> bytes:
    """生成 seconds 秒 440Hz 正弦波单声道 WAV（sr 采样率，PCM_16）。"""
    t = np.arange(int(seconds * sr)) / sr
    data = (0.3 * np.sin(2 * np.pi * 440.0 * t)).astype(np.float32)
    buf = BytesIO()
    sf.write(buf, data, sr, format="WAV", subtype="PCM_16")
    return buf.getvalue()


def b64_wav(seconds: float) -> str:
    return base64.b64encode(make_wav_bytes(seconds)).decode("ascii")


class FakeEngine:
    """brief 定义的假引擎：记录调用、统计并发峰值。"""

    def __init__(self, ready=True, delay=0.0):
        self._ready = ready
        self.delay = delay
        self.calls = []
        self.inflight = 0
        self.max_inflight = 0

    @property
    def ready(self):
        return self._ready

    def synthesize(self, text, language, ref_audio_bytes, ref_text):
        self.inflight += 1
        self.max_inflight = max(self.max_inflight, self.inflight)
        try:
            if self.delay:
                import time
                time.sleep(self.delay)
            self.calls.append({"text": text, "language": language,
                               "ref_len": len(ref_audio_bytes), "ref_text": ref_text})
            return make_wav_bytes(0.5)  # 0.5s 正弦 WAV
        finally:
            self.inflight -= 1


class ExplodingEngine(FakeEngine):
    """synthesize 直接抛异常，用于验证 500 兜底。"""

    def synthesize(self, text, language, ref_audio_bytes, ref_text):
        raise RuntimeError("boom")


def valid_body(**overrides):
    body = {
        "text": "你好世界",
        "language": "zh",
        "ref_audio_b64": b64_wav(3.0),
        "ref_text": "你好你好你好",
    }
    body.update(overrides)
    return body


def make_client(engine=None):
    engine = engine if engine is not None else FakeEngine()
    return engine, TestClient(create_app(engine))


def assert_rejected_with_chinese(resp):
    assert resp.status_code == 400, resp.text
    data = resp.json()
    assert data["ok"] is False
    assert re.search(r"[\u4e00-\u9fff]", data["error"]), f"错误信息不是中文: {data['error']!r}"


# ---------- 断言 1：/health ----------

def test_health_ok_and_reports_ready_engine():
    _, client = make_client(FakeEngine(ready=True))
    resp = client.get("/health")
    assert resp.status_code == 200
    data = resp.json()
    assert data["ok"] is True
    assert data["model_loaded"] is True
    assert data["engine"] == "qwen3-tts-1.7b-base"


# ---------- 断言 5：加载中 /health 仍 200 ----------

def test_health_still_200_while_model_loading():
    _, client = make_client(FakeEngine(ready=False))
    resp = client.get("/health")
    assert resp.status_code == 200
    assert resp.json()["model_loaded"] is False


# ---------- 断言 2：/tts 正常路径 ----------

def test_tts_happy_path_returns_wav_and_forwards_fields():
    engine, client = make_client()
    resp = client.post("/tts", json=valid_body())
    assert resp.status_code == 200
    assert resp.headers["content-type"] == "audio/wav"
    assert resp.content.startswith(b"RIFF")
    assert len(engine.calls) == 1
    call = engine.calls[0]
    assert call["text"] == "你好世界"
    assert call["language"] == "zh"
    assert call["ref_text"] == "你好你好你好"
    assert call["ref_len"] > 0


# ---------- 断言 3：拒绝矩阵 ----------

REJECT_CASES = [
    ("text 为空", {"text": ""}),
    ("text 超过 1000 字", {"text": "你" * 1001}),
    ("language 超过 32 字", {"language": "中" * 33}),
    ("ref_text 为空", {"ref_text": ""}),
    ("ref_audio_b64 非法 base64", {"ref_audio_b64": "!!!这不是base64!!!"}),
    ("时长不足 3 秒", {"ref_audio_b64": b64_wav(1.0)}),
    ("时长超过 15 秒", {"ref_audio_b64": b64_wav(16.0)}),
    ("ref_audio_b64 超过 2800000 字符", {"ref_audio_b64": "A" * 2_800_001}),
    ("损坏音频字节", {"ref_audio_b64": base64.b64encode(b"not-audio").decode("ascii")}),
]


@pytest.mark.parametrize("label,overrides", REJECT_CASES, ids=[c[0] for c in REJECT_CASES])
def test_tts_rejects_invalid_request_with_chinese_error(label, overrides):
    engine, client = make_client()
    resp = client.post("/tts", json=valid_body(**overrides))
    assert_rejected_with_chinese(resp)
    assert engine.calls == []  # 校验失败不进引擎


def test_tts_rejects_invalid_json_body_with_chinese_error():
    _, client = make_client()
    resp = client.post("/tts", content=b"{not json",
                       headers={"content-type": "application/json"})
    assert_rejected_with_chinese(resp)


# ---------- 断言 4：串行队列 ----------

def test_tts_serializes_concurrent_requests():
    engine, _ = make_client(FakeEngine(delay=0.2))
    body = valid_body()
    barrier = threading.Barrier(2)
    results = []

    def post():
        barrier.wait()
        results.append(client.post("/tts", json=body))

    with TestClient(create_app(engine)) as client:
        threads = [threading.Thread(target=post) for _ in range(2)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()

    assert all(r.status_code == 200 for r in results)
    assert len(engine.calls) == 2
    assert engine.max_inflight == 1  # 引擎从不并发


# ---------- Step 4 指定行为：engine 抛异常 → 500 + 中文 ----------

def test_tts_engine_failure_returns_500_with_chinese_error():
    _, client = make_client(ExplodingEngine())
    resp = client.post("/tts", json=valid_body())
    assert resp.status_code == 500
    data = resp.json()
    assert data["ok"] is False
    assert re.search(r"[\u4e00-\u9fff]", data["error"]), f"错误信息不是中文: {data['error']!r}"
