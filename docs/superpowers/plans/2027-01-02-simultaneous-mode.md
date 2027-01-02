# 同传模式：滚动小块 + 投机预热 + SI 压缩 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 新增「同传」播放模式：滚动小块（1-2 句）+ 投机预热翻译 + SI 压缩——首音 ≤3s（冷开场典型值）、持续滞后 ≤3s、无句中截断、几乎不丢句。

**Architecture:** 播放模式从 blogMode 布尔升级为 `dubMode` 枚举（sentence/paragraph/simultaneous）；同传与博客复用同一条分块+预合成流水线，差异全部参数化（分块 opts、翻译 prompt 变体、deadline 公式上限）。新增长句预拆分器（从句标点/词界）与 SI 压缩翻译变体（窗口预算进 prompt 与缓存签名）。

**Tech Stack:** 仓库现状（classic script + node:test），无新依赖。

**Spec:** docs/superpowers/specs/2027-01-02-simultaneous-mode-design.md

## Global Constraints

- `settings.dubMode: 'sentence' | 'paragraph' | 'simultaneous'`，默认 'sentence'；迁移：dubMode 缺失且 blogMode=true → 'paragraph'；blogMode 字段保留只读一个版本
- 同传分块 opts：`gapSec 0.8, maxSec 8, maxChars 80, firstMaxChars 60`；**长句预拆分**（>80 字符的 unit 在从句标点处拆分，无标点英文按词界、纯中文按字符界，拆分不切断英文单词）
- 同传翻译：SI 压缩指令（完整主干 + 省略修饰 + **按窗口预算压缩**：译文 ≈ windowSec×3 字）；`windowSec = min(next.start - start, 15)`，末块 `min(end-start+2, 15)`；windowSec 上取整秒入缓存签名
- 博客模式 deadline 语义不变（paragraph → 公式上限 90000）；同传/逐句沿用非博客公式（≤15000 名义 / ≤22500 自适应）
- 模式切换即时生效：SETTINGS_CHANGED → 重新合并/拆分 + loadUnits + 取消当前播放；translation 缓存签名含 dubMode（互不污染）
- paragraph 与 simultaneous 均仅本地引擎；非本地音源维持逐句 + 提示
- popup 文件近期被并行会话重构过（control/settings 视图拆分 + toggle-blog 已存在）——**动手前必须重读 popup.html/popup.js 现状**，toggle-blog 替换为播放模式三选

## Review Focus

1. **预拆分不破坏 scheduler 语义**：拆分产物经 loadUnits 后 index 被**重新编号**（loadUnits map i）——依赖 index 跨度的逻辑（jump-over 计数 `unit.index > lastFinishedIndex+1`）在拆分+合并后的数组上必须仍然成立（合并块的 index=首 sub-unit，数组连续性保持）→ Task 1 测试覆盖「拆分+合并+编号」全链路。
2. **dubMode 缺一环即静默失效**：popup→storage→content 公开设置→TRANSLATE 消息→SW→api 的 blogMode→dubMode 迁移链，任何一环漏传 = prompt 分家静默失效 → Task 2 结构断言覆盖每一环。
3. **deadline 三模式互不污染**：sentence/simultaneous 用非博客公式（≤15000 名义），paragraph 用 90000——simultaneous 不得继承 90s 上限（小块不需要，避免偶发长等）→ Task 2 测试断言三值。

---

### Task 1: splitUnitForSimulcast 长句预拆分器（TDD）

**Files:**
- Modify: `src/shared/scheduler.js`（新增 `splitUnitForSimulcast(units, maxChars)` 纯函数 + api 导出；不动 mergeUnitsForBlog）
- Test: `tests/scheduler.test.js`

**Interfaces:**
- Produces: `Y.splitUnitForSimulcast(units, maxChars)` → 新数组；>maxChars 的 unit 按从句标点（`，；：,;:` 优先取距 maxChars 最近的）拆分，无标点英文取**最后一个空格** ≤maxChars 处，纯中文无空格硬切 maxChars；拆分段递归处理直到全部 ≤maxChars；短 unit（≤maxChars）原样透传（新对象拷贝，字段全保留含 translation/status——**注意：与 mergeUnitsForBlog 不同，拆分保留 translation/status，因为 SI 的合并发生在拆分之后、合并前不重置状态？否——实现按博客先例：SI 流程 = 先拆分（保留字段）→ 合并（重置 status='new'）**；输出 index 沿用父 unit.index（loadUnits 会重编号，无实际影响）
- 拆分产物字段：与父 unit 相同字段（start/end 按拆分点比例分配时长或 start 顺序累计——实现取**顺序累计**：start_i = 上段 end_i-1，end_i = start_i + 按字符比例的时长，末段 = 原 end）

- [ ] **Step 1: 写失败测试**（scheduler.test.js 追加，用既有 `bu()`/`makeUnits` 夹具风格）

