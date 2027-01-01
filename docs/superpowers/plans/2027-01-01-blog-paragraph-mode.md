# 博客模式：段落级流式配音 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 博客模式开关开启后，字幕单元按段落合并成块，整块翻译+合成+连续播放——密集长段落不再截断/掉句；关闭后行为与现在完全一致。

**Architecture:** 分块合并是调度器输入端的纯函数（逐句 units → 块 units），下游全部既有机制（预合成、overrun、自适应 deadline、槽位补偿、熔断、僵尸驱逐）零改动复用。翻译链路分家：博客模式用专用忠实翻译 prompt + 768 token 上限 + 独立缓存签名。本地合成 deadline 硬顶博客模式放宽至 90s。

**Tech Stack:** 仓库现状（classic script + node:test），无新依赖。

**Spec:** docs/superpowers/specs/2027-01-01-blog-paragraph-mode-design.md

## Global Constraints

- 块字符上限计量基准 = **英文源文**：`BLOG_CHUNK_MAX_CHARS = 600`（≈300-400 中文字译文）；Task 1 探针后可下调并在台账记录
- 博客模式本地合成 deadline 硬顶 **90000ms**（非博客模式维持 15000×1.5=22500 不变）
- 博客模式翻译 `max_tokens = MAX_OUTPUT_TOKENS_BLOG = 768`；缓存签名纳入 blogMode
- 清零/重对齐时机：博客模式开关切换 → 重新合并 + loadUnits + 取消当前播放（沿用 SETTINGS_CHANGED→refreshSettings→handleSettingsApplied 链）
- 博客模式仅本地引擎生效；非本地音源时维持逐句模式 + popup 提示
- 计数行（跳过/补位/重同步）在博客模式下为成功指标（验收期望 ≤ 个位数）

## Review Focus

1. **合并函数的 index/lastFinished 语义**：合并后块 index = 首 unit.index；调度器 jump-over 计数依赖 `unit.index > lastFinishedIndex+1` 的跨度语义——合并不能破坏（跳过的「中间句」在博客模式下= 被合并进当前块的原句，不应再计数）→ Task 1 测试断言合并后 lastFinished 语义不变。
2. **blogMode 全链路透传不断链**：popup 开关 → storage → content 公开设置（normalizePublicSettings/toPublicSettings 都要加）→ TRANSLATE 消息 → SW → api（prompt/tokens/cacheKey）；缺一环 = prompt 分家静默失效 → Task 2 有内容侧断言（公开设置含 blogMode）。
3. **deadline 放宽不泄漏到非博客模式**：blogMode=false 时 localDeadlineMs 必须与现值完全一致（22.5s 上限场景）→ Task 2 测试两种模式断言不同上限。

---

### Task 1: 长文本探针 + mergeUnitsForBlog 纯函数

**Files:**
- Modify: `src/shared/scheduler.js`（新增 `mergeUnitsForBlog` 纯函数 + api 导出；不改 DubScheduler）
- Modify: `docs/…/plans/…`（探针结果回填台账与常量终值）
- Test: `tests/scheduler.test.js`
- Probe（手动，不入库）: `/Users/adder.chia/programs/github/youtube/qwen3-tts-spike/.venv` 复用，脚本写 `/Users/adder.chia/programs/github/youtube/qwen3-tts-spike/scripts/probe_longtext.py`

**Interfaces:**
- Produces:
  - `Y.mergeUnitsForBlog(units, opts)` → 合并后 units 数组（新数组，不改输入）。opts：`{ gapSec=1.5, maxSec=25, maxChars=600, firstMaxChars=90 }`。合并规则：相邻 unit `next.start - cur.end < gapSec` 且累计时长/字符不超上限则并入；**首个输出块受 firstMaxChars 约束**（后续块 maxChars）；输出块字段：`index=首unit.index, start=首unit.start, end=末unit.end, text=原text空格连接, translation=''（状态重置为 'new'）, status='new', source=null`。
  - 常量建议值（探针后可调）：`BLOG_GAP_SEC=1.5`、`BLOG_CHUNK_MAX_SEC=25`、`BLOG_CHUNK_MAX_CHARS=600`、`BLOG_FIRST_CHUNK_MAX_CHARS=90`。

- [ ] **Step 1: 写失败测试**（scheduler.test.js 追加，沿 harness 风格直接构造 units 数组调纯函数）

用例：
1. 稀疏输入（全 gap ≥ 1.5s）→ 输出 = 输入逐句原样（退化性）
2. 密集输入 4 句全合并 → 单块：index=0、start/end=首尾、text 空格连接、status='new'
3. 超时长断块：6 句连续、每句 3s → 按 maxSec=25 断成 ≥2 块，块间不重叠、时间覆盖连续
4. 超字符断块：按 maxChars 断块
5. 首块 firstMaxChars=90：首块字符 ≤90 且后续块正常
6. 输入不可变：合并后原 units 数组与其字段未被修改

- [ ] **Step 2: 运行确认失败**

Run: `npm test`
Expected: FAIL（mergeUnitsForBlog 不存在）

- [ ] **Step 3: 实现 mergeUnitsForBlog + 导出**

- [ ] **Step 4: 运行确认全绿**

Run: `npm test`
Expected: PASS

