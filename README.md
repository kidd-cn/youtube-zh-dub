# YouTube 中文配音（英 → 中）· M2

一个 Manifest V3 Chrome 扩展：在桌面 Chrome 打开 `youtube.com/watch` 的英文视频时，用中文语音实时替换原声。个人自用、BYOK（自带智谱 GLM API Key）、纯前端、无后端、无账号、无埋点。

- 需求文档：[docs/PRD.md](docs/PRD.md)
- 技术验证记录：[docs/TECH-NOTES.md](docs/TECH-NOTES.md)

## 功能（M2 新增：Edge TTS 默认音源）

- **Edge TTS 自然音色（默认）**：微软非官方免费接口（`speech.platform.bing.com`，公开 TrustedClientToken，非机密），默认音色晓晓（`zh-CN-XiaoxiaoNeural`）。**自动回退**：任一句 Edge 失败（连接/超时/协议/限流）立即用浏览器内置念同一句，不阻塞播放；首句等待 >3s 同样回退；Edge 整体不可用时保持内置音源，直到在 popup 手动切回。popup 显示当前实际音源与最近一次回退原因。
- **全量中文音色**：从 Edge 服务动态拉取全部中文音色（当前 14 个：普通话 6 + 东北话/陕西话方言 2 + 台湾 3 + 粤语 3），按语种分组展示；每个音色带**试听**按钮；拉取失败用内置静态清单兜底；音色偏好记住。
- **预合成**：当前句播放时后台合成下一句（内存 LRU，键 = 文本+音色+语速，上限 4 条），稳态句间基本无缝；seek / 切原声 / 切音源会丢弃过期预合成；**合成音频从不落盘**。
- **同步播放**：offscreen `<audio>` + MediaSource 流式播放（首包到达即开播），`<prosody rate>` 语速自适应仍受 ≤1.3x 钳制；M1 全部行为（同步/丢句/重同步/联动/降级）保持不变。

## 功能（M1，已在 v0.1.3 验收通过）

- **字幕主路径**：通过 YouTube IOS InnerTube `player` 接口获取元数据与字幕轨道，优先英文人工字幕，其次英文自动字幕；支持旧版 XML、srv3、JSON3 解析；无英文字幕时按设置走 ASR 备用或提示“该视频不支持”。
- **整句翻译与口播**：把相邻字幕合并为完整句子/语义单元并保留时间戳；以视频标题 + 简介前约 600 字为上下文，调用智谱免费文本模型（关闭 thinking）翻译为口语化中文。**免费模型回退链**：优先 `glm-4.7-flash`，遇 429 限流/5xx/超时/模型不可用立即（零等待）换下一个免费模型 `glm-4-flash-250414`；一轮全部失败后短退避再整链重试 2 轮；仍失败给出可读错误并跳过该句，不打断播放。全程只用免费模型，不自动切换付费模型；每个视频记住上次成功的模型，后续句子直接从它开始，避免逐句撞限流。
- **同步排播**：整句朗读；语速自适应且最高约 1.3x；句子过时或滞后超过约 2.5s 时丢弃并重同步；播放器暂停/继续、拖动、倍速、切回原声、广告、连播切换均联动。
- **TTS**：M1 使用浏览器内置 `speechSynthesis` 在 offscreen document 中播放，按中文音色与基础语速设置；`TTSProvider` 抽象已预留 M2 Edge TTS 扩展点。
- **ASR 备用**：无英文字幕且设置开启时，`tabCapture` 捕获标签页音频，16kHz/16-bit WAV 按“最短 3s、最长 10s、≥600ms 静音切段”分段，送智谱 `glm-asr-2512`（`/audio/transcriptions`）识别，再走同一翻译/TTS/排播链路。
- **控制栏按钮**：注入 YouTube 播放器控制栏，4 种状态（灰 = 未开启、转圈 = 准备中、亮 = 播放中、感叹号 = 出错），点击在“中文配音 ↔ 原声”间切换。
- **Popup**：当前模式/状态、当前朗读的中文句子与英文原文、错误记录（含 code / HTTP 状态 / 上游详情）、总开关、切原声开关、API Key（保存回读校验、持久“已保存 Key”状态、一键测试 Key）、音色、基础语速、ASR 备用开关（默认开）、清空翻译缓存、ASR 授权入口。
- **偏好与缓存**：首次手动开启后记住偏好，后续英文视频自动开启；非英文视频不自动开启并提示“非英文视频”；手动切回原声保持原声（sticky）；翻译结果按视频 ID 缓存在本机 IndexedDB，可在 popup 清空。
- **隐私**：API Key 只保存在 `chrome.storage.local`，只发送到 `open.bigmodel.cn`；无后端、无统计、无遥测。

