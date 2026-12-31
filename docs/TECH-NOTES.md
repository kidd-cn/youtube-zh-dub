# 技术验证记录（PRD 第 11 节）

- 验证日期：2026-12-26
- 环境：macOS 27.0.1（26A434）、Google Chrome 158.0.8127.38、Node.js v26.5.0
- 验证方式：本机真实网络请求 + 无头 Chrome（CDP）探针 + 真实 MV3 扩展（`Extensions.loadUnpacked`）探针 + 文档核对。没有可用的 GLM API Key，因此智谱接口的真实计费调用与真实有声播放留给 owner 按 README 手动验收。

## 1. YouTube 字幕抓取

### 实测结论

1. **直接读页面 `ytInitialPlayerResponse` 里的 `captions.playerCaptionsTracklistRenderer.captionTracks[].baseUrl` 已经不可靠**：在 Node 与真实 Chrome 页面上下文（带 cookie、同源 `fetch`）请求该 `timedtext` URL，均返回 `HTTP 200`、`content-length: 0`、空响应体。对 `dQw4w9WgXcQ`、`aircAruvnKk`、`M7lc1UVf-VE`、`8aGhZQkoFbQ` 都复现。
2. **InnerTube `player` 接口使用 IOS 客户端可以拿到可用的字幕 URL**：
   - `POST https://www.youtube.com/youtubei/v1/player?key=AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8`
   - Header：`Content-Type: application/json`、`X-YouTube-Client-Name: 5`、`X-YouTube-Client-Version: 20.03.2`
   - Body 的 `context.client`：`clientName: "IOS"`, `clientVersion: "20.03.2"`, `deviceMake: "Apple"`, `deviceModel: "iPhone16,2"`, `osName: "iPhone"`, `osVersion: "18.3.22D60"`, `hl: "en"`, `gl: "US"`。
   - 返回值同时包含 `videoDetails.title`、`videoDetails.shortDescription`、`captions...captionTracks`。
   - 用该 `baseUrl` 直接请求（默认返回旧版 XML `<transcript><text start="4.22" dur="1.18">...</text></transcript>`）即可拿到完整字幕；在 `baseUrl` 后追加 `&fmt=json3` 也能拿到 JSON3（URL 自身没有 `fmt=` 时）。
   - 实测样本（Node 与无头 Chrome 页面内都成功）：

     | videoId | 标题 | captionTracks 摘要 | 英文人工 | 英文自动 | 字幕响应长度 |
     |---|---|---|---|---|---|
     | `aircAruvnKk` | But what is a neural network? | ar,bn,zh,zh-CN,zh-TW,cs,**en**,**en-asr**,... | 30144 字节 | 39159 字节 | 非空 |
     | `dQw4w9WgXcQ` | Rick Astley - Never Gonna Give You Up | **en**,**en-asr**,de-DE,ja,pt-BR,es-419 | 4555 字节 | 3641 字节 | 非空 |
     | `M7lc1UVf-VE` | YouTube Developers Live: Embedded Web Player | **en**,**en-asr** | 39831 字节 | 44524 字节 | 非空 |
     | `8aGhZQkoFbQ` | What the heck is the event loop anyway? | zh-CN,zh-Hant,**en**,**en-asr**,fr,... | 36781 字节 | 52472 字节 | 非空 |
     | `9bZkp7q19f0` | PSY - GANGNAM STYLE(강남스타일) M/V | 仅 `ko-asr` | 无 | 无 | 判定非英文 |

3. **客户端差异**：`ANDROID_VR 1.60.19` 对 `dQw4w9WgXcQ` 可用，但对 `aircAruvnKk` 等返回 `LOGIN_REQUIRED`；`ANDROID`/`IOS 19.45.4` 返回 HTTP 400；`WEB`/`MWEB` 返回 `UNPLAYABLE`；`TVHTML5` 返回 `LOGIN_REQUIRED`。`IOS 20.03.2` 在测试视频上全部 `OK` 且有字幕。
4. **格式**：旧版 XML `<text start dur>`、srv3 `<p t d>`、`json3` 均可解析；实现里三种都支持。旧版 XML 里会出现二次转义的实体（如 `It&amp;#39;s`），需要解码两次。
5. **非英文判定**：`captionTracks` 存在但没有任何 `languageCode` 以 `en` 开头 → 判定非英文（如 `9bZkp7q19f0` 只有 `ko-asr`）。没有音轨语言字段可用（本次 IOS 响应 `videoDetails` 无 `defaultAudioLanguage`）；没有字幕轨道时只能按“未知”处理（英文视频无字幕时交给 ASR 备用），这是已知启发式。

