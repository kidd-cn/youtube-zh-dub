'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const C = require('../src/shared/constants.js');
const U = require('../src/shared/util.js');
const Cap = require('../src/shared/captions.js');
const Sch = require('../src/shared/scheduler.js');
const Adapter = require('../src/shared/youtube-adapter.js');

const SOURCE = fs.readFileSync(path.join(__dirname, '../src/content/content.js'), 'utf8');
const CAPTIONS_XML = fs.readFileSync(path.join(__dirname, 'fixtures/captions-srv3.xml'), 'utf8');
const M = C.MESSAGE;

function jsonResponse(obj, status) {
  return { ok: (status || 200) < 400, status: status || 200, json: async () => obj, text: async () => JSON.stringify(obj) };
}
function textResponse(text) {
  return { ok: true, status: 200, text: async () => text, json: async () => ({}) };
}

function playerJson(withTracks) {
  const captions = withTracks
    ? { playerCaptionsTracklistRenderer: { captionTracks: [{ baseUrl: 'https://caption.test/en', languageCode: 'en', name: { simpleText: 'English' } }] } }
    : {};
  return {
    videoDetails: { title: 'Race Test Video', shortDescription: 'desc' },
    captions,
    microformat: { playerMicroformatRenderer: { title: { simpleText: 'Race Test Video' } } }
  };
}

function createHarness(opts) {
  opts = opts || {};
  const outbound = [];
  const messages = [];
  let runtimeListener = null;
  const publicSettings = Object.assign({
    enabledPreference: true,
    baseRate: 1,
    asrFallbackEnabled: true,
    ttsProvider: 'auto',
    voiceName: '',
    hasApiKey: true
  }, opts.publicSettings || {});

  class FakeVideo {
    constructor() {
      this.currentTime = 0;
      this.duration = 200;
      this.paused = opts.paused === true;
      this.playbackRate = 1;
      this.muted = false;
      this.ended = false;
      this.listeners = {};
    }
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
    dispatch(type) {
      const ev = { target: this };
      (this.listeners[type] || []).slice().forEach((fn) => fn(ev));
    }
  }
  const video = new FakeVideo();
  const docListeners = {};
  const document = {
    title: opts.title || 'Race Test Video - YouTube',
    querySelector(sel) {
      if (opts.noVideo) return null;
      if (sel === 'video' || sel === '#movie_player video.html5-main-video') return video;
      return null;
    },
    getElementById() { return null; },
    addEventListener(type, fn) { (docListeners[type] = docListeners[type] || []).push(fn); },
    createElement() { return { style: {}, classList: { add() {}, remove() {} }, setAttribute() {}, addEventListener() {} }; }
  };

  function handleBg(msg, cb) {
    messages.push(msg);
    const respond = (resp) => cb(resp);
    if (msg.type === M.GET_PUBLIC_SETTINGS) { respond({ ok: true, settings: publicSettings }); return; }
    if (msg.type === M.SAVE_ENABLED_PREFERENCE) { outbound.push(msg); respond({ ok: true, enabledPreference: !!msg.enabled }); return; }
    if (msg.type === M.TRANSLATE) {
      outbound.push(msg);
      if (opts.onTranslate) { opts.onTranslate(msg, respond); return; }
      respond({ ok: true, translation: '译文:' + msg.text });
      return;
    }
    if (msg.type === M.TRANSLATE_CANCEL || msg.type === M.TTS_SPEAK || msg.type === M.TTS_PREFETCH ||
        msg.type === M.TTS_CANCEL || msg.type === M.TTS_PAUSE || msg.type === M.TTS_RESUME ||
        msg.type === M.START_ASR || msg.type === M.START_ASR_WITH_STREAM || msg.type === M.STOP_ASR ||
        msg.type === M.ASR_RESET || msg.type === M.ASR_SET_ACTIVE || msg.type === M.TTS_RESET_DEGRADED) {
      outbound.push(msg);
      if (opts.onBg) opts.onBg(msg, respond);
      else respond({ ok: true });
      return;
    }
    if (msg.type === M.STATE_UPDATE) {
      outbound.push(msg);
      respond({ ok: true });
      return;
    }
    respond({ ok: true });
  }

  let captionStarted = false;
  let resolveCaptionFetch = null;
  const captionFetchGate = opts.deferCaption
    ? new Promise((resolve) => { resolveCaptionFetch = resolve; })
    : null;
  let playerStarted = false;
  let playerAttempts = 0;
  let resolvePlayerFetch = null;
  const playerFetchGate = opts.deferPlayer
    ? new Promise((resolve) => { resolvePlayerFetch = resolve; })
    : null;

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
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
    Math,
    Date,
    URL,
    Uint8Array,
    Float32Array,
    AbortController,
    location: { href: 'https://www.youtube.com/watch?v=vid00001' },
    document: Object.assign(document, { scripts: opts.scripts || [] }),
    window: Object.assign({ addEventListener() {} }, opts.window || {}),
    MutationObserver: class { observe() {} disconnect() {} },
    fetch: async (url, init) => {
      if (String(url).includes('/youtubei/v1/player')) {
        playerStarted = true;
        playerAttempts++;
        if (playerFetchGate) await playerFetchGate;
        if (opts.playerJsonError) throw new Error(opts.playerJsonError);
        if (opts.playerFailTimes && playerAttempts <= opts.playerFailTimes) throw new Error('transient offline');
        return jsonResponse(opts.playerJson !== undefined ? opts.playerJson : playerJson(opts.withTracks !== false));
      }
      if (String(url).includes('caption.test')) {
        captionStarted = true;
        if (captionFetchGate) await captionFetchGate;
        if (opts.captionError) throw new Error(opts.captionError);
        return textResponse(opts.captionsXml || CAPTIONS_XML);
      }
      return { ok: false, status: 404, text: async () => '', json: async () => ({}) };
    },
    chrome: {
      runtime: {
        lastError: undefined,
        sendMessage(msg, cb) {
          handleBg(msg, cb || (() => {}));
        },
        onMessage: { addListener(fn) { runtimeListener = fn; } }
      }
    },
    YTZH: Object.assign({}, C, U, Cap, Sch, Adapter, { DubScheduler: Sch.DubScheduler })
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: 'content.js' });

  function contentSend(msg) {
    return new Promise((resolve) => {
      let done = false;
      const sendResponse = (v) => { if (!done) { done = true; resolve(v); } };
      const ret = runtimeListener(msg, {}, sendResponse);
      if (ret !== true && !done) resolve(undefined);
    });
  }
  const flush = () => new Promise((r) => setImmediate(r));
  async function waitFor(pred, timeoutMs) {
    const deadline = Date.now() + (timeoutMs || 1000);
    while (Date.now() < deadline) {
      if (pred()) return true;
      await new Promise((r) => setTimeout(r, 5));
    }
    return pred();
  }
  return {
    sandbox, video, messages, outbound, contentSend, flush, waitFor,
    playerStarted: () => playerStarted,
    playerAttempts: () => playerAttempts,
    resolvePlayerFetch: () => { if (resolvePlayerFetch) resolvePlayerFetch(); },
    captionStarted: () => captionStarted,
    resolveCaptionFetch: () => { if (resolveCaptionFetch) resolveCaptionFetch(); },
    publicSettings
  };
}