## 环境要求

- macOS 桌面版 Chrome 最新稳定版（`minimum_chrome_version: 116`；开发验证环境为 macOS 27.0.1 + Chrome 158.0.8127.38）。
- Node.js 18+（仅用于运行单元测试/验证脚本；扩展本身**没有构建步骤、没有 npm 依赖**）。

## 安装 / 加载扩展（无需构建）

1. 打开 Chrome：`chrome://extensions/`
2. 右上角开启“开发者模式”。
3. 点击“加载已解压的扩展程序”，选择本仓库根目录（包含 `manifest.json` 的目录）。
4. 打开或刷新 `https://www.youtube.com/watch?v=...` 视频页（安装前已打开的页面需要刷新以注入 content script）。
5. 点击浏览器工具栏的扩展图标打开 popup，在“GLM API Key”填入自己的智谱开放平台 Key 并点“保存”；下方会显示“已保存 Key：是 · 前缀…后缀（长度 N）”，可再点“测试 Key”调用一次 `glm-4.7-flash` 确认 Key 与网络可用。若页面一直提示未读取到 Key，刷新 YouTube 页面后即可；更新扩展代码后请在 `chrome://extensions/` 点一次“重新加载”。

> 仓库中不包含任何真实 API Key；测试只使用 `test-key-not-real` 等占位值。

## 使用说明

- **开启中文配音**：点击播放器控制栏灰色的“译”按钮，或在 popup 打开“中文配音总开关”。首次成功开启后会记住偏好；之后打开英文视频会自动开启。**如果刷新页面后按钮已经变成转圈或“中”，说明已在自动准备/配音中，此时不要再点按钮**（再点会切回原声）；只有灰色“译”才需要点击。
- **切回原声**：再次点击控制栏按钮，或在 popup 打开“切回原声”。手动切回后保持原声，直到再次点回中文配音。
- **Key 保存与诊断**：popup 的“已保存 Key”状态直接来自 `chrome.storage.local` 回读，并同时显示当前页面是否已读取到 Key；下方还会显示“后台服务：已就绪 · vX.Y.Z”并校验 popup 与 service worker 版本一致。若显示“后台服务未就绪/版本不一致”，请在 `chrome://extensions/` 点击“重新加载”本扩展（只刷新页面不够）。保存或修改后 content script 会立刻从存储重新读取（无需刷新，页面未响应时再刷新）。错误记录会显示错误码、HTTP 状态与智谱返回的详情；“测试 Key”会依次尝试免费模型回退链（整体 15 秒上限），并区分两类 429：**模型限流/繁忙**（提示“Key 有效，但免费翻译模型当前限流/繁忙”，附已尝试的回退链结果）与**额度不足/欠费**（提示 Key 有效但需充值）；401/403 则提示检查 Key。
- **字幕模式**：按钮转圈表示正在抓取字幕后首句翻译/合成；第一句开始播放后按钮变亮。popup 显示“字幕 · 人工 / 字幕 · 自动”、当前中文句子及英文原文。
- **ASR 备用**：无英文字幕时自动尝试捕获标签页音频。由于 Chrome `activeTab` 限制，自动捕获可能被拒绝；此时控制栏感叹号、popup 出现“启用 ASR 备用”按钮。点击扩展图标打开 popup 后点该按钮即可授权（每次需要授权的页面按提示操作）。
- **设置**：popup 中可选择**音源**（默认 Edge TTS 自然音色，可切回浏览器内置）、**Edge 音色**（全量中文音色按语种分组，带"试听"按钮）、浏览器中文音色（内置音源时使用）、基础语速（0.5x–1.3x）、ASR 备用开关、清空翻译缓存。视频卡片下方显示**当前实际音源**（如"音源：Edge TTS · zh-CN-XiaoxiaoNeural"或"音源：浏览器内置（Edge 不可用：<原因>，可在此切回 Edge）"）。
- **非英文视频**：控制栏按钮提示“非英文视频”，不自动开启；若强行点击按钮开启，则按无英文字幕处理（走 ASR 或提示不支持）。
- **不支持的页面**：仅 `youtube.com/watch` / `www.youtube.com/watch` 普通点播视频；直播、Shorts、嵌入式播放器、YouTube Music 不在 M1 范围。

