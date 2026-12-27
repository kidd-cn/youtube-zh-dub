# 本地声音克隆 TTS（Qwen3-TTS 本机引擎 + 第五 Provider）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 用户上传约 10 秒参考音频后，配音用本机 Qwen3-TTS 克隆音色合成，全链路免费、离线，作为扩展第五个可选 Provider。

**Architecture:** 新增仓库内 `local-service/` Python 服务（FastAPI + qwen-tts，仅监听 127.0.0.1:8377，`/health` + `/tts`，串行队列，无状态）；扩展侧照现有 BYOK Provider 模式新增 `local`（offscreen 发 fetch，TTSManager 走既有预合成/粘性降级，local 特有伸缩超时与「超时不粘性、网络错误才粘性」语义）。content.js / scheduler.js 不改。

**Tech Stack:** Python 3.12 + qwen-tts 0.1.1 + PyTorch 2.16 (MPS bf16) + FastAPI/uvicorn；扩展为无框架 MV3 classic script；测试 Node 内建 test runner（`npm test`）+ pytest（服务）。

**Spec:** `docs/superpowers/specs/2026-12-27-local-voice-clone-tts-design.md`

## Global Constraints

- 服务仅监听 `127.0.0.1`，默认端口 `8377`；参考音频/文字稿只允许发往 `127.0.0.1`/`localhost`。
- endpoint 白名单正则：`^https?://(127\.0\.0\.1|localhost)(:\d{1,5})?/?$`，净化时去掉尾斜杠，非法则回退默认 `http://127.0.0.1:8377`。
- 参考音频：时长 3–15 秒；`localRefAudio` base64 存储上限 **2,800,000 字符**（超出置空）。
- `/tts` 请求体：`{text (1–1000 字), language (非空 ≤32 字符，扩展固定发 "zh"), ref_audio_b64, ref_text (1–500 字)}`。
- local 合成 deadline：`max(3000, 300×字数 + 1000)` 毫秒，上限 **15000**。
- local 失败语义：timeout 类失败 → 该句回浏览器内置、**不置粘性**；network/http/config → 按既有粘性降级。
- v1 平台仅 **macOS (Apple Silicon)**；服务端/README/popup 文案须说明。
- v1 不透传语速（模型无 speed 参数，已核实）；不持久化任何合成音频；不改 content.js/scheduler.js。
- 依赖锁版本：`qwen-tts==0.1.1`、`torch==2.16.0`、`fastapi==0.168.5`、`uvicorn==0.58.0`、`soundfile==0.14.0`（numpy/transformers 为传递依赖不手写）；Python 3.12 venv。
- host_permissions 用 **无端口** match pattern：`http://127.0.0.1/*`、`http://localhost/*`。
- 测试：扩展侧 `npm test`（node --test，风格照 `tests/multi-tts.test.js`：fake fetchFn + jsonResponse/blobResponse）；服务侧 pytest（FakeEngine 注入，不加载真模型）。
- offscreen.js / service-worker.js / popup.js / popup.html 现状**无单元测试**（chrome 宿主耦合），遵循现状：这两个文件不新增单测，其验证在 Task 7 探针与 Task 8 手动验收。

## Review Focus

按对真实用户伤害可能性排序；每条的钉子测试已放进对应任务。

1. **参考音频是 m4a/mp3 原始字节（非 WAV）直接 POST 到 `/tts`** —— 服务端 soundfile 解码失败必须返回 400 中文报错，进程不能崩。→ Task 1 损坏字节测试。
2. **popup 写入超大/损坏 base64 或非法 endpoint** —— 净化层丢弃并回退默认，绝不能进 `chrome.storage.local`。→ Task 3 净化测试。
3. **服务没在跑（endpoint 不可达）** —— 播放时该句粘性降级浏览器内置、popup 显示「服务未运行」，不得每句重试死端点。→ Task 4 粘性测试 + Task 8 手动验收。
4. **<3s 或 >15s 参考音频上传** —— popup 端校验拒绝并给中文提示，不写库。→ Task 3 `validateLocalRefAudio` 测试 + Task 7 手动确认。
5. **auto 模式下云 Provider 已配置时 local 抢占** —— 优先级必须仍是 MiniMax → 豆包 → 智谱 → Azure → local。→ Task 3 `selectTtsProvider` 测试。

---

### Task 1: 本地服务骨架（app 工厂 + 校验 + 串行队列，FakeEngine 测试）

