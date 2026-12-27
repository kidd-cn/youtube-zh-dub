'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../src/shared/constants.js');
require('../src/shared/util.js');
const S = require('../src/shared/settings.js');

test('sanitizeSettings applies defaults and clamps baseRate', () => {
  const s = S.sanitizeSettings({});
  assert.deepEqual(s, C.DEFAULT_SETTINGS);
  assert.notEqual(s, C.DEFAULT_SETTINGS);
  const s2 = S.sanitizeSettings({ apiKey: '  abc  ', baseRate: 9, enabledPreference: true, asrFallbackEnabled: false });
  assert.equal(s2.apiKey, 'abc');
  assert.equal(s2.baseRate, C.MAX_RATE);
  assert.equal(s2.enabledPreference, true);
  assert.equal(s2.asrFallbackEnabled, false);
  assert.equal(S.sanitizeSettings({ baseRate: 0.1 }).baseRate, C.MIN_RATE);
  assert.equal(S.sanitizeSettings({ baseRate: 'not-a-number' }).baseRate, 1);
  assert.equal(S.sanitizeSettings({ apiKey: '  Bearer abc.def  ' }).apiKey, 'abc.def');
  assert.equal(S.sanitizeSettings({ apiKey: '\u200b \n' }).apiKey, '');
  assert.equal(S.sanitizeSettings({ apiKey: 123 }).apiKey, '');
  assert.equal(S.sanitizeSettings({ enabledPreference: 'yes' }).enabledPreference, false);
});

test('sanitizeSettings handles Azure fields and ignores old Edge fields', () => {
  assert.equal(C.DEFAULT_SETTINGS.ttsProvider, 'azure');
  assert.equal(C.DEFAULT_SETTINGS.azureVoiceName, 'zh-CN-XiaoxiaoNeural');
  assert.equal(S.sanitizeSettings({ ttsProvider: 'browser' }).ttsProvider, 'browser');
  assert.equal(S.sanitizeSettings({ ttsProvider: 'weird' }).ttsProvider, 'azure');
  assert.equal(S.sanitizeSettings({ ttsProvider: null }).ttsProvider, 'azure');
  assert.equal(S.sanitizeSettings({ azureVoiceName: '  zh-CN-YunxiNeural \n' }).azureVoiceName, 'zh-CN-YunxiNeural');
  assert.equal(S.sanitizeSettings({ azureRegion: 'EASTASIA' }).azureRegion, 'eastasia');
  assert.equal(S.sanitizeSettings({ azureRegion: 'eastasia.evil' }).azureRegion, '');
  const merged = S.mergeSettings(S.sanitizeSettings({ azureVoiceName: 'zh-CN-YunxiNeural' }), { ttsProvider: 'browser' });
  assert.equal(merged.ttsProvider, 'browser');
  assert.equal(merged.azureVoiceName, 'zh-CN-YunxiNeural');
});

test('mergeSettings merges partials without losing existing fields', () => {
  const cur = S.sanitizeSettings({ apiKey: 'k1', baseRate: 1.1, voiceName: '婷婷' });
  const next = S.mergeSettings(cur, { baseRate: 1.25 });
  assert.equal(next.apiKey, 'k1');
  assert.equal(next.voiceName, '婷婷');
  assert.equal(next.baseRate, 1.25);
  assert.equal(next.asrFallbackEnabled, true);
});

test('getSettings/saveSettings/onSettingsChanged work against chrome.storage.local mock', async () => {
  const store = {};
  let changeListener = null;
  globalThis.chrome = {
    runtime: { lastError: null },
    storage: {
      local: {
        get(key, cb) { cb({ [key]: store[key] }); },
        set(obj, cb) {
          const key = Object.keys(obj)[0];
          const oldValue = store[key];
          store[key] = obj[key];
          if (changeListener) changeListener({ [key]: { oldValue, newValue: obj[key] } }, 'local');
          cb();
        }
      },
      onChanged: {
        addListener(fn) { changeListener = fn; },
        removeListener(fn) { if (changeListener === fn) changeListener = null; }
      }
    }
  };
  try {
    assert.deepEqual(await S.getSettings(), C.DEFAULT_SETTINGS);
    const saved = await S.saveSettings({ apiKey: '  secret  ', enabledPreference: true });
    assert.equal(saved.apiKey, 'secret');
    assert.equal(store[C.STORAGE_KEY].apiKey, 'secret');
    let seen = null;
    const off = S.onSettingsChanged((next, prev) => { seen = { next, prev }; });
    const saved2 = await S.updateSettings((cur) => ({ baseRate: cur.baseRate + 0.1, asrFallbackEnabled: false }));
    assert.equal(saved2.asrFallbackEnabled, false);
    assert.equal(seen.next.asrFallbackEnabled, false);
    assert.equal(seen.prev.asrFallbackEnabled, true);
    assert.equal(seen.next.apiKey, 'secret');
    off();
    await S.saveSettings({ voiceName: '美嘉' });
    assert.equal(seen.next.asrFallbackEnabled, false); // listener removed
  } finally {
    delete globalThis.chrome;
  }
});