## 目录结构

```
manifest.json                     MV3 清单（permissions: storage, tabCapture, offscreen, activeTab）
docs/PRD.md                       产品需求（已冻结）
docs/TECH-NOTES.md                PRD 第 11 节技术验证记录与方案决策
src/shared/constants.js           常量、默认设置、消息类型、状态与模型/接口
src/shared/util.js                纯工具：实体解码、清洗译文、时长估算、错误/哈希等
src/shared/settings.js            chrome.storage.local 设置读写与变更监听
src/shared/captions.js            字幕 XML/srv3/JSON3 解析、清洗、整句合并、语言/轨道选择
src/shared/scheduler.js           确定性排播器（语速自适应、丢句、重同步、暂停/拖动/广告/手动原声）
src/shared/api.js                 智谱翻译/ASR 客户端、提示词、免费模型回退链、重试/退避、错误分类（区分模型限流与额度）
src/shared/asr.js                 PCM16 WAV 编码与 VAD 分段（3s/10s/600ms）
src/shared/tts.js                 TTSProvider 抽象 + BrowserSpeechTTS + DualTTSProvider（Edge→内置逐句回退）
src/shared/edge-tts.js            Edge TTS provider：Sec-MS-GEC v2 令牌、SSML/协议、音色列表与静态兜底清单、预合成
src/background/service-worker.js  翻译/ASR 请求、IndexedDB 缓存、offscreen 生命周期、消息路由、ASR 队列
src/offscreen/offscreen.{html,js} speechSynthesis 播放 + tabCapture 音频采集/分段
src/content/content.{js,css}      页面主流程、控制栏按钮、播放器联动、翻译队列、状态广播
src/popup/popup.{html,css,js}     扩展 popup UI
scripts/verify-youtube-captions.js 真实 YouTube 字幕抓取验证脚本
scripts/verify-chrome-tts.js      Chrome speechSynthesis 无头探测脚本
scripts/verify-edge-tts.js        Edge TTS 实网验证（Sec-MS-GEC v2、音色列表、真实合成与延迟）
scripts/verify-extension-messaging.js Headless Chrome 扩展消息链路验证（PING + TEST_API_KEY 成功/失败）
tests/*.test.js                   Node 内置 test runner 单元测试（100 个用例）
tests/fixtures/                   字幕与翻译响应 fixture
```

### 关键数据流

1. **字幕模式**：content script 调 IOS InnerTube 获取标题/简介/字幕轨道 → 选择英文人工优先、其次自动 → 拉取字幕（默认 XML，失败回退 `fmt=json3`）→ 解析并合并为整句单元 → 排播器驱动，当前句与预取窗口经 service worker 翻译（IndexedDB 缓存 + 免费模型回退链：429 立即换下一免费模型，整链失败短退避重试 2 轮）→ content 通过 service worker 把 TTS 请求发给 offscreen 的 **DualTTSProvider**（M2 默认 Edge TTS：WSS 直连合成 MP3 流式播放，当前句播放时后台预合成下一句；任一句失败立即回退浏览器 `speechSynthesis` 念同一句）→ 播放事件回传 content → 更新状态/静音原视频/按钮。
2. **ASR 备用**：content 请求 service worker 启动捕获 → `chrome.tabCapture.getMediaStreamId`（需要 activeTab 手势时由 popup 获取并转发 `streamId`）→ offscreen `getUserMedia` 捕获标签页音频 → AudioContext + ScriptProcessor 重采样/分段 WAV → service worker 顺序调用 `/audio/transcriptions` → 识别文本回传 content → 追加排播单元 → 走同一翻译/TTS 链路。
3. **原声静音与恢复**：字幕模式在首句 TTS `start` 后静音 `<video>`，暂停/出错/手动切原声/广告/关闭时恢复原声；ASR 模式保持 `<video>` 未静音以便捕获，由 tabCapture 接管标签页音频输出。

## 测试与验证

