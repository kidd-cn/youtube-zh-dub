'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const C = require('../src/shared/constants.js');
const U = require('../src/shared/util.js');
const S = require('../src/shared/settings.js');

const SOURCE = fs.readFileSync(path.join(__dirname, '../src/offscreen/offscreen.js'), 'utf8');

function createHarness(options) {
  const opts = options || {};
  const outbound = [];
  let onMessage = null;
  const storageSettings = opts.settings || C.DEFAULT_SETTINGS;

  class FakeTTSManager {
    constructor(o) {
      this.settings = o.settings;
      this.fetchFn = o.fetchFn;
      this.onEvent = o.onEvent;
      this.calls = [];
      this.active = false;
      this.usedProvider = 'fake';
      this._id = FakeTTSManager.instances.length;
      FakeTTSManager.instances.push(this);
    }
    setSettings(s) { this.calls.push(['setSettings', s]); this.settings = s; }
    speak(p) { this.calls.push(['speak', p]); this.active = true; }
    prefetch(p) { this.calls.push(['prefetch', p]); }
    pause() { this.calls.push(['pause']); }
    resume() { this.calls.push(['resume']); }
    cancel() { this.calls.push(['cancel']); this.active = false; }
    preview(p) { this.calls.push(['preview', p]); return Promise.resolve({ ok: true, previewId: 'pv1', provider: p.provider || 'browser' }); }
    resetDegraded() { this.calls.push(['resetDegraded']); }
    getState() { return { active: this.active, usedProvider: this.usedProvider, serial: this._id }; }
    emit(ev) { this.onEvent(ev); }
  }
  FakeTTSManager.instances = [];

  class FakeBrowserSpeechTTS {
    constructor() { this.calls = []; this.voiced = []; }
    async getVoices() { return [{ name: 'v1', lang: 'zh-CN' }]; }
    cancel() { this.calls.push('cancel'); }
  }

  class FakeAudioSegmenter {
    constructor() { this.resets = 0; this.discards = 0; this.feeds = 0; FakeAudioSegmenter.instances.push(this); }
    feed() {
      this.feeds++;
      return FakeAudioSegmenter.nextChunk ? [FakeAudioSegmenter.nextChunk] : [];
    }
    reset() { this.resets++; }
    discard() { this.discards++; }
  }
  FakeAudioSegmenter.instances = [];
  FakeAudioSegmenter.nextChunk = null;

  const streams = [];
  let processorSeq = 0;
  class FakeAudioContext {
    constructor() {
      this.state = 'running';
      this.sampleRate = 16000;
      this.destination = {};
      this.closed = false;
      this.processors = [];
      FakeAudioContext.instances.push(this);
    }
    async resume() {}
    async close() { this.closed = true; }
    createMediaStreamSource(stream) { return { stream, disconnected: false, connect() {}, disconnect() { this.disconnected = true; } }; }
    createScriptProcessor() {
      const proc = { index: processorSeq++, onaudioprocess: null, disconnected: false, connect() {}, disconnect() { this.disconnected = true; } };
      this.processors.push(proc);
      return proc;
    }
    createGain() { return { gain: { value: 1 }, disconnected: false, connect() {}, disconnect() { this.disconnected = true; } }; }
  }
  FakeAudioContext.instances = [];

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    AbortController,
    Blob,
    Uint8Array,
    Float32Array,
    Math,
    Date,
    Promise,
    Map,
    Set,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Error,
    JSON,
    chrome: {
      runtime: {
        lastError: undefined,
        sendMessage(msg, cb) {
          outbound.push(msg);
          if (cb && msg && msg.type === C.MESSAGE.OFFSCREEN_GET_SETTINGS) {
            cb({ ok: true, settings: opts.publicSettings || storageSettings });
            return;
          }
          if (cb) cb({ ok: true });
        },
        onMessage: { addListener(fn) { onMessage = fn; } }
      }
    },
    window: { addEventListener() {} },
    navigator: {
      mediaDevices: {
        async getUserMedia() {
          const stream = { stopped: false, getTracks() { return [{ stop: () => { stream.stopped = true; } }]; } };
          streams.push(stream);
          return stream;
        }
      }
    },
    AudioContext: FakeAudioContext,
    YTZH: Object.assign({}, C, U, opts.extraShared || {}, {
      DEFAULT_SETTINGS: C.DEFAULT_SETTINGS,
      normalizeTtsSettings: S.sanitizeSettings,
      TTSManager: FakeTTSManager,
      BrowserSpeechTTS: FakeBrowserSpeechTTS,
      AudioSegmenter: FakeAudioSegmenter,
      encodeWavPcm16: () => new Uint8Array([1, 2, 3]),
      uint8ArrayToBase64: () => 'QUJD',
      nextLocalId: (p) => (p || 'id') + '-' + (++processorSeq)
    })
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: 'offscreen.js' });

  function dispatch(msg) {
    return new Promise((resolve) => {
      let done = false;
      const sendResponse = (v) => { if (!done) { done = true; resolve(v); } };
      const ret = onMessage(msg, {}, sendResponse);
      if (ret !== true && !done) resolve(undefined);
    });
  }
  const flush = () => new Promise((r) => setImmediate(r));
  return { sandbox, dispatch, flush, outbound, FakeTTSManager, FakeBrowserSpeechTTS, FakeAudioSegmenter, FakeAudioContext, streams };
}