用例：
1. 带逗号长句（120 字符，逗号在 60 处）maxChars=80 → 2 段，断点在逗号（左段含逗号），两段各 ≤80
2. 多逗号超长句（200 字符多逗号）maxChars=80 → 递归拆至全部 ≤80
3. 无标点英文 200 字符 → 在空格处拆分，不切断单词（断点两侧均为完整词）
4. 纯中文无标点 200 字 → 硬切 80
5. 短 unit（≤80）透传且字段保留（translation/status 不丢）
6. 输入不可变
7. 中英混合：拆分点优先标点；标点后紧邻空格一并归左段

- [ ] **Step 2: 运行确认失败**

Run: `npm test`
Expected: FAIL（splitUnitForSimulcast 不存在）

- [ ] **Step 3: 实现**

标点集：`'，；：、！？,;:?!.'`；算法：在 ≤maxChars 的范围内找**最后一个**标点位置（含标点归左段）作为首选断点；无标点 → 英文词界（最后一个空格 ≤maxChars）；无空格 → 硬切。拆出的右段若仍 >maxChars 递归。时长分配：段字符数占比 × 原 (end-start)，段 start 顺序累计。

- [ ] **Step 4: 运行确认全绿**

Run: `npm test`
Expected: PASS（含既有全部用例）

- [ ] **Step 5: 提交**

```bash
git add src/shared/scheduler.js tests/scheduler.test.js
git commit -m "feat: splitUnitForSimulcast clause-boundary splitter for SI chunking"
```

---

### Task 2: dubMode 枚举迁移 + 三模式门控

**Files:**
- Modify: `src/shared/constants.js`（DEFAULT_SETTINGS.dubMode='sentence'）
- Modify: `src/shared/settings.js`（sanitize dubMode 枚举 + blogMode→paragraph 迁移；toPublicSettings dubMode）
- Modify: `src/content/content.js`（normalizePublicSettings dubMode；units 门控改三模式：sentence=原样 / paragraph=merge(600 参数) / simultaneous=**先 splitUnitForSimulcast(80) 再 merge(同传参数)**；SETTINGS 翻转重建分支改 dubMode 比较；TRANSLATE 消息带 dubMode + windowSec）
- Modify: `src/shared/multi-tts.js`（normalizeTtsSettings 透传 dubMode；localDeadlineMs 的 paragraph 判定从 settings.blogMode 改为 settings.dubMode === 'paragraph'）
- Modify: `src/popup/popup.html` + `popup.js`（toggle-blog 替换为播放模式三选 radio；renderSettings 回填；bind 提交 dubMode；**先重读文件现状**——popup 被并行会话重构过）
- Test: `tests/settings.test.js`（枚举/迁移/公开设置）、`tests/multi-tts.test.js`（paragraph 90000 / simultaneous 15000 / sentence 15000 三值断言）、`tests/scheduler.test.js`（三模式分块产出断言：sentence=原样 / paragraph=600 字块 / simultaneous=80 字块）

**Interfaces:**
- Consumes: Task 1 `Y.splitUnitForSimulcast`；既有 `Y.mergeUnitsForBlog`
- Produces: `settings.dubMode` 全链路（storage → content 公开设置 → TRANSLATE 消息 → SW → api；storage → offscreen manager）；`settings.blogMode` 停止写入（读取保留一个版本做迁移）

- [ ] **Step 1: 写失败测试**

1. settings：dubMode 合法枚举保留；非法值 → 'sentence'；缺失且 blogMode=true → 'paragraph'；toPublicSettings 输出 dubMode
2. multi-tts：localDeadlineMs——dubMode='paragraph' 300 字 → 90000；'simultaneous' → 15000；'sentence' → 15000（均在无样本状态）
3. scheduler：同传门控产出断言（80 字上限块）——经 splitUnitForSimulcast + mergeUnitsForBlog(同传 opts) 的组合函数（新增 `buildUnitsForMode(units, dubMode)` 薄封装并导出，供 content 单点调用）三模式产出断言：sentence → 原样；paragraph → 无 unit 超 600；simultaneous → 无块超 80 且无句中无停顿截断（断点均在标点/词界）
4. content 透传：content.test.js（vm harness）若可扩展则断言 TRANSLATE 消息含 dubMode/windowSec；不可行则标记为 Task 3 手动验收项（按仓库惯例）

- [ ] **Step 2: 运行确认失败**

Run: `npm test`
Expected: FAIL

- [ ] **Step 3: 实现**

- constants/settings/settings.test 按上述；迁移规则进 settings.js migrateSettings：`if (raw.dubMode == null && raw.blogMode === true) next.dubMode = 'paragraph';`
- content.js：门控封装 `buildUnitsForMode(rawUnits)`（导出于 scheduler.js，内部按 dubMode 分派三模式）；TRANSLATE 消息增 `dubMode` 与 `windowSec`（windowSec = 距下一 chunk.start 的间隔，封顶 15、末块 end-start+2，向上取整）
- multi-tts：normalizeTtsSettings 透传 dubMode；localDeadlineMs 公式上限改 `dubMode === 'paragraph' ? 90000 : localSynthMaxMs`，hardCap 同步 `dubMode === 'paragraph' ? 90000 : localSynthMaxMs * 1.5`
- popup：toggle-blog 区块替换为三选 radio（`radio-dub-mode` name="dub-mode"，value 三枚举）；renderSettings 回填；change handler saveSettings({dubMode}) + sendTab SETTINGS_CHANGED

