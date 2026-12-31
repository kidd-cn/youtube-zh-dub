"""Task 1：本地服务骨架测试（全部用 FakeEngine，绝不加载真模型）。"""

import base64
import inspect
import json
import re
import threading
import time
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


# ---------------------------------------------------------------------------
# 有界排队 + async /health（热修：防请求风暴占满 anyio 线程池饿死 /health）
# ---------------------------------------------------------------------------

def _start_server(app):
    """在真实 uvicorn（守护线程）里起服务，返回 (server, port)。测试多并发用。"""
    import httpx  # noqa: F401  (占位避免 lint 误报未用——真正用处在测试体内)
    import uvicorn

    config = uvicorn.Config(app, host="127.0.0.1", port=0, log_level="error")
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    for _ in range(100):
        if server.started:
            break
        time.sleep(0.05)
    port = server.servers[0].sockets[0].getsockname()[1]
    return server, port


def test_health_endpoint_is_async():
    """async def：不占线程池——线程池被排队请求占满时 /health 仍能秒回。"""
    app = create_app(FakeEngine())
    for route in app.routes:
        if getattr(route, "path", None) == "/health":
            assert inspect.iscoroutinefunction(route.endpoint), "/health 必须是 async def"
            return
    pytest.fail("未找到 /health 路由")


def test_busy_queue_sheds_503_and_health_stays_alive():
    """队列满（1 合成 + 4 排队）时：第 6 个请求立即 503；/health 仍秒回。"""
    import httpx
    import uvicorn

    engine = FakeEngine(delay=0.6)
    app = create_app(engine)
    server, port = _start_server(app)
    try:
        base = f"http://127.0.0.1:{port}"
        body = json.dumps(valid_body())
        results = []

        def post():
            with httpx.Client(trust_env=False, timeout=15) as client:
                results.append(client.post(base + "/tts", content=body,
                                           headers={"Content-Type": "application/json"}))

        threads = [threading.Thread(target=post) for _ in range(6)]
        for t in threads:
            t.start()
        time.sleep(0.3)  # 1 个进锁合成 + 4 个排队，此时队列已满

        t0 = time.time()
        with httpx.Client(trust_env=False, timeout=5) as client:
            shed = client.post(base + "/tts", content=body,
                               headers={"Content-Type": "application/json"})
            health = client.get(base + "/health")
        elapsed = time.time() - t0

        assert shed.status_code == 503, f"期望 503，实际 {shed.status_code}"
        assert "本地引擎忙" in shed.json()["error"]
        assert elapsed < 0.4, f"忙时拒绝应立即返回，实际耗时 {elapsed:.2f}s"
        assert health.status_code == 200
        assert health.json()["ok"] is True

        for t in threads:
            t.join()
        assert engine.max_inflight == 1
        ok_count = sum(1 for r in results if r.status_code == 200)
        shed_count = sum(1 for r in results if r.status_code == 503)
        # 竞态宽松断言：至少 4 个 200（1 合成 + 3+ 排队），其余 503，无第三种结果
        assert ok_count >= 4
        assert ok_count + shed_count == 6
    finally:
        server.should_exit = True


def test_disconnected_waiter_is_evicted_not_synthesized():
    """占住锁时收到一个立刻断开的排队请求：服务端应驱逐它而不是白烧合成。"""
    import httpx
    import socket

    engine = FakeEngine(delay=0.5)
    app = create_app(engine)
    server, port = _start_server(app)
    try:
        base = f"http://127.0.0.1:{port}"
        body = json.dumps(valid_body())

        a_result = {}

        def post_a():
            try:
                with httpx.Client(trust_env=False, timeout=10) as client:
                    a_result["resp"] = client.post(base + "/tts", content=body,
                                                   headers={"Content-Type": "application/json"})
            except Exception as exc:  # 显式带进断言，防止线程吞栈
                a_result["exc"] = f"{type(exc).__name__}: {exc}"

        ta = threading.Thread(target=post_a)
        ta.start()
        time.sleep(0.15)  # A 已进锁合成（0.5s）

        # 僵尸请求：发完立刻断开连接
        s = socket.create_connection(("127.0.0.1", port))
        req = (
            f"POST /tts HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n"
            f"Content-Type: application/json\r\n"
            f"Content-Length: {len(body.encode('utf-8'))}\r\n"
            f"Connection: close\r\n\r\n{body}"
        )
        s.sendall(req.encode("utf-8"))
        s.close()

        ta.join()
        assert "resp" in a_result, f"A 请求异常：{a_result.get('exc')}"
        time.sleep(1.0)  # 给服务端足够轮询周期驱逐僵尸（无修复时僵尸会在此完成合成）
        assert a_result["resp"].status_code == 200
        assert len(engine.calls) == 1, f"僵尸请求应被驱逐，实际合成了 {len(engine.calls)} 次"
    finally:
        server.should_exit = True


def test_disconnect_during_synthesis_returns_499(monkeypatch):
    """合成期间客户端断开：完成合成后不再发送响应体（499）。"""
    from starlette.requests import Request

    calls = {"n": 0}

    async def fake_is_disconnected(self):
        calls["n"] += 1
        # 第 1 次：等锁前检查（未断开）；第 2 次：进锁后检查（未断开）；
        # 第 3 次：合成完成后检查 → 已断开。
        return calls["n"] >= 3

    monkeypatch.setattr(Request, "is_disconnected", fake_is_disconnected)
    engine = FakeEngine()
    client = TestClient(create_app(engine))
    r = client.post("/tts", json=valid_body())
    assert r.status_code == 499
    assert "断开" in r.json()["error"]
    assert len(engine.calls) == 1
    assert calls["n"] >= 3


# ---------- /ref 引用缓存（P1-3） ----------

def test_ref_upload_returns_hash_and_tts_reuses_ref_id():
    engine, client = make_client()
    b64 = b64_wav(5.0)
    up = client.post("/ref", json={"ref_audio_b64": b64})
    assert up.status_code == 200
    ref_id = up.json()["ref_id"]
    assert re.fullmatch(r"[0-9a-f]{64}", ref_id)
    assert up.json()["bytes"] > 0

    body = valid_body()
    body.pop("ref_audio_b64")
    body["ref_id"] = ref_id
    resp = client.post("/tts", json=body)
    assert resp.status_code == 200
    assert len(engine.calls) == 1
    assert engine.calls[0]["ref_len"] == len(base64.b64decode(b64))

    # 相同内容上传得到相同 ref_id，不无限增长缓存
    up2 = client.post("/ref", json={"ref_audio_b64": b64})
    assert up2.json()["ref_id"] == ref_id


def test_ref_upload_rejects_bad_or_short_audio():
    _, client = make_client()
    assert client.post("/ref", json={}).status_code == 400
    assert client.post("/ref", json={"ref_audio_b64": "!!!"}).status_code == 400
    assert client.post("/ref", json={"ref_audio_b64": b64_wav(1.0)}).status_code == 400


def test_tts_unknown_ref_id_is_rejected_without_engine_call():
    engine, client = make_client()
    body = valid_body()
    body.pop("ref_audio_b64")
    body["ref_id"] = "0" * 64
    resp = client.post("/tts", json=body)
    assert resp.status_code == 400
    assert "参考音频" in resp.json()["error"]
    assert engine.calls == []
