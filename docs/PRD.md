# PRD｜YouTube 英文语音实时译成中文配音（Chrome 插件）

- 版本：v1.3（2026-12-27：M2 扩展为多 Provider BYOK 自然语音：MiniMax / 豆包 / 智谱 GLM-TTS / Azure Speech）
- 负责人：产品经理（产品经理 bot）

## 1. 概述

一个 Chrome 浏览器扩展（Manifest V3）：用户在 YouTube 观看英文视频时，插件把**原声实时替换为中文语音**，听感与画面基本同步；随时可一键切回英文原声。

- 定位：**个人自用、BYOK（用户自备智谱 GLM API Key）、纯前端、无后端、无账号体系**。
- 不改变 YouTube 页面布局，不叠加中文字幕（MVP 只放声音）。

## 2. 核心决策一览

| 维度 | 决策 |
|---|---|
| 播放形态 | 中文语音**替换**原声（播放时静音原视频），提供"切回原声"开关 |
| 同步要求 | 中文语音对应画面当前正在说的内容，允许少量滞后（≤2s），不累积 |
| 英文来源 | **A 字幕驱动为主**（英文人工字幕优先，其次英文自动字幕）；**B 标签页音频流实时识别为备用** |
| 译文来源 | 智谱免费文本模型：优先 `GLM-4.7-Flash`；遇 429 限流/不可用自动回退其他免费文本模型（回退链以智谱开放平台当前可用免费模型为准，2026-12-26 核对官方定价页为 `glm-4.7-flash` → `glm-4-flash-250414`；`GLM-4.5-Flash` 已于 2026-01-30 下线并入 `GLM-4.7-Flash`，GLM-Z1 系列已下线，均不加入回退链），全部不可用时给出可读提示 |
| TTS | Provider 可替换；M1：浏览器内置 `SpeechSynthesis`（免费）；**M2（v1.3）：支持 BYOK 自然语音 Provider：MiniMax、豆包（火山引擎语音合成）、智谱 GLM-TTS、Azure Speech；默认自动按 MiniMax → 豆包 → 智谱 → Azure 选首个凭据完整者，均未配置时浏览器内置；任一 Provider 失败或首音频超过 3 秒，立即用浏览器内置念同一句并进入粘性降级（不自动尝试其他云 Provider），直到用户手动“重试当前视频”或切换音源；popup 显示实际音源与回退原因** |
| ASR 备用 | 智谱 `GLM-ASR-2512`（单次音频 ≤30 秒，需分段送识别），默认开启，可在设置关闭 |
| 费用 | 字幕模式 0 元；ASR 备用约 0.24 元/20 分钟视频 |
| 接口基址 | `https://open.bigmodel.cn/api/paas/v4`（OpenAI SDK 兼容格式） |

## 3. 目标用户与场景

- 用户：owner 本人（个人自用）。
- 场景：在桌面 Chrome 打开 youtube.com 的普通英文视频页（`/watch`），开启插件后以中文语音收听，同时正常看画面；需要时切回原声。

## 4. 产品范围

### 4.1 MVP（M1）范围

- `youtube.com/watch` 普通视频：英文人工字幕优先，其次英文自动字幕。
- 无英文字幕时自动走 ASR 备用（标签页音频 → GLM-ASR-2512）。
- 连播 / 播放列表：切换视频后自动重置并（按偏好）自动开启。
- 播放器控制栏状态按钮 + 扩展 popup（状态、开关、设置）。
- 翻译结果本地缓存（按视频 ID，IndexedDB），可清空。

### 4.2 M2 范围（v1.3，多 Provider 自然语音）

