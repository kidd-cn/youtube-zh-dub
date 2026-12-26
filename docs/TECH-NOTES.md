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
- 保留页面 `ytInitialPlayerResponse` 元数据作为兜底；若未来 YouTube 再变，只需替换 `fetchVideoData()`。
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
