# 切回 1.7B + 掉句可见化 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 服务默认切回 1.7B（自然语速消除断句），并把「跳句 / 浏览器补位 / 重同步」计数暴露到 popup，用数据验证 1.7B 的真实表现。

**Architecture:** 计数器落在事件发生地——调度器（迟到跳过、overrun 重同步）与 TTSManager（busy 补位）；content 经 `buildPublicState` 透传调度器侧，offscreen 经 `getState()` 透传管理器侧；popup 合并两路轮询渲染一行统计。换视频（`loadUnits`）与切音源（`setSettings` provider 变化 / `setManualOriginal`）时清零。

**Tech Stack:** 沿用仓库现状：classic script（globalThis.YTZH 合并导出）+ node:test；无新依赖。

**Spec:** docs/superpowers/specs/2027-01-01-switch-1_7b-and-drop-visibility-design.md

## Global Constraints

- 只新增计数与展示，不改动既有语义（deadline/overrun/补偿/熔断逻辑零变化）。
- 计数清零时机：换视频（`loadUnits`）、切音源（provider 变化或手动切原声）。
- popup 统计行在三项全为 0 时**不显示**（避免噪音）；有值时显示「跳过 X · 浏览器补位 Y · 重同步 Z」。
- README 双档说明：1.7B 音质优先（默认）/ 0.6B 流畅优先（`--model`）。
- 测试：node --test（`npm test`），沿用各文件现有夹具；服务端本次无改动、无 pytest。

## Review Focus

1. **计数器在错误路径多计/漏计**：迟到跳过只在 lateStart skip 分支 +1；overrun 重同步只在 `resync-lag-overrun` 分支 +1；普通 `drop-stale`/`resync-lag`（非 overrun）**不**计入这三项——钉子测试见 Task 1。
2. **清零时机不完整**：换视频必清（loadUnits）；切音源必清（setSettings provider 变化 + setManualOriginal(true)）——Task 1/2 各自的测试覆盖。
3. **popup 双路数据合并**：跳过/重同步来自 GET_STATE（content），补位来自 TTS_PROVIDER_STATE（offscreen）——任一路为 undefined 时显示不得崩（Task 2 渲染函数守卫）。

---

### Task 1: 计数器（scheduler + TTSManager + content 透传）

**Files:**
- Modify: `src/shared/scheduler.js`（构造器 ~96-98 区域、lateStart skip 分支 ~352、resync-lag-overrun 分支、`loadUnits` ~101、`setManualOriginal` ~239）
- Modify: `src/shared/multi-tts.js`（构造器 `_localSynthPerCharMs` 附近、busy 抛出点 synthesizeLocal 内不可见——计数加在 **TTSManager 层**：catch err.code==='busy' 且 activeProvider==='local' 时 +1；`setSettings` provider 变化处清零）
- Modify: `src/content/content.js`（`buildPublicState` ~204-230 增加两字段；SETTINGS_CHANGED→refreshSettings 后 provider 变化时重置 scheduler 计数）
- Test: `tests/scheduler.test.js`、`tests/multi-tts.test.js`、（可选）`tests/content.test.js`

**Interfaces:**
- Produces:
  - `scheduler.skippedCount`（迟到跳过句数）、`scheduler.overrunResyncCount`（overrun 强制重同步次数）——`loadUnits` 与 `setManualOriginal(true)` 清零。
  - `TTSManager.busyShedCount`（busy 503 补位句数）——`setSettings` 中 preferred provider 变化时清零；`resetDegraded` 不清（补位统计独立于降级）。
  - `buildPublicState()` 增加 `skippedCount`、`overrunResyncCount` 两字段。

- [ ] **Step 1: 写失败测试**

`tests/scheduler.test.js` 追加（沿用 `harness()` 夹具）：
1. overrun + 迟到跳过计数：overrunTts 开、音频结束于 t=10 → tick 跳过 unit1/unit2 → `skippedCount === 2`；`loadUnits([...])` 后归零。
2. overrun 重同步计数：漂移超 7.5s → `overrunResyncCount === 1` 且 `cancelledUtterances === 1`；再触发一次 → 2。
3. 非 overrun 的 `drop-stale`/`resync-lag` 不计入这两个计数（沿用现有 'drop-stale' 测试场景 + 断言计数仍为 0）。

`tests/multi-tts.test.js` 追加（沿用 makeManager/503 夹具）：
4. busy 503 三句 → `manager.busyShedCount === 3`；成功合成不清零。
5. `setSettings` 切到非 local（如 azure 配齐）→ `busyShedCount === 0`。