test('P0-1: toggling dubbing off during player fetch is not overwritten by late load', async () => {
  const h = createHarness({ deferPlayer: true });
  assert.ok(await h.waitFor(() => h.playerStarted()));
  const off = await h.contentSend({ type: M.SET_TOTAL_ENABLED, enabled: false });
  assert.equal(off.ok, true);
  h.resolvePlayerFetch();
  await new Promise((r) => setTimeout(r, 30));
  const state = await h.contentSend({ type: M.GET_STATE });
  assert.equal(state.totalEnabled, false);
  assert.equal(state.status, 'idle');
  assert.equal(state.mode, null);
  const saves = h.outbound.filter((m) => m.type === M.SAVE_ENABLED_PREFERENCE);
  assert.deepEqual(saves.map((m) => m.enabled), [false]);
  assert.equal(h.outbound.some((m) => m.type === M.TRANSLATE), false);
});

test('P0-1: manual switch to original during caption fetch stays original and never starts captions', async () => {
  const h = createHarness({ deferCaption: true });
  assert.ok(await h.waitFor(() => h.captionStarted()));
  const before = await h.contentSend({ type: M.GET_STATE });
  assert.equal(before.totalEnabled, true);
  const resp = await h.contentSend({ type: M.SET_MANUAL_ORIGINAL, original: true });
  assert.equal(resp.ok, true);
  h.resolveCaptionFetch();
  await new Promise((r) => setTimeout(r, 30));
  const state = await h.contentSend({ type: M.GET_STATE });
  assert.equal(state.manualOriginal, true);
  assert.equal(state.status, 'idle');
  assert.equal(state.mode, null);
  assert.match(state.message, /原声/);
  const saves = h.outbound.filter((m) => m.type === M.SAVE_ENABLED_PREFERENCE);
  assert.equal(saves.some((m) => m.enabled === true), false, 'late load must not persist enabledPreference=true');
  assert.equal(h.outbound.some((m) => m.type === M.TRANSLATE), false);
});