const M = C.MESSAGE;

test('offscreen isolates TTS managers and events per tab; cancel/release only affects target tab', async () => {
  const h = createHarness();
  await h.dispatch({ type: M.OFFSCREEN_TTS_SPEAK, tabId: 11, id: 'a1', text: '第一', rate: 1 });
  await h.dispatch({ type: M.OFFSCREEN_TTS_SPEAK, tabId: 22, id: 'b1', text: '第二', rate: 1 });
  assert.equal(h.FakeTTSManager.instances.length, 2);
  const m11 = h.FakeTTSManager.instances[0];
  const m22 = h.FakeTTSManager.instances[1];
  assert.equal(m11.calls[0][0], 'speak');
  assert.equal(m22.calls[0][0], 'speak');

  m11.emit({ id: 'a1', event: 'start' });
  m22.emit({ id: 'b1', event: 'start' });
  const events = h.outbound.filter((m) => m.type === M.OFFSCREEN_TTS_EVENT);
  assert.equal(events.length, 2);
  assert.equal(events[0].tabId, 11);
  assert.equal(events[0].id, 'a1');
  assert.equal(events[1].tabId, 22);
  assert.equal(events[1].id, 'b1');

  await h.dispatch({ type: M.OFFSCREEN_TTS_PAUSE, tabId: 11 });
  assert.deepEqual(m11.calls.at(-1), ['pause']);
  assert.equal(m22.calls.some((c) => c[0] === 'pause'), false);

  await h.dispatch({ type: M.OFFSCREEN_TTS_CANCEL, tabId: 11 });
  assert.deepEqual(m11.calls.at(-1), ['cancel']);
  assert.equal(m22.calls.some((c) => c[0] === 'cancel'), false);

  await h.dispatch({ type: M.OFFSCREEN_TTS_CANCEL, tabId: 11, release: true });
  assert.equal(m11.calls.filter((c) => c[0] === 'cancel').length, 2);
  // Released tab has no manager; pause is a no-op, new speak creates a fresh manager.
  const before = m11.calls.length;
  await h.dispatch({ type: M.OFFSCREEN_TTS_PAUSE, tabId: 11 });
  assert.equal(m11.calls.length, before);
  await h.dispatch({ type: M.OFFSCREEN_TTS_SPEAK, tabId: 11, id: 'a2', text: '新句', rate: 1 });
  assert.equal(h.FakeTTSManager.instances.length, 3);
  assert.notEqual(h.FakeTTSManager.instances[2], m11);
  assert.equal(m22.calls.some((c) => c[0] === 'cancel'), false);
});