### 选定方案

- 内容脚本（同源 `youtube.com`）调用上述 IOS InnerTube `player` 获取元数据 + 字幕轨道，按 **英文人工字幕（`kind !== 'asr'`）优先，其次英文自动字幕（`kind === 'asr'`）** 选择。
- 拉取字幕优先用 IOS 返回的 `baseUrl`（默认 XML），失败再追加 `&fmt=json3`；仍失败或解析为空则视为“无英文字幕”，按 PRD 走 ASR 备用 / 提示不支持。
- 保留页面 `ytInitialPlayerResponse` 元数据作为兜底；若未来 YouTube 再变，只需替换 `fetchVideoData()`。（已实现：`src/shared/youtube-adapter.js` 提供页面内嵌 JSON 解析兜底 + 一次重试，网络失败与"确实无英文字幕"分开报错）
- 复现脚本：`node scripts/verify-youtube-captions.js [videoId]`（不带参数验证上述样本）。

## 2. `speechSynthesis`（macOS Chrome、后台标签、中断/暂停）

### 实测结论

1. 无头 Chrome 158 中 `speechSynthesis.getVoices()` 返回 **199 个音色**，其中有中文音色：
   - `婷婷`（zh-CN，local，default）
   - `美嘉`（zh-TW，local）
   - `Eddy / Flo / Grandma / Grandpa / Reed / Rocko / Sandy / Shelley (中文（中国大陆）/ 中文（台湾）)`（local，macOS 个性语音）
   - `Google 普通话（中国大陆）`（zh-CN，remote）
   - `Google 粤語（香港）`、`Google 國語（臺灣）`
2. **MV3 offscreen document 中 `speechSynthesis` 可用**：用 `Extensions.loadUnpacked` 加载真实扩展，在 `chrome.offscreen.createDocument({reasons:['AUDIO_PLAYBACK','USER_MEDIA']})` 创建的 offscreen 页面中 `getVoices()` 同样得到 199 个音色，`婷婷` 可选中，`onstart` 正常触发。
3. 状态行为：
   - `speechSynthesis.pause()` 后 `speaking === true && paused === true`；`resume()` 后 `paused === false`。
   - `cancel()` 后 `speaking === false`，旧 utterance 会触发 `onerror {error: 'interrupted'}`；实现必须忽略自己 cancel 引起的 `interrupted` / `canceled`，不能当失败。
   - 无头环境没有真实音频输出设备，短句 `onend` 未在等待窗口内触发（`speaking` 持续为 true），因此**真实出声、onend 时长与后台标签持续播放需要在真实 Chrome 手动验证**。
4. 选择 offscreen 承载 `speechSynthesis` 的原因：
   - 内容脚本的 `speechSynthesis` 在 ASR 模式会被 `tabCapture` 捕获标签页音频，造成“中文朗读被送回 ASR 识别”的回环；offscreen 音频不属于标签页音频，不会被 tabCapture 捕获。
   - offscreen 页面不受标签页可见性/后台节流影响，切到其他标签页时中文语音可继续（预期，真机手动确认）。
   - 后续 M2 Edge TTS 可以在同一 offscreen 内实现同一个 TTS provider 接口，不用改内容脚本。
5. 实现抽象：`src/shared/tts.js` 定义 `TTSProvider` 接口（`speak/pause/resume/cancel/getVoices`）与 `createBrowserSpeechTTS()`；M1 的 offscreen 通过消息代理使用 `BrowserSpeechTTS`（底层 `window.speechSynthesis`）。真实音色由 offscreen 返回的 `getVoices()` 过滤中文音色。

### 已知风险与对策

