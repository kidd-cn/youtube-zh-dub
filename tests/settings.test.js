'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../src/shared/constants.js');
require('../src/shared/util.js');
const S = require('../src/shared/settings.js');
const MT = require('../src/shared/multi-tts.js');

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

test('defaults target multi-provider auto selection and provider defaults', () => {
  assert.equal(C.DEFAULT_SETTINGS.ttsProvider, 'auto');
  assert.equal(C.DEFAULT_SETTINGS.minimaxVoiceName, 'Chinese (Mandarin)_Sweet_Lady');
  assert.equal(C.DEFAULT_SETTINGS.doubaoVoiceName, 'zh_female_tianmeitaozi_mars_bigtts');
  assert.equal(C.DEFAULT_SETTINGS.doubaoCluster, 'volcano_tts');
  assert.equal(C.DEFAULT_SETTINGS.zhipuVoiceName, 'tongtong');
  assert.equal(C.DEFAULT_SETTINGS.azureVoiceName, 'zh-CN-XiaoxiaoNeural');
});

test('sanitizeSettings handles all provider fields and rejects invalid providers', () => {
  ['auto', 'minimax', 'doubao', 'zhipu', 'azure', 'browser'].forEach((p) => {
    assert.equal(S.sanitizeSettings({ ttsProvider: p }).ttsProvider, p);
  });
  assert.equal(S.sanitizeSettings({ ttsProvider: 'weird' }).ttsProvider, 'auto');
  assert.equal(S.sanitizeSettings({ ttsProvider: null }).ttsProvider, 'auto');
  const s = S.sanitizeSettings({
    minimaxApiKey: '  mm-key ',
    minimaxGroupId: ' grp ',
    minimaxVoiceName: ' v1 ',
    doubaoAppId: ' app ',
    doubaoAccessToken: ' tok ',
    doubaoCluster: '   ',
    doubaoVoiceName: ' dv ',
    zhipuApiKey: ' zk ',
    zhipuVoiceName: ' zv ',
    azureSpeechKey: ' az ',
    azureRegion: ' EASTASIA ',
    azureVoiceName: '  zh-CN-YunxiNeural \n'
  });
  assert.equal(s.minimaxApiKey, 'mm-key');
  assert.equal(s.minimaxGroupId, 'grp');
  assert.equal(s.minimaxVoiceName, 'v1');
  assert.equal(s.doubaoAppId, 'app');
  assert.equal(s.doubaoAccessToken, 'tok');
  assert.equal(s.doubaoCluster, 'volcano_tts');
  assert.equal(s.doubaoVoiceName, 'dv');
  assert.equal(s.zhipuApiKey, 'zk');
  assert.equal(s.zhipuVoiceName, 'zv');
  assert.equal(s.azureSpeechKey, 'az');
  assert.equal(s.azureRegion, 'eastasia');
  assert.equal(s.azureVoiceName, 'zh-CN-YunxiNeural');
  assert.equal(S.sanitizeSettings({ azureRegion: 'eastasia.evil' }).azureRegion, '');
});

test('sanitizeSettings registers local voice-clone fields with loopback endpoint guard', () => {
  // 手动 local 与合法 local 字段全部保留
  const s = S.sanitizeSettings({
    ttsProvider: 'local',
    localEndpoint: ' http://127.0.0.1:9000/ ',
    localRefAudio: ' AAAA ',
    localRefText: ' 你好，世界 ',
    localVoiceName: ' my-voice '
  });
  assert.equal(s.ttsProvider, 'local');
  assert.equal(s.localEndpoint, 'http://127.0.0.1:9000');
  assert.equal(s.localRefAudio, 'AAAA');
  assert.equal(s.localRefText, '你好，世界');
  assert.equal(s.localVoiceName, 'my-voice');
  // 非法 endpoint 回退默认；默认值齐全
  assert.equal(S.sanitizeSettings({ localEndpoint: 'https://example.com/x' }).localEndpoint, 'http://127.0.0.1:8377');
  const empty = S.sanitizeSettings({});
  assert.equal(empty.localEndpoint, 'http://127.0.0.1:8377');
  assert.equal(empty.localRefAudio, '');
  assert.equal(empty.localRefText, '');
  assert.equal(empty.localVoiceName, 'my-voice');
  // localRefAudio 超过 2,800,000 字符 → 置空；恰好上限 → 保留
  assert.equal(S.sanitizeSettings({ localRefAudio: 'a'.repeat(2800001) }).localRefAudio, '');
  assert.equal(S.sanitizeSettings({ localRefAudio: 'a'.repeat(2800000) }).localRefAudio.length, 2800000);
});