**Files:**
- Create: `local-service/local_service/__init__.py`（空文件）
- Create: `local-service/local_service/app.py`
- Create: `local-service/tests/test_app.py`
- Create: `local-service/requirements.txt`
- Modify: `.gitignore`（追加 `local-service/.venv/`、`local-service/.models/`、`__pycache__/`、`.pytest_cache/`）

**Interfaces:**
- Consumes: 无（首个任务）。
- Produces:
  - `create_app(engine) -> fastapi.FastAPI`；engine 协议：`engine.ready -> bool`、`engine.synthesize(text: str, language: str, ref_audio_bytes: bytes, ref_text: str) -> bytes`（返回 WAV 字节）。
  - `GET /health` → `{"ok": true, "model_loaded": bool, "engine": "qwen3-tts-1.7b-base"}`。
  - `POST /tts` → WAV 字节 `Response(media_type="audio/wav")`；校验失败 → `400` + `{"ok": false, "error": "<中文>"}`。
  - 模块级常量：`MIN_REF_SEC=3.0, MAX_REF_SEC=15.0, MAX_TEXT_CHARS=1000, MAX_REF_TEXT_CHARS=500, MAX_REF_B64_CHARS=2_800_000, DEFAULT_MODEL_ID="Qwen/Qwen3-TTS-12Hz-1.7B-Base"`。

- [ ] **Step 1: 搭服务测试环境**

```bash
cd local-service && uv venv .venv --python 3.12
uv pip install -p .venv/bin/python -q fastapi==0.168.5 uvicorn==0.58.0 soundfile==0.14.0 numpy pytest httpx
```

（httpx 为 fastapi TestClient 依赖；pytest 为开发依赖，不进 requirements.txt。）

- [ ] **Step 2: 写失败测试 `local-service/tests/test_app.py`**

测试用例（全部用 FakeEngine，不加载真模型；用 soundfile 在 `tmp_path` 生成正弦波 WAV 夹具）：

```python
class FakeEngine:
    def __init__(self, ready=True, delay=0.0):
        self._ready = ready; self.delay = delay
        self.calls = []; self.inflight = 0; self.max_inflight = 0
    @property
    def ready(self): return self._ready
    def synthesize(self, text, language, ref_audio_bytes, ref_text):
        import time, threading
        self.inflight += 1; self.max_inflight = max(self.max_inflight, self.inflight)
        try:
            if self.delay: time.sleep(self.delay)
            self.calls.append({"text": text, "language": language,
                               "ref_len": len(ref_audio_bytes), "ref_text": ref_text})
            return make_wav_bytes(0.5)   # 夹具助手：0.5s 正弦 WAV
        finally:
            self.inflight -= 1
```

断言清单：
1. `GET /health` 返回 `ok:true` 且 `model_loaded` 等于 `engine.ready`。
2. `/tts` 正常路径：合法 body（3s WAV → base64）→ 200、`content-type: audio/wav`、响应字节为 WAV（`b"RIFF"` 开头）；FakeEngine 收到的 `text/language/ref_text` 与请求一致、`ref_len` > 0。
3. 拒绝矩阵（各断言 400 且错误信息为中文）：text 为空 / text > 1000 字 / ref_text 为空 / ref_audio_b64 非法 base64 / 解码后时长 <3s / >15s / ref_audio_b64 超过 2,800,000 字符 / **损坏音频字节**（合法 base64 包裹的 `b"not-audio"`）。
4. 串行：`FakeEngine(delay=0.2)` + 两个并发请求（`httpx` 同步客户端开两线程或 `TestClient` 两次并发调用）→ 断言 `max_inflight == 1`。
5. 加载中：`FakeEngine(ready=False)` → `/health` 仍 200 且 `model_loaded:false`。

- [ ] **Step 3: 运行测试确认失败**

Run: `cd local-service && .venv/bin/python -m pytest tests/test_app.py -v`
Expected: FAIL（`ModuleNotFoundError: local_service.app`）

- [ ] **Step 4: 实现 `local-service/local_service/app.py`**

要点（签名与测试已定，正文实现者写）：
- `create_app(engine)`：`threading.Lock` 包住 `engine.synthesize` 调用实现串行；FastAPI sync def 路由（线程池执行，锁保证不并发进模型）。
- 校验顺序：JSON 解析失败 → 400；字段长度/base64 解码 → 400；`soundfile.info(BytesIO)` 得 `frames/sr` 算时长，越界 → 400；全部通过才进锁调用 engine；engine 抛异常 → 500 + 中文错误。
- `POST /tts` 成功响应 `Response(content=wav_bytes, media_type="audio/wav")`。

