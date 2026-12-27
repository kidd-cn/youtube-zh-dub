'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
require('../src/shared/constants.js');
const A = require('../src/shared/azure-tts.js');

test('Azure voice list uses official endpoint and filters Chinese voices', async () => {
  let request;
  const tts = new A.AzureSpeechTTS({ fetchFn: async (url, init) => { request = { url, init }; return { ok: true, json: async () => [{ ShortName: 'en-US-JennyNeural', Locale: 'en-US' }, { ShortName: 'zh-CN-XiaoxiaoNeural', Locale: 'zh-CN', LocalName: '晓晓' }, { ShortName: 'zh-HK-HiuGaaiNeural', Locale: 'zh-HK' }] }; } });
  tts.setSettings({ azureSpeechKey: 'test-key', azureRegion: 'eastasia' });
  const result = await tts.getAzureVoices();
  assert.match(request.url, /^https:\/\/eastasia\.tts\.speech\.microsoft\.com\/cognitiveservices\/voices\/list$/);
  assert.equal(request.init.headers['Ocp-Apim-Subscription-Key'], 'test-key');
  assert.deepEqual(result.voices.map(v => v.name), ['zh-CN-XiaoxiaoNeural', 'zh-HK-HiuGaaiNeural']);
});

test('Azure synthesis posts escaped SSML and required headers', async () => {
  let request;
  const tts = new A.AzureSpeechTTS({ fetchFn: async (url, init) => { request = { url, init }; return { ok: true, blob: async () => new Blob(['mp3']) }; } });
  tts.setSettings({ azureSpeechKey: 'key', azureRegion: 'eastasia', azureVoiceName: 'zh-CN-XiaoxiaoNeural' });
  await tts.synthesize({ text: 'a < b', rate: 1.2 });
  assert.match(request.url, /\/cognitiveservices\/v1$/);
  assert.equal(request.init.headers['X-Microsoft-OutputFormat'], 'audio-24khz-48kbitrate-mono-mp3');
  assert.match(request.init.body, /a &lt; b/);
  assert.match(request.init.body, /rate="20%"/);
});

test('Azure failures use static Chinese fallback and invalid regions cannot form URLs', async () => {
  const tts = new A.AzureSpeechTTS({ fetchFn: async () => { throw new Error('offline'); } });
  tts.setSettings({ azureSpeechKey: 'key', azureRegion: 'eastasia' });
  const fallback = await tts.getAzureVoices();
  assert.equal(fallback.source, 'fallback');
  assert.ok(fallback.voices.some(v => v.name === 'zh-CN-XiaoxiaoNeural'));
  tts.setSettings({ azureRegion: 'eastasia.evil' });
  assert.equal(tts.configured(), false);
  assert.equal(A.validAzureRegion('eastasia'), true);
  assert.equal(A.validAzureRegion('eastasia.evil'), false);
});