test('partial TTS settings merge without dropping other fields; full settings reset', async () => {
  const base = Object.assign({}, C.DEFAULT_SETTINGS, {
    ttsProvider: 'local',
    localEndpoint: 'http://127.0.0.1:8377',
    localRefAudio: 'QUJD',
    localRefText: '旧参考',
    minimaxApiKey: 'mk'
  });
  const h = createHarness({ settings: base });
  await h.dispatch({ type: M.OFFSCREEN_TTS_SPEAK, tabId: 5, id: 's1', text: '你好', rate: 1 });
  const manager = h.FakeTTSManager.instances[0];
  assert.equal(manager.settings.localRefAudio, 'QUJD');
  assert.equal(manager.settings.minimaxApiKey, 'mk');

  await h.dispatch({ type: M.OFFSCREEN_APPLY_TTS_SETTINGS, settings: { localRefText: '新参考' }, partial: true });
  assert.equal(manager.settings.localRefText, '新参考');
  assert.equal(manager.settings.localRefAudio, 'QUJD');
  assert.equal(manager.settings.minimaxApiKey, 'mk');
  assert.equal(manager.settings.localEndpoint, 'http://127.0.0.1:8377');

  await h.dispatch({ type: M.OFFSCREEN_APPLY_TTS_SETTINGS, settings: { ttsProvider: 'browser' } });
  assert.equal(manager.settings.ttsProvider, 'browser');
  assert.equal(manager.settings.localRefAudio, '');
  assert.equal(manager.settings.minimaxApiKey, '');
});

test('preview uses an isolated manager and never emits events to tab schedulers', async () => {
  const h = createHarness();
  await h.dispatch({ type: M.OFFSCREEN_TTS_SPEAK, tabId: 7, id: 't1', text: '正文', rate: 1 });
  const tabManager = h.FakeTTSManager.instances[0];
  const beforeCalls = tabManager.calls.length;

  const res = await h.dispatch({ type: M.OFFSCREEN_TTS_PREVIEW, tabId: 7, provider: 'browser', text: '试听' });
  assert.equal(res.ok, true);
  assert.equal(h.FakeTTSManager.instances.length, 2);
  const previewManager = h.FakeTTSManager.instances[1];
  assert.notEqual(previewManager, tabManager);
  assert.equal(tabManager.calls.length, beforeCalls);
  assert.deepEqual(previewManager.calls.at(-1)[0], 'preview');

  previewManager.emit({ id: 'pv1', event: 'end' });
  assert.equal(h.outbound.filter((m) => m.type === M.OFFSCREEN_TTS_EVENT).length, 0);
});