- [ ] **Step 5: 运行测试确认全绿**

Run: `cd local-service && .venv/bin/python -m pytest tests/test_app.py -v`
Expected: PASS（全部用例）

- [ ] **Step 6: 写 `local-service/requirements.txt` 并提交**

```
# 仅 macOS (Apple Silicon) v1。CPU/Windows/Linux 不受支持（见仓库设计文档）。
qwen-tts==0.1.1
torch==2.16.0
fastapi==0.168.5
uvicorn==0.58.0
soundfile==0.14.0
```

```bash
git add local-service/ .gitignore
git commit -m "feat: local TTS service skeleton (FastAPI app, validation, serial queue)"
```

---

### Task 2: 真实 QwenEngine + 启动入口 + run.sh + 手动冒烟

**Files:**
- Create: `local-service/local_service/engine.py`
- Create: `local-service/local_service/__main__.py`
- Create: `local-service/run.sh`（可执行）
- Create: `local-service/README.md`

**Interfaces:**
- Consumes: Task 1 的 `create_app` 与 engine 协议。
- Produces:
  - `QwenEngine(model_id=DEFAULT_MODEL_ID, device="mps", dtype="bf16")`：`.ready -> bool`、`.load() -> None`（`from_pretrained(model_id, device_map=device, dtype=torch.bfloat16 if dtype=="bf16" else torch.float32)`，成功置 ready）、`.synthesize(...) -> bytes`。
  - `python -m local_service --port 8377 --host 127.0.0.1 --device mps --dtype bf16`。

- [ ] **Step 1: 实现 `engine.py`**

`synthesize`：`soundfile.read(BytesIO(ref_audio_bytes))` → `(np_array, sr)`；若为立体声取 channel 0，若 `sr ≠ 16000` 线性重采样到 16k（numpy 实现，思路同 `offscreen.js` 的 `resampleLinear`）→ `model.generate_voice_clone(text=text, language=language, ref_audio=(np16k, 16000), ref_text=ref_text)` → `(wavs, sr)` → `soundfile.write(BytesIO, wavs[0], sr, format="WAV", subtype="PCM_16")` → `BytesIO.getvalue()`。`language` 映射：`"zh" → "Chinese"`（其余原样透传）。

- [ ] **Step 2: 实现 `__main__.py`**

argparse（默认值同上）；启动顺序：打印「模型加载中（首次需下载约 4.2GB）」→ `engine.load()` → 打印就绪与端口 → `uvicorn.run(app, host, port, log_level="info")`。模型缓存经环境变量：shell 脚本里设 `HF_HOME`（见 Step 3），Python 侧不改。

- [ ] **Step 3: 写 `run.sh` 与 `README.md`**

`run.sh`：`cd "$(dirname "$0")"`；无 `.venv` 则 `uv venv .venv --python 3.12` 并 `uv pip install -p .venv/bin/python -q -r requirements.txt`；`export HF_HOME="$PWD/.models"`；`exec .venv/bin/python -I -m local_service "$@"`。`chmod +x run.sh`。

`README.md`：一段式说明（用途、macOS AS 限制、首次运行下载 4.2GB、参考音频录制建议：10 秒/安静/自然语速/逐字文字稿、启动命令、端口）。

- [ ] **Step 4: 手动冒烟（真模型，一次性验证）**

```bash
cd local-service && ./run.sh &          # 等待“就绪”日志（首启含下载，最长数分钟）
curl -s http://127.0.0.1:8377/health    # 期望 {"ok":true,"model_loaded":true,...}
B64=$(base64 -i ../youtube/qwen3-tts-spike/audio/ref.wav 2>/dev/null || base64 -i /Users/adder.chia/programs/github/youtube/qwen3-tts-spike/audio/ref.wav)
curl -s -X POST http://127.0.0.1:8377/tts -H 'Content-Type: application/json' \
  -d "{\"text\":\"大家好，欢迎来到今天的频道。\",\"language\":\"zh\",\"ref_audio_b64\":\"$B64\",\"ref_text\":\"你好你好你好你好你好\"}" \
  -o /tmp/local-tts-smoke.wav -w '%{content_type}\n'
ffprobe -v error -show_entries format=duration -of default=noprint_wrappers=1 /tmp/local-tts-smoke.wav
```