test('mergeSettings merges partials without losing existing fields', () => {
  const cur = S.sanitizeSettings({ apiKey: 'k1', baseRate: 1.1, voiceName: '婷婷', minimaxApiKey: 'mm' });
  const next = S.mergeSettings(cur, { baseRate: 1.25, ttsProvider: 'minimax' });
  assert.equal(next.apiKey, 'k1');
  assert.equal(next.voiceName, '婷婷');
  assert.equal(next.minimaxApiKey, 'mm');
  assert.equal(next.baseRate, 1.25);
  assert.equal(next.ttsProvider, 'minimax');
  assert.equal(next.asrFallbackEnabled, true);
});

test('legacy v1.2 settings migrate safely while preserving credentials', () => {
  const legacyAzure = {
    apiKey: 'glm',
    ttsProvider: 'azure',
    azureSpeechKey: 'az-key',
    azureRegion: 'eastasia',
    azureVoiceName: 'zh-CN-YunxiNeural',
    baseRate: 1.1,
    enabledPreference: true
  };
  const migrated = S.migrateSettings(legacyAzure);
  assert.equal(migrated.ttsProvider, 'auto');
  const sanitized = S.sanitizeSettings(migrated);
  assert.equal(sanitized.ttsProvider, 'auto');
  assert.equal(sanitized.azureSpeechKey, 'az-key');
  assert.equal(sanitized.azureRegion, 'eastasia');
  assert.equal(sanitized.azureVoiceName, 'zh-CN-YunxiNeural');
  assert.equal(sanitized.baseRate, 1.1);
  assert.equal(sanitized.enabledPreference, true);
  // Legacy manual browser stays browser.
  assert.equal(S.migrateSettings({ ttsProvider: 'browser' }).ttsProvider, 'browser');
  // New-shape manual azure is preserved.
  const newShape = { ttsProvider: 'azure', minimaxApiKey: '', azureSpeechKey: 'k' };
  assert.equal(S.migrateSettings(newShape).ttsProvider, 'azure');
  // Old Edge fields are ignored without crashing.
  assert.equal(S.sanitizeSettings({ ttsProvider: 'edge', edgeVoice: 'x' }).ttsProvider, 'auto');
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

    // Manual provider selection persists, and legacy stored raw settings migrate on read.
    await S.saveSettings({ ttsProvider: 'doubao', doubaoAppId: ' app1 ', doubaoAccessToken: ' tok1 ' });
    const loaded = await S.getSettings();
    assert.equal(loaded.ttsProvider, 'doubao');
    assert.equal(loaded.doubaoAppId, 'app1');
    assert.equal(loaded.doubaoAccessToken, 'tok1');
    store[C.STORAGE_KEY] = { ttsProvider: 'azure', azureSpeechKey: 'legacy-key', azureRegion: 'eastasia' };
    const migrated = await S.getSettings();
    assert.equal(migrated.ttsProvider, 'auto');
    assert.equal(migrated.azureSpeechKey, 'legacy-key');
  } finally {
    delete globalThis.chrome;
  }
});

test('blogMode sanitizes and surfaces in public settings', () => {
  const on = S.sanitizeSettings({ blogMode: true });
  assert.equal(on.blogMode, true);
  const off = S.sanitizeSettings({});
  assert.equal(off.blogMode, false, '默认应为关');
  const pub = S.toPublicSettings({ blogMode: true, apiKey: 'k' });
  assert.equal(pub.blogMode, true);
});

test('pickTtsSettings carries blogMode to the offscreen TTS settings payload', () => {
  // 缺这个 key = SW → offscreen 的设置负载丢 blogMode，本地 deadline 90s 硬顶静默失效。
  const tts = S.pickTtsSettings({ blogMode: true, ttsProvider: 'local', localEndpoint: 'http://127.0.0.1:8377' });
  assert.equal(tts.blogMode, true, 'offscreen 设置负载必须携带 blogMode');
  assert.equal(MT.normalizeTtsSettings(Object.assign({}, tts)).blogMode, true, 'offscreen 归一化后仍保留');
  assert.equal(MT.normalizeTtsSettings({}).blogMode, false, '缺省归一化为关');
});

test('dubMode enum, blogMode migration and public settings', () => {
  const ok = S.sanitizeSettings({ dubMode: 'simultaneous' });
  assert.equal(ok.dubMode, 'simultaneous');
  const invalid = S.sanitizeSettings({ dubMode: 'nope' });
  assert.equal(invalid.dubMode, 'sentence', '非法值回退 sentence');
  const fresh = S.sanitizeSettings({});
  assert.equal(fresh.dubMode, 'sentence', '默认 sentence');
  // 迁移：dubMode 缺失且 blogMode=true → paragraph
  const mig = S.migrateSettings({ blogMode: true });
  assert.equal(mig.dubMode, 'paragraph', 'blogMode=true 应迁移为 paragraph');
  const migOff = S.migrateSettings({ blogMode: false });
  assert.equal(migOff.dubMode, 'sentence', 'blogMode=false 迁移为 sentence');
  const pub = S.toPublicSettings({ dubMode: 'simultaneous', apiKey: 'k' });
  assert.equal(pub.dubMode, 'simultaneous');
});