```bash
# 1) 单元测试（100 个用例：字幕解析/合并、翻译 API 与免费模型回退链/重试/超时、ASR WAV/分段、TTS、Edge TTS（Sec-MS-GEC v2 令牌向量/SSML/帧解析/音色列表与兜底/逐句回退/预合成失效）、排播、30 分钟长跑、20 次暂停/拖动/切原声循环、设置、API Key 清洗/脱敏）
npm test

# 2) 真实网络验证：IOS InnerTube 元数据 + 英文人工/自动字幕 XML/JSON3 可抓取（5 个样本视频）
npm run verify:captions
# 或指定单个视频：
node scripts/verify-youtube-captions.js aircAruvnKk

# 3) 本机 Chrome speechSynthesis 探测（中文音色列表、pause/resume/cancel 状态；需要本机安装 Chrome）
npm run verify:tts
# 可选：CHROME_PATH="/path/to/Chrome" node scripts/verify-chrome-tts.js

# 4) Edge TTS 实网验证（Sec-MS-GEC v2 令牌、14 个中文音色实时拉取、真实合成一条中文句子并打印首包延迟；2026-12-26 实测通过）
npm run verify:edge-tts
# 可选：node scripts/verify-edge-tts.js --voice zh-CN-YunxiNeural --text "你好世界" --save /tmp/sample.mp3

# 5) Headless Chrome 扩展消息链路（PING 版本握手 + TEST_API_KEY 成功/401/404/429/网络失败/超时/缺 Key；不需要真实 Key）
npm run verify:messaging
```

`npm test` 仅覆盖纯逻辑与模拟时钟，**不能**替代真实 YouTube + 真实 GLM Key + 真实扬声器/标签页捕获的手动端到端验收。当前仓库环境没有可用的智谱 API Key，也没有真实音频输出设备，因此真实翻译/ASR 计费调用、真实出声与 `onend` 时长、tabCapture 音频路由需要在桌面 Chrome 中按下面清单手动确认。

## 手动端到端验收清单（对应 PRD §9）

准备：加载扩展，popup 填入有效 GLM Key 并保存；使用 macOS 桌面 Chrome 打开 YouTube 英文视频（建议 `aircAruvnKk`，有英文人工+自动字幕）；DevTools Network 观察请求只到 `www.youtube.com` 与 `open.bigmodel.cn`。

1. **首句速度（§9.1）**：清空缓存后点击控制栏按钮开始，记录到第一句中文出声时间，应 ≤ 2 秒。观察按钮“转圈 → 亮”，popup 出现当前中文句子。
2. **同步与滞后（§9.2）**：连续播放 2–3 分钟，对照 popup 中英文当前句与画面内容；中文应对应当前句子，滞后 ≤ 2 秒且不随时间累积。倍速 1.25x/1.5x、2x 时语速跟随且不超过约 1.3x；拖到新位置会立即停止旧句并从新位置所在句重排。
3. **翻译抽检（§9.3）**：随机抽 20 句，检查无重大语义错误、口语自然、无明显书面腔；人名/品牌保留或通行译名；年份/数字按中文口语读法；无括号/markdown 等不可朗读符号。
4. **30 分钟连续播放（§9.4）**：找 30 分钟以上英文视频连续播放，确认不崩溃、不累积卡顿、内存无异常增长。自动化已有 30 分钟模拟时钟测试通过，但真实播放需手测。
5. **20 次暂停/拖动/切原声（§9.5）**：重复 20 次组合操作（暂停/继续、拖动进度条、按钮或 popup 切原声再切回中文），确认：暂停时朗读暂停、继续时从当前句继续；拖动立即停止旧句并重排；切原声立即停止中文并恢复 YouTube 原声；手动切原声后不会自动切回；再点回中文从当前位置继续。自动化已有 20 轮状态循环测试通过，真实播放器需手测。
6. **边界行为**：
   - 广告：播放广告时自动暂停中文并临时恢复原声；广告结束自动继续中文并重新静音原声。
   - 连播 / 播放列表：切换视频后自动重置，旧视频朗读停止，按偏好自动开启新视频；旧视频缓存不串用。
   - 后台标签页：切到其他标签页后视频与中文语音继续播放。
   - 非英文视频（如 `9bZkp7q19f0`）：不自动开启，控制栏按钮提示“非英文视频”；强行开启时按无字幕处理（ASR 或“该视频不支持”）。
   - 无英文字幕视频 + ASR 开：自动尝试捕获；若控制栏感叹号且 popup 出现“启用 ASR 备用”，点击扩展图标后点该按钮授权，观察分段识别、翻译、中文朗读。
   - 无英文字幕视频 + ASR 关：控制栏感叹号，popup 提示“该视频不支持”。
