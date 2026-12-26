'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
require('../src/shared/constants.js');
require('../src/shared/util.js');
const T = require('../src/shared/tts.js');

const VOICES = [
  { name: 'Alex', lang: 'en-US', localService: true, default: true },
  { name: 'Google 普通话（中国大陆）', lang: 'zh-CN', localService: false, default: false },
  { name: '美嘉', lang: 'zh-TW', localService: true, default: false },
  { name: '婷婷', lang: 'zh-CN', localService: true, default: true }
];

test('filterChineseVoices / pickChineseVoice chooses zh voices with preferences', () => {
  const zh = T.filterChineseVoices(VOICES);
  assert.deepEqual(zh.map((v) => v.name), ['Google 普通话（中国大陆）', '美嘉', '婷婷']);
  assert.deepEqual(zh[2], { name: '婷婷', lang: 'zh-CN', local: true, default: true });
  assert.equal(T.pickChineseVoice(VOICES, '美嘉').name, '美嘉');
  assert.equal(T.pickChineseVoice(VOICES, 'missing').name, '婷婷'); // default zh-CN
  assert.equal(T.pickChineseVoice(VOICES.slice(0, 3), '').name, 'Google 普通话（中国大陆）');
  const localTw = [{ name: 'X', lang: 'zh-TW', localService: true }];
  assert.equal(T.pickChineseVoice(localTw, '').name, 'X');
  assert.equal(T.pickChineseVoice([{ name: 'A', lang: 'en' }], ''), null);
  assert.equal(T.isChineseVoice({ lang: 'zh-HK' }), true);
  assert.equal(T.isChineseVoice({ lang: 'zh_CN' }), true);
  assert.equal(T.isChineseVoice({ lang: 'en' }), false);
  assert.equal(T.isChineseVoice(null), false);
});

class FakeUtterance {
  constructor(text) {
    this.text = text;
    this.voice = null;
    this.lang = '';
    this.rate = 1;
    this.pitch = 1;
    this.volume = 1;
    this.onstart = null;
    this.onend = null;
    this.onerror = null;
  }
}

class FakeSpeechSynthesis {
  constructor(voices, opts) {
    this.voices = voices || [];
    this.opts = opts || {};
    this.current = null;
    this.spoken = [];
    this.paused = false;
    this.resumed = false;
    this.cancelled = 0;
    this.speaking = false;
  }
  getVoices() { return this.voices; }
  addEventListener() {}
  speak(u) {
    this.spoken.push(u);
    this.current = u;
    this.speaking = true;
    if (!this.opts.neverStart) {
      Promise.resolve().then(() => {
        if (this.current === u) {
          this.speaking = true;
          if (u.onstart) u.onstart();
        }
      });
    }
  }
  cancel() {
    this.cancelled++;
    const old = this.current;
    this.current = null;
    this.speaking = false;
    if (old && old.onerror) {
      Promise.resolve().then(() => old.onerror({ error: 'interrupted' }));
    }
  }
  pause() { this.paused = true; }
  resume() { this.paused = false; this.resumed = true; }
}

const flush = () => new Promise((r) => setImmediate(r));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('BrowserSpeechTTS.getVoices filters to Chinese voices', async () => {
  const ss = new FakeSpeechSynthesis(VOICES);
  const tts = new T.BrowserSpeechTTS({ speechSynthesis: ss, SpeechSynthesisUtterance: FakeUtterance });
  const voices = await tts.getVoices();
  assert.equal(voices.length, 3);
  assert.ok(voices.every((v) => /^zh/.test(v.lang)));
});

test('BrowserSpeechTTS.speak applies Chinese voice, rate, emits start/end events', async () => {
  const ss = new FakeSpeechSynthesis(VOICES);
  const events = [];
  const tts = new T.BrowserSpeechTTS({
    speechSynthesis: ss,
    SpeechSynthesisUtterance: FakeUtterance,
    onEvent: (ev) => events.push(ev)
  });
  tts.speak({ id: 'u1', text: '大家好，欢迎收看。', rate: 1.2, voiceName: '美嘉' });
  await flush();
  assert.equal(ss.spoken.length, 1);
  const u = ss.spoken[0];
  assert.equal(u.text, '大家好，欢迎收看。');
  assert.equal(u.voice.name, '美嘉');
  assert.equal(u.lang, 'zh-TW');
  assert.equal(u.rate, 1.2);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], { id: 'u1', event: 'start', error: null });
  assert.equal(tts.currentId, 'u1');
  u.onend();
  assert.equal(events.length, 2);
  assert.deepEqual(events[1], { id: 'u1', event: 'end', error: null });
  assert.equal(tts.currentId, null);
});