- Chrome 长 utterance 偶发 >15s 卡顿：按句朗读 + 句长限制（≤12s 合并上限），offscreen 加启动超时/朗读超时看门狗，失败则回传 `error` 让界面提示可切回原声。
- 暂停期间切后台或长暂停：仍使用 `pause/resume`，若 resume 后无进展由看门狗兜底报错。

## 3. 排播时序

- 以确定性模拟验证（`tests/scheduler.test.js`、`tests/longrun.test.js`，`node --test`）：
  - 整句为单位；视频暂停 → TTS `pause`，继续 → `resume`；seek → 立即 `cancel` 并在新位置重排。
  - 译文长于时间槽时自适应加快，**上限 1.3x**（`baseRate * videoRate` 也钳制在 ≤1.3）；仍追不上时，当下一句已经开始或滞后超过 2.5s，取消当前朗读并跳到画面当前句；若当前句已晚于起点 2s 才拿到译文则跳过等待下一句。
  - 翻译失败（免费模型回退链全部尝试后：429 立即换下一免费模型，整链失败短退避再重试 2 轮）跳过该句并记录错误（含已尝试的模型链）；单句失败不中断整条链路。
  - 视频倍速变化后新句按新倍率重算语速（上限 1.3x）。
  - 广告：暂停/恢复朗读（内容侧同时切回原声，广告结束再静音原视频）。
  - 连续播放 30 分钟与 20 次暂停/拖动/切原声模拟测试通过。
- 内容脚本用 `timeupdate` + 250ms `setInterval` 驱动 tick；后台标签页定时器可能被降到 1s，仍能工作但精确度下降，真机需验证后台连播。

## 4. ASR 备用（tabCapture 分段）

### 平台事实（已查官方文档并探测）

- 模型 `glm-asr-2512`，接口 `POST https://open.bigmodel.cn/api/paas/v4/audio/transcriptions`，multipart：`file`（`.wav` / `.mp3`，≤25MB、时长 ≤30s）+ `model` + 可选 `prompt`、`hotwords`、`stream`；非流式返回 JSON `{ text }`。
- **`chrome.tabCapture.getMediaStreamId` 的 activeTab 限制**：用真实扩展在无头 Chrome 验证，未通过扩展 action 调用的页面返回错误：`Extension has not been invoked for the current page (see activeTab permission). Chrome pages cannot be captured.`。因此页面自动开启 ASR 时若没有 toolbar 图标调用授权，可能被 Chrome 拒绝。
  - 实现：内容/后台先自动尝试 `getMediaStreamId`；失败时在 popup 显示“启用 ASR 备用”按钮。用户点扩展图标打开 popup（算调用扩展，获得 activeTab）后点该按钮，popup 直接调用 `chrome.tabCapture.getMediaStreamId({targetTabId})` 并转发 `streamId` 给内容脚本/offscreen。
  - 这是 Chrome 平台约束，无法纯前端绕过；在真实 Chrome + YouTube 的端到端验收里列为必测项。
- **音频分段方案**：offscreen 用 `getUserMedia({audio:{mandatory:{chromeMediaSource:'tab', chromeMediaSourceId}}})` + `AudioContext({sampleRate:16000})` + ScriptProcessor 采集单声道 PCM；客户端重采样到 **16kHz / 16-bit PCM WAV**（32KB/s）。
  - 静音切分：最短 3s 后遇到 ≥600ms 低能量静音切段；最长 10s 强制切段；全静音段丢弃不送识别。10s WAV ≈ 320KB，远小于 25MB 且时长 ≤30s。
  - 延迟：单段最长 10s，加上 ASR 往返与翻译，ASR 模式天然有数秒滞后；不满足字幕模式的 ≤2s 指标，按 PRD 作为备用模式，选择较短分段 + 排队丢弃过旧分块以控制堆积。
