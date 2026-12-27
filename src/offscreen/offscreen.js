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
  // TTS: BYOK natural providers (MiniMax / 豆包 / 智谱 / Azure) + browser fallback.
  // ---------------------------------------------------------------------------
  let currentTtsTabId = null;
  const providerFetch = typeof fetch === 'function' ? fetch.bind(globalThis) : null;

  function sendTtsEvent(ev) {
    const msg = {
      type: M.OFFSCREEN_TTS_EVENT,
      tabId: currentTtsTabId,
      id: ev.id,
      event: ev.event,
      error: ev.error || null,
      provider: ttsManager.usedProvider || null
    };
    try {
      chrome.runtime.sendMessage(msg, function () { void chrome.runtime.lastError; });
    } catch (e) { /* extension shutting down */ }
  }

  let ttsSettings = Y.normalizeTtsSettings(Y.DEFAULT_SETTINGS);
  const ttsManager = new Y.TTSManager({
    settings: ttsSettings,
    fetchFn: providerFetch,
    onEvent: sendTtsEvent
  });
  const browserTts = ttsManager.browser;

  // Offscreen documents have no chrome.storage: the service worker pushes TTS settings on
  // change (OFFSCREEN_APPLY_TTS_SETTINGS) and answers the boot-time OFFSCREEN_GET_SETTINGS.
  function applyTtsSettings(payload) {
    ttsSettings = Y.normalizeTtsSettings(payload || {});
    ttsManager.setSettings(ttsSettings);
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
    stopCapture(null);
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
      currentTtsTabId = msg.tabId != null ? msg.tabId : null;
      bootSettingsPromise.then(function () {
        try {
          ttsManager.speak({ id: msg.id, text: msg.text, rate: msg.rate, voiceName: msg.voiceName || '', slotSec: msg.slotSec });
          sendResponse({ ok: true });
        } catch (e) {
          sendResponse({ ok: false, error: (e && e.message) || String(e) });
        }
      });
      return true;
    }

    if (type === M.OFFSCREEN_TTS_PAUSE) {
      ttsManager.pause();
      sendResponse({ ok: true });
      return false;
    }

    if (type === M.OFFSCREEN_TTS_RESUME) {
      ttsManager.resume();
      sendResponse({ ok: true });
      return false;
    }

    if (type === M.OFFSCREEN_TTS_CANCEL) {
      ttsManager.cancel();
      sendResponse({ ok: true });
      return false;
    }

    if (type === M.OFFSCREEN_GET_VOICES) {
      (async function () {
        try {
          const voices = await browserTts.getVoices();
          sendResponse({ ok: true, voices: voices });
        } catch (e) {
          sendResponse({ ok: false, voices: [], error: (e && e.message) || String(e) });
        }
      })();
      return true;
    }

    if (type === M.OFFSCREEN_TTS_PREFETCH) {
      currentTtsTabId = msg.tabId != null ? msg.tabId : null;
      bootSettingsPromise.then(function () {
        try {
          ttsManager.prefetch({ text: msg.text, rate: msg.rate, voiceName: msg.voiceName || '' });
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
          const res = await Y.getProviderVoices(msg.provider, ttsManager.settings, {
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
          const settings = Y.normalizeTtsSettings(Object.assign({}, ttsManager.settings, {
            localEndpoint: msg.endpoint || ttsManager.settings.localEndpoint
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
          const res = await Y.getProviderVoices('azure', ttsManager.settings, { fetchFn: providerFetch });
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
      applyTtsSettings(msg.settings);
      sendResponse({ ok: true });
      return false;
    }

    if (type === M.OFFSCREEN_GET_PROVIDER_STATE) {
      bootSettingsPromise.then(function () {
        sendResponse(Object.assign({ ok: true }, ttsManager.getState()));
      });
      return true;
    }

    if (type === M.OFFSCREEN_TTS_RESET_DEGRADED) {
      ttsManager.resetDegraded();
      sendResponse({ ok: true });
      return false;
    }

    if (type === M.OFFSCREEN_TTS_PREVIEW) {
      currentTtsTabId = msg.tabId != null ? msg.tabId : null;
      (async function () {
        try {
          await bootSettingsPromise;
          const res = await ttsManager.preview({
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
      if (Number.isFinite(Number(msg.baseVideoTime))) state.baseVideoTime = Math.max(0, Number(msg.baseVideoTime));
      if (Number.isFinite(Number(msg.rate)) && Number(msg.rate) > 0) state.rate = Number(msg.rate);
      state.segmenter.reset();
      sendResponse({ ok: true });
      return false;
    }

    return false;
  });

  // Clean up if the offscreen document is torn down.
  window.addEventListener('pagehide', function () {
    try { ttsManager.cancel(); browserTts.cancel(); } catch (e) {}
    stopCapture(null);
  });
})();
