# 本地声音克隆 TTS（Qwen3-TTS 本机引擎 + 可选 Provider）设计

日期：2026-12-27
状态：待审批（spike 已通过）

## 1. 意图与背景

用户希望把扩展的中文配音音源换成**自己克隆的声音**，且**长期免费**。现有四个云 Provider（MiniMax/豆包/智谱/Azure）均无免费克隆能力；纯浏览器 WebGPU 推理（Qwen3-TTS CustomVoice ONNX 移植）只覆盖 9 个内置音色，克隆无公开验证路径。

方案：本机常驻 Python 服务运行 **Qwen/Qwen3-TTS-12Hz-1.7B-Base**（Apache-2.0），扩展新增第五个 Provider「本地引擎（我的声音）」与之通信。

**Spike 已验证（2026-12-27，MacBook Pro M5 / 32GB / macOS 27）**：

- `pip install qwen-tts` + PyTorch 2.16 MPS bf16 稳定运行，无 NaN/乱码；flash-attn 缺失只影响速度警告，走手动 PyTorch 注意力。
- 克隆 API：`model.generate_voice_clone(text, language, ref_audio, ref_text)`，参考音频约 5.2s（内容为重复「你好」）。
- RTF ≈ **0.89–0.94**（31–34 字中文句：7.7s 音频 / 6.9s 合成）；模型冷加载 142s（一次性，服务常驻后无关）。
- 用户已亲耳验收克隆音色（「可以」）。韵律偏平归因于参考音频内容贫乏，正式使用建议 10 秒内容丰富的自然语音。

## 2. 目标

1. 配置本机服务 + 上传约 10 秒参考音频（含逐字文字稿）后，配音使用用户克隆音色。
2. 全链路免费、离线：语音数据不出本机（仅 127.0.0.1）。
3. 与现有 Provider 体系完全同构：BYOK 式配置、试听、粘性降级、自动/手动选择、设置迁移。
4. 未安装本机服务的用户：体验零变化（auto 链自然跳过、popup 不出现报错噪音）。

## 3. 非目标

- 声音设计（VoiceDesign）、多音色 profile 管理、云端克隆 API 接入。
- 流式合成（v1 整句批量返回；现有预合成流水线已可用）。
- MLX 移植、launchd 开机自启、popup 内录音（v1 用文件上传）、英文克隆配音。
- 把本机服务做成对其他用户的一键分发安装包（README 说明手动安装即可）。

## 4. 反目标（违反即失败）

- **持久化任何合成音频**——沿用项目既有规则，只在内存预合成。
- **改变纯前端默认体验**——不装服务时，扩展行为与现在完全一致。
- **参考音频/文字稿离开本机**——除 127.0.0.1 外不得发往任何端点。
- **服务以非 localhost 绑定运行**——仅监听 127.0.0.1。

## 5. 约束

- MV3：CSP 禁远程代码；新增 host permission `http://127.0.0.1:8377/*`。
- 现有管线：句级合成、播当前句预合成下一句、首音频 ≤3s 预算、失败粘性降级浏览器内置、迟到句子宁可不用（LATE_START_MAX_SEC 原则）。
- **v1 平台范围：仅 macOS（Apple Silicon）**。spike 数据（MPS bf16、RTF≈0.9）只在该平台成立；Windows/Linux 仅能 CPU 推理、RTF 大概率 >1，v1 不支持、README 与 popup 文案明确说明（我的判断，依据：用户自用机型为 Mac；未来如需再规划 CPU 档）。
- `chrome.storage.local` 存参考音频（10s WAV 16k mono ≈ 320KB，base64 ≈ 430KB，配额内）。
- 服务单机单实例；GPU 推理串行。

## 6. 方案对比（已定：B′）

| 方案 | 结论 |
|---|---|
| A. 纯浏览器 WebGPU 推理 | 出局：开源家族中仅 CustomVoice 有 WebGPU 移植，克隆无验证路径，自行移植等于研究项目 |
| B′. 本机引擎 + 可选 Provider（**选定**） | 唯一同时满足「克隆 + 免费」；spike 已验证；代价是用户自装本机服务（opt-in，不影响他人） |
| C. 云端克隆 API（CosyVoice 复刻等） | 出局：试用额度制，非长期免费；且语音需上传第三方 |

桥接子选择：**localhost HTTP**（选定，理由：与现有四个 Provider 完全同构，offscreen 已是全部合成请求的发起方，`synthesizeLocal()` 照 `synthesizeAzure()` 模式写即可）vs Native Messaging（备胎，仅在 HTTP 被 PNA 拦截时启用——见 §9 风险 1）。

运行时子选择：**PyTorch 2.16 + MPS + bf16**（选定，官方 `qwen-tts` 包路径现成）vs MLX（无成熟移植，未来再说）。模型规模 **1.7B-Base**（0.6B 留作速度兜底；32GB 内存无压力）。

## 7. 系统设计

### 7.1 本机服务 `local-service/`（仓库内新目录）

- Python 3.12 venv；依赖锁定在 `local-service/requirements.txt`（qwen-tts、torch、fastapi、uvicorn、soundfile）。
- 模型缓存：首次启动经 `HF_HOME=<repo>/local-service/.models` 下载/读取（4.2GB，已验证）。
- 启动即加载模型（142s 一次），随后常驻；提供启动脚本 `local-service/run.sh`（建 venv、装依赖、起服务）。
- 仅监听 `127.0.0.1:8377`（端口可在扩展设置改，服务侧 `--port` 参数）。
- API（JSON in / WAV bytes out）：
  - `GET /health` → `{ok:true, model_loaded:bool, engine:"qwen3-tts-1.7b-base", version}`——扩展用它做「服务在跑吗」检测与凭据完整性判断。
  - `POST /tts` `{text, language:"zh", ref_audio_b64, ref_text}` → `audio/wav`（16k mono 整文件，典型句 <300KB）。