test('ASR capture is per-tab and chunks carry captureId + epoch across reset', async () => {
  const h = createHarness();
  h.FakeAudioSegmenter.nextChunk = null;
  const r1 = await h.dispatch({ type: M.OFFSCREEN_START_CAPTURE, tabId: 1, streamId: 'stream-1', captureId: 'capA', epoch: 3, active: true });
  assert.equal(r1.ok, true);
  const r2 = await h.dispatch({ type: M.OFFSCREEN_START_CAPTURE, tabId: 2, streamId: 'stream-2', captureId: 'capB', epoch: 5, active: true });
  assert.equal(r2.ok, true);
  // Starting tab 2 capture must not stop tab 1's stream.
  assert.equal(h.streams[0].stopped, false);
  assert.equal(h.FakeAudioContext.instances.length, 2);

  // Restarting tab 2 only stops tab 2's old capture.
  const r2b = await h.dispatch({ type: M.OFFSCREEN_START_CAPTURE, tabId: 2, streamId: 'stream-2b', captureId: 'capB2', epoch: 6, active: true });
  assert.equal(r2b.ok, true);
  assert.equal(h.streams[0].stopped, false);
  assert.equal(h.streams[1].stopped, true);

  h.FakeAudioSegmenter.nextChunk = { hasSpeech: true, pcm: new Int16Array(900), startMs: 100, endMs: 500, durationMs: 400 };
  const proc1 = h.FakeAudioContext.instances[0].processors[0];
  proc1.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(4096) } });
  let chunks = h.outbound.filter((m) => m.type === M.OFFSCREEN_ASR_CHUNK);
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].tabId, 1);
  assert.equal(chunks[0].captureId, 'capA');
  assert.equal(chunks[0].epoch, 3);

  // RESET bumps epoch, deactivates, discards old segmenter state.
  const reset = await h.dispatch({ type: M.OFFSCREEN_ASR_RESET, tabId: 1, captureId: 'capA', epoch: 9, active: false });
  assert.equal(reset.ok, true);
  proc1.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(4096) } });
  chunks = h.outbound.filter((m) => m.type === M.OFFSCREEN_ASR_CHUNK);
  assert.equal(chunks.length, 1, 'inactive reset capture must not emit chunks');

  const mismatch = await h.dispatch({ type: M.OFFSCREEN_ASR_SET_ACTIVE, tabId: 1, captureId: 'wrong', epoch: 9, active: true });
  assert.equal(mismatch.ok, false);
  const active = await h.dispatch({ type: M.OFFSCREEN_ASR_SET_ACTIVE, tabId: 1, captureId: 'capA', epoch: 9, active: true, baseVideoTime: 12, rate: 1 });
  assert.equal(active.ok, true);
  proc1.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(4096) } });
  chunks = h.outbound.filter((m) => m.type === M.OFFSCREEN_ASR_CHUNK);
  assert.equal(chunks.length, 2);
  assert.equal(chunks[1].epoch, 9);
  assert.equal(chunks[1].captureId, 'capA');
  assert.ok(Math.abs(chunks[1].baseVideoTime - 12.1) < 0.01);

  // Stopping tab 1 leaves tab 2 capture running.
  await h.dispatch({ type: M.OFFSCREEN_STOP_CAPTURE, tabId: 1 });
  assert.equal(h.streams[0].stopped, true);
  assert.equal(h.streams[2].stopped, false);
  const proc2 = h.FakeAudioContext.instances[2].processors[0];
  proc2.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(4096) } });
  chunks = h.outbound.filter((m) => m.type === M.OFFSCREEN_ASR_CHUNK);
  assert.equal(chunks.length, 3);
  assert.equal(chunks[2].tabId, 2);
  assert.equal(chunks[2].epoch, 6);
});

test('OFFSCREEN_GET_DIAGNOSTICS returns a bounded metrics snapshot fed by TTS events', async () => {
  const Metrics = require('../src/shared/metrics.js');
  const h = createHarness({ extraShared: { createMetricsStore: Metrics.createMetricsStore } });
  await h.dispatch({ type: M.OFFSCREEN_TTS_SPEAK, tabId: 7, id: 's1', text: '一句', rate: 1 });
  const m7 = h.FakeTTSManager.instances.at(-1);
  m7.emit({ id: 's1', event: 'start' });
  m7.emit({ id: 's1', event: 'end' });
  m7.emit({ id: 's2', event: 'start' });
  m7.emit({ id: 's2', event: 'error', error: { code: 'timeout', message: '超时' } });

  const resp = await h.dispatch({ type: M.OFFSCREEN_GET_DIAGNOSTICS });
  assert.equal(resp.ok, true);
  assert.ok(resp.diagnostics);
  assert.equal(resp.diagnostics.ttsManagers, 1);
  assert.equal(resp.diagnostics.activeSpeech, 0); // end/error 都已结清
  const counters = resp.diagnostics.metrics.counters;
  assert.equal(counters.tts_start, 2);
  assert.equal(counters.tts_end, 1);
  assert.equal(counters.tts_error, 1);
  const timing = resp.diagnostics.metrics.timings.tts_speech_ms;
  assert.equal(timing.count, 2);
  assert.equal(timing.minMs, 0); // 同步 emit，耗时应为 0ms 左右
  const errEvents = resp.diagnostics.metrics.events.filter((e) => e.name === 'tts_error');
  assert.equal(errEvents.length, 1);
  assert.equal(errEvents[0].detail, 'timeout');
});