- **tabCapture 行为注意**：Chromium 捕获标签页音频时音频会路由给扩展而不直接外放（官方 offscreen 示例需要扩展自己再把流播给用户）。因此 ASR 模式下视频本身不能 `muted=true`（否则采集到静音），实现中保持视频未静音、由 tabCapture 接管；TTS 放在 offscreen 避免被采集。该“原声是否泄露/采集是否非静音”需要真实 Chrome 手动确认（无头探针因 activeTab 限制没能跑到 getUserMedia 成功这一步）。
- 费用：GLM-ASR-2512 按官方定价计费，字幕模式 0 元；分段送 ASR 的用量与视频时长基本成正比，owner 可在智谱控制台核对（PRD 估计约 ≤0.3 元/20 分钟）。

## 5. 平台 API（智谱）核对

- 翻译：`POST https://open.bigmodel.cn/api/paas/v4/chat/completions`，免费文本模型回退链 `glm-4.7-flash` → `glm-4-flash-250414`（2026-12-26 依据官方定价页 `docs.bigmodel.cn/cn/guide/start/pricing.md` 核对：免费文本模型仅此两个；`glm-4.5-flash` 已于 2026-01-30 下线并入 `glm-4.7-flash`，GLM-Z1 系列已下线，均不加入链），OpenAI 兼容 `messages`；GLM-4.7 系列默认开启 Thinking，为降低首句延迟请求里显式带 `"thinking": {"type": "disabled"}`（z1 等内置思考的模型不带该参数）。429 区分模型限流（`code=rate_limit`，换下一免费模型）与额度不足（`code=quota`，不换模型）；service worker 按视频记住上次成功的模型。
- ASR：`glm-asr-2512`（见上）；也支持 `file_base64` 字段，但实现走 multipart `file`（Blob/File）以匹配文档示例。
- 所有请求仅直连 `https://open.bigmodel.cn`；API Key 只放 `chrome.storage.local`，后台 service worker 读取，不注入页面 DOM。

## 6. Edge TTS（M2 默认音源）

> **⚠️ 历史记录（2026-12-30 更新）：Edge TTS / WSS / MSE 流式播放架构已从运行时移除，本节仅保留当年的平台实测结论作参考。**
> 当前实现（v0.4.x）：BYOK 云 TTS（MiniMax / 豆包 / 智谱 GLM-TTS / Azure Speech REST，见 `src/shared/multi-tts.js` 的 `synthesizeAzureTts` 等）+ 本地 Qwen3-TTS 语音克隆引擎（`local-service/`）+ 浏览器 `speechSynthesis` 兜底，均由 offscreen 的 `TTSManager` 按 tab 调度，降级规则沿用 PRD §8（首音频 >3s 粘性回退浏览器内置）。`src/shared/edge-tts.js` 与 `DualTTSProvider` 已删除；`src/shared/azure-tts.js` 已废弃标注（仅供 verify 脚本）。下文 6.2 描述的 MSE 流式播放、Edge 预合成 LRU、Edge 音色列表等均**不再存在**，请勿据此验收。

### 6.1 实测结论（2026-12-26，本机真实网络）

1. **可用端点是 `speech.platform.bing.com`，不是 `api.msedgeservices.com`**：
   - WSS 合成：`wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1?TrustedClientToken=6A5AA1D4EAFF4E9FB37E23D68491D6F4&Sec-MS-GEC=<v2 令牌>&Sec-MS-GEC-Version=2-143.0.3650.75` → **101 握手成功**。实测**任意 `Origin` 都被接受**（含任意 `chrome-extension://<id>` 与无 Origin），也**不需要任何 Cookie**（无需 muid）。这意味着 Chrome 扩展 offscreen document 用自己的 `chrome-extension://` Origin 直连即可。
   - `wss://api.msedgeservices.com/tts/cognitiveservices/websocket/v1` → **403 Forbidden**（三种 Origin 均拒）；`https://api.msedgeservices.com/tts/cognitiveservices/voices/list` → **403**。该域名当前不可用，实现中仅作主端点失败后的备用尝试。
   - 音色列表：`https://speech.platform.bing.com/consumer/speech/synthesize/readaloud/voices/list?trustedclienttoken=...&Sec-MS-GEC=...&Sec-MS-GEC-Version=...` → **200**，共 **309 个音色，其中中文 14 个**：zh-CN 标准 6（晓晓/晓伊/云健/云希/云夏/云扬）+ 方言 2（东北话晓北 `zh-CN-liaoning`、陕西话晓妮 `zh-CN-shaanxi`）+ zh-TW 3（曉臻/曉雨/雲哲）+ zh-HK 粤语 3（曉佳/曉曼/雲龍）。默认音色晓晓 `zh-CN-XiaoxiaoNeural` 在列。