- **多 Provider BYOK 自然语音**：内置 MiniMax、豆包（火山引擎语音合成）、智谱 GLM-TTS、Azure Speech 四个可选 Provider，凭据仅存 `chrome.storage.local`，不得写入日志或仓库。
  - MiniMax：API Key + Group ID；`POST https://api.minimax.io/v1/t2a_v2`（有 Group ID 时带 `?GroupId=`），响应 `data.audio` 为十六进制 MP3。
  - 豆包（火山引擎）：AppID + Access Token（+ Cluster，默认 `volcano_tts`）；`POST https://openspeech.bytedance.com/api/v1/tts`，响应 code=3000 且 `data` 为 Base64 MP3。
  - 智谱 GLM-TTS：智谱 API Key（留空时可复用 GLM 翻译 Key）；`POST https://open.bigmodel.cn/api/paas/v4/audio/speech`，返回 WAV。
  - Azure Speech：Subscription Key + Region（小写字母数字，如 `eastasia`）；`POST https://<region>.tts.speech.microsoft.com/cognitiveservices/v1`，SSML 合成 MP3。
- **选择与优先级**：未手动选择时（`ttsProvider='auto'`）按 MiniMax → 豆包 → 智谱 → Azure 选首个凭据完整的 Provider；均未配置时使用浏览器内置并给出清晰提示。popup 手动切换 Provider 或音色会持久化并记住；手动选择未配置完整的 Provider 时回退浏览器内置，不自动改用其他 Provider。
- **降级规则**：自然语音合成失败、协议/HTTP/网络错误、首音频等待超过 3 秒或音频开始前播放失败 → 该句立即用浏览器内置语音朗读同一句，并进入粘性降级：后续句子不再尝试任何自然 Provider，直到用户点击“重试当前视频”或手动切换音源/Provider。不自动尝试下一个 Provider。
- **中文音色列表**：MiniMax（`POST /v1/get_voice`）与 Azure（`GET /cognitiveservices/voices/list`）优先实时拉取中文音色，失败或未配置时用内置官方清单兜底；豆包/智谱因无公开音色列表 API，使用内置官方中文音色清单。按语种/类别分组展示，每个 Provider 有合理默认中文音色，每个音色带“试听”按钮（试听失败不触发全局降级）。
- **预合成与不缓存**：当前句播放时后台合成下一句（内存中仅保留一条预合成），seek/cancel/切换 Provider 或音色时丢弃；不缓存合成音频，仅保留 M1 的翻译文本缓存。
- **兼容迁移**：旧的 v1.2 Azure-only 存储迁移安全——旧默认 `ttsProvider:'azure'` 在未包含新 Provider 字段时迁移为 `'auto'`（已配置 Azure 时仍自动选 Azure），手动浏览器选择保持不变，已有 Azure Key/Region/音色不丢失。
- **范围最小化**：M2 只调整自然语音 Provider、设置与降级 UI，不改 M1 其他行为。旧 Edge TTS 已移除（微软端点对 Chrome User-Agent 返回 403；扩展 WebSocket 无法覆盖 UA；Chrome DNR modifyHeaders 不作用于 WebSocket 握手）。

### 4.3 非目标（MVP 不做）

- 直播流（Live）、YouTube Shorts、嵌入式播放器、YouTube Music。
- 双语/中文字幕叠加显示。
- 账号体系、云端同步、后端代理、多人使用、付费/订阅。
- 多语言互译（仅英→中）。

## 5. 核心体验与规则

### 5.1 开启与状态

- **默认不自动开启**：第一次由用户手动点击开启；开启后记住偏好（同步到 `chrome.storage`），之后打开英文视频自动开启。
- 控制栏按钮状态：
  - 灰 = 未开启
  - 转圈 = 准备中（等待/抓取字幕、首句翻译与合成中）
  - 亮 = 中文配音播放中
  - 感叹号 = 出错（错误原因在 popup 中查看）
- 点击控制栏按钮在"中文配音 ↔ 原声"之间切换。

### 5.2 字幕模式（A，主路径）

1. 获取当前视频的英文人工字幕；没有则取英文自动字幕。
2. 将相邻字幕条目**合并为完整句子/语义单元**（避免半句一条导致朗读破碎），每个单元保留起止时间戳。
3. 以视频**标题 + 简介前几百字**作为背景上下文，把英文整句翻译为中文口播文本。所用免费模型返回 429（当前访问量过大/限流）或 5xx/超时/模型不可用时，**立即（零等待）自动回退到下一个免费文本模型**（不拖慢首句 ≤2s）；同一视频内记住上次成功的模型，后续句子直接从它开始；不自动切换到付费模型或付费档位。
4. 通过 TTS 朗读当前时间对应的中文句子，按第 5.4 节规则排播。

