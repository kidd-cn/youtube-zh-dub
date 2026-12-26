/*
 * Offscreen document (loaded by the service worker):
 *  - Owns TTS playback via the provider abstraction: M2 default is Edge TTS (natural
 *    voices, MP3 via WebSocket, played through <audio> in this document) with automatic
 *    per-sentence fallback to browser SpeechSynthesis (DualTTSProvider).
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
  // TTS: Edge TTS (default) + browser SpeechSynthesis fallback behind DualTTSProvider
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

  const browserTts = new Y.BrowserSpeechTTS({
    onEvent: function (ev) { dual._handleBrowserEvent(ev); }
  });

  const edgeTts = new Y.EdgeSpeechTTS({
    onEvent: function (ev) { dual._handleEdgeEvent(ev); },
    onSocketDiagnostic: function (entry) { console.info('[YTZH Edge WS]', entry); }
  });

  const dual = new Y.DualTTSProvider({
    edge: edgeTts,
    browser: browserTts,
    preferred: 'edge',
    onEvent: sendTtsEvent,
    onState: function () { /* provider state is pulled via OFFSCREEN_GET_PROVIDER_STATE */ }
  });

  let ttsSettings = { ttsProvider: 'edge', edgeVoiceName: '', voiceName: '' };
  let lastAppliedProvider = null;

  // Offscreen documents have no chrome.storage: the service worker pushes TTS settings on
  // change (OFFSCREEN_APPLY_TTS_SETTINGS) and answers the boot-time OFFSCREEN_GET_SETTINGS.
  function applyTtsSettings(payload) {
    const src = payload && typeof payload === 'object' ? payload : {};
    const prevProvider = ttsSettings.ttsProvider;
    ttsSettings = {
      ttsProvider: src.ttsProvider === 'browser' ? 'browser' : 'edge',
      edgeVoiceName: typeof src.edgeVoiceName === 'string' ? src.edgeVoiceName : '',
      voiceName: typeof src.voiceName === 'string' ? src.voiceName : ''
    };
    if (ttsSettings.edgeVoiceName) edgeTts.setDefaultVoice(ttsSettings.edgeVoiceName);
    // Only react to an actual provider change so unrelated settings writes do not clear
    // the sticky "Edge down" state (PRD §8: stays on browser until the user manually
    // switches back). A real provider switch invalidates in-flight prefetch.
    if (ttsSettings.ttsProvider !== lastAppliedProvider) {
      const isFirstApply = lastAppliedProvider === null;
      lastAppliedProvider = ttsSettings.ttsProvider;
      if (!isFirstApply || prevProvider !== ttsSettings.ttsProvider) edgeTts.clearPrefetch();
      dual.setPreferred(ttsSettings.ttsProvider);
    } else {
      dual.setEdgeVoice(ttsSettings.edgeVoiceName);
    }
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
        dual.speak({
          id: msg.id,
          text: msg.text,
          rate: msg.rate,
          voiceName: msg.voiceName || ttsSettings.voiceName || '',
          edgeVoiceName: ttsSettings.edgeVoiceName || ''
        });
        sendResponse({ ok: true });
      } catch (e) {
        sendResponse({ ok: false, error: (e && e.message) || String(e) });
      }
      return false;
    }

    if (type === M.OFFSCREEN_TTS_PAUSE) {
      dual.pause();
      sendResponse({ ok: true });
      return false;
    }

    if (type === M.OFFSCREEN_TTS_RESUME) {
      dual.resume();
      sendResponse({ ok: true });
      return false;
    }

    if (type === M.OFFSCREEN_TTS_CANCEL) {
      dual.cancel();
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
        edgeTts.prefetch({
          text: msg.text,
          rate: msg.rate,
          voiceName: msg.voiceName || ttsSettings.edgeVoiceName || ''
        }).catch(function () { /* prefetch is best-effort; speak falls back to live synth */ });
        sendResponse({ ok: true });
      } catch (e) {
        sendResponse({ ok: false, error: (e && e.message) || String(e) });
      }
      return false;
    }

    if (type === M.OFFSCREEN_GET_EDGE_VOICES) {
      (async function () {
        try {
          const res = await edgeTts.getEdgeVoices({ allowFetch: msg.allowFetch !== false });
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
      const s = dual.getState();
      sendResponse({
        ok: true,
        preferred: s.preferred,
        used: s.used,
        currentProvider: s.currentProvider,
        edgeDown: s.edgeDown,
        lastFallbackReason: s.lastFallbackReason,
        lastFallbackAt: s.lastFallbackAt,
        active: s.active,
        previewing: s.previewing,
        edgeVoiceName: ttsSettings.edgeVoiceName,
        ttsProvider: ttsSettings.ttsProvider
      });
      return false;
    }

    if (type === M.OFFSCREEN_TTS_PREVIEW) {
      currentTtsTabId = msg.tabId != null ? msg.tabId : null;
      try {
        const previewId = dual.preview({
          text: msg.text || '',
          voiceName: msg.voiceName || ttsSettings.edgeVoiceName || '',
          browserVoiceName: ttsSettings.voiceName || ''
        });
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
    try { dual.cancel(); } catch (e) {}
    stopCapture(null);
  });
})();