test('BrowserSpeechTTS.cancel ignores self-inflicted interrupted errors and stale events', async () => {
  const ss = new FakeSpeechSynthesis(VOICES);
  const events = [];
  const tts = new T.BrowserSpeechTTS({
    speechSynthesis: ss,
    SpeechSynthesisUtterance: FakeUtterance,
    onEvent: (ev) => events.push(ev)
  });
  tts.speak({ id: 'a', text: '第一句。', rate: 1 });
  await flush();
  assert.equal(events.length, 1);
  const first = ss.spoken[0];
  tts.cancel();
  await flush();
  // interrupted from our own cancel is ignored
  assert.equal(events.length, 1);
  // Stale handlers from the cancelled utterance never emit.
  first.onend();
  first.onerror({ error: 'synthesis-failed' });
  await flush();
  assert.equal(events.length, 1);
  assert.equal(tts.currentId, null);

  // A new utterance after cancel works normally.
  tts.speak({ id: 'b', text: '第二句。', rate: 1 });
  await flush();
  assert.equal(events.length, 2);
  assert.equal(events[1].id, 'b');
  assert.equal(events[1].event, 'start');
  ss.spoken[1].onend();
  assert.equal(events[2].event, 'end');
  assert.equal(events[2].id, 'b');
});

test('BrowserSpeechTTS emits error for real synthesis failures (not interrupted)', async () => {
  const ss = new FakeSpeechSynthesis(VOICES);
  const events = [];
  const tts = new T.BrowserSpeechTTS({
    speechSynthesis: ss,
    SpeechSynthesisUtterance: FakeUtterance,
    onEvent: (ev) => events.push(ev)
  });
  tts.speak({ id: 'err', text: '测试。', rate: 1 });
  await flush();
  ss.current.onerror({ error: 'synthesis-failed' });
  const last = events[events.length - 1];
  assert.equal(last.id, 'err');
  assert.equal(last.event, 'error');
  assert.equal(last.error, 'synthesis-failed');
  assert.equal(tts.currentId, null);
});

test('BrowserSpeechTTS pause/resume proxy to speechSynthesis', async () => {
  const ss = new FakeSpeechSynthesis(VOICES);
  const tts = new T.BrowserSpeechTTS({ speechSynthesis: ss, SpeechSynthesisUtterance: FakeUtterance, onEvent: () => {} });
  tts.speak({ id: 'p', text: '暂停测试。', rate: 1 });
  await flush();
  tts.pause();
  assert.equal(ss.paused, true);
  tts.resume();
  assert.equal(ss.paused, false);
  assert.equal(ss.resumed, true);
  tts.cancel();
});

test('BrowserSpeechTTS emits error when unavailable, empty text, or start watchdog fires', async () => {
  const events = [];
  const tts = new T.BrowserSpeechTTS({
    speechSynthesis: null,
    SpeechSynthesisUtterance: null,
    onEvent: (ev) => events.push(ev)
  });
  tts.speak({ id: 'none', text: 'hi', rate: 1 });
  await sleep(10);
  assert.equal(events[0].event, 'error');
  assert.equal(events[0].id, 'none');

  const ss = new FakeSpeechSynthesis(VOICES);
  const events2 = [];
  const tts2 = new T.BrowserSpeechTTS({
    speechSynthesis: ss,
    SpeechSynthesisUtterance: FakeUtterance,
    onEvent: (ev) => events2.push(ev),
    startTimeoutMs: 25
  });
  tts2.speak({ id: 'empty', text: '   ', rate: 1 });
  await sleep(10);
  assert.equal(events2[0].event, 'error');
  assert.equal(events2[0].error, 'empty text');

  const ss2 = new FakeSpeechSynthesis(VOICES, { neverStart: true });
  const events3 = [];
  const tts3 = new T.BrowserSpeechTTS({
    speechSynthesis: ss2,
    SpeechSynthesisUtterance: FakeUtterance,
    onEvent: (ev) => events3.push(ev),
    startTimeoutMs: 25
  });
  tts3.speak({ id: 'hang', text: '不会开始的句子。', rate: 1 });
  await sleep(60);
  assert.equal(events3.length, 1);
  assert.equal(events3[0].event, 'error');
  assert.equal(events3[0].id, 'hang');
  assert.equal(events3[0].error, 'start-timeout');
});
