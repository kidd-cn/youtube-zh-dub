# YouTube 英文→中文配音

Manifest V3 Chrome 扩展：用字幕（无字幕时可选 GLM ASR）翻译英文 YouTube 视频，并以中文语音替换原声。所有 Key 仅保存在 `chrome.storage.local`；没有后端、账号或埋点。

## M2：多 Provider 自然语音（BYOK）

M2 支持以下自然语音服务，全部由用户自备凭据（BYOK），凭据只保存在本机，不写入代码、日志或仓库；最后一行为 M3 新增的本地声音克隆引擎，不需要任何 API Key（详见下方「M3」节）：

| Provider | 需要填写的凭据 | 接口与鉴权摘要 | 默认音色 | 音频 / 音色列表 |
|---|---|---|---|---|
| **MiniMax** | API Key + Group ID | `POST https://api.minimax.io/v1/t2a_v2`（有 Group ID 时带 `?GroupId=`）；`Authorization: Bearer <API Key>`；模型 `speech-2.6-hd` | `Chinese (Mandarin)_Sweet_Lady` | MP3 24kHz，响应 `data.audio` 为十六进制；音色优先 `POST /v1/get_voice` 实时拉取，失败用内置官方中文清单 |
| **豆包（火山引擎语音合成）** | AppID + Access Token（+ Cluster，默认 `volcano_tts`） | `POST https://openspeech.bytedance.com/api/v1/tts`；`Authorization: Bearer;<Access Token>`；appid/token/cluster 在请求体 | `zh_female_tianmeitaozi_mars_bigtts` | Base64 MP3，响应 `code=3000`；无公开音色列表 API，使用内置 V1 HTTP 兼容官方中文音色清单 |
| **智谱 GLM-TTS** | 智谱 API Key（留空时可复用上方 GLM 翻译 Key） | `POST https://open.bigmodel.cn/api/paas/v4/audio/speech`；`Authorization: Bearer <Key>`；模型 `glm-tts` | `tongtong`（彤彤） | WAV；无公开音色列表 API，使用内置 GLM-TTS 官方音色枚举 |
| **Azure Speech** | Subscription Key + Region（如 `eastasia`） | `POST https://<region>.tts.speech.microsoft.com/cognitiveservices/v1`；`Ocp-Apim-Subscription-Key`，SSML | `zh-CN-XiaoxiaoNeural`（晓晓） | 24kHz MP3；音色优先 `GET /cognitiveservices/voices/list` 实时拉取中文音色，失败用内置清单 |
| **本地引擎（我的声音）** | 无 API Key；需本机运行 `local-service/`，并上传参考音频（3–15 秒）+ 逐字文字稿 | `POST http://127.0.0.1:8377/tts`（默认地址，可在 popup 改为其他 127.0.0.1/localhost 端口）；无鉴权，请求不出本机 | 我的声音（克隆自参考音频） | WAV，本地实时合成；无音色列表（仅克隆音色一种） |

### 选择与降级规则