test('P0-3: translation requests carry requestId and are cancelled on manual original and seek', async () => {
  const held = [];
  let cancelledIds = [];
  const h = createHarness({
    onTranslate(msg, respond) { held.push({ msg, respond }); },
    onBg(msg) { if (msg.type === M.TRANSLATE_CANCEL) cancelledIds = cancelledIds.concat(msg.requestIds || []); }
  });
  assert.ok(await h.waitFor(() => held.length >= 1));
  const first = held[0].msg;
  assert.ok(first.requestId, 'TRANSLATE must carry requestId');
  assert.equal(typeof first.epoch, 'number');

  await h.contentSend({ type: M.SET_MANUAL_ORIGINAL, original: true });
  assert.ok(cancelledIds.includes(first.requestId), 'manual original should cancel in-flight translation');
  // A late success response after cancel must be ignored and not mutate state into error.
  held[0].respond({ ok: true, translation: '过期译文' });
  await new Promise((r) => setTimeout(r, 20));
  let state = await h.contentSend({ type: M.GET_STATE });
  assert.equal(state.errors.length, 0);
  assert.equal(state.manualOriginal, true);

  // Switch back, wait for a fresh translation request, then seek -> cancel again.
  await h.contentSend({ type: M.SET_MANUAL_ORIGINAL, original: false });
  assert.ok(await h.waitFor(() => held.length >= 2));
  const second = held[1].msg;
  assert.notEqual(second.requestId, first.requestId);
  h.video.currentTime = 42;
  h.video.dispatch('seeking');
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(cancelledIds.includes(second.requestId), 'seek should cancel in-flight translation');
});

test('P0-4: ASR seek/pause bumps epoch, stale results are dropped, fresh epoch accepted', async () => {
  const h = createHarness({ withTracks: false });
  assert.ok(await h.waitFor(() => h.outbound.some((m) => m.type === M.START_ASR)));
  const startMsg = h.outbound.find((m) => m.type === M.START_ASR);
  assert.ok(startMsg.captureId);
  assert.ok(Number(startMsg.epoch) >= 1);
  const captureId = startMsg.captureId;
  const oldEpoch = startMsg.epoch;
  // Let START_ASR response mark asr.started.
  await new Promise((r) => setTimeout(r, 20));
  await h.contentSend({ type: M.ASR_CAPTURE_STARTED, captureId: captureId, epoch: oldEpoch });

  // Seek: content must emit ASR_RESET with bumped epoch.
  h.video.currentTime = 30;
  h.video.dispatch('seeking');
  await h.waitFor(() => h.outbound.some((m) => m.type === M.ASR_RESET));
  const resetMsg = h.outbound.find((m) => m.type === M.ASR_RESET);
  assert.equal(resetMsg.captureId, captureId);
  assert.ok(Number(resetMsg.epoch) > Number(oldEpoch));
  const newEpoch = resetMsg.epoch;

  // Stale ASR result (old epoch) must be ignored: no translation request for its text.
  await h.contentSend({ type: M.ASR_RESULT, captureId: captureId, epoch: oldEpoch, text: 'STALE OLD SENTENCE', durationMs: 1000, rate: 1 });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(h.outbound.some((m) => m.type === M.TRANSLATE && String(m.text).includes('STALE OLD SENTENCE')), false);

  // Fresh result with current epoch is accepted and triggers translation.
  await h.contentSend({ type: M.ASR_RESULT, captureId: captureId, epoch: newEpoch, text: 'FRESH NEW SENTENCE', durationMs: 1000, rate: 1 });
  assert.ok(await h.waitFor(() => h.outbound.some((m) => m.type === M.TRANSLATE && String(m.text).includes('FRESH NEW SENTENCE'))));

  // Pause also resets ASR epoch.
  h.video.paused = true;
  h.video.dispatch('pause');
  await h.waitFor(() => h.outbound.filter((m) => m.type === M.ASR_RESET).length >= 2);
  const resets = h.outbound.filter((m) => m.type === M.ASR_RESET);
  assert.ok(Number(resets[1].epoch) > Number(newEpoch));
});

