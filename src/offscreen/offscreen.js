/*
 * Offscreen document (loaded by the service worker):
 *  - Owns BYOK natural TTS playback (MiniMax / 豆包 / 智谱 / Azure) with automatic
 *    per-sentence browser SpeechSynthesis fallback and sticky degradation.
 *  - Owns tab audio capture + PCM16 WAV segmentation for the ASR fallback.
 *
 * TTS lives here (not in the content script) so tabCapture in ASR mode does not re-capture
 * the Chinese TTS audio, and so background tabs are not throttled.
 */
(function () {
  'use strict';
  const Y = globalThis.YTZH;
  const M = Y.MESSAGE;
  const ASR = Y.ASR;

  // ---------------------------------------------------------------------------
  // TTS: per-tab TTSManager instances (natural providers + browser fallback).
  // Preview uses its own manager/event channel so popup audition never preempts a tab.
  // ---------------------------------------------------------------------------
  const providerFetch = typeof fetch === 'function' ? fetch.bind(globalThis) : null;
  let ttsSettings = Y.normalizeTtsSettings(Y.DEFAULT_SETTINGS);

  // ---------------------------------------------------------------------------
  // Observability (P2-1): bounded metrics ring for TTS events. Guarded so the
  // node test harness (which does not load metrics.js) keeps working.
  // ---------------------------------------------------------------------------
  const metrics = typeof Y.createMetricsStore === 'function'
    ? Y.createMetricsStore({ maxSamples: 120, maxEvents: 60 })
    : null;
  // utterance id -> start timestamp（有界：end/error 时删除，上限 64 防泄漏）
  const speechStarts = new Map();
  const SPEECH_STARTS_MAX = 64;

  function observeTtsEvent(ev, provider) {
    if (!metrics || !ev || !ev.id) return;
    const event = String(ev.event || '');
    if (event === 'start') {
      if (speechStarts.size >= SPEECH_STARTS_MAX) {
        const oldest = speechStarts.keys().next();
        if (!oldest.done) speechStarts.delete(oldest.value);
      }
      speechStarts.set(ev.id, Date.now());
      metrics.inc('tts_start');
      return;
    }
    if (event !== 'end' && event !== 'error') return;
    const startedAt = speechStarts.get(ev.id);
    speechStarts.delete(ev.id);
    const errCode = ev.error && ev.error.code ? String(ev.error.code) : '';
    if (event === 'error') {
      metrics.inc('tts_error');
      metrics.event('tts_error', errCode || (ev.error && ev.error.message) || 'unknown');
      if (startedAt) metrics.observe('tts_speech_ms', Date.now() - startedAt, { error: 1, provider: provider || '' });
      return;
    }
    metrics.inc('tts_end');
    if (startedAt) metrics.observe('tts_speech_ms', Date.now() - startedAt, { provider: provider || '' });
  }

  function tabKey(tabId) {
    return tabId == null ? '__global__' : String(tabId);
  }

  function sendTtsEventFor(tabId, manager, ev) {
    observeTtsEvent(ev, manager && manager.usedProvider);
    const msg = {
      type: M.OFFSCREEN_TTS_EVENT,
      tabId: tabId == null ? null : tabId,
      id: ev.id,
      event: ev.event,
      error: ev.error || null,
      provider: (manager && manager.usedProvider) || null
    };
    try {
      chrome.runtime.sendMessage(msg, function () { void chrome.runtime.lastError; });
    } catch (e) { /* extension shutting down */ }
  }

  const ttsManagers = new Map(); // tabKey -> { tabId, manager }

  function createManager(tabId, onEvent) {
    return new Y.TTSManager({
      settings: Y.normalizeTtsSettings(Object.assign({}, ttsSettings)),
      fetchFn: providerFetch,
      onEvent: onEvent
    });
  }

  function getTtsEntry(tabId, create) {
    const key = tabKey(tabId);
    let entry = ttsManagers.get(key);
    if (!entry && create) {
      const manager = createManager(tabId, function (ev) { sendTtsEventFor(tabId, manager, ev); });
      entry = { tabId: tabId, manager: manager };
      ttsManagers.set(key, entry);
    }
    return entry || null;
  }

  function releaseTtsEntry(tabId) {
    const key = tabKey(tabId);
    const entry = ttsManagers.get(key);
    if (!entry) return;
    try { entry.manager.cancel(); } catch (e) {}
    ttsManagers.delete(key);
  }

  let previewManager = null;
  function getPreviewManager() {
    if (!previewManager) {
      // No-op event handler: preview audio/events never touch tab schedulers.
      previewManager = createManager(null, function () {});
    }
    previewManager.setSettings(Y.normalizeTtsSettings(Object.assign({}, ttsSettings)));
    return previewManager;
  }

  const voiceBrowser = new Y.BrowserSpeechTTS({});

  // Offscreen documents have no chrome.storage: the service worker pushes TTS settings on
  // change (OFFSCREEN_APPLY_TTS_SETTINGS) and answers the boot-time OFFSCREEN_GET_SETTINGS.
  function applyTtsSettings(payload, partial) {
    if (partial) {
      ttsSettings = Y.normalizeTtsSettings(Object.assign({}, ttsSettings, payload || {}));
    } else {
      ttsSettings = Y.normalizeTtsSettings(payload || {});
    }
    ttsManagers.forEach(function (entry) {
      try { entry.manager.setSettings(Y.normalizeTtsSettings(Object.assign({}, ttsSettings))); } catch (e) {}
    });
    if (previewManager) {
      try { previewManager.setSettings(Y.normalizeTtsSettings(Object.assign({}, ttsSettings))); } catch (e) {}
    }
  }

  function activeStateSnapshot(preferredTabId) {
    // 请求带 tabId 时优先返回该标签页自己的 manager 状态（计数与音源不跨标签页串味）；
    // 该标签页没有 manager 或未带 tabId 时沿用原回退逻辑。
    if (preferredTabId != null) {
      const own = [...ttsManagers.values()].find(function (entry) {
        return String(entry.tabId) === String(preferredTabId);
      });
      if (own) return own.manager.getState();
    }
    let fallback = null;
    let active = null;
    ttsManagers.forEach(function (entry) {
      const st = entry.manager.getState();
      if (!fallback) fallback = st;
      if (st.active && !active) active = st;
    });
    if (active) return active;
    if (previewManager) {
      const pst = previewManager.getState();
      if (pst.active) return pst;
      if (!fallback) fallback = pst;
    }
    if (fallback) return fallback;
    const defaultManager = createManager(null, function () {});
    return defaultManager.getState();
  }

  // Boot: pull current TTS settings from the service worker. Message handlers that depend
  // on credentials/voices await this so a freshly created offscreen document never reports
  // defaults before the first settings sync completes.
  let bootSettled = false;
  let resolveBootSettings;
  const bootSettingsPromise = new Promise(function (resolve) { resolveBootSettings = resolve; });
  function finishBootSettings() {
    if (bootSettled) return;
    bootSettled = true;
    resolveBootSettings();
  }
  const bootSettingsTimer = setTimeout(finishBootSettings, 1500);
  try {
    chrome.runtime.sendMessage({ type: M.OFFSCREEN_GET_SETTINGS }, function (resp) {
      void chrome.runtime.lastError;
      if (resp && resp.ok && resp.settings) applyTtsSettings(resp.settings);
      clearTimeout(bootSettingsTimer);
      finishBootSettings();
    });
  } catch (e) {
    clearTimeout(bootSettingsTimer);
    finishBootSettings();
  }

  // ---------------------------------------------------------------------------
  // Tab capture for ASR fallback
  // ---------------------------------------------------------------------------
  const captures = new Map(); // tabId -> capture state

  function sendRuntime(msg) {
    try {
      chrome.runtime.sendMessage(msg, function () { void chrome.runtime.lastError; });
    } catch (e) { /* ignore */ }
  }

  function resampleLinear(input, fromRate, toRate) {
    if (fromRate === toRate) return input;
    const ratio = fromRate / toRate;
    const outLen = Math.max(1, Math.round(input.length / ratio));
    const out = new Float32Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const pos = i * ratio;
      const i0 = Math.floor(pos);
      const i1 = Math.min(input.length - 1, i0 + 1);
      const frac = pos - i0;
      const a = input[i0] || 0;
      const b = input[i1] || 0;
      out[i] = a + (b - a) * frac;
    }
    return out;
  }

  function stopCapture(tabId) {
    let state = null;
    if (tabId == null) {
      captures.forEach(function (c) { stopOne(c); });
      captures.clear();
      return;
    }
    state = captures.get(tabId);
    if (state) {
      stopOne(state);
      captures.delete(tabId);
    }
  }

  function stopOne(state) {
    state.active = false;
    try {
      if (state.processor) {
        state.processor.onaudioprocess = null;
        try { state.processor.disconnect(); } catch (e) {}
      }
      if (state.source) { try { state.source.disconnect(); } catch (e) {} }
      if (state.gain) { try { state.gain.disconnect(); } catch (e) {} }
      if (state.stream) {
        state.stream.getTracks().forEach(function (t) { try { t.stop(); } catch (e) {} });
      }
      if (state.ctx) {
        try { state.ctx.close(); } catch (e) {}
      }
    } catch (e) { /* ignore cleanup errors */ }
    state.processor = null;
    state.source = null;
    state.gain = null;
    state.stream = null;
    state.ctx = null;
  }

  function emitChunk(state, chunk) {
    if (!chunk || !chunk.hasSpeech) return;
    if (!chunk.pcm || chunk.pcm.length < 800) return; // < 50ms: noise, ignore
    const wav = Y.encodeWavPcm16(chunk.pcm, ASR.SAMPLE_RATE);
    if (wav.byteLength > ASR.MAX_WAV_BYTES) return;
    let wavBase64;
    try {
      wavBase64 = Y.uint8ArrayToBase64(wav);
    } catch (e) {
      return;
    }
    state.chunkIndex += 1;
    const chunkBaseVideoTime = Math.max(0, state.baseVideoTime + (chunk.startMs / 1000) * state.rate);
    sendRuntime({
      type: M.OFFSCREEN_ASR_CHUNK,
      tabId: state.tabId,
      captureId: state.captureId,
      epoch: state.epoch,
      index: state.chunkIndex,
      startMs: chunk.startMs,
      endMs: chunk.endMs,
      durationMs: chunk.durationMs,
      wavBase64: wavBase64,
      baseVideoTime: chunkBaseVideoTime,
      rate: state.rate
    });
  }

  async function startCapture(msg) {
    const tabId = msg.tabId;
    stopCapture(tabId);
    if (!msg.streamId) {
      return { ok: false, code: 'asr_capture_failed', error: '缺少标签页音频流 ID' };
    }
    let stream = null;
    let ctx = null;
    let source = null;
    let processor = null;
    let gain = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          mandatory: {
            chromeMediaSource: 'tab',
            chromeMediaSourceId: msg.streamId
          }
        },
        video: false
      });
      const targetRate = ASR.SAMPLE_RATE || 16000;
      try {
        ctx = new AudioContext({ sampleRate: targetRate });
      } catch (e) {
        ctx = new AudioContext();
      }
      if (ctx.state === 'suspended') {
        try { await ctx.resume(); } catch (e) {}
      }
      source = ctx.createMediaStreamSource(stream);
      processor = ctx.createScriptProcessor(4096, 1, 1);
      gain = ctx.createGain();
      gain.gain.value = 0; // keep the processor pulled without making captured audio audible here

      source.connect(processor);
      processor.connect(gain);
      gain.connect(ctx.destination);

      const state = {
        tabId: tabId,
        captureId: msg.captureId || Y.nextLocalId('cap'),
        epoch: Number(msg.epoch) || 0,
        stream: stream,
        ctx: ctx,
        source: source,
        processor: processor,
        gain: gain,
        segmenter: new Y.AudioSegmenter({ sampleRate: targetRate }),
        baseVideoTime: Number(msg.baseVideoTime) || 0,
        rate: Number(msg.rate) || 1,
        active: msg.active !== false,
        chunkIndex: 0
      };

      processor.onaudioprocess = function (ev) {
        if (!state.active) return;
        const input = ev.inputBuffer.getChannelData(0);
        let samples = input;
        if (ctx.sampleRate !== targetRate) {
          samples = resampleLinear(input, ctx.sampleRate, targetRate);
        } else {
          // Copy: the buffer is reused by the audio engine.
          samples = new Float32Array(input.length);
          samples.set(input);
        }
        const chunks = state.segmenter.feed(samples);
        for (let i = 0; i < chunks.length; i++) emitChunk(state, chunks[i]);
      };

      captures.set(tabId, state);
      // If playback isn't running when capture starts, discard audio until SET_ACTIVE(true).
      if (!state.active) state.segmenter.discard();
      return { ok: true, captureId: state.captureId };
    } catch (err) {
      try { if (processor) { processor.onaudioprocess = null; processor.disconnect(); } } catch (e) {}
      try { if (source) source.disconnect(); } catch (e) {}
      try { if (gain) gain.disconnect(); } catch (e) {}
      try { if (stream) stream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) {}
      try { if (ctx) ctx.close(); } catch (e) {}
      const message = (err && err.message) || String(err);
      const gesture = /activeTab|invoked|user gesture|gesture|NotAllowedError|Permission denied/i.test(message + ' ' + (err && err.name || ''));
      return {
        ok: false,
        code: gesture ? 'asr_gesture' : 'asr_capture_failed',
        error: message
      };
    }
  }

  // ---------------------------------------------------------------------------
  // Local voice-clone engine health check: queried from here so it uses the same
  // loopback fetch environment as /tts synthesis. running:false is a successful
  // query result (service not running / not ready), not a transport error.
  // ---------------------------------------------------------------------------
  const LOCAL_HEALTH_TIMEOUT_MS = 2500;

  function localHealthErrorText(err) {
    if (err && err.name === 'AbortError') return '连接超时（2.5 秒），请确认本地引擎已启动';
    const msg = String((err && err.message) || err || '');
    if (/Failed to fetch|NetworkError|Load failed/i.test(msg)) return '无法连接本地引擎，请确认本地服务已启动';
    if (/JSON|Unexpected token/i.test(msg)) return '本地引擎响应不是合法 JSON';
    return msg || '未知错误';
  }

  // ---------------------------------------------------------------------------
  // Message handler
  // ---------------------------------------------------------------------------
  chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    if (!msg || !msg.type) return false;
    const type = msg.type;

    if (type === M.OFFSCREEN_TTS_SPEAK) {
      bootSettingsPromise.then(function () {
        try {
          const entry = getTtsEntry(msg.tabId, true);
          entry.manager.speak({ id: msg.id, text: msg.text, rate: msg.rate, voiceName: msg.voiceName || '', slotSec: msg.slotSec });
          sendResponse({ ok: true });
        } catch (e) {
          sendResponse({ ok: false, error: (e && e.message) || String(e) });
        }
      });
      return true;
    }

    if (type === M.OFFSCREEN_TTS_PAUSE) {
      if (msg.tabId == null) {
        ttsManagers.forEach(function (entry) { try { entry.manager.pause(); } catch (e) {} });
      } else {
        const entry = getTtsEntry(msg.tabId, false);
        if (entry) entry.manager.pause();
      }
      sendResponse({ ok: true });
      return false;
    }

    if (type === M.OFFSCREEN_TTS_RESUME) {
      if (msg.tabId == null) {
        ttsManagers.forEach(function (entry) { try { entry.manager.resume(); } catch (e) {} });
      } else {
        const entry = getTtsEntry(msg.tabId, false);
        if (entry) entry.manager.resume();
      }
      sendResponse({ ok: true });
      return false;
    }

    if (type === M.OFFSCREEN_TTS_CANCEL) {
      if (msg.tabId != null) {
        if (msg.release) {
          releaseTtsEntry(msg.tabId);
        } else {
          const entry = getTtsEntry(msg.tabId, false);
          if (entry) entry.manager.cancel();
        }
      } else {
        ttsManagers.forEach(function (entry) { try { entry.manager.cancel(); } catch (e) {} });
        if (msg.release) ttsManagers.clear();
        if (previewManager) { try { previewManager.cancel(); } catch (e) {} }
      }
      sendResponse({ ok: true });
      return false;
    }

    if (type === M.OFFSCREEN_GET_VOICES) {
      (async function () {
        try {
          const voices = await voiceBrowser.getVoices();
          sendResponse({ ok: true, voices: voices });
        } catch (e) {
          sendResponse({ ok: false, voices: [], error: (e && e.message) || String(e) });
        }
      })();
      return true;
    }

    if (type === M.OFFSCREEN_TTS_PREFETCH) {
      bootSettingsPromise.then(function () {
        try {
          const entry = getTtsEntry(msg.tabId, true);
          entry.manager.prefetch({ text: msg.text, rate: msg.rate, voiceName: msg.voiceName || '' });
          sendResponse({ ok: true });
        } catch (e) {
          sendResponse({ ok: false, error: (e && e.message) || String(e) });
        }
      });
      return true;
    }

    if (type === M.OFFSCREEN_GET_PROVIDER_VOICES) {
      (async function () {
        try {
          await bootSettingsPromise;
          const res = await Y.getProviderVoices(msg.provider, ttsSettings, {
            fetchFn: providerFetch,
            timeoutMs: msg.timeoutMs
          });
          sendResponse(res);
        } catch (e) {
          sendResponse({
            ok: false,
            provider: msg.provider,
            voices: [],
            source: 'static',
            error: (e && e.message) || String(e)
          });
        }
      })();
      return true;
    }

    if (type === M.OFFSCREEN_TTS_LOCAL_HEALTH) {
      (async function () {
        let endpoint = '';
        let timer = null;
        try {
          await bootSettingsPromise;
          const settings = Y.normalizeTtsSettings(Object.assign({}, ttsSettings, {
            localEndpoint: msg.endpoint || ttsSettings.localEndpoint
          }));
          endpoint = settings.localEndpoint;
          if (!providerFetch) throw new Error('当前环境不支持网络请求');
          const controller = new AbortController();
          timer = setTimeout(function () { controller.abort(); }, LOCAL_HEALTH_TIMEOUT_MS);
          const res = await providerFetch(endpoint + '/health', { method: 'GET', signal: controller.signal });
          if (!res || !res.ok) {
            sendResponse({
              ok: true,
              running: false,
              modelLoaded: false,
              endpoint: endpoint,
              error: '本地引擎 HTTP ' + ((res && res.status) || '错误')
            });
            return;
          }
          const data = await res.json();
          sendResponse({
            ok: true,
            running: !!(data && data.ok !== false),
            modelLoaded: !!(data && data.model_loaded),
            endpoint: endpoint
          });
        } catch (e) {
          sendResponse({
            ok: true,
            running: false,
            modelLoaded: false,
            endpoint: endpoint,
            error: localHealthErrorText(e)
          });
        } finally {
          if (timer != null) clearTimeout(timer);
        }
      })();
      return true;
    }

    if (type === M.OFFSCREEN_GET_AZURE_VOICES) {
      (async function () {
        try {
          await bootSettingsPromise;
          const res = await Y.getProviderVoices('azure', ttsSettings, { fetchFn: providerFetch });
          sendResponse({
            ok: true,
            voices: (res && res.voices) || [],
            source: (res && res.source) || 'fallback',
            fetchedAt: (res && res.fetchedAt) || null,
            error: (res && res.error) || null
          });
        } catch (e) {
          sendResponse({ ok: false, voices: [], source: 'fallback', error: (e && e.message) || String(e) });
        }
      })();
      return true;
    }

    if (type === M.OFFSCREEN_APPLY_TTS_SETTINGS) {
      applyTtsSettings(msg.settings, !!msg.partial);
      sendResponse({ ok: true });
      return false;
    }

    if (type === M.OFFSCREEN_GET_PROVIDER_STATE) {
      bootSettingsPromise.then(function () {
        // tabId 优先命中该标签页自己的 manager：掉句计数与音源状态不跨标签页串味。
        sendResponse(Object.assign({ ok: true }, activeStateSnapshot(msg.tabId)));
      });
      return true;
    }

    if (type === M.OFFSCREEN_GET_DIAGNOSTICS) {
      sendResponse({
        ok: true,
        diagnostics: {
          generatedAt: Date.now(),
          ttsManagers: ttsManagers.size,
          activeSpeech: speechStarts.size,
          metrics: metrics ? metrics.snapshot() : null
        }
      });
      return false;
    }

    if (type === M.OFFSCREEN_TTS_RESET_DEGRADED) {
      ttsManagers.forEach(function (entry) { try { entry.manager.resetDegraded(); } catch (e) {} });
      if (previewManager) { try { previewManager.resetDegraded(); } catch (e) {} }
      sendResponse({ ok: true });
      return false;
    }

    if (type === M.OFFSCREEN_TTS_PREVIEW) {
      (async function () {
        try {
          await bootSettingsPromise;
          const manager = getPreviewManager();
          const res = await manager.preview({
            provider: msg.provider || null,
            voiceName: msg.voiceName || '',
            text: msg.text || ''
          });
          sendResponse(res);
        } catch (e) {
          sendResponse({
            ok: false,
            error: { code: (e && e.code) || 'preview', message: (e && e.message) || String(e) }
          });
        }
      })();
      return true;
    }

    if (type === M.OFFSCREEN_START_CAPTURE) {
      (async function () {
        try {
          const res = await startCapture(msg);
          sendResponse(res);
        } catch (e) {
          sendResponse({ ok: false, code: 'asr_capture_failed', error: (e && e.message) || String(e) });
        }
      })();
      return true;
    }

    if (type === M.OFFSCREEN_STOP_CAPTURE) {
      stopCapture(msg.tabId != null ? msg.tabId : null);
      sendResponse({ ok: true });
      return false;
    }

    if (type === M.OFFSCREEN_ASR_SET_ACTIVE) {
      const state = captures.get(msg.tabId);
      if (!state) {
        sendResponse({ ok: false, error: 'no capture' });
        return false;
      }
      if (msg.captureId && state.captureId !== msg.captureId) {
        sendResponse({ ok: false, error: 'capture id mismatch' });
        return false;
      }
      if (msg.epoch != null && Number(msg.epoch) !== state.epoch) {
        state.epoch = Number(msg.epoch) || 0;
        state.segmenter.reset();
      }
      if (msg.active) {
        state.active = true;
        state.captureId = msg.captureId || state.captureId;
        if (Number.isFinite(Number(msg.baseVideoTime))) state.baseVideoTime = Math.max(0, Number(msg.baseVideoTime));
        if (Number.isFinite(Number(msg.rate)) && Number(msg.rate) > 0) state.rate = Number(msg.rate);
        state.segmenter.reset();
      } else {
        state.active = false;
        state.segmenter.discard();
      }
      sendResponse({ ok: true });
      return false;
    }

    if (type === M.OFFSCREEN_ASR_RESET) {
      const state = captures.get(msg.tabId);
      if (!state) {
        sendResponse({ ok: false, error: 'no capture' });
        return false;
      }
      if (msg.captureId && state.captureId !== msg.captureId) {
        sendResponse({ ok: false, error: 'capture id mismatch' });
        return false;
      }
      if (msg.epoch != null) state.epoch = Number(msg.epoch) || 0;
      if (Number.isFinite(Number(msg.baseVideoTime))) state.baseVideoTime = Math.max(0, Number(msg.baseVideoTime));
      if (Number.isFinite(Number(msg.rate)) && Number(msg.rate) > 0) state.rate = Number(msg.rate);
      state.segmenter.reset();
      if (msg.active === false) {
        state.active = false;
        state.segmenter.discard();
      } else if (msg.active === true) {
        state.active = true;
      }
      sendResponse({ ok: true });
      return false;
    }

    return false;
  });

  // Clean up if the offscreen document is torn down.
  window.addEventListener('pagehide', function () {
    ttsManagers.forEach(function (entry) { try { entry.manager.cancel(); } catch (e) {} });
    ttsManagers.clear();
    if (previewManager) { try { previewManager.cancel(); } catch (e) {} }
    try { voiceBrowser.cancel(); } catch (e) {}
    stopCapture(null);
  });
})();
