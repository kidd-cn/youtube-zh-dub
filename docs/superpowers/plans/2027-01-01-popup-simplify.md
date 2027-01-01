# Popup 界面简化实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把 popup 从一张多屏滚动设置墙改成「控制视图（一屏）+ 设置视图（齿轮进入）」两页，打开即见日常控制，配置一次只面对一个音源。

**Architecture:** 纯静态重构 `popup.html` / `popup.css` / `popup.js`：两个 `<section class="view">` 用 `hidden` 互斥；音源 7 个 radio 换成 `<select id="select-provider">`；6 个音源配置块改成原生 `<details>`，JS 只控制 `hidden`/`open`；错误记录改用 `<details>` 原生折叠。存储 schema、消息协议、content script 均不动。

**Tech Stack:** 原生 HTML/CSS/JS（Chrome MV3 popup），node:test 静态结构测试。

**Spec:** `docs/superpowers/specs/2027-01-01-popup-simplify-design.md`

## Global Constraints

- popup 宽 372px、最高 600px；失焦即关，视图切换只在内存，每次打开都是控制视图（`#view-settings` 默认 `hidden`）。
- 保留全部既有元素 id（`popup.js` 按 id 绑定），只新增 `btn-open-settings`、`btn-close-settings`、`select-provider`、`errors-details`、`errors-summary`。
- 不改 `settings.js` schema、storage key、消息类型；不改 `src/content/*`、`src/background/*`、`src/shared/*`、`manifest.json`。
- 沿用 `popup.css` 现有变量与类（`.card` `.btn` `.switch` `.field` `.field-hint` `.provider-block` `.key-status` 等）；不引入依赖、不做构建。
- 常驻文案一行；长说明收进 `<details class="hint-details">`，原文不得丢失。
- JS 风格沿用现有 ES5 写法（`var`/`function`，`'use strict'`，IIFE 内）。

## Review Focus

- 非 YouTube 页打开 popup（`renderNotYoutube` 路径）：视图切换、设置区编辑不抛错。
- 音源在「自动」与具体音源间来回切换：6 个配置块的显隐、选中块自动展开正确，且自动模式下用户手动展开的块不被后续渲染强制收起。
- 保存凭据触发 `renderSettings()` 重跑后，当前展开状态与选中音源保持一致。
- 错误记录从有错误到无错误：摘要从数字变为「暂无」，列表内容同步。
- 动态提示（`key-note`、`provider-note`、`local-ref-note`、各 `*-voice-hint`）在说明折叠后仍位于可见位置，`hidden` 切换正常。

---

### Task 1: popup.html 重构为两视图 + 折叠结构 + CSS

**Files:**
- Modify: `src/popup/popup.html`
- Modify: `src/popup/popup.css`
- Test: `tests/popup-ui.test.js`

**Interfaces:**
- Produces: DOM 结构（后续 Task 2 依赖）——`#view-control`、`#view-settings[hidden]`、`#btn-open-settings`、`#btn-close-settings`、`#select-provider`（option value：`auto|minimax|doubao|zhipu|azure|local|browser`）、6 个 `<details>` 配置块 `#minimax-field` `#doubao-field` `#zhipu-field` `#azure-field` `#local-field` `#browser-voice-field`、`<details id="errors-details">` 内含 `#errors-count`。

**结构（精确）:**

