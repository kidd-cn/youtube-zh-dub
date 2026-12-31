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
    YTZH: Object.assign({}, C, U, Cap, Adapter, { DubScheduler: Sch.DubScheduler })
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