Expected: content_type `audio/wav`；duration ≈ 4–8s；`open /tmp/local-tts-smoke.wav` 人耳确认为克隆声。停掉服务（后续任务再起）。

- [ ] **Step 5: 提交**

```bash
git add local-service/
git commit -m "feat: Qwen3-TTS engine, service entrypoint and run script"
```

---

### Task 3: 扩展侧 Provider 注册（constants / settings / multi-tts 注册面）

**Files:**
- Modify: `src/shared/constants.js`（DEFAULT_SETTINGS 约 51–64 行；MESSAGE 约 130–191 行）
- Modify: `src/shared/settings.js`（PROVIDER_VALUES 10 行；sanitizeSettings 12–41 行）
- Modify: `src/shared/multi-tts.js`（PRIORITY 15 行、LABELS 17–24、DEFAULT_VOICES 25–30、STATIC_VOICES 40–82、normalizeTtsSettings 104–128、validateProviderCredentials 130–160、getProviderVoices 578–580）
- Test: `tests/multi-tts.test.js`、`tests/settings.test.js`

**Interfaces:**
- Consumes: 无新依赖。
- Produces（后续任务依赖的确切名字）：
  - settings 新字段：`localEndpoint`（默认 `'http://127.0.0.1:8377'`）、`localRefAudio`（''）、`localRefText`（''）、`localVoiceName`（默认 `'my-voice'`）。
  - `PRIORITY = ['minimax','doubao','zhipu','azure','local']`；`LABELS.local = '本地引擎（我的声音）'`；`LABELS.auto = '自动（MiniMax → 豆包 → 智谱 → Azure → 本地）'`。
  - `STATIC_VOICES.local = [v('my-voice', '我的声音（克隆）', '本地引擎', { default: true })]`；`DEFAULT_VOICES.local = 'my-voice'`。
  - 导出 `validateLocalRefAudio(durationSec, base64Chars) -> { ok: boolean, message: string }`（时长 3–15、字符数 ≤ 2,800,000；中文 message）。
  - MESSAGE 新键：`TTS_LOCAL_HEALTH: 'TTS_LOCAL_HEALTH'`、`OFFSCREEN_TTS_LOCAL_HEALTH: 'OFFSCREEN_TTS_LOCAL_HEALTH'`。
  - endpoint 校验正则（settings.js 与 multi-tts.js 各一份实现或共享）：`/^https?:\/\/(127\.0\.0\.1|localhost)(:\d{1,5})?\/?$/`。

- [ ] **Step 1: 写失败测试（两个测试文件各加一组）**

`tests/multi-tts.test.js` 新增：
1. `selectTtsProvider`：仅 local 配置（`localRefAudio:'a', localRefText:'b'`）→ `'local'`；BASE+local → `'minimax'`（auto 不被 local 抢占）；手动 `ttsProvider:'local'` 且无参考音频 → `'browser'`。
2. `validateProviderCredentials('local', {...})`：缺 refAudio 或 refText → `{ok:false, code:'missing_credentials'}`；endpoint 非法（如 `https://example.com/x`）→ `{ok:false, code:'invalid_config'}`；齐备 → ok。
3. `normalizeTtsSettings`：未填 endpoint → 默认 `'http://127.0.0.1:8377'`；`localEndpoint:'http://127.0.0.1:9000/'` → `'http://127.0.0.1:9000'`（去尾斜杠）；非法 endpoint → 默认；`localRefAudio` 超长 → `''`。
4. `validateLocalRefAudio(2.5, 100)` → 不 ok 且 message 含「秒」；`(16, 100)` → 不 ok；`(10, 100)` → ok；`(10, 3_000_000)` → 不 ok。
5. `getProviderVoices('local', settings)`（无 fetchFn）→ `{ok:true, source:'static'}` 且 voices 恰一条 `name:'my-voice'`。
6. `configuredProviders` 顺序含 local 且在 azure 之后。

`tests/settings.test.js` 新增：
1. `sanitizeSettings` 保留合法 `localEndpoint/localRefAudio/localRefText/localVoiceName`；
2. 非法 endpoint → 回退默认；`ttsProvider:'local'` 合法值不被丢弃；`localRefAudio` 超 2,800,000 字符 → `''`。

- [ ] **Step 2: 运行确认失败**

Run: `npm test`
Expected: 新增用例 FAIL（字段/导出不存在）

- [ ] **Step 3: 实现三个文件的注册面**