test('P1-5: transient InnerTube network failure retries once then starts captions', async () => {
  const h = createHarness({ playerFailTimes: 1 });
  assert.ok(await h.waitFor(() => h.outbound.some((m) => m.type === M.TRANSLATE)));
  assert.equal(h.playerAttempts(), 2);
  const state = await h.contentSend({ type: M.GET_STATE });
  assert.equal(state.mode, 'captions');
  assert.equal(state.status, 'loading');
});

test('P1-5: InnerTube failure falls back to page ytInitialPlayerResponse script', async () => {
  const scriptText = 'var ytInitialPlayerResponse = ' + JSON.stringify(playerJson(true)) + '; var x = 1;';
  const h = createHarness({
    playerJsonError: 'offline',
    scripts: [{ textContent: scriptText }]
  });
  assert.ok(await h.waitFor(() => h.outbound.some((m) => m.type === M.TRANSLATE)));
  assert.equal(h.playerAttempts(), 2);
  const state = await h.contentSend({ type: M.GET_STATE });
  assert.equal(state.mode, 'captions');
  assert.notEqual(state.status, 'error');
});

test('P1-5: network failure without fallback surfaces retryable error instead of silent ASR', async () => {
  const h = createHarness({ playerJsonError: 'offline' });
  assert.ok(await h.waitFor(() => h.outbound.some((m) => m.type === M.STATE_UPDATE && m.state && m.state.status === 'error')));
  const state = await h.contentSend({ type: M.GET_STATE });
  assert.equal(state.status, 'error');
  assert.match(state.message, /网络/);
  assert.equal(h.outbound.some((m) => m.type === M.START_ASR), false);
  assert.equal(h.outbound.some((m) => m.type === M.TRANSLATE), false);
});

// —— 博客模式（段落级流式配音）：全链路门控与翻转重对齐 ——

test('blog mode: local engine + captions merges units into one block, TRANSLATE carries blogMode=true', async () => {
  const held = [];
  const h = createHarness({
    publicSettings: { dubMode: 'paragraph', ttsProvider: 'local' },
    onTranslate(msg, respond) { held.push({ msg, respond }); }
  });
  assert.ok(await h.waitFor(() => held.length >= 1));
  const first = held[0].msg;
  assert.equal(first.blogMode, true, 'TRANSLATE 携带 blogMode=true');
  assert.equal(first.dubMode, 'paragraph', 'TRANSLATE 携带 dubMode=paragraph');
  assert.ok(Number.isFinite(first.windowSec) && first.windowSec >= 1, 'TRANSLATE 携带 windowSec');
  assert.ok(String(first.text).includes('First sentence here.'), '首块应含首句');
  assert.ok(String(first.text).includes('Third sentence is short.'), '三句字幕 gap<1.5s 应合并为同一块');
  const state = await h.contentSend({ type: M.GET_STATE });
  assert.equal(state.mode, 'captions');
  assert.equal(state.modeLabel.includes('本地引擎'), false, '博客模式生效时不应出现非本地提示');
});

test('blog mode: non-local provider keeps sentence units, blogMode=false and page hint shows', async () => {
  const held = [];
  const h = createHarness({
    publicSettings: { dubMode: 'paragraph', ttsProvider: 'minimax' },
    onTranslate(msg, respond) { held.push({ msg, respond }); }
  });
  assert.ok(await h.waitFor(() => held.length >= 1));
  assert.equal(held[0].msg.blogMode, false, '非本地音源不得携带 blogMode');
  const firstText = String(held[0].msg.text);
  assert.ok(firstText.includes('First sentence here.'), '维持逐句翻译');
  assert.equal(firstText.includes('Third sentence is short.'), false, '不得把段落合并进首句');
  const state = await h.contentSend({ type: M.GET_STATE });
  assert.match(state.modeLabel, /本地引擎/, 'modeLabel 应提示博客模式需本地引擎');
  assert.match(state.modeLabel, /逐句/, '提示应说明维持逐句');
});