7. **错误与降级（§8）**：
   - Key 未填或 401：控制栏感叹号，popup 提示填写/检查 Key。先看 popup “已保存 Key”是“是/否”以及“当前页面已读取”，并确认“后台服务：已就绪 · vX.Y.Z”与界面版本一致；点“测试 Key”应显示通过，或显示带 `code`、`HTTP 状态`、智谱详情的失败原因（401/403/404/429/网络失败/15 秒超时）。如果看到“扩展后台服务未响应（code=messaging）”，通常表示扩展代码更新后 service worker 未重载或浏览器休眠了后台，请到 `chrome://extensions/` 重新加载扩展并刷新页面。填入有效 Key 保存后当前页面会自动继续；若刷新后按钮已是转圈/“中”，不要再次点击，否则会切回原声。
   - 网络失败/限流：429 优先零等待切换下一个免费模型（`glm-4.7-flash` → `glm-4-flash-250414`），5xx/超时/模型不可用同样换模型重试；整链失败后短退避再重试 2 轮；仍失败跳过该句并写入 popup 错误记录（错误信息含已尝试的模型链），不中断整条播放。错误提示区分“模型限流/繁忙（稍后再试）”与“额度不足/Key 问题”。
   - TTS 失败：不静默卡住，界面提示，可点击“切回原声”或控制栏按钮回到原声。
   - 字幕抓取失败：按无字幕处理，走 ASR 备用或提示不支持。
   - popup“清空缓存”：清空后缓存计数归零；重新播放会重新请求翻译。
8. **费用（§9.6）**：纯字幕模式只调用免费文本模型回退链（`glm-4.7-flash` / `glm-4-flash-250414`，均免费），费用 0 元；ASR 备用按智谱控制台实际用量核对（PRD 估计约 ≤ 0.3 元/20 分钟视频，1 块钱约可覆盖 66 分钟视频），连续送 ASR 会按分段产生调用费用。
9. **环境（§9.7）**：记录 macOS 版本与 Chrome 稳定版版本；确认控制栏按钮、popup、背景标签、真实有声输出正常。

### M2 手动验收清单（对应 PRD §9.2，需真实 Chrome + 扬声器）

准备：加载扩展并填好 Key；打开英文视频（建议 `aircAruvnKk`）；popup「音源」确认选中「Edge TTS 自然音色（默认）」。

1. **自然音色可听（§9.2.1）**：开启中文配音，确认声音是 Edge TTS 自然音色（明显不同于 M1 的"婷婷/Google 普通话"机械感）；popup「音源」旁显示"当前：Edge"，视频卡片下显示"音源：Edge TTS · zh-CN-XiaoxiaoNeural"。
2. **首句 ≤3s（§9.2.2）**：清空缓存后冷启动，第一句自然音色出声应在 ~3 秒内（实测首包 ≈1.3–1.4s + 合成）；若 Edge 慢于 3s 应听到内置语音接棒且 popup 显示回退原因，不干等。
3. **全量音色 + 试听 + 记住偏好（§9.2.1）**：popup「Edge 音色」应列出约 14 个中文音色（按普通话/台湾/粤语分组，方言有标注）；逐个点「试听」能听到所选音色样例；选一个音色（如云希）→ 播放视频确认生效 → 重启 Chrome 后偏好仍在。
4. **句间无缝（§9.2.3）**：连续播放 2–3 分钟，句间应基本无空隙（预合成命中时下一句直接起播）；对照控制台（DevTools → offscreen 上下文）确认稳态下每个新句不再新建 WebSocket 连接（仅预合成未命中时新建）。
5. **Edge 不可用回退（§9.2.2）**：临时断网（或用防火墙拦 `speech.platform.bing.com`）→ 播放应立即切到内置语音念同一句，popup 显示"音源：浏览器内置（Edge 不可用：<原因>）"且后续句子直接走内置；恢复网络后仍保持内置，直到在 popup 手动切回 Edge。
6. **M1 行为不回归（§9.2.4）**：重跑上面 M1 清单 1–5（首句 ≤2s、滞后 ≤2s 不累积、暂停/拖动/切原声、连播重置、错误降级），全部行为与 M1 一致；ASR 备用模式下 TTS 同样走 Edge/回退链路且不被 tabCapture 回环捕获。

## 已知限制与风险

