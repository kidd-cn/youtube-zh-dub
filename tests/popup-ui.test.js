'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const HTML = fs.readFileSync(path.join(__dirname, '../src/popup/popup.html'), 'utf8');
const CSS = fs.readFileSync(path.join(__dirname, '../src/popup/popup.css'), 'utf8');
const JS = fs.readFileSync(path.join(__dirname, '../src/popup/popup.js'), 'utf8');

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
    'btn-export-diagnostics', 'diagnostics-note', 'errors-count', 'errors-list', 'toggle-blog', 'blog-note'];
  const missing = ids.filter(id => !hasId(HTML, id));
  assert.deepEqual(missing, []);
});

test('样式文件包含视图与折叠规则，旧 radio 样式已删', () => {
  ['.view[hidden]', '.source-row', '.provider-summary', '.hint-details', '.errors-summary'].forEach(s => {
    assert.ok(CSS.indexOf(s) >= 0, 'CSS 缺少 ' + s);
  });
  assert.ok(CSS.indexOf('.provider-row') < 0);
});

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

test('博客模式开关存在、三条提示齐全、非本地音源动态提示已接线', () => {
  assert.ok(hasId(HTML, 'toggle-blog'), '缺少博客模式开关');
  assert.ok(hasId(HTML, 'blog-note'), '缺少博客模式动态提示容器');
  const blogPos = HTML.indexOf('id="toggle-blog"');
  const around = HTML.slice(Math.max(0, blogPos - 1200), blogPos + 400);
  ['松同步', '10-20s', '本地引擎'].forEach((k) => {
    assert.ok(around.indexOf(k) >= 0, '博客提示缺少「' + k + '」');
  });
  assert.match(JS, /\$\('toggle-blog'\)\.addEventListener\('change'/, '开关未接线');
  assert.match(JS, /blogMode: !!e\.target\.checked/, '开关必须保存 blogMode');
  assert.match(JS, /M\.SETTINGS_CHANGED/, '开关切换必须通知 content');
  assert.match(JS, /blog-note/, '动态提示未渲染');
  assert.match(JS, /维持逐句/, '非本地音源提示应说明维持逐句');
});