- constants.js：`DEFAULT_SETTINGS` 追加四个 local 字段（含注释「v1 仅 macOS AS」）；`MESSAGE` 追加两键。
- settings.js：`PROVIDER_VALUES` 加 `'local'`；字符串清单加四个键；新增 `sanitizeLocalEndpoint(value)`（正则 + 去尾斜杠 + 非法回退默认）；`localRefAudio` 长度上限置空逻辑。
- multi-tts.js：`PRIORITY/LABELS/DEFAULT_VOICES/STATIC_VOICES` 按上；`normalizeTtsSettings` 字符串清单加四键 + endpoint 净化 + `localVoiceName/localEndpoint` 兜底填充；`validateProviderCredentials` 加 `local` 分支（refAudio/refText 非空 + endpoint 合法）；`getProviderVoices` 的 static 直返分支条件改为 `provider === 'doubao' || provider === 'zhipu' || provider === 'local'`；导出 `validateLocalRefAudio`。

- [ ] **Step 4: 运行确认全绿**

Run: `npm test`
Expected: PASS（含原有全部用例不回归）

- [ ] **Step 5: 提交**

```bash
git add src/shared/ tests/
git commit -m "feat: register local voice-clone TTS provider in settings and provider registry"
```

---

### Task 4: synthesizeLocal + 伸缩超时 + local 降级语义

**Files:**
- Modify: `src/shared/multi-tts.js`（synthesize 函数区 342–470 后新增；dispatch 472–493；TTSManager 构造 634–666、`_startNatural` 825–918、`_fallbackToBrowser` 920–947、`prefetch` 969–997、`preview` 1026–1134）
- Test: `tests/multi-tts.test.js`

**Interfaces:**
- Consumes: Task 3 的设置字段/校验；`responseBlob`、`createDeadline`、`wrapFetchError`、`ttsError`（同文件既有）。
- Produces:
  - `synthesizeLocal(settings, payload, deadline, fetchFn) -> Promise<Blob(audio/wav)>`：`POST ${endpoint}/tts`，body `{text, language:'zh', ref_audio_b64: s.localRefAudio, ref_text: s.localRefText}`，`signal: deadline.signal`；非 2xx → `ttsError('http', '本地引擎 HTTP <status>' + detail)`；`responseBlob(r, '本地引擎', 'audio/wav')`。
  - dispatch 分支：`if (provider === 'local') return synthesizeLocal(settings, p, deadline, fetchFn);`（置于 azure 分支之前）。
  - `TTSManager` 构造选项：`localSynthMsPerChar=300, localSynthMinMs=3000, localSynthMaxMs=15000`；实例方法内 `localTimeoutMs(text) = min(max, max(min, msPerChar*字数 + 1000))`。
  - `_fallbackToBrowser(provider, reason, sticky = true)`：`sticky:false` 时**不**置 `degraded/degradedProvider`，只保留 `fallbackReason/lastFallbackAt` 记录（供 popup 展示），其余行为不变。

- [ ] **Step 1: 写失败测试**

1. 合成请求形状（照既有 MiniMax 测试样式）：`MT.synthesizeNaturalTts('local', {localEndpoint:'http://127.0.0.1:8377', localRefAudio:'QUJD', localRefText:'你好'}, {text:'测', rate:1.3}, {fetchFn})` → 断言 URL `http://127.0.0.1:8377/tts`、body 三字段、无 Authorization 头、返回 blob.type `audio/wav`。rate **不**进 body（模型无语速参数）。
2. HTTP 500 + detail → `err.code==='http'` 且 message 含「本地引擎」。
3. 超时公式单元测试：导出 `localSynthTimeoutMsFor(text, {msPerChar,minMs,maxMs})`（纯函数，供 Manager 与测试共用）→ `('一二三四五六七'/*7字*/, {300,3000,15000}) === 3100`；`(40字) === 13000`；`(100字) === 15000`；`(1字, {300,3000,15000}) === 3000`。
4. TTSManager timeout 非粘性：`new MT.TTSManager({settings:{ttsProvider:'local', localRefAudio:'QUJD', localRefText:'你好', localEndpoint:'http://127.0.0.1:8377'}, fetchFn: 慢 fetch（sleep 80ms 后返回 wav blob）, localSynthMinMs: 40, AudioCtor: 假 Audio 类（记录实例）, browserTts: 假 browser（记录 speak）})` → `speak({id:'s1',text:'短句'})` → flush 后断言：browser 收到 s1（该句回退）、`getState().degraded === false`、`lastFallbackReason` 非空；随后 `speak({id:'s2',...})` 仍走 fetchFn（不粘性，再试 local）。
5. TTSManager network 错误粘性：fetchFn reject `new TypeError('Failed to fetch')` → flush 后 `getState().degraded === true`；`speak({id:'s3'})` **不**再调 fetchFn（直接 browser）。
6. prefetch 用伸缩超时：同 Manager 配置（minMs:40）+ fetchFn sleep 80ms 返回 wav → `prefetch({text:'短句'})` 返回的 promise resolve 出非 null blob（不被 3s 默认误杀此场景下改用：fetchFn sleep 60ms、minMs 40 → record.error === ''，blob 为 null 与否均可，关键是**没有**置 degraded）。简化断言：prefetch 后 `getState().degraded === false`。