2. **Sec-MS-GEC 现在是 v2 算法，v1 已被服务端拒绝（WSS 握手 403）**。v2 令牌格式为 `<16 位大写 HEX>-<64 位大写 HEX>`，由两部分组成：
   - 输入串 `str = "{ticks}{TrustedClientToken}"`，其中 `ticks = ((unix 秒 + 11644473600) - ((unix 秒 + 11644473600) % 300)) * 1e7`（注意是先 `%300` 向下取整到 5 分钟窗口、再乘 1e7；乘法与格式化使用 IEEE double，与参考实现逐位一致——ticks 约 1.3e17，超出 double 53 位精确整数范围，但 Python/JS 舍入行为相同）。
   - 第一段为对 `str` 的 **CS64** 自定义摘要（由 SHA-256 摘要派生两个奇数 key 后按 14 组系数迭代），第二段为对 `str` 的 **修改版 SHA-256**：初始状态不是标准 IV，而是由"虚拟首块"（14 个零字 + 首 7 字节拆成两个字）经 **第 14 轮常量被替换为 0xC9DC06A7 的 64 轮压缩（且从第 14 轮开始跑，跳过前 14 轮）** 得到的中间态；消息块部分则与标准 SHA-256 完全一致。`Sec-MS-GEC-Version = "2-143.0.3650.75"`（前缀是 **`2-`**）。
   - 本仓库 `src/shared/edge-tts.js` 的 `generateSecMsGec()` 为该算法的 JS 移植，**与参考 edge-tts 客户端（drm.py）在 5 组时间戳（含 0、1e9、5e9、窗口边界小数）上输出逐字节一致**；并用它实测完成了真实合成。`Sec-MS-GEC` 令牌不需要每句不同，同一 5 分钟窗口内恒定。
3. **协议消息格式**（与参考客户端一致）：
   - 连接后先发 `X-Timestamp:<RFC2616 风格日期>\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n{...outputFormat:"audio-24khz-48kbitrate-mono-mp3"...}`，再发 `X-RequestId:<32hex>\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:<日期>Z\r\nPath:ssml\r\n\r\n<speak ...><voice name='...'><prosody pitch='+0Hz' rate='+X%' volume='+0%'>文本</prosody></voice></speak>`。**ssml 消息的 X-Timestamp 带尾缀 `Z`（微软端兼容怪癖，保留）**；语速映射 `rate='+((speed-1)*100)%'`（正值带 `+`），仓库实现钳制在 0.5–1.3x。
   - 响应为文本帧（`Path:turn.start` / `Path:audio.metadata` / `Path:turn.end`）+ 二进制帧；二进制帧布局为 `[2 字节大端头长][头文本（含 Path:audio）][MP3 裸流分块]`；收到 `Path:turn.end` 表示本句合成结束。
   - 实测样本「大家好，欢迎收看本期节目。」（14 字）：**18864 字节 MP3 ≈ 3.1 秒音频（48kbps CBR）**，**首包（第一个 audio 分块）延迟 ≈1.3–1.4 秒**，合成总耗时 ≈1.5 秒（约为实时语速的 2 倍）。复现脚本：`node scripts/verify-edge-tts.js`。
4. **Node 内置 (undici) WebSocket 会被端点拒绝**（握手 403/1006，缺 Edge 风格握手头）；Chrome 扩展页面用的是浏览器自身 WebSocket（自带 Chrome UA + `chrome-extension://` Origin），实测该组合被接受。`scripts/verify-edge-tts.js` 在 Node 侧注入了一个最小 raw-TLS WebSocket 客户端（还原被接受的握手头）来完成验证，扩展运行时代码不依赖它。

### 6.2 实现方案（M2）