- **自动模式（默认）**：按 **MiniMax → 豆包 → 智谱 → Azure → 本地** 选择首个配置完整的 Provider（本地引擎的“配置完整”= 已上传参考音频与文字稿，无需 API Key）。全部未配置时使用浏览器内置中文语音，并在 popup 明确提示“尚未配置任何自然语音服务”。
- **手动选择**：popup 可手动选择自动 / MiniMax / 豆包 / 智谱 / Azure / 本地 / 浏览器内置，Provider 与音色偏好持久化并记住。手动选中凭据不完整的 Provider 时回退浏览器内置，不自动改用其他云 Provider。
- **回退与粘性降级**：合成失败、HTTP/协议/网络错误、首音频等待超时（云 Provider 为 3 秒；本地引擎按句长伸缩，见 M3 节）或音频开始前播放失败，该句立即用浏览器内置语音念同一句；随后保持降级（后续句子直接走浏览器内置），直到点击“重试当前视频”或手动切换音源/Provider。不会自动尝试链上的下一个 Provider。本地引擎（M3）另有一点例外：**仅因超时降级时不粘性**——下一句仍会尝试本地引擎；网络/HTTP/协议错误仍按粘性规则处理。
- **预合成不缓存**：当前句播放时在内存中预合成下一句（seek / cancel / 切换音源会丢弃）；不持久化任何合成音频，保留的只有 M1 翻译文本缓存。
- **旧设置迁移**：旧的 Azure-only 设置安全迁移——旧默认 `ttsProvider:'azure'`（无新 Provider 字段）改为 `auto`（已配置 Azure 时仍自动选 Azure），手动浏览器选择不变，Azure Key/Region/音色不丢失。
- **文案与配置**：每个 Provider 的凭据输入框都有清晰标签与帮助；MiniMax/Azure 支持分组中文音色列表、每个 Provider 均可点“试听”验证当前音色；popup 显示当前实际音源、解析目标与最近回退原因。

## M3：本地声音克隆（Qwen3-TTS，可选）

M3 新增可选的本地声音克隆引擎：在本机运行 `local-service/`（FastAPI + Qwen3-TTS），用你自己录制的参考音频克隆音色，配音完全免费、不需要任何 API Key，语音数据不出本机。