（假 Audio 类：`class FakeAudio { constructor(url){ this.url=url; } play(){ return Promise.resolve(); } }`，Manager 的 `createObjectUrl` 选项传 `(blob)=>'blob:fake'`。）

- [ ] **Step 2: 运行确认失败**

Run: `npm test`
Expected: FAIL

- [ ] **Step 3: 实现**

- `synthesizeLocal` 与 dispatch 分支（正文签名已定）。
- 纯函数 `localSynthTimeoutMsFor(text, opts)` + Manager 内三处替换：`_startNatural` 的 `timeoutMs`、`prefetch` 的 `timeoutMs`、`preview` 的 `timeoutMs`——均改为 `provider === 'local' ? localSynthTimeoutMsFor(...) : this.firstAudioTimeoutMs`。
- sticky 语义：`_startNatural` 内三处 fail 点分类——watchdog 超时与 post-synth「elapsed > timeoutMs」→ timeout 类；synth catch 里 `err.code === 'timeout'` → timeout 类。timeout 类且 `provider === 'local'` → `this._fallbackToBrowser(providerId, reason, false)`；其余维持默认 sticky。`_fallbackToBrowser` 加第三参 `sticky = true`，`sticky:false` 时跳过 `this.degraded = true; this.degradedProvider = provider;` 两行。

- [ ] **Step 4: 运行确认全绿**