### 5.3 ASR 备用模式（B）

- 触发：视频没有可用英文字幕（字幕加载失败或不存在）且设置中 ASR 备用为开。
- 实现：捕获当前标签页音频（`tabCapture`），按 ≤30 秒分段（建议按静音/短段切分以降低延迟）送 `GLM-ASR-2512` 流式识别，再走与字幕模式相同的翻译、TTS、排播链路。
- 用户关闭 ASR 备用时：无字幕视频提示"该视频不支持"。

### 5.4 同步与排播规则（核心）

1. **按整句翻译、整句朗读**，不逐条字幕朗读。自然语音 Provider 模式下当前句播放时后台预合成下一句，保证句间基本无缝。
2. 语速自适应：译文比原时间槽长时，TTS 语速可加快，最高约 1.3x。
3. 仍然追不上，或前一句未念完下一句已开始：**丢弃已过时句子**，直接跳到画面当前对应的句子；滞后超过约 2–3 秒触发重同步。
4. **与播放器联动**：
   - 视频暂停 → 朗读立即暂停/停止；恢复播放 → 从当前句继续。
   - 拖动进度条（seek）→ 立即停止当前朗读，从新位置所在句子重新开始。
   - 视频倍速变化 → TTS 语速跟随调整（仍受上限与重同步规则约束）。
   - 切回原声 → 立即停止中文朗读、恢复 YouTube 原声；再切回中文 → 从当前位置继续。
5. 放置页面内音频输出（如 offscreen document）需保证与视频同步、不产生回音/重音。

### 5.5 翻译规范（最终要念出来）

- 口语化、自然、适合朗读；不要书面语、括号、markdown 等不可朗读符号。
- **宁短勿长**：在语义准确前提下，译文长度尽量不超过原句可朗读时长。
- 使用视频标题 + 简介作为上下文，保证人名、术语前后统一。
- 专有名词：人名、品牌、产品名保留英文或采用通行译名，不硬译。
- 数字/单位：转成中文口语读法（如 "1998 年" → "一九九八年"，"3.5 million" → "三百五十万"）。
- 不添油加醋：不总结、不解释、不省略信息；口误/重复可在翻译时顺带修正。

### 5.6 边界行为

- **广告**：播放广告时自动暂停中文朗读、临时恢复原声；广告结束后自动继续中文配音。
- **连播 / 播放列表 / 切到下一个视频**：自动重置状态，按偏好自动开始；旧视频的朗读与缓存互不干扰。
- **切换浏览器标签页**：视频继续播，中文语音继续，后台标签不中断。
- **非英文视频**（中/日/韩等）：不自动开启；控制栏按钮提示"非英文视频"。若用户强行开启，则按无英文字幕处理（走 ASR 或提示不支持）。
- **字幕尚未加载**：按钮显示"准备中"转圈；加载到英文自动/人工字幕后开始；加载失败按无字幕走 ASR 备用。
- **手动切回原声后**：保持原声，直到用户再次点回中文，**不自动切回**。

## 6. 交互设计

### 6.1 播放器控制栏按钮

- 注入到 YouTube 播放器控制栏（字幕/设置按钮附近）。
- 展示 4 种状态（灰/转圈/亮/感叹号），点击切换"中文配音 ↔ 原声"。

### 6.2 扩展 popup

- 当前视频状态：使用的模式（字幕 / ASR 备用）、当前朗读的中文句子、错误信息记录。
- 总开关、切原声开关。
- 设置区：
  - GLM API Key（仅存 `chrome.storage.local`）
  - 音源与音色选择（M1 为浏览器可用中文语音；M2 支持自动/MiniMax/豆包/智谱/Azure/浏览器内置选择，各 Provider 凭据输入区带清晰标签与帮助，按 Provider 分组展示中文音色并支持试听；显示当前实际音源、解析目标与降级原因）
  - 语速偏好（基础语速）
  - ASR 备用开关（默认开）
  - 清空翻译缓存

