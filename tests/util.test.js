'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../src/shared/constants.js');
const U = require('../src/shared/util.js');

test('clamp / normalizeWhitespace / truncate', () => {
  assert.equal(U.clamp(5, 0, 3), 3);
  assert.equal(U.clamp(-1, 0, 3), 0);
  assert.equal(U.normalizeWhitespace('  a\u00a0b\u200b\n c  '), 'a b c');
  assert.equal(U.truncate('abcdefgh', 4), 'abcd…');
  assert.equal(U.truncate('abc', 4), 'abc');
});

test('decodeHtmlEntities handles numeric, hex, named and double-encoded entities', () => {
  assert.equal(U.decodeHtmlEntities('It&#39;s &amp; &quot;fine&quot;'), 'It\'s & "fine"');
  assert.equal(U.decodeHtmlEntities('It&amp;#39;s'), 'It\'s');
  assert.equal(U.decodeHtmlEntities('&#x4e2d;&#x6587;'), '中文');
  assert.equal(U.decodeHtmlEntities('&unknown; stays'), '&unknown; stays');
});

test('stripNonSpeech removes captions noise markers and music notes', () => {
  assert.equal(U.stripNonSpeech('[Music] Hello ♪ world (Applause)'), 'Hello world');
  assert.equal(U.stripNonSpeech('normal text'), 'normal text');
});

test('cleanTranslation strips markdown, quotes, labels, reasoning and brackets', () => {
  assert.equal(U.cleanTranslation('  "你好，世界。"  '), '你好，世界。');
  assert.equal(U.cleanTranslation('**中文翻译：**今天天气很好。'), '今天天气很好。');
  assert.equal(U.cleanTranslation('译文: 这是一句话'), '这是一句话');
  assert.equal(U.cleanTranslation('`code` and #hash'), 'code and hash');
  assert.equal(U.cleanTranslation('你好（世界）'), '你好世界');
  assert.equal(U.cleanTranslation('你好，世界。\n第二行'), '你好，世界。 第二行');
});

test('estimateTtsDurationSec scales with rate and text length', () => {
  const d1 = U.estimateTtsDurationSec('大家好，欢迎来到这个频道。', 1);
  const d2 = U.estimateTtsDurationSec('大家好，欢迎来到这个频道。', 1.3);
  assert.ok(d1 > 1);
  assert.ok(d2 < d1);
  assert.equal(U.estimateTtsDurationSec('', 1), 0.3);
  // Latin words count as roughly 1.7 CJK units.
  assert.ok(U.estimateTtsDurationSec('hello world', 1) > 0.3);
});

test('normalizeApiKey cleans pasted keys and describeApiKey masks them', () => {
  assert.equal(U.normalizeApiKey(''), '');
  assert.equal(U.normalizeApiKey('  abc.def  '), 'abc.def');
  assert.equal(U.normalizeApiKey('\u200babc.def\ufeff\n'), 'abc.def');
  assert.equal(U.normalizeApiKey('Bearer abc.def'), 'abc.def');
  assert.equal(U.normalizeApiKey('  "Bearer abc.def"  '), 'abc.def');
  assert.equal(U.normalizeApiKey('API Key：abc.def'), 'abc.def');
  assert.equal(U.normalizeApiKey('abc.\ndef'), 'abc.def');
  const longKey = 'abcd1234efgh5678ijkl';
  const info = U.describeApiKey('  ' + longKey + '  ');
  assert.deepEqual(info, { present: true, length: 20, masked: 'abcd…ijkl（长度 20）' });
  assert.equal(U.describeApiKey('').present, false);
  assert.equal(U.describeApiKey('short').masked, '长度 5');
  assert.ok(!info.masked.includes('1234efgh'));
  assert.equal(U.describeApiKey('  \u200b  ').present, false);
});

test('language code + error helpers', () => {
  assert.equal(U.isEnglishLanguageCode('en'), true);
  assert.equal(U.isEnglishLanguageCode('en-US'), true);
  assert.equal(U.isEnglishLanguageCode('en_asr'), true);
  assert.equal(U.isEnglishLanguageCode('ko'), false);
  assert.equal(U.isEnglishLanguageCode(''), false);
  const e = U.makeError('auth', 'bad key', { status: 401 });
  assert.deepEqual(e, { code: 'auth', message: 'bad key', status: 401 });
  assert.equal(U.formatDurationMs(65000), '1分5秒');
  assert.equal(U.formatDurationMs(9000), '9秒');
});

test('pushCoalescedError merges consecutive content_safety errors and enforces max length', () => {
  const list = [];
  U.pushCoalescedError(list, { time: 1, code: 'api_error', message: 'other' }, 30);
  U.pushCoalescedError(list, { time: 2, code: 'content_safety', message: '第 1 句', status: 400 }, 30);
  U.pushCoalescedError(list, { time: 3, code: 'content_safety', message: '第 2 句', status: 400, detail: 'safety' }, 30);
  assert.equal(list.length, 2);
  assert.equal(list[1].code, 'content_safety');
  assert.equal(list[1].count, 2);
  assert.equal(list[1].message, '第 2 句');
  assert.equal(list[1].time, 3);
  assert.equal(list[1].detail, 'safety');
  U.pushCoalescedError(list, { time: 4, code: 'api_error', message: 'breaks run' }, 30);
  assert.equal(list.length, 3);
  U.pushCoalescedError(list, { time: 5, code: 'content_safety', message: '第 3 句', status: 400 }, 30);
  assert.equal(list.length, 4);
  assert.equal(list[3].count, undefined);
  const small = [];
  for (let i = 0; i < 5; i++) U.pushCoalescedError(small, { code: 'other' + i, message: 'm' }, 3);
  assert.deepEqual(small.map((x) => x.code), ['other2', 'other3', 'other4']);
});

test('hashString is deterministic and changes with whitespace differences', () => {
  assert.equal(U.hashString('hello'), U.hashString('hello'));
  assert.notEqual(U.hashString('hello'), U.hashString('hello '));
  assert.match(U.hashString('abc'), /^[0-9a-f]{8}$/);
});

test('constants match PRD-specified endpoints and models', () => {
  assert.equal(C.TRANSLATION_MODEL, 'glm-4.7-flash');
  assert.equal(C.ASR_MODEL, 'glm-asr-2512');
  assert.equal(C.TRANSLATION_ENDPOINT, 'https://open.bigmodel.cn/api/paas/v4/chat/completions');
  assert.equal(C.ASR_ENDPOINT, 'https://open.bigmodel.cn/api/paas/v4/audio/transcriptions');
  assert.equal(C.MAX_RATE, 1.3);
  assert.equal(C.ASR.MAX_CHUNK_MS <= 30000, true);
  assert.equal(C.ASR.MAX_WAV_BYTES <= 25 * 1024 * 1024, true);
  assert.equal(C.DEFAULT_SETTINGS.asrFallbackEnabled, true);
  assert.equal(C.DEFAULT_SETTINGS.enabledPreference, false);
});