```html
<div class="app">
  <header class="header"> <!-- 小号 brand-mark + h1 + #privacy-badge；删掉 .subtitle --> </header>

  <section class="view" id="view-control">
    <section class="card" id="video-card"> …现有内容（status-dot/status-label/mode-pill/video-title/message/sentence-box/asr-grant/card-actions）… </section>
    <section class="card source-row">
      <span class="provider-inline" id="provider-inline"></span>
      <span class="provider-status" id="provider-status" hidden></span>
      <div class="drop-stats" id="drop-stats" hidden></div>
      <button type="button" class="btn btn-ghost btn-small" id="btn-open-settings" title="设置">⚙ 设置</button>
    </section>
    <section class="card controls"> …现有两个开关（toggle-total / toggle-original）与 divider… </section>
    <section class="card">
      <div class="field" style="margin-bottom:0">
        <div class="field-label-row"><label class="field-label" for="range-rate">基础语速</label><span class="rate-value" id="rate-value">1.00x</span></div>
        <input type="range" id="range-rate" class="range" min="0.5" max="1.3" step="0.05" value="1">
        <div class="field-hint">译文过长时会自动加速追赶，最高 1.3x；跟不上会丢弃过时句子并重同步。</div>
      </div>
    </section>
    <details class="card errors-card" id="errors-details">
      <summary class="errors-summary"><span class="section-title">错误记录</span><span class="errors-count" id="errors-count">0</span></summary>
      <div class="errors-list" id="errors-list"><div class="empty">暂无错误</div></div>
    </details>
  </section>

  <section class="view" id="view-settings" hidden>
    <div class="settings-bar">
      <button type="button" class="btn btn-ghost btn-small" id="btn-close-settings">← 返回</button>
      <span class="settings-title">设置</span>
    </div>
    <section class="card">
      <div class="field">
        <label class="field-label" for="select-provider">音源</label>
        <select id="select-provider" class="input select">
          <option value="auto">自动（按优先级）</option>
          <option value="minimax">MiniMax</option>
          <option value="doubao">豆包（火山引擎）</option>
          <option value="zhipu">智谱 GLM-TTS</option>
          <option value="azure">Azure Speech</option>
          <option value="local">本地引擎（我的声音）</option>
          <option value="browser">浏览器内置语音</option>
        </select>
        <div class="field-hint">自动按 MiniMax → 豆包 → 智谱 → Azure → 本地 选首个已配置音源。</div>
        <details class="hint-details"><summary>详细说明</summary><div class="field-hint">（原文：自动模式按优先级选首个凭据完整的自然语音服务；失败或首音频超过 3 秒只回退浏览器内置，不会自动改用其他云服务。手动选择会记住。）</div></details>
        <div class="provider-config-hint" id="provider-config-hint"></div>
        <div class="save-note" id="provider-note" hidden></div>
      </div>

      <details class="field provider-block provider-details" id="minimax-field">
        <summary class="provider-summary"><span class="field-label">MiniMax</span><span class="provider-inline" id="minimax-config-status"></span></summary>
        <div class="provider-body"> …现有 MiniMax 控件（去掉旧的 field-label-row 标题行）… </div>
      </details>
      <!-- 同样结构依次：doubao-field / zhipu-field / azure-field / local-field -->
      <details class="field provider-block provider-details" id="browser-voice-field">
        <summary class="provider-summary"><span class="field-label">浏览器内置语音</span></summary>
        <div class="provider-body"> …现有 select-voice / btn-preview-browser / voice-hint… </div>
      </details>
    </section>

    <section class="card">
      <div class="section-title">翻译 Key</div>
      <div class="field"> …现有 input-apikey / btn-save-key / btn-test-key / key-note / key-status / bg-status… </div>
    </section>

    <section class="card">
      <div class="section-title">高级与维护</div>
      <div class="field"> …现有 toggle-asr 行… </div>
      <div class="field cache-field"> …现有 cache-row（清空缓存 / 导出诊断）… </div>
    </section>
  </section>

  <footer class="footer"> …现有隐私行与版本号… </footer>
</div>
```