### 6.3 中文字幕

- MVP **不显示**中文字幕；仅在 popup 中展示当前朗读的中文句子，便于确认翻译是否正确。

## 7. 技术方案约束

- Manifest V3 Chrome 扩展；建议组件：content script（YouTube 播放器注入/状态与字幕获取/控制）、popup、service worker、offscreen document（音频捕获与 TTS 播放，若需要）。
- 直连智谱开放平台 `https://open.bigmodel.cn/api/paas/v4`：
  - 翻译：chat completions（免费文本模型回退链：`glm-4.7-flash` → `glm-4-flash-250414`，2026-12-26 依据官方定价页核对；全程仅免费模型）
  - TTS：M1 浏览器 `speechSynthesis`（offscreen 承载）；M2 直连 BYOK 自然语音 Provider：
    - MiniMax `https://api.minimax.io/v1/t2a_v2`（+ `/v1/get_voice` 音色列表；`Authorization: Bearer <API Key>`，Group ID 放查询参数）；默认 `Chinese (Mandarin)_Sweet_Lady`，模型 `speech-2.6-hd`，MP3 24kHz。
    - 豆包/火山引擎 `https://openspeech.bytedance.com/api/v1/tts`（`Authorization: Bearer;<Access Token>`，AppID/Cluster 在请求体）；默认 `zh_female_tianmeitaozi_mars_bigtts`，MP3。
    - 智谱 GLM-TTS `https://open.bigmodel.cn/api/paas/v4/audio/speech`（`Authorization: Bearer <zhipuApiKey 或 apiKey>`，模型 `glm-tts`）；默认 `tongtong`，WAV。
    - Azure Speech `https://<region>.tts.speech.microsoft.com/cognitiveservices/v1` 与 `/voices/list`（`Ocp-Apim-Subscription-Key`）；默认 `zh-CN-XiaoxiaoNeural`，MP3。
    - 所有凭据仅存 `chrome.storage.local`；MP3/WAV 音频经 offscreen 播放 pipeline 播放，合成音频只在内存中短暂保留（预合成一条），不持久化。沿用既有 `TTSProvider` 抽象。
  - ASR：`/audio/transcriptions`（`glm-asr-2512`，流式，单次 ≤30s/≤25MB）
- **TTS provider 抽象**：统一接口，支持自动选择与手动选择浏览器内置 / MiniMax / 豆包 / 智谱 / Azure。
- 翻译缓存：按视频 ID 存 IndexedDB；设置中可清空。
- 隐私：API Key 仅存本机；无后端、无埋点、不上传除智谱 API 调用所需外的任何数据。

## 8. 异常与降级

| 场景 | 行为 |
|---|---|
| Key 未填 / 401 | 控制栏显示感叹号，popup 提示填写/检查 Key |
| 网络失败 / 限流（429） | 429 立即（零等待）自动切换下一个免费文本模型（5xx/超时/模型不可用同样换模型）；整链仍失败则短退避后自动重试 2 轮；再失败跳过该句并在 popup 记录错误（含已尝试的模型链），不打断看视频。错误提示需区分"模型当前限流/繁忙（稍后再试）"与"额度不足/Key 问题"（429 余额不足按额度问题处理，不换模型重试）；"测试 Key" 遇 429 时说明 Key 有效但免费模型繁忙，并给出已尝试的回退链结果 |
| TTS 播放失败 | 不静默卡住；界面提示，可一键切回原声 |
| 自然语音 Provider 失败（连接/HTTP/协议/超时/限流） | 该句立即回退浏览器内置音色朗读；首音频等待 >3s 或音频开始前失败同样回退，不让用户干等；进入粘性降级：后续句子直接走浏览器内置，不自动尝试其他云 Provider；popup 显示实际音源与最近一次回退原因，直到用户点“重试当前视频”或切换音源/Provider |
| 未配置任何自然语音 Provider | 使用浏览器内置语音，popup 明确提示尚未配置；不影响 M1 字幕/ASR 流程 |
| 无英文字幕且 ASR 关闭 | 提示"该视频不支持" |
| 字幕抓取失败 | 按无字幕处理，走 ASR 备用 |

