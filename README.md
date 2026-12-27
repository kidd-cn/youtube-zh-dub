# YouTube 英文→中文配音

Manifest V3 Chrome 扩展：用字幕（无字幕时可选 GLM ASR）翻译英文 YouTube 视频，并以中文语音替换原声。所有 Key 仅保存在 `chrome.storage.local`；没有后端、账号或埋点。

## M2：多 Provider 自然语音（BYOK）

M2 支持以下自然语音服务，全部由用户自备凭据（BYOK），凭据只保存在本机，不写入代码、日志或仓库：

| Provider | 需要填写的凭据 | 接口与鉴权摘要 | 默认音色 | 音频 / 音色列表 |
|---|---|---|---|---|
| **MiniMax** | API Key + Group ID | `POST https://api.minimax.io/v1/t2a_v2`（有 Group ID 时带 `?GroupId=`）；`Authorization: Bearer <API Key>`；模型 `speech-2.6-hd` | `Chinese (Mandarin)_Sweet_Lady` | MP3 24kHz，响应 `data.audio` 为十六进制；音色优先 `POST /v1/get_voice` 实时拉取，失败用内置官方中文清单 |
| **豆包（火山引擎语音合成）** | AppID + Access Token（+ Cluster，默认 `volcano_tts`） | `POST https://openspeech.bytedance.com/api/v1/tts`；`Authorization: Bearer;<Access Token>`；appid/token/cluster 在请求体 | `zh_female_tianmeitaozi_mars_bigtts` | Base64 MP3，响应 `code=3000`；无公开音色列表 API，使用内置 V1 HTTP 兼容官方中文音色清单 |
| **智谱 GLM-TTS** | 智谱 API Key（留空时可复用上方 GLM 翻译 Key） | `POST https://open.bigmodel.cn/api/paas/v4/audio/speech`；`Authorization: Bearer <Key>`；模型 `glm-tts` | `tongtong`（彤彤） | WAV；无公开音色列表 API，使用内置 GLM-TTS 官方音色枚举 |
| **Azure Speech** | Subscription Key + Region（如 `eastasia`） | `POST https://<region>.tts.speech.microsoft.com/cognitiveservices/v1`；`Ocp-Apim-Subscription-Key`，SSML | `zh-CN-XiaoxiaoNeural`（晓晓） | 24kHz MP3；音色优先 `GET /cognitiveservices/voices/list` 实时拉取中文音色，失败用内置清单 |

### 选择与降级规则

- **自动模式（默认）**：按 **MiniMax → 豆包 → 智谱 → Azure** 选择首个凭据完整的 Provider。全部未配置时使用浏览器内置中文语音，并在 popup 明确提示“尚未配置任何自然语音服务”。
- **手动选择**：popup 可手动选择自动 / MiniMax / 豆包 / 智谱 / Azure / 浏览器内置，Provider 与音色偏好持久化并记住。手动选中凭据不完整的 Provider 时回退浏览器内置，不自动改用其他云 Provider。
- **回退与粘性降级**：合成失败、HTTP/协议/网络错误、首音频等待超过 3 秒或音频开始前播放失败，该句立即用浏览器内置语音念同一句；随后保持降级（后续句子直接走浏览器内置），直到点击“重试当前视频”或手动切换音源/Provider。不会自动尝试链上的下一个 Provider。
- **预合成不缓存**：当前句播放时在内存中预合成下一句（seek / cancel / 切换音源会丢弃）；不持久化任何合成音频，保留的只有 M1 翻译文本缓存。
- **旧设置迁移**：旧的 Azure-only 设置安全迁移——旧默认 `ttsProvider:'azure'`（无新 Provider 字段）改为 `auto`（已配置 Azure 时仍自动选 Azure），手动浏览器选择不变，Azure Key/Region/音色不丢失。
- **文案与配置**：每个 Provider 的凭据输入框都有清晰标签与帮助；MiniMax/Azure 支持分组中文音色列表、每个 Provider 均可点“试听”验证当前音色；popup 显示当前实际音源、解析目标与最近回退原因。

## 安装与设置

1. 在 Chrome 打开 `chrome://extensions`，开启开发者模式，点击“加载已解压的扩展程序”，选择本仓库根目录；每次代码更新后点击“重新加载”。
2. 打开任意 `youtube.com/watch` 英文视频，打开扩展 popup。
3. 填写 **GLM API Key**（字幕翻译/ASR 需要，仅存本机 `chrome.storage.local`）。
4. 在“音源”区域按需填写至少一个自然语音 Provider 的凭据并保存（只填你要用的即可）：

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

5. 保持“自动”或手动选中刚配置的 Provider，确认音色列表/试听正常，然后打开中文配音总开关。

## M2 手工验收清单

先重新加载扩展并刷新 YouTube 页面，打开 popup：

### 通用

1. 四个 Provider 的凭据输入框标签/帮助清晰（MiniMax API Key+Group ID；豆包 AppID+Access Token+Cluster；智谱 API Key 可复用 GLM Key；Azure Key+Region），保存后重开 popup 设置仍在。
2. 清空所有自然语音 Provider 凭据并选择“自动”：应使用浏览器内置语音，popup 提示尚未配置；不影响 M1 字幕/ASR 流程。
3. 仅配置一个 Provider 且选择“自动”：应选中该 Provider；按优先级配置多个（MiniMax → 豆包 → 智谱 → Azure）时，“自动”应选优先级最高的已配置者。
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

## 检查

```sh
npm test
node --check src/shared/multi-tts.js
node --check src/shared/settings.js
node --check src/offscreen/offscreen.js
node --check src/background/service-worker.js
node --check src/popup/popup.js
node --check src/content/content.js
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