- [ ] **Step 4: 运行确认全绿**

Run: `npm test`
Expected: PASS（含既有全部用例；原 blogMode 相关测试如有断言失效按迁移语义更新并在报告注明）

- [ ] **Step 5: 提交**

```bash
git add src/ tests/
git commit -m "feat: dubMode enum (sentence/paragraph/simultaneous) with per-mode chunking"
```

---

### Task 3: SI 压缩翻译变体（prompt + windowSec + cache 签名）

**Files:**
- Modify: `src/shared/api.js`（translateSystemPromptSimultaneous()；buildTranslationMessages 按 dubMode==='simultaneous' 走 SI 变体（system 指令 + user 消息含窗口预算行）；buildTranslationRequestBody max_tokens 维持 384（SI 译文 ≤55 字）；buildCacheKey promptSig 纳入 dubMode 与 windowSec 档位）
- Modify: `src/background/service-worker.js`（TRANSLATE handler 已在 Task 2 透传 dubMode——增 windowSec 透传）
- Modify: `src/content/content.js`（TRANSLATE 消息已在 Task 2 带 windowSec——确认传递）
- Test: `tests/api.test.js`

**Interfaces:**
- Consumes: Task 2 的 dubMode/windowSec 消息字段。
- Produces: 同传翻译变体生效；缓存签名含 dubMode + windowSec 档位。

- [ ] **Step 1: 写失败测试**（api.test.js 追加，用 fetchImpl 注入模式）

用例：
1. input {dubMode:'simultaneous', windowSec:8} → 请求 body：system prompt 含「同传」「8 秒」预算特征串（如「约 8 秒」「24 字」）、max_tokens === 384（非 768）
2. input {dubMode:'sentence'} → 原 prompt（不含同传特征串）
3. buildCacheKey windowSec 8 vs 15 → 签名不同；同 windowSec 同文本 → 签名稳定
4. promptSig 纳入 dubMode：simultaneous vs sentence 同文本同窗口 → 签名不同

- [ ] **Step 2: 运行确认失败**

Run: `npm test`
Expected: 新增用例 FAIL

- [ ] **Step 3: 实现**

- `translateSystemPromptSimultaneous()`：三原则（①信息主体完整 ②省略修饰与填充 ③按预算压缩「宁可概括不可超长」）+ 去填充词规则 7 + 预算行由 user 消息携带（system 不含 N，N 在 user 行「原声约 N 秒，译文控制在 ≈N×3 字以内」）
- buildTranslationMessages：dubMode==='simultaneous' 分支（user 消息含 windowSec 行）；buildCacheKey promptSig 增加 dubMode 与 windowSec
- translateText input.blogMode 字段移除（被 dubMode 替代）；SW/content 同步

- [ ] **Step 4: 运行确认全绿**

Run: `npm test`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/shared/api.js src/background/service-worker.js src/content/content.js tests/api.test.js
git commit -m "feat: SI-compression translation variant with window budget"
```

---

### Task 4: 预热首两块 + README + 手动验收 + 推送

**Files:**
- Modify: `src/content/content.js`（startCaptions：同传模式下对合并后的前 2 块立即 enqueueTranslation(unit, true) 预热——置于 loadUnits 之前或之后按现有 urgent 路径）
- Modify: `README.md`（同传模式节：三模式说明、同传取舍（SI 压缩、仅本地引擎、首音典型 3s）、验收口径）
- Test: 回归（npm test）

**Interfaces:**
- Consumes: 既有 enqueueTranslation(unit, urgent) 与缓存命中链。
- Produces: 冷开场首音 ≤3s 的数据路径。

- [ ] **Step 1: 实现预热**（同传模式下 startCaptions 对前 2 块 urgent 翻译；注意与既有 handlePrefetch/位置感知预取共存，不重复发起同一 unit）

- [ ] **Step 2: 回归**

Run: `npm test`
Expected: PASS

- [ ] **Step 3: README 同传模式节 + 提交**

```bash
git add src/content/content.js README.md
git commit -m "feat: speculative pre-translation of first two SI chunks + README"
```

- [ ] **Step 4: 手动验收（用户执行，结果入台账）+ git push**

1. 博客类密集视频 + 同传模式：冷开场（打开页→播放）首音 ≤3s（典型；偶发 4-5s 记录）；持续滞后 ≤3s；无截断；跳过 ≤ 个位数
2. 压缩听感：SI 概括可接受、主干完整
3. 三模式互切即时生效；逐句/博客回归
4. 服务停止→恢复：粘性降级+自动恢复行为不变
5. git push 确认 origin/main 最新

---

## 收尾

- 台账记录手动验收结果；`git log origin/main..HEAD` 确认无遗漏未推提交