- 全部原有 id 必须留在文档里：`status-dot status-label mode-pill video-title message sentence-box current-sentence current-original asr-grant btn-asr-grant card-actions btn-retry drop-stats provider-status provider-inline toggle-total toggle-original range-rate rate-value errors-count errors-list 已移除的不用留`。
- 6 个配置块的字段 id 原样保留：`minimax-config-status input-minimax-key input-minimax-group select-minimax-voice btn-preview-minimax minimax-voice-hint`；`doubao-config-status input-doubao-appid input-doubao-token input-doubao-cluster select-doubao-voice btn-preview-doubao doubao-voice-hint`；`zhipu-config-status input-zhipu-key select-zhipu-voice btn-preview-zhipu zhipu-voice-hint`；`azure-config-status input-azure-key input-azure-region select-azure-voice btn-preview-voice azure-voice-hint`；`local-config-status input-local-endpoint input-local-ref btn-local-clear local-ref-note textarea-local-reftext select-local-voice btn-preview-local local-health-status`；`select-voice btn-preview-browser voice-hint`。
- 翻译/高级区保留：`input-apikey btn-save-key btn-test-key key-note key-status bg-status toggle-asr btn-clear-cache cache-note btn-export-diagnostics diagnostics-note`。
- 删除 `input[name="tts-provider"]` 的 7 个 radio 及 `.field-label-row` 里的 `#provider-inline`（它现在在控制视图）。
- 每个配置块：常驻一行短 `.field-hint`，原长说明原文搬进同块 `<details class="hint-details"><summary>如何获取 / 说明</summary><div class="field-hint">…原文…</div></details>`；至少 6 个 `.hint-details`（含音源说明）。
- `#minimax-field` 等 `<details>` 均无 `open` 属性（默认折叠）。
- `popup.css`：新增 `.view[hidden]{display:none} .source-row{display:flex;flex-wrap:wrap;align-items:center;gap:8px} .source-row .provider-status{flex:1 0 100%;margin-top:0} .source-row #btn-open-settings{margin-left:auto} .settings-bar{display:flex;align-items:center;gap:8px} .settings-title{font-weight:700;font-size:13px} .provider-summary{display:flex;align-items:center;justify-content:space-between;cursor:pointer;list-style:none} .provider-summary::-webkit-details-marker{display:none} .provider-details[open] .provider-summary{margin-bottom:8px} .hint-details{margin-top:4px} .hint-details>summary{cursor:pointer;font-size:11px;color:var(--muted)} .hint-details>.field-hint{margin-top:4px} .errors-summary{display:flex;align-items:center;justify-content:space-between;cursor:pointer;list-style:none} .errors-summary::-webkit-details-marker{display:none} .errors-card[open] .errors-summary{margin-bottom:7px}`；删除不再使用的 `.provider-row` 及其 `.radio` 规则；`.provider-block` 的 `border-top` 仅保留在设置卡内视觉分隔（可保留原规则）。

- [ ] **Step 1: 写静态结构测试 `tests/popup-ui.test.js`**（不依赖浏览器，直接读源码断言）

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const HTML = fs.readFileSync(path.join(__dirname, '../src/popup/popup.html'), 'utf8');
const CSS = fs.readFileSync(path.join(__dirname, '../src/popup/popup.css'), 'utf8');

function hasId(html, id) { return new RegExp('id="' + id + '"').test(html); }

test('设置视图默认隐藏，控制视图存在', () => {
  assert.match(HTML, /<section[^>]*class="view"[^>]*id="view-control"/);
  assert.match(HTML, /<section[^>]*class="view"[^>]*id="view-settings"[^>]*\bhidden\b/);
});

test('音源下拉 7 项按序、旧 radio 已移除', () => {
  const m = HTML.match(/<select[^>]*id="select-provider"[\s\S]*?<\/select>/);
  assert.ok(m, 'select-provider 存在');
  const vals = [...m[0].matchAll(/<option value="([^"]+)"/g)].map(x => x[1]);
  assert.deepEqual(vals, ['auto', 'minimax', 'doubao', 'zhipu', 'azure', 'local', 'browser']);
  assert.ok(!/name="tts-provider"/.test(HTML));
});

test('6 个音源配置块为 details、位于设置视图内、默认折叠', () => {
  const settingsStart = HTML.indexOf('id="view-settings"');
  assert.ok(settingsStart > 0);
  ['minimax-field', 'doubao-field', 'zhipu-field', 'azure-field', 'local-field', 'browser-voice-field'].forEach(id => {
    const m = HTML.match(new RegExp('<details[^>]*id="' + id + '"[^>]*>'));
    assert.ok(m, id + ' 是 details');
    assert.ok(!/\bopen\b/.test(m[0]), id + ' 默认折叠');
    const pos = HTML.indexOf('id="' + id + '"');
    assert.ok(pos > settingsStart, id + ' 在设置视图内（位于 view-settings 之后）');
  });
});

test('长说明收进 hint-details（≥6）且核心文案仍存在', () => {
  const n = (HTML.match(/class="hint-details"/g) || []).length;
  assert.ok(n >= 6, 'hint-details 数量 ' + n);
  ['open.bigmodel.cn', 'api.minimax.io', 'openspeech.bytedance.com', 'eastasia', '127.0.0.1'].forEach(s => {
    assert.ok(HTML.indexOf(s) >= 0, '保留文案 ' + s);
  });
});

