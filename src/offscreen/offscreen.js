/*
 * Offscreen document (loaded by the service worker):
 *  - Owns Azure Speech MP3 playback with automatic per-sentence browser fallback.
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
  // TTS: Azure Speech + browser SpeechSynthesis fallback.
  // ---------------------------------------------------------------------------
  let currentTtsTabId = null;

  function sendTtsEvent(ev) {
    const msg = {
      type: M.OFFSCREEN_TTS_EVENT,
      tabId: currentTtsTabId,
      id: ev.id,
      event: ev.event,
      error: ev.error || null
    };
    try {
      chrome.runtime.sendMessage(msg, function () { void chrome.runtime.lastError; });
    } catch (e) { /* extension shutting down */ }
  }

  let activeId = null, activeProvider = null, usedProvider = null, azureDown = false, fallbackReason = '';
  const browserTts = new Y.BrowserSpeechTTS({ onEvent: function (ev) { if (ev.id === activeId) { if (ev.event === 'start') usedProvider = 'browser'; sendTtsEvent(ev); } } });
  const azureTts = new Y.AzureSpeechTTS({ onEvent: function (ev) {
    if (ev.id !== activeId) return;
    if (ev.event === 'start') { usedProvider = 'azure'; sendTtsEvent(ev); return; }
    if (ev.event === 'error') { azureDown = true; fallbackReason = ev.error || 'Azure 合成失败'; activeProvider = 'browser'; browserTts.speak({ id: ev.id, text: pendingPayload.text, rate: pendingPayload.rate, voiceName: ttsSettings.voiceName }); return; }
    sendTtsEvent(ev);
  }});
  let pendingPayload = null;
  let ttsSettings = { ttsProvider: 'azure', azureSpeechKey: '', azureRegion: '', azureVoiceName: 'zh-CN-XiaoxiaoNeural', voiceName: '' };
  let lastAppliedProvider = null;

  // Offscreen documents have no chrome.storage: the service worker pushes TTS settings on
  // change (OFFSCREEN_APPLY_TTS_SETTINGS) and answers the boot-time OFFSCREEN_GET_SETTINGS.
  function applyTtsSettings(payload) {
    const src = payload && typeof payload === 'object' ? payload : {};
    ttsSettings = {
      ttsProvider: src.ttsProvider === 'browser' ? 'browser' : 'azure',
      azureSpeechKey: typeof src.azureSpeechKey === 'string' ? src.azureSpeechKey : '',
      azureRegion: typeof src.azureRegion === 'string' ? src.azureRegion : '',
      azureVoiceName: typeof src.azureVoiceName === 'string' ? src.azureVoiceName : 'zh-CN-XiaoxiaoNeural',
      voiceName: typeof src.voiceName === 'string' ? src.voiceName : ''
    };
    azureTts.setSettings(ttsSettings);
    if (ttsSettings.ttsProvider === 'azure' && lastAppliedProvider === 'browser') azureDown = false;
    lastAppliedProvider = ttsSettings.ttsProvider;
  }

  // Boot: pull current TTS settings from the service worker.
  try {
    chrome.runtime.sendMessage({ type: M.OFFSCREEN_GET_SETTINGS }, function (resp) {
      void chrome.runtime.lastError;
      if (resp && resp.ok && resp.settings) applyTtsSettings(resp.settings);
    });
  } catch (e) { /* extension shutting down */ }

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
  // Message handler
  // ---------------------------------------------------------------------------
  chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    if (!msg || !msg.type) return false;
    const type = msg.type;

    if (type === M.OFFSCREEN_TTS_SPEAK) {
      currentTtsTabId = msg.tabId != null ? msg.tabId : null;
      try {
        activeId = msg.id; pendingPayload = { text: msg.text, rate: msg.rate };
        const useAzure = ttsSettings.ttsProvider === 'azure' && !azureDown && azureTts.configured();
        activeProvider = useAzure ? 'azure' : 'browser'; usedProvider = activeProvider;
        if (useAzure) azureTts.speak({ id: msg.id, text: msg.text, rate: msg.rate, voiceName: ttsSettings.azureVoiceName });
        else browserTts.speak({ id: msg.id, text: msg.text, rate: msg.rate, voiceName: ttsSettings.voiceName });
        sendResponse({ ok: true });
      } catch (e) {
        sendResponse({ ok: false, error: (e && e.message) || String(e) });
      }
      return false;
    }

    if (type === M.OFFSCREEN_TTS_PAUSE) {
      if (activeProvider === 'azure') azureTts.pause(); else browserTts.pause();
      sendResponse({ ok: true });
      return false;
    }

    if (type === M.OFFSCREEN_TTS_RESUME) {
      if (activeProvider === 'azure') azureTts.resume(); else browserTts.resume();
      sendResponse({ ok: true });
      return false;
    }

    if (type === M.OFFSCREEN_TTS_CANCEL) {
      azureTts.cancel(); browserTts.cancel(); activeId = null; pendingPayload = null;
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
      try {
        if (ttsSettings.ttsProvider === 'azure' && !azureDown) azureTts.prefetch({
          text: msg.text,
          rate: msg.rate,
          voiceName: ttsSettings.azureVoiceName || ''
        }).catch(function () { /* prefetch is best-effort; speak falls back to live synth */ });
        sendResponse({ ok: true });
      } catch (e) {
        sendResponse({ ok: false, error: (e && e.message) || String(e) });
      }
      return false;
    }

    if (type === M.OFFSCREEN_GET_AZURE_VOICES) {
      (async function () {
        try {
          const res = await azureTts.getAzureVoices();
          sendResponse({
            ok: true,
            voices: res.voices,
            source: res.source,
            fetchedAt: res.fetchedAt || null,
            error: res.error || null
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
      sendResponse({
        ok: true,
        preferred: ttsSettings.ttsProvider, used: usedProvider, currentProvider: activeProvider,
        azureDown: azureDown, lastFallbackReason: fallbackReason, active: activeId != null,
        azureVoiceName: ttsSettings.azureVoiceName,
        ttsProvider: ttsSettings.ttsProvider
      });
      return false;
    }

    if (type === M.OFFSCREEN_TTS_PREVIEW) {
      currentTtsTabId = msg.tabId != null ? msg.tabId : null;
      try {
        const previewId = 'preview-' + Date.now(); activeId = previewId; pendingPayload = { text: msg.text || '你好，这是一段中文配音试听。', rate: 1 };
        if (ttsSettings.ttsProvider === 'azure' && !azureDown && azureTts.configured()) { activeProvider = 'azure'; azureTts.speak({ id: previewId, text: pendingPayload.text, rate: 1, voiceName: msg.voiceName || ttsSettings.azureVoiceName }); }
        else { activeProvider = 'browser'; browserTts.speak({ id: previewId, text: pendingPayload.text, rate: 1, voiceName: ttsSettings.voiceName }); }
        sendResponse({ ok: true, previewId: previewId });
      } catch (e) {
        sendResponse({ ok: false, error: (e && e.message) || String(e) });
      }
      return false;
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
    try { azureTts.cancel(); browserTts.cancel(); } catch (e) {}
    stopCapture(null);
  });
})();