- [ ] **Step 2: 运行确认失败**

Run: `npm test`
Expected: 新增 5 用例 FAIL（字段不存在）

- [ ] **Step 3: 实现**

- scheduler.js：`this.skippedCount = 0; this.overrunResyncCount = 0;`（构造器 + `loadUnits` 清零）；lateStart skip 分支（`this.lastFinishedIndex = unit.index; return;` 处）`this.skippedCount += 1;`；`_cancel('resync-lag-overrun')` 前一处 `this.overrunResyncCount += 1;`；`setManualOriginal(true)` 分支调用 `_cancel` 后两计数清零。
- multi-tts.js：`this.busyShedCount = 0;`（构造器）；busy 抛出点计数——注意 `synthesizeLocal` 是模块级函数拿不到 manager 实例，计数加在 **`_startNatural` 的 `synth` promise `.catch` 中**（`code === 'busy'` 且本路径即播放句时 `this.busyShedCount += 1;`；preview/prefetch 路径不计）；`setSettings` 中 `prevPreferred !== nextPreferred` 分支处 `this.busyShedCount = 0;`。
- content.js：`buildPublicState` 增加 `skippedCount: scheduler ? scheduler.skippedCount : 0`、`overrunResyncCount: scheduler ? scheduler.overrunResyncCount : 0`；`handleSettingsApplied` 中检测 `prev.ttsProvider !== settings.ttsProvider` 时 `scheduler` 两计数清零。

- [ ] **Step 4: 运行确认全绿**

Run: `npm test`
Expected: PASS（含既有全部用例）

- [ ] **Step 5: 提交**

```bash
git add src/ tests/
git commit -m "feat: counters for skipped sentences, overrun resyncs and busy sheds"
```

---

### Task 2: popup 统计行 + README 双档说明

**Files:**
- Modify: `src/popup/popup.html`（`#provider-status` 同区域加 `<div class="drop-stats" id="drop-stats" hidden></div>`；样式沿用既有 `provider-status` 类，如需新样式加一条 CSS）
- Modify: `src/popup/popup.js`（`renderProviderState` 中合并 `lastState.skippedCount/overrunResyncCount` 与 `state.busyShedCount` 渲染；全 0 或任一 undefined 时隐藏）
- Modify: `src/popup/popup.css`（`.drop-stats` 一条样式，可选）
- Modify: `README.md`（安装节 + M3 节：双档启动说明「1.7B 音质优先（默认 `./run.sh`）/ 0.6B 流畅优先（`--model ...0.6B-Base`）」+ 统计行含义）

**Interfaces:**
- Consumes: Task 1 的 `skippedCount/overrunResyncCount`（GET_STATE→lastState）与 `busyShedCount`（TTS_PROVIDER_STATE→state 参数）。
- Produces: 无（终端 UI）。

- [ ] **Step 1: popup.html 加容器 + popup.js 渲染**

渲染规则（`renderProviderState(state)` 内，`state` 可能缺字段须守卫）：
```js
const skipped = (lastState && lastState.skippedCount) || 0;
const resync = (lastState && lastState.overrunResyncCount) || 0;
const shed = (state && state.busyShedCount) || 0;
const el = $('drop-stats');
if (el) {
  const total = skipped + resync + shed;
  el.hidden = total === 0;
  if (total > 0) el.textContent = '本视频：跳过 ' + skipped + ' · 浏览器补位 ' + shed + ' · 重同步 ' + resync;
}
```
渲染时机：现有 `renderProviderState` 与 `renderState` 两处调用点保持不变，统计行随任一路轮询刷新。

- [ ] **Step 2: 回归 + 手动验收**

Run: `npm test`
Expected: PASS

手动验收（执行者人工，写进报告）：
1. 重启服务：`./run.sh`（无参数 → /health 的 engine 应为 `Qwen/Qwen3-TTS-12Hz-1.7B-Base`）
2. 播密集长段落视频：长句完整、语速自然（无快进感）；popup 统计行出现且数字随播放变化；换视频后归零
3. 人为制造 busy（快速 seek 数次触发补位）→ 「浏览器补位」数字增加

- [ ] **Step 3: README 双档说明 + 提交**

README「安装与设置」M3 部分与 M3 节各加一段双档启动说明。

```bash
git add src/popup/ README.md
git commit -m "feat: popup drop-stats line and dual-tier model guidance in README"
```

---

### 收尾：推送

- [ ] `git push`（main 已跟踪 origin/main），确认 origin/main 到最新提交。