test('错误记录为折叠 details，含 errors-count/errors-list', () => {
  assert.match(HTML, /<details[^>]*id="errors-details"/);
  assert.ok(!/<details[^>]*id="errors-details"[^>]*\bopen\b/.test(HTML));
  assert.ok(hasId(HTML, 'errors-count') && hasId(HTML, 'errors-list'));
});

test('既有 id 全部保留（按 id 绑定的 JS 不回归）', () => {
  const ids = ['btn-open-settings', 'btn-close-settings', 'status-dot', 'status-label', 'mode-pill', 'video-title',
    'message', 'sentence-box', 'current-sentence', 'current-original', 'asr-grant', 'btn-asr-grant', 'card-actions',
    'btn-retry', 'drop-stats', 'provider-status', 'provider-inline', 'toggle-total', 'toggle-original', 'range-rate',
    'rate-value', 'input-apikey', 'btn-save-key', 'btn-test-key', 'key-note', 'key-status', 'bg-status',
    'provider-config-hint', 'provider-note', 'minimax-config-status', 'input-minimax-key', 'input-minimax-group',
    'select-minimax-voice', 'btn-preview-minimax', 'minimax-voice-hint', 'doubao-config-status', 'input-doubao-appid',
    'input-doubao-token', 'input-doubao-cluster', 'select-doubao-voice', 'btn-preview-doubao', 'doubao-voice-hint',
    'zhipu-config-status', 'input-zhipu-key', 'select-zhipu-voice', 'btn-preview-zhipu', 'zhipu-voice-hint',
    'azure-config-status', 'input-azure-key', 'input-azure-region', 'select-azure-voice', 'btn-preview-voice',
    'azure-voice-hint', 'local-config-status', 'input-local-endpoint', 'input-local-ref', 'btn-local-clear',
    'local-ref-note', 'textarea-local-reftext', 'select-local-voice', 'btn-preview-local', 'local-health-status',
    'select-voice', 'btn-preview-browser', 'voice-hint', 'toggle-asr', 'btn-clear-cache', 'cache-note',
    'btn-export-diagnostics', 'diagnostics-note', 'errors-count', 'errors-list'];
  const missing = ids.filter(id => !hasId(HTML, id));
  assert.deepEqual(missing, []);
});