- 服务内部串行队列；忙时排队不拒绝。服务无状态：不存参考音频，每请求随带。
- 参考音频校验：解码后时长 3–15s，重采样 16k mono；`ref_text` 非空校验。

### 7.2 扩展侧第五 Provider `local`

- `constants.js`：`PRIORITY` 在 `browser` 前追加 `'local'`；`DEFAULT_SETTINGS` 增 `localEndpoint:'http://127.0.0.1:8377'`、`localRefAudio:''`（base64）、`localRefText:''`。
- `settings.js`：`PROVIDER_VALUES` + 字符串字段清单 + 净化规则（ref audio base64 上限 2MB；endpoint 仅允许 `http://127.0.0.1[:port]` / `http://localhost[:port]`，防误填远程端点）。
- `multi-tts.js`：
  - `isProviderConfigured('local')` = ref audio 与 ref text 非空（endpoint 有默认值不参与判断）。
  - `synthesizeLocal()`：POST `/tts`，走现有 `deadline`/`wrapFetchError` 基建；响应 WAV 直接入现有播放链（与智谱 WAV 同路）。
  - **超时策略（本 Provider 特有）**：本地合成 RTF≈0.9，长句墙钟时间会超云端 3s 首音频预算；对 `local` 使用按长度伸缩的 deadline（`max(3s, 0.3s×字数 + 1s)`，上限 15s）。
  - **迟到完成规则（本 Provider 特有）**：合成在 deadline 内、但完成时刻已晚于该句可用槽位（超出既有迟到阈值）时，**该句当次回浏览器内置、不置粘性降级**——与项目「宁可不用也不迟到」原则一致：用户听到的是即时正确的浏览器声，而不是拖垮后续句子的迟到克隆声；服务本身没坏，所以不粘性。deadline 超时（真超时）同样**非粘性**（当次回浏览器内置、下一句重试本地），仅网络/HTTP 等非超时错误才置粘性降级。（修订注：此为实现评审 + 用户验收④确认后的修订——原文「真超时仍走粘性降级」会让长句在 RTF≈0.9 下因反复超时被永久流放本地引擎。）
- 音色列表：静态单条「我的声音（克隆）」，复用现有分组列表/试听 UI。
- `manifest.json`：`host_permissions` 增 `http://127.0.0.1/*` 与 `http://localhost/*`（match pattern 不支持端口号——端口只出现在 endpoint URL 里；这意味着放行本机任意端口，属已知且可接受的取舍）。
- **语速（rate）策略**：已核实 `generate_voice_clone` 无 speed/rate 参数（仅 top_k/top_p/temperature/repetition_penalty/max_new_tokens），v1 **不透传语速**：合成后以实际音频时长参与槽位调度，迟到/溢出交给既有迟到与跳句规则；popup 与 README 注明「克隆声暂不支持语速调节」。将来若实际体验需要，再考虑 Web Audio 变速补偿（playbackRate 会变调，需评估）——留作未来项，v1 不做。
- `popup`：新增「本地引擎（我的声音）」区块——endpoint 输入框、「上传参考音频」文件选择（前端转 16k mono WAV base64，上限 15s）、参考文字稿 textarea、试听按钮、服务状态提示（打 `/health`，显示「服务未运行」帮助文案）。
- 自动模式优先级：MiniMax → 豆包 → 智谱 → Azure → **本地** → 浏览器内置；日常用本地者手动选中即可（我的判断：auto 链头部留给云 Provider，避免装了服务的用户意外全量切到克隆声；用户可纠正）。

### 7.3 首句延迟

服务常驻（模型已载）+ 现有预合成 + 字幕可用即提前触发；典型 10–15 字句墙钟 ≈ 2–2.5s，贴 3s 预算可过；首句仍超时的极端情况由粘性降级兜底。流式合成列入未来工作（模型卡称 Base 支持流式）。

## 8. 验收要点（写进计划）

1. 未装服务：auto/手动不出现新噪音，与现状一致；设置持久化正常。
2. 装服务 + 参考音频：试听出声且为克隆音色；播放视频首句 ≤3s 出声（或明确降级原因）；连续播放句间无明显空隙（预合成有效）。
3. 制造失败：停服务/停在第 3 句中途/换超长句——同句回退浏览器内置 + 粘性保持 + 重试恢复。
4. 参考音频/文字稿仅出现在 127.0.0.1 请求中（审查请求目标）。
5. 旧设置迁移：升级后原四 Provider 配置与选择不变。

## 9. 风险与缓解

1. **MV3 Private Network Access 拦截 offscreen → localhost**（未验证，最高风险）：实现第 0 步做一个 10 分钟探针（offscreen fetch `/health`）。被拦则启用备胎 B2（Native Messaging：host manifest 装到 `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/`，SW 中转，音频按 ≤1MB 切片回传）——扩展侧 provider 接口不变，只换传输层。
2. **长句超时**：长度伸缩 deadline（§7.2）+ 预合成 + 粘性降级；未来流式根治。
3. **torch/MPS 版本漂移**：requirements 锁版本；升级另测。
4. **参考音频质量差导致音色不像**：popup 内嵌「好的参考音频」指引（10s、安静、自然语速、逐字文字稿）。

## 10. 留给实现者的空间

- 串行队列实现细节、错误响应结构、`/tts` 参数微调（`top_p` 等透传）。
- WAV 重采样实现选型（torchaudio / librosa / soundfile+ffmpeg）。
- 未来项（不在本次范围）：流式合成、MLX、launchd、popup 录音、多音色 profile、服务安装器打包。