- **引擎与性能**：[Qwen/Qwen3-TTS-12Hz-1.7B-Base](https://huggingface.co/Qwen/Qwen3-TTS-12Hz-1.7B-Base)（Apache-2.0）；macOS Apple Silicon 上以 MPS bf16 推理，Mac M5 实测 RTF≈0.9（合成 10 秒音频约需 9 秒）。
- **平台（v1）**：仅 macOS Apple Silicon；Windows / Linux / Intel Mac 不支持。
- **隐私**：参考音频与文字稿只发送到你本机的 `127.0.0.1` / `localhost`，不出本机；合成的音频不持久化（与 M2 相同，仅内存预合成），参考音频本身也只保存在本机 `chrome.storage.local`。

### 启动本地服务

1. 前提：macOS Apple Silicon 电脑，并安装 [uv](https://docs.astral.sh/uv/)；缺少 `.venv` 时 `run.sh` 会自动用它创建 Python 3.12 环境并安装依赖。
2. 启动服务：

   ```sh
   cd local-service && ./run.sh
   ```

3. 首次启动会从 Hugging Face 下载模型权重（1.7B 约 4.2GB），缓存在 `local-service/.models/`（已 gitignore，之后离线可用）。
4. **双档模型**：默认 1.7B（音质优先，语速自然，推荐）。机器繁忙或字幕特别密集时若出现补位/跳句，可切流畅档：`./run.sh --model Qwen/Qwen3-TTS-12Hz-0.6B-Base`（0.6B，约 2.6GB，语速快追得上字幕，音色略逊）。两档切换需重启服务，参考音频无需重新上传。
5. 服务默认监听 `127.0.0.1:8377`，提供 `GET /health` 与 `POST /tts`（返回 `audio/wav`）。popup 的本地引擎区域会显示健康状态；服务地址可在 popup 修改，但仅允许 `127.0.0.1` / `localhost`。播放中 popup 会显示掉句统计行（「跳过 X · 浏览器补位 Y · 重同步 Z」，换视频清零）——跳过/补位偏多说明当前模型跟不上该视频的语速，建议切换档位。
6. 服务端测试：`cd local-service && .venv/bin/python -m pytest tests/ -q`。

### 配置参考音频

1. 录制约 10 秒参考音频：安静环境、自然语速朗读（内容自选，建议中文），并逐字记录文字稿。
2. 在 popup 的「本地引擎（我的声音）」区域上传音频并填写「参考音频文字稿」后保存：音频须为 3–15 秒（<3 秒或 >15 秒会被拒绝），文字稿必须与音频逐字一致——克隆效果高度依赖它。
3. 点「试听」确认效果；本地引擎无音色列表，音色固定为「我的声音」。

### 同传模式（滚动小块·本地引擎专属·实验）

播放模式三选之一（设置视图 → 「播放模式」）。滚动 1-2 句小块流水线 + 投机预热翻译 + 译员式压缩：**首音 ≤3 秒（典型值）、持续落后原声 1-3 秒、句子完整不截断**。

- 原理：字幕轨道开场即全量已知 → 首两块在播放前完成翻译（投机预热），后续块在播放期间滚动预合成（RTF 0.6 < 1 可持续）
- 译员式压缩：每块按窗口预算概括（原声 8 秒 → 中文 ≤24 字），省略修饰、保留主干——听感接近同传译员
- 取舍：密集段落偶发跳句（块超窗时整块让位）；压缩概括为同传固有风格
- 依赖：本地引擎音源 + GLM 翻译（首块预热仍需 API 在线）
### 博客模式（长视频/播客类，本地引擎专属）

设置视图 → 音源区块下方的「博客模式」开关。开启后相邻字幕合并为段落块，**整块翻译+合成+连续播放**：句子完整不截断、不丢句，语速自然。取舍与须知：

- **松同步**：段落内不做逐句对齐（博客/口播类内容无口型诉求）；块间漂移超预算会跳过整段错过的内容
- **开场冷启动静默 ~10-20s**：首块需要翻译 + 合成（既有翻译预取通常可压到下限）
- **仅本地引擎生效**：云 TTS / 浏览器内置下维持逐句模式；需先手动选择「本地引擎」音源
- 播放中 popup 统计行（「跳过 X · 浏览器补位 Y · 重同步 Z」）即本模式健康度：跳过/补位偏多说明该视频语速超出当前模型能力，可切 1.7B 或降低预期
- 翻译使用博客专用指令（忠实全文翻译、不压缩省略），缓存与逐句模式互相独立

### 限制（v1）

- 仅 macOS Apple Silicon；不支持 Windows / Linux / Intel Mac。
- 克隆音色无合成端语速参数（Qwen3-TTS 不提供）；播放端按实际音频时长 ÷ 距下一句开始的真实间隔自适应变速（上限 2.5×，preservesPitch 基本不变调）。开启 overrun 模式（本地引擎播放时自动生效）后，长句不再被下一句中途截断：音频完整播完，错过的字幕句按迟到规则跳过，漂移超过 overrun 硬上限（15 秒）才强制重同步——句子完整优先于逐句同步；popup 的「基础语速」不直接作用于本地引擎（浏览器内置回退语音不受影响）。
- 本地引擎按句长伸缩合成超时（`max(3s, 0.3s×字数 + 1s)`，上限 15 秒）；超时该句当次回退浏览器内置、不置粘性（下一句仍尝试本地引擎），网络/HTTP 等非超时错误才置粘性降级（详见上方「选择与降级规则」）。
- 服务未启动或参考音频未配置时，本地引擎不可用：该句回退浏览器内置语音（降级规则见上方「选择与降级规则」）。
- 单一克隆音色（无多音色选择）；合成的音频不持久化。

## 安装与设置

1. 在 Chrome 打开 `chrome://extensions`，开启开发者模式，点击“加载已解压的扩展程序”，选择本仓库根目录；每次代码更新后点击“重新加载”。
2. 打开任意 `youtube.com/watch` 英文视频，打开扩展 popup。
3. 填写 **GLM API Key**（字幕翻译/ASR 需要，仅存本机 `chrome.storage.local`）。
4. 在“音源”区域按需填写至少一个自然语音 Provider 的凭据并保存（只填你要用的即可；本地引擎不需要凭据，见下方小节）：

### MiniMax

1. 登录 MiniMax 开放平台，创建/查看 **API Key**，在账户/项目信息中复制 **Group ID**。
2. 在 popup 的 MiniMax 区域填写 **API Key** 与 **Group ID**；选择 MiniMax 音源后，音色下拉框会优先实时拉取中文音色（失败自动用内置官方清单兜底）。
3. 默认音色 `Chinese (Mandarin)_Sweet_Lady`，可点击“试听”确认。

### 豆包（火山引擎语音合成）

1. 登录火山引擎语音技术控制台，创建应用后获取 **AppID** 与 **Access Token**；Cluster 默认填 `volcano_tts`（如你的应用使用其他 Cluster 可修改）。
2. 在 popup 的豆包区域填写 **AppID**、**Access Token**、**Cluster** 并保存。
3. 音色下拉框提供内置 V1 HTTP 兼容官方中文音色（默认 `zh_female_tianmeitaozi_mars_bigtts`），可点击“试听”确认。

### 智谱 GLM-TTS

1. 使用智谱开放平台账号获取 **API Key**；如果你已在上方填写 GLM API Key，此处可留空复用该 Key（若单独填写则优先使用）。
2. 在 popup 的智谱区域填写/确认 API Key，保存。
3. 音色下拉框提供 GLM-TTS 官方音色（默认 `tongtong`），可点击“试听”确认。

### Azure Speech

1. 在 Azure Portal 创建 **Speech** 资源（F0 免费层即可），复制 **Key** 与资源 **Region**（例如 `eastasia`，仅允许小写字母和数字）。
2. 在 popup 的 Azure 区域填写 **Azure Speech Subscription Key** 与 **Region**，保存。
3. 音色下拉框会尝试实时拉取 Azure 中文音色（失败用内置清单兜底），默认 `zh-CN-XiaoxiaoNeural`（晓晓），可点击“试听”确认。

### 本地引擎（我的声音，可选）

1. 前提：macOS Apple Silicon。按上方「M3」节启动本地服务（`cd local-service && ./run.sh`，首次启动下载约 4.2GB 模型），popup 本地区域健康状态显示「服务运行中 · 模型已加载」即服务就绪。
2. 在 popup 的本地区域上传 3–15 秒参考音频、逐字填写文字稿并保存；服务地址默认 `http://127.0.0.1:8377`，一般无需修改。
3. 点「试听」确认克隆效果，然后在“音源”下拉选中「本地引擎」或保持「自动」（自动模式下本地排在所有云 Provider 之后）。

5. 保持“自动”或手动选中刚配置的 Provider，确认音色列表/试听正常，然后打开中文配音总开关。

## M2 手工验收清单

先重新加载扩展并刷新 YouTube 页面，打开 popup：

### 通用

1. 四个 Provider 的凭据输入框标签/帮助清晰（MiniMax API Key+Group ID；豆包 AppID+Access Token+Cluster；智谱 API Key 可复用 GLM Key；Azure Key+Region），保存后重开 popup 设置仍在。
2. 清空所有自然语音 Provider 凭据并选择“自动”：应使用浏览器内置语音，popup 提示尚未配置；不影响 M1 字幕/ASR 流程。
3. 仅配置一个 Provider 且选择“自动”：应选中该 Provider；按优先级配置多个（MiniMax → 豆包 → 智谱 → Azure → 本地）时，“自动”应选优先级最高的已配置者。
4. 手动切换到浏览器内置，重开 popup 仍保持浏览器内置；再手动切回某 Provider 仍记住。
5. 每个 Provider 音色列表按语种/类别分组，含合理默认音色；MiniMax/Azure 实时拉取失败时仍有内置中文清单；各 Provider 的“试听”按钮能播放当前音色（试听失败提示错误但不触发全局降级）。
6. 选中某 Provider 后播放英文字幕视频：首句应使用该 Provider 自然音色（目标 ≤3 秒出声），popup 显示实际音源；连续播放数句确认预合成使句间基本无明显空隙。
7. 暂停、拖动进度条、切回原声再切回：与 M1 同步规则一致；不生成任何合成音频缓存文件。
8. 制造失败（例如清空当前 Provider 凭据/填错 Key 后点“重试当前视频”，或断网）：同一句应立即回退浏览器内置，popup 显示原因；下一句继续保持浏览器内置（粘性降级），不会自动尝试另一个云 Provider；恢复配置后点“重试当前视频”或切换音源，应重新使用自然语音。
9. 升级前的旧 Azure-only 设置在重载扩展后仍保留 Azure Key/Region/音色；如之前是默认 Azure 且未配置 Azure，应变为自动/浏览器内置提示。

### 逐 Provider 真实凭据确认

1. **MiniMax**：填好 API Key + Group ID → 音色列表加载（或提示兜底）→ 试听 → 播放视频确认首句自然音色与 popup 音源显示正确。
2. **豆包**：填好 AppID + Access Token + Cluster → 试听 → 播放视频确认首句自然音色与音源显示正确。
3. **智谱 GLM-TTS**：填好/复用 GLM API Key → 试听 → 播放视频确认 WAV 正常播放且音色正确。
4. **Azure**：填好 Key + Region → 音色列表加载（或兜底）→ 试听 → 播放视频确认 MP3 正常播放且音色正确。
5. 对每个 Provider 至少在错误凭据或断网下验证一次“同句回退浏览器内置 + 粘性降级 + 手动重置恢复”。

## M3 手工验收清单（本地引擎，可选）

先 `cd local-service && ./run.sh` 启动服务并上传参考音频，重新加载扩展、刷新 YouTube 页面：

1. 停掉服务：popup 不出现新报错噪音；自动/手动选其他 Provider 行为与 M2 一致；手动选本地但服务未运行时，播放该句回浏览器内置（粘性）。
2. 起服务 + 已传参考音频，手动选本地播放英文视频：首句 ≤3 秒出声为克隆声（或 popup 明确显示降级原因）；连续数句句间无明显空隙。
3. 播放中杀掉服务进程：当句之后粘性降级浏览器内置，popup 显示原因；重启服务后点「重试当前视频」恢复克隆声。
4. 制造慢句（超长句或人为延迟）：超过伸缩超时的当句回浏览器内置，但**不粘性**——下一句仍尝试本地引擎。
5. 断言参考音频不出本机：popup 开发者工具 Network 仅见 `127.0.0.1` 请求。
6. 旧设置迁移：升级前配置的 Azure/MiniMax 凭据与手动选择在重载后保留。
7. 参考音频时长校验：>15 秒与 <3 秒的文件上传均被拒绝并提示。

## 检查

```sh
npm test
node --check src/shared/multi-tts.js
node --check src/shared/settings.js
node --check src/offscreen/offscreen.js
node --check src/background/service-worker.js
node --check src/popup/popup.js
node --check src/content/content.js

# 本地引擎服务端测试（M3；.venv 由 local-service/run.sh 自动创建）
cd local-service && .venv/bin/python -m pytest tests/ -q
```

### 真实 API 验证（env-gated，缺省自动 SKIP）

```sh
# 只运行已设置环境变量的 Provider；不会打印任何凭据
npm run verify:tts-providers

# 例如单独验证某个 Provider：
MINIMAX_API_KEY=... MINIMAX_GROUP_ID=... npm run verify:tts-providers
DOUBAO_APP_ID=... DOUBAO_ACCESS_TOKEN=... npm run verify:tts-providers
ZHIPU_API_KEY=... npm run verify:tts-providers
AZURE_SPEECH_KEY=... AZURE_SPEECH_REGION=eastasia npm run verify:tts-providers

# 兼容旧的 Azure-only 脚本：
AZURE_SPEECH_KEY=... AZURE_SPEECH_REGION=eastasia npm run verify:azure-tts
```

`verify:tts-providers` 只用已设置且完整的凭据调用真实接口；未设置任何凭据时输出清晰的 SKIP 信息并成功退出。真实凭据的协议/音色兼容性差异需 owner 用上述命令与手工清单确认。