test('样式文件包含视图与折叠规则，旧 radio 样式已删', () => {
  ['.view[hidden]', '.source-row', '.provider-summary', '.hint-details', '.errors-summary'].forEach(s => {
    assert.ok(CSS.indexOf(s) >= 0, 'CSS 缺少 ' + s);
  });
  assert.ok(CSS.indexOf('.provider-row') < 0);
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test tests/popup-ui.test.js`
Expected: FAIL（select-provider / view-settings 不存在）

- [ ] **Step 3: 改 `src/popup/popup.html`、`src/popup/popup.css` 按上面结构**

要点：逐块移动现有内容不改字段文案以外的逻辑；旧 radio 块删除；原 `#provider-inline` 从设置标题行移出到控制视图 source-row；GLM Key 的 `.key-row`/`btn-save-key`/`btn-test-key` 布局原样；本地引擎参考音频控件保持原 id 与顺序（上传 → local-ref-note → 文字稿 → 音色/试听 → local-health-status → 短提示 + 说明 details）。`#errors-count` 初始文案写 `暂无`（Task 2 之前 JS 仍会覆盖为 `0`，接受）。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test tests/popup-ui.test.js && npm test`
Expected: 全部 PASS（原 171 项 + 新增 7 项）

- [ ] **Step 5: Commit**

```bash
git add src/popup/popup.html src/popup/popup.css tests/popup-ui.test.js
git commit -m "feat(popup): split into control and settings views with collapsible provider details"
```

---

### Task 2: popup.js 接线（视图切换、音源下拉、配置块联动、错误摘要）

**Files:**
- Modify: `src/popup/popup.js`
- Test: `tests/popup-ui.test.js`（追加断言）

**Interfaces:**
- Consumes: Task 1 的 DOM id 与结构。
- Produces: `function showView(view: 'control'|'settings'): void`；`function syncProviderDetails(provider: string): void`；`#select-provider` change 事件持久化 `ttsProvider` 并沿用原 radio 的提示/通知逻辑。

- [ ] **Step 1: 追加静态断言到 `tests/popup-ui.test.js`**

```js
const JS = fs.readFileSync(path.join(__dirname, '../src/popup/popup.js'), 'utf8');
test('popup.js 接了两视图与音源下拉，旧 radio 逻辑已移除', () => {
  assert.ok(JS.indexOf("$('btn-open-settings')") >= 0);
  assert.ok(JS.indexOf("$('btn-close-settings')") >= 0);
  assert.ok(JS.indexOf("$('select-provider')") >= 0);
  assert.ok(JS.indexOf("input[name=\"tts-provider\"]") < 0);
  assert.ok(JS.indexOf("provider-' + p") < 0, '旧 radio 回填循环已删');
});
test('错误计数为 0 时摘要显示暂无', () => {
  assert.match(JS, /errors\.length \? String\(errors\.length\) : '暂无'/);
});
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test tests/popup-ui.test.js`
Expected: 新增 2 项 FAIL

- [ ] **Step 3: 改 `src/popup/popup.js`**

1. 新增：
```js
function showView(view) {
  var settingsView = view === 'settings';
  var c = $('view-control');
  var s = $('view-settings');
  if (c) c.hidden = settingsView;
  if (s) s.hidden = !settingsView;
  var app = document.querySelector('.app');
  if (app) app.scrollTop = 0;
}
```
2. 新增 `syncProviderDetails(provider)`：`const DETAILS = { minimax: 'minimax-field', doubao: 'doubao-field', zhipu: 'zhipu-field', azure: 'azure-field', local: 'local-field', browser: 'browser-voice-field' };`
   - 若 `DETAILS[provider]` 存在：遍历 6 个 id，`el.hidden = (id !== target)`；`target.open = true`。
   - 否则（`auto`）：6 个 `el.hidden = false`；**不改** `open`（保留用户手展开状态）。
3. `renderSettings()`：把旧的 7 个 radio 回填循环替换为 `const sel = $('select-provider'); if (sel) sel.value = provider; syncProviderDetails(provider);`。
4. `renderErrors(errors)`：`$('errors-count').textContent = errors.length ? String(errors.length) : '暂无';`
5. `bindEvents()`：
   - 加 `$('btn-open-settings').addEventListener('click', function () { showView('settings'); });` 与 `$('btn-close-settings').addEventListener('click', function () { showView('control'); });`
   - 把 `providerRadios.forEach(...)` 整段替换为 `$('select-provider').addEventListener('change', async function (e) { … })`，函数体沿用原逻辑：`const provider = e.target.value; settings = await saveSettings({ ttsProvider: provider }); renderSettings(); …（原 note/校验/setTimeout/sendTab/pollProviderState 不变）`。
6. 不改 `init()` 的启动顺序（`renderSettings()` 会顺带把视图状态同步好；默认 HTML 已是控制视图）。
7. 注意 Review Focus：`renderNotYoutube` 里引用的元素全部仍在文档中，不要新增必选元素断言；若某元素缺失用现有 `if (el)` 风格防御。

- [ ] **Step 4: 验证**

Run: `node --test tests/popup-ui.test.js && npm test && node --check src/popup/popup.js`
Expected: 全部 PASS、语法检查通过

- [ ] **Step 5: Commit**

```bash
git add src/popup/popup.js tests/popup-ui.test.js
git commit -m "feat(popup): wire view switching, provider select and error summary"
```

---

### Task 3: 同步 PRD 描述与整体验证

**Files:**
- Modify: `docs/PRD.md`（仅 §6.2）

**Interfaces:**
- 无代码接口。

- [ ] **Step 1: 改 `docs/PRD.md` §6.2 为两视图描述**

把「### 6.2 扩展 popup」下的条目改为：默认「控制视图」一屏（状态、当前句子、实际音源 + ⚙、总开关、切原声、基础语速、折叠的错误记录）；点 ⚙ 进入「设置视图」（← 返回、音源下拉 7 项、仅展开所选音源配置块/自动时可折叠查看各音源、翻译 Key、ASR 备用、缓存与诊断）。保留原有语义（各字段仅存本机、试听、音源/音色持久化、降级原因显示）。

- [ ] **Step 2: 全量验证**

Run: `npm test && node --check src/popup/popup.js && git status --short`
Expected: 全部 PASS；仅上述文件有改动/已提交

- [ ] **Step 3: Commit**

```bash
git add docs/PRD.md
git commit -m "docs: update PRD popup interaction to control/settings views"
```