- [ ] **Step 5: 长文本合成探针（手动，结果写台账）**

```python
# /Users/adder.chia/programs/github/youtube/qwen3-tts-spike/scripts/probe_longtext.py
# 复用 qwen spike venv：0.6B 合成 100/200/300 字中文各 2 次 → 音频时长、线性度、是否崩
```
Run: `.venv/bin/python scripts/probe_longtext.py`
Expected: 三档全部出音频、时长随字数近线性；若 300 字档崩坏/时长失控 → `BLOG_CHUNK_MAX_CHARS` 下调至稳定值（台账记录终值）。

- [ ] **Step 6: 台账记录探针终值 + 提交**

```bash
git add src/shared/scheduler.js tests/scheduler.test.js
git commit -m "feat: mergeUnitsForBlog pure function for paragraph-mode chunking"
```

---

### Task 2: 全链路接入（设置门控 + 翻译分家 + deadline 放宽 + popup）

**Files:**
- Modify: `src/shared/constants.js`（DEFAULT_SETTINGS.blogMode=false；MAX_OUTPUT_TOKENS_BLOG=768）
- Modify: `src/shared/settings.js`（sanitizeSettings blogMode 布尔；toPublicSettings blogMode）
- Modify: `src/content/content.js`（normalizePublicSettings blogMode；units 构建处 raw 保留 + 博客门控合并；SETTINGS_CHANGED→refreshSettings→handleSettingsApplied blogMode 翻转时重载 units + 取消当前；TRANSLATE 消息带 blogMode；非本地音源提示）
- Modify: `src/background/service-worker.js`（TRANSLATE handler 透传 blogMode 给 api input 与 buildCacheKey）
- Modify: `src/shared/api.js`（translateSystemPromptBlog；buildTranslationMessages 按 input.blogMode 选 prompt；buildTranslationRequestBody max_tokens 768；buildCacheKey promptSig 纳入 blogMode）
- Modify: `src/shared/multi-tts.js`（normalizeTtsSettings 透传 blogMode；localDeadlineMs 博客模式硬顶 90000）
- Modify: `src/popup/popup.html` + `popup.js`（设置卡片开关「博客模式（长视频/播客类）」+ 三条提示文案；渲染回填）
- Test: `tests/multi-tts.test.js`（deadline 两模式断言）、`tests/settings.test.js`（blogMode sanitize/公开设置透传）、（可选）`tests/api.test.js`（blog prompt/max_tokens/cacheKey 签名）

**Interfaces:**
- Consumes: Task 1 `Y.mergeUnitsForBlog`。
- Produces: `settings.blogMode` 全链路可用（storage → content 公开设置 → TRANSLATE 消息 → api；storage → offscreen manager settings → localDeadlineMs）。

- [ ] **Step 1: 写失败测试**

1. multi-tts：blogMode=true manager 的 `localDeadlineMs('字'.repeat(300))` 上限为 90000（而非 22500）；blogMode=false 时仍 22500。
2. settings：sanitizeSettings 保留 blogMode 布尔；toPublicSettings 输出 blogMode。
3. api：input.blogMode=true 时 system prompt 含「完整翻译」（新增博客指令文案特征串）且 max_tokens===768；buildCacheKey 对 blogMode 差异产出不同签名。

- [ ] **Step 2: 运行确认失败**

Run: `npm test`
Expected: 新增用例 FAIL

- [ ] **Step 3: 实现（按 Files 列表逐文件）**

关键实现注记：
- content units 门控：构建 units 处保留 `rawUnits = units`；`loadForMode()` 帮助函数 = `scheduler.loadUnits(settings.blogMode ? Y.mergeUnitsForBlog(rawUnits) : rawUnits)`；博客模式翻转时：先 `bgSend(TTS_CANCEL)` 再 loadForMode（丢弃当前块播放重对齐）；非本地音源时 state.message 提示。
- 翻译 prompt 博客变体：系统指令去掉规则 2 的「尽量简短、不超过原句可朗读时长」，改为「按原文信息完整翻译，不压缩、不省略；保持原文的句子切分与顺序」；其余规则保留。
- multi-tts `localDeadlineMs`：`const hardCap = this.settings.blogMode ? 90000 : this.localSynthMaxMs * 1.5;`

- [ ] **Step 4: 运行确认全绿**

Run: `npm test`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/ tests/
git commit -m "feat: blog paragraph mode — chunked units, dedicated translation, extended local deadline"
```

---

### Task 3: README + 手动验收 + 推送

**Files:**
- Modify: `README.md`（M3 节：博客模式说明——开关位置、松同步取舍、冷启动静默 10-20s、仅本地引擎、统计行预期）

- [ ] **Step 1: README 更新 + 提交 + 推送**

- [ ] **Step 2: 手动验收（用户执行，写台账）**

1. 博客类密集视频：开博客模式 + 本地引擎 → 开场静默 ~10-20s 后整段连续播放；长句完整、无句中截断；统计行跳过/补位/重同步 ≤ 个位数
2. 同视频关博客模式：行为与当前线上一致（回归）
3. 短视频开博客模式：无退化
4. seek/暂停/广告/切原声：块级取消重对齐正常
5. 非本地音源开博客模式：popup 提示出现，配音维持逐句

- [ ] **Step 3: 台账记录验收结果**

