'use strict';
// 回归守卫：SW 的 importScripts 必须覆盖它在代码里用到的每个 U./Y. 符号。
// 2027-01-01 事故：design-review 波往 importScripts 里加 metrics/cache-utils 时
// 挤掉了 settings.js，SW 内六处 U.getSettings 等符号悬空，测试 Key 与公开设置
// 全链路静默失败。本测试解析 importScripts 与 U./Y. 用法并逐一核验存在性。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SW_PATH = path.join(__dirname, '..', 'src', 'background', 'service-worker.js');
const src = fs.readFileSync(SW_PATH, 'utf8');

function importedSharedFiles() {
  const m = src.match(/importScripts\(([\s\S]*?)\);/);
  assert.ok(m, 'service-worker.js 应包含 importScripts 列表');
  return [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
}

function usedNamespaceSymbols() {
  const used = new Set();
  for (const mm of src.matchAll(/\b[UY]\.(\w+)/g)) used.add(mm[1]);
  return [...used];
}

test('SW importScripts 覆盖其用到的全部 YTZH 符号', () => {
  const files = importedSharedFiles();
  assert.ok(files.length >= 5, `importScripts 应至少 5 个共享文件，实际 ${files.length}`);
  assert.ok(files.some((f) => /settings\.js$/.test(f)), 'importScripts 必须包含 settings.js（U.getSettings 等的来源）');

  // 复刻 importScripts 语义：按顺序载入并把 module.exports 合并进同一个 YTZH 命名空间
  globalThis.YTZH = globalThis.YTZH || {};
  for (const f of files) {
    const abs = path.join(__dirname, '..', f.replace(/^\//, ''));
    const mod = require(abs);
    if (mod && typeof mod === 'object') Object.assign(globalThis.YTZH, mod);
  }

  const missing = usedNamespaceSymbols().filter((k) => typeof globalThis.YTZH[k] !== 'function' && typeof globalThis.YTZH[k] !== 'object');
  assert.deepEqual(missing, [], `SW 用到但 importScripts 未提供的符号: ${missing.join(', ')}`);
});
