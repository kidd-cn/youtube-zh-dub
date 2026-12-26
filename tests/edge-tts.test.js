'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
require('../src/shared/constants.js');
require('../src/shared/util.js');
const T = require('../src/shared/tts.js');
const E = require('../src/shared/edge-tts.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const flush = () => new Promise((r) => setImmediate(r));

// ---------------------------------------------------------------------------
// Sec-MS-GEC v2 token generation (vectors produced and validated against the
// reference edge-tts drm.py on 2026-12-26)
// ---------------------------------------------------------------------------
test('generateSecMsGec matches reference edge-tts v2 vectors', () => {
  assert.equal(E.generateSecMsGec(1798274071.0),
    '0E1778289E12B1E2-25B947E82CEECAEDE69A492C34C241324910A10CAC972B3533E6F75F4A6DEE9E');
  assert.equal(E.generateSecMsGec(0.0),
    '52BC7A17B50DFEC9-28C4394775C8751CD2F6859C030C06DB1489ACAB3B3A7651831FC26895177ED6');
  assert.equal(E.generateSecMsGec(1000000000.0),
    '5E9153719FADA922-14D2A75113EC5862E17303287DCDB197E3A671DF9FCC53C100D6B27928384B98');
  assert.equal(E.generateSecMsGec(5000000000.0),
    '2DC3C259BD13C6C6-8DEBD0262B91989BB6A18D568B8B668A407573D370CD8DED1BBB564E8D8BDEF2');
});

test('generateSecMsGec is constant inside a 5-minute window and formatted <16hex>-<64hex>', () => {
  const a = E.generateSecMsGec(1798274071.0);
  assert.equal(E.generateSecMsGec(1798273900.0), a);
  assert.equal(E.generateSecMsGec(1798273800.5), a);
  const parts = a.split('-');
  assert.equal(parts.length, 2);
  assert.equal(parts[0].length, 16);
  assert.equal(parts[1].length, 64);
  assert.match(a, /^[0-9A-F]{16}-[0-9A-F]{64}$/);
});

// ---------------------------------------------------------------------------
// Protocol builders + frame parser
// ---------------------------------------------------------------------------
test('buildEdgeTtsUrl embeds token, v2 GEC and version params', () => {
  const url = E.buildEdgeTtsUrl('wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1', 1798274071000);
  assert.ok(url.startsWith('wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1?'));
  assert.ok(url.includes('TrustedClientToken=6A5AA1D4EAFF4E9FB37E23D68491D6F4'));
  assert.ok(url.includes('Sec-MS-GEC=0E1778289E12B1E2-25B947E82CEECAEDE69A492C34C241324910A10CAC972B3533E6F75F4A6DEE9E'));
  assert.ok(url.includes('Sec-MS-GEC-Version=2-143.0.3650.75'));
});

test('buildSpeechConfigMessage requests mp3 output format', () => {
  const msg = E.buildSpeechConfigMessage();
  assert.ok(msg.startsWith('X-Timestamp:'));
  assert.ok(msg.includes('Content-Type:application/json; charset=utf-8'));
  assert.ok(msg.includes('Path:speech.config\r\n\r\n'));
  assert.ok(msg.includes('audio-24khz-48kbitrate-mono-mp3'));
});

test('buildSsmlRequest maps rate to prosody percent and escapes text', () => {
  const ssml = E.buildSsmlRequest({ text: 'a & b <c> "d" \'e\'', voiceName: 'zh-CN-XiaoxiaoNeural', rate: 1.2 });
  assert.ok(ssml.startsWith('X-RequestId:'));
  assert.match(ssml, /^X-RequestId:[0-9a-f]{32}\r\n/);
  assert.ok(ssml.includes('Content-Type:application/ssml+xml'));
  assert.ok(ssml.includes('Path:ssml\r\n\r\n'));
  assert.ok(ssml.includes('X-Timestamp:') && ssml.includes('Z\r\nPath:ssml')); // trailing Z (Microsoft bug compat)
  assert.ok(ssml.includes("<voice name='zh-CN-XiaoxiaoNeural'>"));
  assert.ok(ssml.includes("rate='+20%'"));
  assert.ok(ssml.includes('a &amp; b &lt;c&gt; &quot;d&quot; &apos;e&apos;'));
  assert.ok(ssml.endsWith('</prosody></voice></speak>'));

  // Rate clamped to the scheduler ceiling (1.3) and floor (0.5).
  assert.ok(E.buildSsmlRequest({ text: 'x', rate: 2.0 }).includes("rate='+30%'"));
  assert.ok(E.buildSsmlRequest({ text: 'x', rate: 0.2 }).includes("rate='-50%'"));
  assert.ok(E.buildSsmlRequest({ text: 'x', rate: 1.0 }).includes("rate='+0%'"));
});

test('parseAudioFrame splits header/payload and ignores non-audio frames', () => {
  function makeFrame(header, payload) {
    const enc = new TextEncoder();
    const head = enc.encode(header);
    const buf = new ArrayBuffer(2 + head.length + payload.length);
    const dv = new DataView(buf);
    dv.setUint16(0, head.length);
    new Uint8Array(buf, 2, head.length).set(head);
    new Uint8Array(buf, 2 + head.length).set(payload);
    return buf;
  }
  const frame = E.parseAudioFrame(makeFrame('Path:audio\r\n', new Uint8Array([1, 2, 3, 4])));
  assert.equal(frame.path, 'audio');
  assert.deepEqual(Array.from(frame.audio), [1, 2, 3, 4]);
  assert.equal(E.parseAudioFrame(makeFrame('Path:turn.start\r\n', new Uint8Array([9]))).path, 'other');
  assert.equal(E.parseAudioFrame(makeFrame('Path:audio\r\n', new Uint8Array([]))).audio, null);
  assert.equal(E.parseAudioFrame(new ArrayBuffer(1)), null);
  assert.equal(E.parseAudioFrame(null), null);
  assert.equal(E.isTurnEndMessage('X-RequestId:abc\r\nPath:turn.end\r\n\r\n'), true);
  assert.equal(E.isTurnEndMessage('Path:audio'), false);
});

// ---------------------------------------------------------------------------
// Voice list parsing / grouping / fallback
// ---------------------------------------------------------------------------
test('parseVoicesList filters zh voices, sorts default first, normalizes labels', () => {
  const mixed = [
    { ShortName: 'en-US-JennyNeural', Locale: 'en-US', Gender: 'Female', LocaleName: 'English (United States)' },
    { ShortName: 'zh-TW-HsiaoYuNeural', Locale: 'zh-TW', Gender: 'Female', LocaleName: 'Chinese (Taiwanese Mandarin, Traditional)' },
    { ShortName: 'zh-CN-XiaoxiaoNeural', Locale: 'zh-CN', Gender: 'Female', LocaleName: 'Chinese (Mandarin, Simplified)' },
    { ShortName: 'zh-CN-liaoning-XiaobeiNeural', Locale: 'zh-CN-liaoning', Gender: 'Female', LocaleName: 'Chinese (Northeastern Mandarin, Simplified)' },
    { ShortName: 'zh-HK-WanLungNeural', Locale: 'zh-HK', Gender: 'Male', LocaleName: 'Chinese (Cantonese, Traditional)' }
  ];
  const voices = E.parseVoicesList(mixed);
  assert.deepEqual(voices.map((v) => v.name), [
    'zh-CN-XiaoxiaoNeural',          // default first inside zh-CN
    'zh-CN-liaoning-XiaobeiNeural',  // dialects after standard voices
    'zh-TW-HsiaoYuNeural',
    'zh-HK-WanLungNeural'
  ]);
  const xiaoxiao = voices[0];
  assert.equal(xiaoxiao.displayName, '晓晓');
  assert.equal(xiaoxiao.localeLabel, '普通话（中国大陆）');
  assert.equal(xiaoxiao.genderLabel, '女');
  assert.equal(xiaoxiao.default, true);
  assert.ok(xiaoxiao.label.includes('晓晓'));
  const dialect = voices[1];
  assert.equal(dialect.baseLocale, 'zh-CN');
  assert.equal(dialect.localeLabel, '东北话（中国东北）');
  assert.equal(voices[3].genderLabel, '男');
  assert.equal(E.parseVoicesList(null).length, 0);
  assert.equal(E.parseVoicesList([]).length, 0);
});

test('static fallback list contains all 14 verified Chinese voices grouped correctly', () => {
  assert.equal(E.FALLBACK_ZH_VOICES.length, 14);
  const names = E.FALLBACK_ZH_VOICES.map((v) => v.name);
  assert.ok(names.includes('zh-CN-XiaoxiaoNeural'));
  assert.ok(names.includes('zh-CN-liaoning-XiaobeiNeural'));
  assert.ok(names.includes('zh-CN-shaanxi-XiaoniNeural'));
  assert.ok(names.includes('zh-HK-HiuGaaiNeural'));
  assert.ok(names.includes('zh-TW-HsiaoChenNeural'));
  const groups = E.groupVoicesByLocale(E.FALLBACK_ZH_VOICES);
  assert.deepEqual(groups.map((g) => g.locale), ['zh-CN', 'zh-TW', 'zh-HK']);
  assert.equal(groups[0].voices.length, 8);   // 6 standard + 2 dialects
  assert.equal(groups[1].voices.length, 3);
  assert.equal(groups[2].voices.length, 3);
  assert.equal(groups[0].label, '普通话（中国大陆）');
});

class FakeAudio {
  constructor() {
    this.handlers = {};
    this.src = '';
    this.playCount = 0;
    this.pausedCount = 0;
    this.stopped = false;
    FakeAudio.instances.push(this);
  }
  addEventListener(type, fn) { (this.handlers[type] = this.handlers[type] || []).push(fn); }
  removeEventListener() {}
  dispatch(type, ev) { (this.handlers[type] || []).slice().forEach((fn) => fn(ev || {})); }
  play() { this.playCount += 1; this.dispatch('playing'); return Promise.resolve(); }
  pause() { this.pausedCount += 1; }
  removeAttribute(k) { delete this[k]; }
  load() {}
}
FakeAudio.instances = [];

test('getEdgeVoices falls back to the embedded list when fetch fails, and uses storage cache next', async () => {
  const tts = new E.EdgeSpeechTTS({
    fetchFn: async () => { throw new Error('network down'); },
    storageArea: null,
    AudioCtor: FakeAudio,
    MediaSource: null,
    createObjectUrl: () => 'blob:fake',
    revokeObjectUrl: () => {}
  });
  const res = await tts.getEdgeVoices();
  assert.equal(res.source, 'fallback');
  assert.equal(res.voices.length, 14);
  const viaInterface = await tts.getVoices();
  assert.equal(viaInterface.length, 14);
  assert.ok(viaInterface.every((v) => /^zh/.test(v.lang)));

  // Storage cache (service-shaped entries from a previous successful fetch) wins over fallback.
  let stored = null;
  const storage = {
    get(key, cb) { cb(stored ? { [key]: stored } : {}); },
    set(obj, cb) { stored = obj.ytzh_edge_voices_cache; cb(); }
  };
  const tts2 = new E.EdgeSpeechTTS({
    fetchFn: async () => { throw new Error('network down'); },
    storageArea: storage,
    AudioCtor: FakeAudio,
    MediaSource: null,
    createObjectUrl: () => 'blob:fake',
    revokeObjectUrl: () => {}
  });
  storage.set({ ytzh_edge_voices_cache: { voices: E.FALLBACK_ZH_VOICES.map((v) => ({ ShortName: v.name, Locale: v.locale, Gender: v.gender === '男' ? 'Male' : 'Female', LocaleName: v.localeName, FriendlyName: v.friendlyName })), fetchedAt: Date.now() - 1000 } }, () => {});
  const res2 = await tts2.getEdgeVoices();
  assert.equal(res2.source, 'storage');
  assert.equal(res2.voices.length, 14);

  // Expired storage entries fall back to the embedded list.
  storage.set({ ytzh_edge_voices_cache: { voices: [], fetchedAt: Date.now() - 30 * 24 * 3600 * 1000 } }, () => {});
  const tts3 = new E.EdgeSpeechTTS({
    fetchFn: async () => { throw new Error('network down'); },
    storageArea: storage,
    AudioCtor: FakeAudio,
    MediaSource: null,
    createObjectUrl: () => 'blob:fake',
    revokeObjectUrl: () => {}
  });
  const res3 = await tts3.getEdgeVoices();
  assert.equal(res3.source, 'fallback');
});

test('getEdgeVoices returns live fetch result and persists it', async () => {
  let saved = null;
  const storage = { get(key, cb) { cb({}); }, set(obj, cb) { saved = obj.ytzh_edge_voices_cache; cb(); } };
  const live = [
    { ShortName: 'zh-CN-XiaoxiaoNeural', Locale: 'zh-CN', Gender: 'Female', LocaleName: 'Chinese (Mandarin, Simplified)', FriendlyName: 'Microsoft Xiaoxiao Online (Natural)' },
    { ShortName: 'zh-CN-YunxiNeural', Locale: 'zh-CN', Gender: 'Male', LocaleName: 'Chinese (Mandarin, Simplified)', FriendlyName: 'Microsoft Yunxi Online (Natural)' }
  ];
  const tts = new E.EdgeSpeechTTS({
    fetchFn: async () => ({ ok: true, json: async () => live }),
    storageArea: storage,
    AudioCtor: FakeAudio,
    MediaSource: null,
    createObjectUrl: () => 'blob:fake',
    revokeObjectUrl: () => {}
  });
  const res = await tts.getEdgeVoices();
  assert.equal(res.source, 'live');
  assert.equal(res.voices.length, 2);
  assert.ok(saved && saved.voices.length === 2);
  // Second call within TTL is served from memory without a fetch.
  let fetchCount = 0;
  tts.fetchFn = async () => { fetchCount += 1; return { ok: true, json: async () => live }; };
  await tts.getEdgeVoices();
  assert.equal(fetchCount, 0);
});

// ---------------------------------------------------------------------------
// FakeWebSocket / session plumbing
// ---------------------------------------------------------------------------
class FakeWebSocket {
  constructor(url) {
    this.url = url;
    this.binaryType = '';
    this.sent = [];
    this.closed = false;
    this.onopen = null;
    this.onmessage = null;
    this.onerror = null;
    this.onclose = null;
    FakeWebSocket.instances.push(this);
  }
  send(x) { this.sent.push(String(x)); }
  close() { this.closed = true; }
  open() { if (this.onopen) this.onopen(); }
  messageText(t) { if (this.onmessage) this.onmessage({ data: t }); }
  messageBinary(buf) { if (this.onmessage) this.onmessage({ data: buf }); }
  fail() { if (this.onerror) this.onerror({ message: 'ws error' }); }
  closeWith(code, reason) { this.readyState = 3; if (this.onclose) this.onclose({ code: code, reason: reason }); }
}
FakeWebSocket.instances = [];

function makeAudioFrame(samples) {
  const enc = new TextEncoder();
  const head = enc.encode('Path:audio\r\n');
  const payload = Uint8Array.from(samples);
  const buf = new ArrayBuffer(2 + head.length + payload.length);
  const dv = new DataView(buf);
  dv.setUint16(0, head.length);
  new Uint8Array(buf, 2, head.length).set(head);
  new Uint8Array(buf, 2 + head.length).set(payload);
  return buf;
}

const TURN_END = 'X-RequestId:abc\r\nPath:turn.end\r\n\r\n';

function makeEdgeTts(extra) {
  const events = [];
  const tts = new E.EdgeSpeechTTS(Object.assign({
    WebSocket: FakeWebSocket,
    AudioCtor: FakeAudio,
    MediaSource: null,
    createObjectUrl: () => 'blob:fake-' + FakeAudio.instances.length,
    revokeObjectUrl: () => {},
    onEvent: (ev) => events.push(ev)
  }, extra || {}));
  return { tts, events };
}

test('EdgeSpeechTTS.speak opens WSS, streams mp3 and emits start/end', async () => {
  FakeWebSocket.instances = [];
  FakeAudio.instances = [];
  const { tts, events } = makeEdgeTts();
  tts.speak({ id: 'u1', text: '第一句。', rate: 1.1, voiceName: 'zh-CN-XiaoxiaoNeural' });
  const ws = FakeWebSocket.instances[0];
  assert.ok(ws.url.includes('TrustedClientToken=6A5AA1D4EAFF4E9FB37E23D68491D6F4'));
  assert.ok(ws.url.includes('Sec-MS-GEC='));
  assert.ok(ws.url.includes('Sec-MS-GEC-Version=2-'));
  ws.open();
  await flush();
  assert.ok(ws.sent[0].includes('Path:speech.config'));
  const ssml = ws.sent[1];
  assert.ok(ssml.includes('Path:ssml'));
  assert.ok(ssml.includes("<voice name='zh-CN-XiaoxiaoNeural'>"));
  assert.ok(ssml.includes("rate='+10%'"));
  ws.messageBinary(makeAudioFrame([1, 2, 3]));
  ws.messageText(TURN_END);
  await flush();
  await flush();
  const audio = FakeAudio.instances[0];
  assert.ok(audio.src.startsWith('blob:fake'));
  assert.equal(events.some((ev) => ev.id === 'u1' && ev.event === 'start'), true);
  audio.dispatch('ended');
  assert.deepEqual(events[events.length - 1], { id: 'u1', event: 'end', error: null });
  assert.ok(events.every((ev) => ev.event !== 'error'));
});

test('EdgeSpeechTTS endpoint fallback: first endpoint failure tries the second', async () => {
  FakeWebSocket.instances = [];
  FakeAudio.instances = [];
  const { tts } = makeEdgeTts();
  tts.speak({ id: 'u1', text: '句子。', rate: 1, voiceName: 'zh-CN-XiaoxiaoNeural' });
  const first = FakeWebSocket.instances[0];
  first.fail(); // endpoint 0 fails -> endpoint 1
  await flush();
  assert.equal(FakeWebSocket.instances.length, 2);
  assert.ok(FakeWebSocket.instances[1].url.startsWith('wss://api.msedgeservices.com/'));
  const second = FakeWebSocket.instances[1];
  second.open();
  second.messageBinary(makeAudioFrame([9, 9]));
  second.messageText(TURN_END);
  await flush();
  await flush();
  assert.ok(FakeAudio.instances.length >= 1);
});

test('EdgeSpeechTTS diagnostics expose sanitized endpoint lifecycle metadata only', async () => {
  FakeWebSocket.instances = [];
  const diagnostics = [];
  const { tts } = makeEdgeTts({ onSocketDiagnostic: (entry) => diagnostics.push(entry) });
  tts.speak({ id: 'diag', text: '句子。', rate: 1 });
  const first = FakeWebSocket.instances[0];
  first.fail();
  await flush();
  const second = FakeWebSocket.instances[1];
  second.closeWith(1006, 'handshake blocked');
  assert.deepEqual(diagnostics.map((d) => [d.endpointIndex, d.event]), [[0, 'construct'], [0, 'error'], [1, 'construct'], [1, 'close']]);
  assert.equal(diagnostics[0].host, 'speech.platform.bing.com');
  assert.equal(diagnostics[3].closeCode, 1006);
  assert.equal(diagnostics[3].closeReason, 'handshake blocked');
  assert.ok(diagnostics.every((d) => !JSON.stringify(d).includes('?') && !JSON.stringify(d).includes('TrustedClientToken')));
});

test('EdgeSpeechTTS emits pre-start errors for connect/first-audio failures', async () => {
  FakeWebSocket.instances = [];
  FakeAudio.instances = [];
  const { tts, events } = makeEdgeTts({ firstAudioTimeoutMs: 30, connectTimeoutMs: 30 });
  tts.speak({ id: 'slow', text: '慢句。', rate: 1, voiceName: 'zh-CN-XiaoxiaoNeural' });
  FakeWebSocket.instances[0].open(); // opens but never sends audio
  await sleep(80);
  const err = events.find((ev) => ev.id === 'slow' && ev.event === 'error');
  assert.ok(err);
  assert.equal(err.error, 'edge-first-audio-timeout');
  assert.equal(tts.currentId, null);

  FakeWebSocket.instances = [];
  const { tts: tts2, events: events2 } = makeEdgeTts({ connectTimeoutMs: 25 });
  tts2.speak({ id: 'never', text: '句子。', rate: 1, voiceName: 'zh-CN-XiaoxiaoNeural' });
  await sleep(120); // both endpoints fail to open (connect timeout each)
  const err2 = events2.find((ev) => ev.id === 'never' && ev.event === 'error');
  assert.ok(err2);
  assert.equal(err2.error, 'edge-connect-timeout');
});

test('EdgeSpeechTTS prefetch: stores bytes, speak hits cache without new session', async () => {
  FakeWebSocket.instances = [];
  FakeAudio.instances = [];
  const { tts, events } = makeEdgeTts();
  const p = tts.prefetch({ text: '下一句。', rate: 1, voiceName: 'zh-CN-XiaoxiaoNeural' });
  const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
  ws.open();
  ws.messageBinary(makeAudioFrame([5, 6, 7, 8]));
  ws.messageText(TURN_END);
  const res = await p;
  assert.equal(res.cached, false);

  const countBefore = FakeWebSocket.instances.length;
  tts.speak({ id: 'u2', text: '下一句。', rate: 1, voiceName: 'zh-CN-XiaoxiaoNeural' });
  assert.equal(FakeWebSocket.instances.length, countBefore); // no new session: cache hit
  await flush();
  const audio = FakeAudio.instances[FakeAudio.instances.length - 1];
  assert.ok(audio.src.startsWith('blob:fake'));
  assert.equal(events.some((ev) => ev.id === 'u2' && ev.event === 'start'), true);
  audio.dispatch('ended');

  // Different rate -> different cache key -> new session.
  tts.speak({ id: 'u3', text: '下一句。', rate: 1.2, voiceName: 'zh-CN-XiaoxiaoNeural' });
  assert.equal(FakeWebSocket.instances.length, countBefore + 1);
  tts.cancel();
});

test('EdgeSpeechTTS prefetch LRU eviction and cancel clears cache', async () => {
  FakeWebSocket.instances = [];
  FakeAudio.instances = [];
  const { tts } = makeEdgeTts({ prefetchMax: 2 });
  async function fill(text) {
    const p = tts.prefetch({ text, rate: 1, voiceName: 'zh-CN-XiaoxiaoNeural' });
    const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
    ws.open();
    ws.messageBinary(makeAudioFrame([1]));
    ws.messageText(TURN_END);
    await p;
  }
  await fill('句子A。');
  await fill('句子B。');
  await fill('句子C。');
  assert.equal(tts.prefetchCache.size, 2);
  assert.equal(tts.prefetchCache.has(E.prefetchKey('句子A。', 'zh-CN-XiaoxiaoNeural', 1)), false); // oldest evicted
  assert.equal(tts.prefetchCache.has(E.prefetchKey('句子C。', 'zh-CN-XiaoxiaoNeural', 1)), true);

  tts.cancel();
  assert.equal(tts.prefetchCache.size, 0);
  assert.equal(tts.prefetchPending.size, 0);
});

// ---------------------------------------------------------------------------
// DualTTSProvider: per-sentence Edge -> browser fallback (PRD §8)
// ---------------------------------------------------------------------------
class FakeProvider {
  constructor(name) {
    this.name = name;
    this.onEvent = () => {};
    this.speaks = [];
    this.cancelled = 0;
    this.pausedCount = 0;
    this.resumedCount = 0;
  }
  speak(p) { this.speaks.push(Object.assign({}, p)); }
  pause() { this.pausedCount += 1; }
  resume() { this.resumedCount += 1; }
  cancel() { this.cancelled += 1; }
  emit(ev) { this.onEvent(ev); }
}

function makeDual() {
  const edge = new FakeProvider('edge');
  const browser = new FakeProvider('browser');
  const events = [];
  const states = [];
  const dual = new T.DualTTSProvider({
    edge: edge,
    browser: browser,
    onEvent: (ev) => events.push(ev),
    onState: (s) => states.push(s)
  });
  // Mirror the real offscreen wiring: provider events flow into the dual orchestrator.
  edge.onEvent = (ev) => dual._handleEdgeEvent(ev);
  browser.onEvent = (ev) => dual._handleBrowserEvent(ev);
  return { dual, edge, browser, events, states };
}

test('DualTTSProvider healthy path: edge speaks, events forwarded, state clean', () => {
  const { dual, edge, browser, events } = makeDual();
  dual.speak({ id: 'u1', text: '你好。', rate: 1, voiceName: '婷婷', edgeVoiceName: 'zh-CN-XiaoxiaoNeural' });
  assert.equal(edge.speaks.length, 1);
  assert.equal(edge.speaks[0].voiceName, 'zh-CN-XiaoxiaoNeural');
  assert.equal(edge.speaks[0].id, 'u1');
  assert.equal(browser.speaks.length, 0);
  edge.emit({ id: 'u1', event: 'start' });
  edge.emit({ id: 'u1', event: 'end' });
  assert.deepEqual(events, [
    { id: 'u1', event: 'start', error: null },
    { id: 'u1', event: 'end', error: null }
  ]);
  assert.equal(dual.getState().used, 'edge');
  assert.equal(dual.getState().edgeDown, false);
  assert.equal(dual.getState().active, false);
  assert.equal(dual.getState().currentProvider, null);
});

test('DualTTSProvider pre-start Edge failure falls back per sentence and marks Edge down (sticky)', () => {
  const { dual, edge, browser } = makeDual();
  dual.speak({ id: 'u1', text: '第一句。', rate: 1, voiceName: '婷婷', edgeVoiceName: 'zh-CN-XiaoxiaoNeural' });
  edge.emit({ id: 'u1', event: 'error', error: 'edge-first-audio-timeout' });
  // Same sentence immediately spoken by the browser provider.
  assert.equal(browser.speaks.length, 1);
  assert.equal(browser.speaks[0].id, 'u1');
  assert.equal(browser.speaks[0].text, '第一句。');
  assert.equal(browser.speaks[0].voiceName, '婷婷');
  assert.equal(dual.getState().edgeDown, true);
  assert.equal(dual.getState().lastFallbackReason, 'edge-first-audio-timeout');
  assert.ok(dual.getState().lastFallbackAt > 0);
  browser.emit({ id: 'u1', event: 'start' });
  browser.emit({ id: 'u1', event: 'end' });

  // Sticky: the next sentence does NOT try Edge again.
  const edgeCount = edge.speaks.length;
  dual.speak({ id: 'u2', text: '第二句。', rate: 1, voiceName: '', edgeVoiceName: 'zh-CN-XiaoxiaoNeural' });
  assert.equal(edge.speaks.length, edgeCount); // unchanged
  assert.equal(browser.speaks.length, 2);
  browser.emit({ id: 'u2', event: 'start' });
  browser.emit({ id: 'u2', event: 'end' });

  // Manual switch back (browser -> edge in the popup) re-enables Edge; repeated same-value
  // applies while preferred stays 'edge' must NOT clear the sticky state.
  dual.setPreferred('edge');
  assert.equal(dual.edgeDown, true);
  dual.setPreferred('browser');
  dual.setPreferred('edge');
  assert.equal(dual.edgeDown, false);
  dual.speak({ id: 'u3', text: '第三句。', rate: 1, voiceName: '', edgeVoiceName: 'zh-CN-XiaoxiaoNeural' });
  assert.equal(edge.speaks.length, edgeCount + 1);
});

test('DualTTSProvider mid-stream Edge failure falls back for that sentence only', () => {
  const { dual, edge, browser } = makeDual();
  dual.speak({ id: 'u1', text: '句子。', rate: 1, voiceName: '', edgeVoiceName: 'zh-CN-XiaoxiaoNeural' });
  edge.emit({ id: 'u1', event: 'start' });
  edge.emit({ id: 'u1', event: 'error', error: 'edge-stream-interrupted' });
  assert.equal(browser.speaks.length, 1);
  assert.equal(browser.speaks[0].id, 'u1');
  assert.equal(dual.edgeDown, false); // post-start failure stays per-sentence
  assert.equal(dual.lastFallbackReason, 'edge-stream-interrupted');
  // Next sentence tries Edge again.
  dual.speak({ id: 'u2', text: '下一句。', rate: 1, voiceName: '', edgeVoiceName: 'zh-CN-XiaoxiaoNeural' });
  assert.equal(edge.speaks.length, 2);
  edge.emit({ id: 'u2', event: 'start' });
  edge.emit({ id: 'u2', event: 'end' });
});

test('DualTTSProvider browser-only preference never touches Edge', () => {
  const { dual, edge, browser } = makeDual();
  dual.setPreferred('browser');
  dual.speak({ id: 'u1', text: '句子。', rate: 1, voiceName: '婷婷', edgeVoiceName: 'zh-CN-XiaoxiaoNeural' });
  assert.equal(edge.speaks.length, 0);
  assert.equal(browser.speaks.length, 1);
  assert.equal(dual.getState().used, 'browser');
  browser.emit({ id: 'u1', event: 'start' });
  browser.emit({ id: 'u1', event: 'end' });
});

test('DualTTSProvider pause/resume route to the owning provider; cancel emits end and clears', () => {
  const { dual, edge, browser, events } = makeDual();
  dual.speak({ id: 'u1', text: '句子。', rate: 1, voiceName: '', edgeVoiceName: 'zh-CN-XiaoxiaoNeural' });
  edge.emit({ id: 'u1', event: 'start' });
  dual.pause();
  assert.equal(edge.pausedCount, 1);
  dual.resume();
  assert.equal(edge.resumedCount, 1);
  // Failure while paused falls back to the browser and keeps it paused.
  dual.pause();
  edge.emit({ id: 'u1', event: 'error', error: 'edge-stream-interrupted' });
  assert.equal(browser.speaks[0].id, 'u1');
  assert.equal(browser.pausedCount, 1);
  browser.emit({ id: 'u1', event: 'end' });

  dual.speak({ id: 'u2', text: '句子2。', rate: 1, voiceName: '', edgeVoiceName: '' });
  edge.emit({ id: 'u2', event: 'start' });
  const len = events.length;
  dual.cancel();
  assert.equal(edge.cancelled >= 1, true);
  assert.equal(events.length, len + 1);
  assert.deepEqual(events[events.length - 1], { id: 'u2', event: 'end', error: null });
  assert.equal(dual.currentId, null);
  assert.equal(dual.currentProvider, null);
  assert.equal(dual.getState().active, false);
});

test('DualTTSProvider stale events are ignored', () => {
  const { dual, edge, browser, events } = makeDual();
  dual.speak({ id: 'u1', text: '句子。', rate: 1, voiceName: '', edgeVoiceName: '' });
  dual.cancel(); // clears current
  const len = events.length;
  edge.emit({ id: 'u1', event: 'end' }); // stale
  browser.emit({ id: 'u1', event: 'error' }); // stale
  assert.equal(events.length, len);
  assert.equal(dual.currentId, null);
});

test('DualTTSProvider preview preempts and releases the displaced sentence afterwards', () => {
  const { dual, edge, browser, events } = makeDual();
  dual.speak({ id: 'u1', text: '正在朗读。', rate: 1, voiceName: '', edgeVoiceName: 'zh-CN-XiaoxiaoNeural' });
  edge.emit({ id: 'u1', event: 'start' });
  const previewId = dual.preview({ voiceName: 'zh-CN-YunxiNeural' });
  assert.ok(String(previewId).startsWith('preview-'));
  const lastSpeak = edge.speaks[edge.speaks.length - 1];
  assert.equal(lastSpeak.id, previewId);
  assert.equal(lastSpeak.voiceName, 'zh-CN-YunxiNeural');
  assert.ok(lastSpeak.text.includes('试听'));
  assert.equal(dual.getState().previewing, true);
  edge.emit({ id: previewId, event: 'start' });
  edge.emit({ id: previewId, event: 'end' });
  // Displaced sentence receives its end only after the preview finishes.
  assert.deepEqual(events[events.length - 1], { id: 'u1', event: 'end', error: null });
  assert.equal(dual.getState().previewing, false);
  assert.equal(dual.currentId, null);
  assert.equal(browser.speaks.length, 0);
});

test('DualTTSProvider preview error still releases the displaced sentence', () => {
  const { dual, edge, events } = makeDual();
  dual.speak({ id: 'u1', text: '正在朗读。', rate: 1, voiceName: '', edgeVoiceName: 'zh-CN-XiaoxiaoNeural' });
  edge.emit({ id: 'u1', event: 'start' });
  const previewId = dual.preview({ voiceName: '' });
  edge.emit({ id: previewId, event: 'error', error: 'edge-first-audio-timeout' });
  assert.deepEqual(events[events.length - 1], { id: 'u1', event: 'end', error: null });
  // A failed preview that ran through the edge provider does not mark Edge down.
  assert.equal(dual.edgeDown, false);
});

test('DualTTSProvider browser failure after Edge fallback surfaces an error (M1 semantics)', () => {
  const { dual, edge, browser, events } = makeDual();
  dual.speak({ id: 'u1', text: '句子。', rate: 1, voiceName: '婷婷', edgeVoiceName: '' });
  edge.emit({ id: 'u1', event: 'error', error: 'edge-connect-failed' });
  browser.emit({ id: 'u1', event: 'start' });
  browser.emit({ id: 'u1', event: 'error', error: 'speechSynthesis unavailable' });
  const last = events[events.length - 1];
  assert.equal(last.event, 'error');
  assert.equal(last.id, 'u1');
});