## 9. 验收标准

### 9.1 M1（已通过，2026-12-26）

1. 字幕模式：点开到第一句中文出声 **≤ 2 秒**。
2. 全程中文语音对应当前画面句子，**滞后 ≤ 2 秒且不累积**。
3. 翻译抽检 20 句：无重大语义错误，口语自然、无明显书面腔。
4. 连续播放 **30 分钟**不崩、不累积卡顿。
5. 反复暂停 / 拖动 / 切原声 **20 次**后状态仍正确。
6. 费用：纯字幕模式 **0 元**；ASR 备用约 **≤ 0.3 元/20 分钟视频**。
7. 环境：macOS 桌面版 Chrome 最新稳定版 + youtube.com 桌面版。

### 9.2 M2（多 Provider 自然语音）

1. 四个 Provider（MiniMax / 豆包 / 智谱 / Azure）均可独立填写凭据、保存并校验；凭据标签与帮助清晰，仅存 `chrome.storage.local`；未配置任何 Provider 时使用浏览器内置并给出提示。
2. 自动模式按 MiniMax → 豆包 → 智谱 → Azure 选首个凭据完整者；手动切换 Provider/音色在重开 popup 后仍记住；旧 v1.2 设置在无新字段时安全迁移且不丢 Azure 配置。
3. 每个 Provider 提供中文音色分组列表、合理默认音色与试听按钮；MiniMax/Azure 支持实时拉取且失败用内置官方清单兜底；豆包/智谱使用内置官方中文清单。
4. 自然语音首音频目标 ≤3 秒；首音频 >3s 或任意合成/播放失败时，该句立即回退浏览器内置念同一句，popup 显示实际音源与原因；随后保持降级直到“重试当前视频”或切换 Provider/音源，期间不自动尝试其他云 Provider。
5. 预合成下一句（仅内存，不缓存合成音频，不保留音频文件），稳态句间无明显空隙；M1 全部行为与测试保持通过（同步/联动/降级规则不变）。
6. 每个 Provider 的实时 HTTP 调用需由 owner 使用真实凭据按 README 手工验收清单确认（HTTP 协议与鉴权已按官方文档实现并以 mock 单测覆盖）。

## 10. 里程碑

- **M1**：字幕模式全链路（字幕抓取 → 整句切分 → GLM 翻译 → 浏览器 TTS → 同步/丢句/联动）+ 控制栏按钮 + popup + 设置 + 本地缓存 + ASR 备用模式。
- **M2**：多 Provider BYOK 自然语音（MiniMax / 豆包 / 智谱 GLM-TTS / Azure，自动优先级与手动选择、音色列表与试听、预合成、自动回退浏览器内置与粘性降级、旧设置迁移），范围仅此一项（2026-12-27 owner 确认扩展）。
- **后续版本**：直播、Shorts、双语字幕显示等。

## 11. 风险与开工前技术验证

1. **YouTube 字幕抓取稳定性**：innerTube / timedtext 方案需实测，确认人工/自动字幕与时间戳可获取。
2. **`speechSynthesis` 在后台标签/macOS Chrome 下的可用性**：中文音色是否存在、能否按句排播与中断（pause/cancel 行为）。
3. **排播时序稳定性**：拖动、倍速、丢句/重同步在真实视频中的时序表现。
4. **ASR 备用的分段与延迟**：单次 ≤30s 限制下的分段策略与端到端延迟。
5. **多 Provider 实时 API 差异**：MiniMax 是否仍接受旧版 GroupId 查询参数与默认音色、豆包 V1 HTTP 对所选音色/Cluster 的兼容性、智谱免费/付费 GLM-TTS 权限与音色枚举、Azure 区域/输出格式，需 owner 用真实凭据运行 `npm run verify:tts-providers` 并完成 README 手工验收确认。