Run: `npm test`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/shared/multi-tts.js tests/multi-tts.test.js
git commit -m "feat: local TTS synthesis with length-scaled timeout and non-sticky timeout fallback"
```

---

### Task 5: 健康检查链路（offscreen + service worker 路由）

**Files:**
- Modify: `src/offscreen/offscreen.js`（消息处理区 258 行起，加 OFFSCREEN_TTS_LOCAL_HEALTH 分支）
- Modify: `src/background/service-worker.js`（TTS 路由区 460–530 附近，加 TTS_LOCAL_HEALTH 路由）

**Interfaces:**
- Consumes: Task 3 的 `MESSAGE.TTS_LOCAL_HEALTH/OFFSCREEN_TTS_LOCAL_HEALTH`、settings `localEndpoint`；SW 既有 `respondAsync`/`sendToOffscreen` 模式。
- Produces: popup 可调 `sendBackground({type: M.TTS_LOCAL_HEALTH, endpoint?})` → 响应 `{ok:true, running:boolean, modelLoaded:boolean, endpoint:string, error?:string}`（`running:false` 是查询成功的结果，不是错误；fetch 异常 → `{ok:true, running:false, error:'<原因>'}`）。timeout 2500ms（AbortController）。

- [ ] **Step 1: offscreen.js 加分支**

照 `OFFSCREEN_GET_PROVIDER_VOICES` 分支形态：`await bootSettingsPromise`；endpoint 取 `ttsManager.settings.localEndpoint`（msg.endpoint 可覆盖）；fetch `${endpoint}/health`；解析 JSON 取 `model_loaded`；任何异常 → `running:false` + 中文 error。`sendResponse` 上述结构。

- [ ] **Step 2: service-worker.js 加路由**

照 `TTS_GET_PROVIDER_VOICES` 路由形态：`respondAsync` + `sendToOffscreen({type: M.OFFSCREEN_TTS_LOCAL_HEALTH, endpoint: message.endpoint})`；错误分支返回 `{ok:false, error: serializeError(err)}`。

- [ ] **Step 3: 回归 + 一致性检查**

Run: `npm test`
Expected: PASS（这两个文件无单测，此步保证无回归；行为验证在 Task 7）

- [ ] **Step 4: 提交**

```bash
git add src/offscreen/offscreen.js src/background/service-worker.js
git commit -m "feat: local TTS health check routed through offscreen (same transport as synthesis)"
```

---

### Task 6: popup 本地区块 + manifest 权限

**Files:**
- Modify: `manifest.json`（host_permissions 14–21 行）
- Modify: `src/popup/popup.html`（音源 radiogroup 94–101 行；Azure 区块后 199 行附近插本地区块；script 列表 261–265 行）
- Modify: `src/popup/popup.js`（PROVIDER_LABELS 19–25、VOICE_FIELDS 26–43、renderProviderConfigStatus 183–224、renderSettings 225–247、bindEvents 630 起、saveProviderCredentials 734 起）

**Interfaces:**
- Consumes: Task 3/4/5 的全部 Produces；`Y.encodeWavPcm16(samples, 16000)`（`src/shared/asr.js` 既有）；`Y.validateLocalRefAudio`。
- Produces: DOM id（popup.html/popup.js/测试均按此）：`provider-local`（radio, value `local`）、`local-field`（区块）、`input-local-endpoint`、`input-local-ref`（file, accept=`audio/*`）、`textarea-local-reftext`、`select-local-voice`、`btn-preview-local`、`local-config-status`、`local-health-status`、`local-ref-note`（上传结果提示行）。

- [ ] **Step 1: manifest.json**

`host_permissions` 追加 `"http://127.0.0.1/*"`、`"http://localhost/*"`（无端口，match pattern 限制）。

- [ ] **Step 2: popup.html**

1. 音源 radiogroup：`browser` 前插 `<label class="radio"><input type="radio" name="tts-provider" id="provider-local" value="local"> <span>本地引擎（我的声音 · 克隆）</span></label>`；auto 行文案改为「自动（按优先级选首个已配置：MiniMax → 豆包 → 智谱 → Azure → 本地）」。
2. Azure 区块后插本地区块（照 provider-block 结构）：标题「本地引擎（我的声音）」+ `local-config-status`；endpoint 输入（label「服务地址（默认 http://127.0.0.1:8377）」）；参考音频 file 输入 + `local-ref-note`；文字稿 textarea（placeholder「参考音频的逐字文字稿」）；音色行：`select-local-voice` + `btn-preview-local` 试听；`local-health-status` 状态行；field-hint 固定指引：「录制约 10 秒安静环境自然说话 + 逐字文字稿；3–15 秒；仅发送至本机 127.0.0.1。需先运行仓库 local-service/（v1 仅 macOS）。」
3. script 列表在 settings.js 后加 `<script src="../shared/asr.js"></script>`（为 encodeWavPcm16）。

- [ ] **Step 3: popup.js**

1. `PROVIDER_LABELS.local = '本地引擎'`；`VOICE_FIELDS.local = { provider:'local', select:'select-local-voice', previewBtn:'btn-preview-local', hint:null, setting:'localVoiceName', defaultVoice:'my-voice' }`。
2. `renderProviderConfigStatus`：local 的状态元素映射 `local-config-status`，配置判定 `settings.localRefAudio && settings.localRefText`。
3. `renderSettings`：回填 endpoint/reftext 两个输入与音色。
4. 上传处理（bindEvents 内）：file change → 读 ArrayBuffer → `AudioContext.decodeAudioData` → `new OfflineAudioContext(1, Math.ceil(buffer.duration*16000), 16000)` 渲染 → `getChannelData(0)` → `Y.encodeWavPcm16(samples, 16000)` → `FileReader.readAsDataURL(Blob)` 剥前缀得 base64 → `Y.validateLocalRefAudio(buffer.duration, base64.length)` 不 ok 则 `local-ref-note` 显示错误且**不保存**；ok 则 `saveSettings({localRefAudio: base64, localRefText: textarea 值或已存值})` 并显示「已保存（X.X 秒）」。
5. `saveProviderCredentials('local')`：保存 `localEndpoint` + `localRefText`（不动 refAudio）；清空 refAudio 的入口：file 输入旁「清除」按钮（新 id `btn-local-clear` → `saveSettings({localRefAudio:'', localRefText:''})`）。
6. 健康状态（pollProviderState 旁）：打开 popup 与每次保存后 `sendBackground({type:M.TTS_LOCAL_HEALTH})` → `local-health-status` 三态文案：「服务运行中 · 模型已加载」/「服务运行中 · 模型加载中（首次需数分钟）」/「服务未运行：请在仓库 local-service/ 目录运行 ./run.sh」。

- [ ] **Step 4: 回归**

Run: `npm test`
Expected: PASS（popup 层无单测；行为验证在 Task 7/8）

- [ ] **Step 5: 提交**

```bash
git add manifest.json src/popup/
git commit -m "feat: popup UI for local voice-clone provider (endpoint, reference audio upload, health)"
```

---

### Task 7: PNA 探针 —— GO / NO-GO 门禁（手动）

设计 §9 风险 1 的验证步骤。**此任务是人肉步骤，执行者须报告结果后才能继续 Task 8。**

- [ ] **Step 1: 起服务**

`cd local-service && ./run.sh`（后台），等「就绪」日志；`curl -s http://127.0.0.1:8377/health` 确认 `model_loaded:true`。

- [ ] **Step 2: 加载扩展**

`chrome://extensions` → 重新加载本扩展 → 打开任意 `youtube.com/watch` 英文视频页 → 打开 popup。

- [ ] **Step 3: 验证健康链路（探针本体）**

Expected（GO）: `local-health-status` 显示「服务运行中 · 模型已加载」。
Expected（NO-GO，PNA 拦截特征）: 显示「服务未运行」但 curl 明明可达；SW/offscreen 控制台出现 `Failed to fetch` / `blocked: private network` 类错误。

- [ ] **Step 4: 验证试听**

配置 `localRefAudio/localRefText`（用 Task 2 的 ref.wav + 「你好你好你好你好你好」经 popup 上传）→ 选「本地引擎（我的声音 · 克隆）」→ 点试听。
Expected（GO）: 数秒内听到克隆声。

- [ ] **Step 5: 记录结论**

- **GO** → 在提交信息中注明「PNA probe passed」，继续 Task 8。
- **NO-GO** → **停止执行**：保存控制台错误截图/文本，向用户报告「localhost fetch 被 PNA 拦截，需按设计 §9.1 切换 Native Messaging 传输层（另立计划）」——已完成的 Provider 注册、合成语义、popup 逻辑均不报废，仅换传输层。

---

### Task 8: 端到端手动验收 + README + 版本号

**Files:**
- Modify: `README.md`（M2 表格与安装节后新增 M3 节）
- Modify: `manifest.json:5`（version `0.3.0` → `0.4.0`）
- Modify: `src/popup/popup.html:257`（footer `v0.3.0 M2` → `v0.4.0 M3`）

- [ ] **Step 1: 手动验收（设计 §8，逐条记录通过/失败）**

1. 停掉服务 → popup 不出现新报错噪音；auto/手动选其他 Provider 行为与现在一致；`ttsProvider:'local'` 手动选中但服务未跑 → 播放该句回浏览器内置（粘性）。
2. 起服务 + 已传参考音频 → 手动选本地 → 播放英文视频：首句 ≤3s 出声为克隆声（或明确降级原因显示于 popup）；连续数句句间无明显空隙。
3. 播放中杀掉服务进程 → 当句之后粘性降级浏览器内置，popup 显示原因；重启服务点「重试当前视频」→ 恢复克隆声。
4. 制造慢句（>200 字翻译句或人为 mp3 延迟）→ 超伸缩 deadline 该句回浏览器、**不**粘性（下一句仍试克隆）。
5. 断言参考音频不出本机：popup 开发者工具 Network 仅见 `127.0.0.1` 请求。
6. 旧设置迁移：升级前配置的 Azure/MiniMax 凭据与手动选择在重载后保留。
7. 长参考音频（>15s 文件）上传被拒并提示；<3s 同。

- [ ] **Step 2: 更新 README**

新增「M3：本地声音克隆（Qwen3-TTS，可选）」节：Provider 表加一行（凭据=无 API Key，需本机服务；接口=127.0.0.1:8377 `/tts`；默认音色=我的声音）；安装服务步骤（`cd local-service && ./run.sh`）；参考音频指引；限制清单（v1 仅 macOS AS、无语速调节、不持久化合成音频、参考音频仅发 127.0.0.1）；自动优先级文案与验收清单同步更新；popup 截图位可留空。

- [ ] **Step 3: 版本号**

manifest.json `0.4.0`；popup.html footer `v0.4.0 M3`。

- [ ] **Step 4: 全量回归 + 提交**

Run: `npm test && cd local-service && .venv/bin/python -m pytest tests/ -q`
Expected: 双侧全绿

```bash
git add README.md manifest.json src/popup/popup.html
git commit -m "docs+chore: M3 local voice-clone TTS release (v0.4.0)"
```