test('blog mode: ASR mode never carries blogMode (ASR is a blog non-goal)', async () => {
  const held = [];
  const h = createHarness({
    publicSettings: { dubMode: 'paragraph', ttsProvider: 'local' },
    withTracks: false,
    onTranslate(msg, respond) { held.push({ msg, respond }); }
  });
  assert.ok(await h.waitFor(() => h.outbound.some((m) => m.type === M.START_ASR)));
  const startMsg = h.outbound.find((m) => m.type === M.START_ASR);
  await h.contentSend({ type: M.ASR_CAPTURE_STARTED, captureId: startMsg.captureId, epoch: startMsg.epoch });
  await h.contentSend({
    type: M.ASR_RESULT, captureId: startMsg.captureId, epoch: startMsg.epoch,
    text: 'ASR BLOG LEAK CHECK', durationMs: 1000, rate: 1
  });
  assert.ok(await h.waitFor(() => held.some((x) => String(x.msg.text).includes('ASR BLOG LEAK CHECK'))));
  const msg = held.find((x) => String(x.msg.text).includes('ASR BLOG LEAK CHECK')).msg;
  assert.equal(msg.blogMode, false, 'ASR 段翻译不得携带 blogMode');
});

test('blog mode toggle: reload units, cancel playback and in-flight translation, stale responses dropped', async () => {
  const held = [];
  const translateCancels = [];
  const h = createHarness({
    publicSettings: { dubMode: 'sentence', ttsProvider: 'local' },
    onTranslate(msg, respond) { held.push({ msg, respond }); },
    onBg(msg, respond) {
      if (msg.type === M.TRANSLATE_CANCEL) translateCancels.push(msg.requestIds || []);
      respond({ ok: true });
    }
  });
  assert.ok(await h.waitFor(() => held.length >= 1));
  const firstRequestId = held[0].msg.requestId;
  assert.equal(held[0].msg.blogMode, false);

  h.publicSettings.dubMode = 'paragraph';
  await h.contentSend({ type: M.SETTINGS_CHANGED });
  await h.flush();

  assert.ok(h.outbound.some((m) => m.type === M.TTS_CANCEL), '翻转必须取消当前播放');
  assert.ok(translateCancels.some((ids) => ids.includes(firstRequestId)), '在途逐句翻译必须被取消');
  assert.ok(
    await h.waitFor(() => held.some((x) => x.msg.blogMode === true)),
    '翻转后应立即发起新的块级翻译（不被旧 inflight 阻塞）'
  );
  const merged = held.find((x) => x.msg.blogMode === true).msg;
  assert.ok(String(merged.text).includes('First sentence here.'), '翻转后重新合并为块');
  assert.ok(String(merged.text).includes('Third sentence is short.'), '翻转后重新合并为块');

  // 翻转前的陈旧逐句响应：必须被丢弃，不得把块标记 ready 并播出
  held[0].respond({ ok: true, translation: '过期译文' });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(
    h.outbound.some((m) => m.type === M.TTS_SPEAK && String(m.text).includes('过期译文')),
    false, '陈旧逐句译文不得污染新块单元'
  );
});

test('blog mode: local->cloud provider switch reloads to sentences; cloud-side toggle never cancels playback', async () => {
  const held = [];
  const h = createHarness({
    publicSettings: { dubMode: 'paragraph', ttsProvider: 'local' },
    onTranslate(msg, respond) { held.push({ msg, respond }); }
  });
  assert.ok(await h.waitFor(() => held.some((x) => x.msg.blogMode === true)));
  assert.ok(String(held.find((x) => x.msg.blogMode === true).msg.text).includes('Third sentence is short.'));

  // 本地 → minimax：博客配音失效，应重载为逐句（取消当前播放 + 新翻译恢复单句、blogMode=false）
  h.publicSettings.ttsProvider = 'minimax';
  await h.contentSend({ type: M.SETTINGS_CHANGED });
  assert.ok(h.outbound.some((m) => m.type === M.TTS_CANCEL), '有效性变化必须取消当前播放');
  assert.ok(
    await h.waitFor(() => held.some((x) => x.msg.blogMode === false && !String(x.msg.text).includes('Third sentence is short.'))),
    '切回逐句后新翻译应为单句文本'
  );

  // 云源下翻转 blogMode：博客有效性不变（始终关闭），不得打扰当前播放
  const cancelsBefore = h.outbound.filter((m) => m.type === M.TTS_CANCEL).length;
  h.publicSettings.dubMode = 'sentence';
  await h.contentSend({ type: M.SETTINGS_CHANGED });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(
    h.outbound.filter((m) => m.type === M.TTS_CANCEL).length, cancelsBefore,
    '云源下博客开关翻转不应取消当前播放'
  );
});
