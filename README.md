# YouTube 英文→中文配音

Manifest V3 Chrome 扩展：用字幕（无字幕时可选 GLM ASR）翻译英文 YouTube 视频，并以中文语音替换原声。所有 Key 仅保存在 `chrome.storage.local`；没有后端、账号或埋点。

## M2：Azure Speech

M2 使用 Azure 官方 Speech REST API 提供自然中文音色。填写 Azure Speech Subscription Key 和区域（例如 `eastasia`）后默认使用 Azure；未填写时使用浏览器内置中文语音，并在 popup 明确提示。Key 从不写入代码、日志或仓库。

- 音色列表：`GET https://<region>.tts.speech.microsoft.com/cognitiveservices/voices/list`，按普通话、香港、台湾及方言筛选；列表不可用时使用内置清单。
- 合成：每句 SSML `POST /cognitiveservices/v1`，输出 24kHz mono MP3；当前句播放时预合成下一句，音频只在内存保存。
- 降级：请求失败或首音频超过 3 秒，立即用浏览器内置语音朗读同一句；Azure 会保持降级状态，直到点击“重试当前视频”或手动切回 Azure。
- 默认音色：`zh-CN-XiaoxiaoNeural`（晓晓）。popup 可切换音色并试听，保存手动 provider/voice 偏好。

## 安装与设置

1. 从 Azure Portal 创建 Speech 资源（F0 免费层即可），复制 **Key** 与资源 **Region**（如 `eastasia`）。
2. 在 Chrome 打开 `chrome://extensions`，开启开发者模式，点击“加载已解压的扩展程序”，选择本仓库根目录；每次代码更新后点击“重新加载”。
3. 打开任意 `youtube.com/watch` 英文视频，打开扩展 popup。
4. 填 GLM API Key（字幕翻译需要），再填 Azure Speech Subscription Key 和 Region；区域只允许小写字母和数字。
5. 保持“Azure Speech 自然音色”选中，确认音色列表/试听正常，然后打开中文配音总开关。

## M2 手工验收清单

1. 重新加载扩展并刷新 YouTube 页面；popup 中填写 Azure Key + Region，默认应选 Azure，音色列表应含晓晓。
2. 点击“试听”，切换一个中文音色后重新打开 popup，确认偏好仍在。
3. 打开英文字幕视频，开启中文配音；首句应使用 Azure，自然音色应在约 3 秒内开始，popup 显示实际音源。
4. 连续播放数句，确认下一句没有明显空隙；暂停、拖动、切回原声再切回均保持同步。
5. 临时清空 Azure Key 或断网后重试：同一句应回退浏览器内置，popup 显示原因；恢复配置后点“重试当前视频”验证 Azure 重新启用。
6. 未填 Azure 配置时：应始终使用浏览器内置且 popup 给出填写 Key/Region 的提示，不影响 M1 字幕/ASR 流程。

## 检查

```sh
npm test
node --check src/background/service-worker.js
npm run verify:azure-tts
```

`verify:azure-tts` 只有在设置 `AZURE_SPEECH_KEY` 与 `AZURE_SPEECH_REGION` 时才会调用网络；未设置会输出清晰的 SKIP 信息并成功退出。