- **真实 GLM 调用未在开发环境跑通**：仓库环境没有可用 API Key，翻译/ASR 的真实网络链路与计费调用需要 owner 手动验收；单元测试用 mock fetch 验证请求格式、鉴权、重试与解析。
- **Edge TTS 是微软非官方免费接口**：可能随时变更或收紧（历史上 Sec-MS-GEC 已从 v1 换成 v2 算法；`api.msedgeservices.com` 域名当前 403，主用 `speech.platform.bing.com`）。任何失败都会静默回退浏览器内置语音，不阻塞播放；若接口协议再变，需更新 `src/shared/edge-tts.js`（可先跑 `npm run verify:edge-tts` 定位）。本机时钟明显不准会导致令牌 403（按 5 分钟窗口计算），同样表现为回退内置。
- **真实有声 TTS 需手测**：无头 Chrome 能验证音色列表、`speechSynthesis` 可用性及 pause/resume/cancel 状态，但没有真实音频输出，`onend` 时长、真实音质与后台标签页持续播放需在桌面 Chrome 确认。Edge TTS 的 MSE 流式播放与试听按钮同样需要真机确认。部分 Chrome 长句偶发卡顿，offscreen 已加启动/朗读超时看门狗，失败会提示并回退原声。
- **YouTube 接口依赖**：字幕抓取依赖 IOS InnerTube 客户端（`clientVersion 20.03.2`）与 `timedtext` 返回格式；若 YouTube 变更，可能需要更新 `src/content/content.js` 的 `fetchVideoData()` / 解析逻辑。
- **ASR 延迟**：备用模式按 3–10 秒分段 + ASR 往返 + 翻译，天然有数秒滞后，不满足字幕模式 ≤2s 指标；PRD 将其定义为备用路径。ASR 结果按到达时的视频“当前时间”重新锚定，过旧分块排队满时丢弃旧块以保证新鲜。
- **tabCapture 手势限制**：Chrome 要求扩展被用户调用（点击工具栏图标获得 activeTab）才能获取标签页音频流；自动尝试失败后需按 popup 提示点击“启用 ASR 备用”。这是 Chrome 平台限制。tabCapture 捕获时标签页音频会路由给扩展（不直接外放），实现保持视频未静音以采集音频、TTS 放在 offscreen 以避免回环；真实 Chrome 下是否泄露原声/是否回环需手动确认。
- **非英文判定启发式**：有字幕轨道时以“无任何 `en*` 轨道”判定非英文；完全没有字幕轨道时只能按标题/简介是否 CJK 占优给出 `non-en`/`unknown`，英文无字幕视频会走 ASR 备用，而某些无字幕非英文视频可能被当作 `unknown` 自动尝试 ASR。
- **单标签页假设**：offscreen 同时只维护一个活动 TTS/捕获状态，适合个人单视频使用；多标签页同时开启中文配音可能相互竞争。
- **M1 范围**：仅支持普通 `youtube.com/watch` 视频；不支持直播、Shorts、嵌入式播放器、YouTube Music；不叠加中文字幕（仅 popup 显示当前句）；缓存只保存翻译文本，不缓存 TTS 音频；M2 Edge TTS 音色尚未实现。
- **安装后已打开页面**：需要刷新 YouTube 页面以注入 content script；popup 在旧页面无响应时会提示刷新。
- **后台标签页定时器**：Chrome 会降低后台页定时器频率；播放器 `timeupdate` 与 offscreen 承载 TTS 的设计用于保持继续播放，但后台长播的精确同步仍需手动验证。

## 隐私与数据流边界

- API Key 仅通过 popup 保存在 `chrome.storage.local`；不写入页面 DOM，不发送到除 `https://open.bigmodel.cn` 之外的任何服务器。
- 发送到智谱的内容仅为翻译所需的英文字幕整句 + 视频标题/简介节选，或 ASR 分段的 WAV 音频。
- Edge TTS（M2 默认音源）：发送到 `speech.platform.bing.com` 的内容仅为**待朗读的中文译文整句**（公开 TrustedClientToken 鉴权，无账号、无 Key）；合成音频只在内存中短暂保存（预合成 LRU），**从不持久化**；中文音色**列表**（公开元数据）缓存在 `chrome.storage.local` 以便 popup 秒开，可在扩展重载时自然清空。
- 字幕元数据/字幕请求只发往 `youtube.com`；无后端代理、无分析/埋点、无账号同步。
- 翻译缓存保存在扩展自身 IndexedDB（`ytzh-cache` / `translations`），按视频 ID 隔离，可在 popup 一键清空。
- `.gitignore` 已忽略常见依赖/环境文件；仓库不含真实 Key（Edge TTS TrustedClientToken 为 Edge 浏览器"大声朗读"功能的公开令牌，非机密，代码中已注明用途）。