- **抽象**：`src/shared/edge-tts.js` 新增 `EdgeSpeechTTS`（实现与 `BrowserSpeechTTS` 相同的 `speak/pause/resume/cancel/getVoices` 接口）；`src/shared/tts.js` 新增 `DualTTSProvider`，offscreen document 通过它把两者组合成"默认 Edge + 失败回退内置"的单一 provider。content script 的排播逻辑不变（仍只发 TTS_SPEAK/PAUSE/RESUME/CANCEL，另新增 TTS_PREFETCH 用于预合成）。
- **重要平台事实：offscreen document 没有 `chrome.storage` API**（实测 `chrome.storage.local` 不可用，会抛"chrome.storage.local 不可用"；offscreen 只有受限的 chrome.* API 面）。因此 TTS 相关设置（音源/音色）不能在 offscreen 里直接读取：**service worker 监听 `chrome.storage.onChanged` 并把变更推送给 offscreen（`OFFSCREEN_APPLY_TTS_SETTINGS`），offscreen 启动时用 `OFFSCREEN_GET_SETTINGS` 向 SW 拉一次**。offscreen.html 因此不加载 settings.js。
- **降级规则（PRD §8，owner 已确认）**：
  - 任一句 Edge 失败（连接失败/连接与首包超时/协议错误/限流）→ 该句**立即**用浏览器内置念同一句，不阻塞播放；事件 id 不变，调度器无感知。
  - **音频开始前**的失败（含首包 >3s）→ 置 `edgeDown` 粘性标记：后续句子直接走内置，直到用户在 popup 手动切回 Edge（或重载扩展/刷新页面使 offscreen 重建）。popup 显示最近一次回退原因。
  - **音频开始后**的失败（流中断）→ 仅该句回退，下一句继续尝试 Edge。
  - 音源偏好存 `chrome.storage.local`（`ttsProvider: 'edge'|'browser'`，默认 edge；`edgeVoiceName` 默认晓晓）；手动切换即持久化。
- **播放**：offscreen `<audio>` + **MediaSource 流式播放**（`audio/mpeg` SourceBuffer，逐块 append，`turn.end` 时 `endOfStream`），首包到达即开播，长句无需等整段合成；MSE 不可用时退回整段 Blob 播放。pause/resume/cancel 映射到 audio 元素；自身 cancel 引发的媒体错误被忽略（与 M1 speechSynthesis 忽略 interrupted 同理）。
- **预合成**：content script 在当前句开播后，把下一句就绪译文按调度器将采用的语速（`computeEffectiveRate` 同参计算）发 `TTS_PREFETCH`；offscreen 的 Edge provider 后台合成完整 MP3 存内存 LRU（键 = 文本+音色+语速，上限 4 条，**不落盘**）。命中缓存的句子直接播放，不再建 WSS 连接。seek/cancel/切换音源/切换 provider 均清空预合成缓存。
- **音色列表**：offscreen 从 bing 端点动态拉取全量并解析为 `{name, locale, localeLabel（中文）, genderLabel, displayName（晓晓等）}`；成功结果缓存（内存 1h + `chrome.storage.local` 7 天）；失败时依次退级 storage 缓存 → **内置静态清单**（上述 14 个音色的完整元数据，2026-12-26 从线上抓取固化）。popup 按语种分组展示，每个音色带"试听"按钮（`TTS_PREVIEW`：打断当前句、播样例句、样例结束后对被打断的句补发 `end` 事件让调度器干净续播）。
- **已知限制与风险**：
  - 非官方免费接口，微软可能随时收紧（历史上已发生 v1→v2 换token 算法）；任何失败都静默回退内置语音，不阻塞看视频，但自然音色会失效，需更新版本修复。
  - 本机时钟偏差大会导致 403（令牌按 5 分钟窗口计算）；未实现自动时钟纠偏（参考客户端有），此时表现为 Edge 不可用并回退内置。
  - 合成音频仅存内存预合成 LRU，**从不持久化**；音色**列表**（公开元数据）持久化在 `chrome.storage.local` 以便 popup 秒开。
  - offscreen 同时只有一条活动朗读 + 一条预合成会话，单视频单人使用假设与 M1 相同。
