/*
 * TTS provider abstraction (M1: browser SpeechSynthesis; M2 can add Edge TTS with the same API).
 *
 * Interface:
 *   provider.id
 *   await provider.getVoices() -> [{name, lang, local, default}]
 *   provider.speak({id, text, rate, voiceName}) -> schedules utterance; emits events via onEvent
 *   provider.pause()
 *   provider.resume()
 *   provider.cancel()
 *
 * Events emitted to onEvent({id, event: 'start'|'end'|'error', error?}).
 */
(function (root) {
  'use strict';
  const C = root.YTZH && root.YTZH.MAX_RATE ? root.YTZH
    : (typeof require === 'function' ? require('./constants.js') : {});
  const U = root.YTZH && root.YTZH.estimateTtsDurationSec ? root.YTZH
    : (typeof require === 'function' ? require('./util.js') : {});

  class TTSProvider {
    constructor() { this.id = 'abstract'; this.onEvent = null; }
    async getVoices() { return []; }
    speak() { throw new Error('TTSProvider.speak() not implemented'); }
    pause() {}
    resume() {}
    cancel() {}
  }

  function isChineseVoice(v) {
    return !!v && /^zh(?:[-_]|$)/i.test(String(v.lang || ''));
  }

  function normalizeVoice(v) {
    return {
      name: String(v.name || ''),
      lang: String(v.lang || ''),
      local: !!v.localService,
      default: !!v.default
    };
  }

  function filterChineseVoices(voices) {
    return (voices || []).filter(isChineseVoice).map(normalizeVoice);
  }

  function pickChineseVoice(voices, preferredName) {
    const zh = (voices || []).filter(isChineseVoice);
    if (!zh.length) return null;
    if (preferredName) {
      const exact = zh.find(function (v) { return v.name === preferredName; });
      if (exact) return exact;
    }
    return zh.find(function (v) { return v.default && /^zh-CN/i.test(v.lang); })
      || zh.find(function (v) { return /^zh-CN/i.test(v.lang) && v.localService; })
      || zh.find(function (v) { return /^zh-CN/i.test(v.lang); })
      || zh.find(function (v) { return /^zh/i.test(v.lang) && v.localService; })
      || zh[0];
  }

  class BrowserSpeechTTS extends TTSProvider {
    constructor(options) {
      super();
      const o = options || {};
      this.id = o.id || 'browser-speech';
      this.ss = o.speechSynthesis || (typeof speechSynthesis !== 'undefined' ? speechSynthesis : null);
      this.Utterance = o.SpeechSynthesisUtterance || (typeof SpeechSynthesisUtterance !== 'undefined' ? SpeechSynthesisUtterance : null);
      this.onEvent = o.onEvent || function () {};
      this.token = 0;
      this.currentId = null;
      this.paused = false;
      this.started = false;
      this.startTimer = null;
      this.endTimer = null;
      this.startTimeoutMs = o.startTimeoutMs || 6000;
    }

    async _rawVoices() {
      if (!this.ss) return [];
      let voices = [];
      try { voices = this.ss.getVoices() || []; } catch (e) { voices = []; }
      if (voices.length) return Array.from(voices);
      // Voices load asynchronously on Chrome.
      await new Promise((resolve) => {
        let done = false;
        const finish = () => { if (!done) { done = true; resolve(); } };
        try {
          if (typeof this.ss.addEventListener === 'function') this.ss.addEventListener('voiceschanged', finish, { once: true });
        } catch (e) {}
        setTimeout(finish, 900);
      });
      try { voices = this.ss.getVoices() || []; } catch (e) { voices = []; }
      return Array.from(voices);
    }

    async getVoices() {
      const voices = await this._rawVoices();
      return filterChineseVoices(voices);
    }

    _emit(id, event, error) {
      try { this.onEvent({ id: id, event: event, error: error || null }); } catch (e) {}
    }

    _clearTimers() {
      if (this.startTimer) { clearTimeout(this.startTimer); this.startTimer = null; }
      if (this.endTimer) { clearTimeout(this.endTimer); this.endTimer = null; }
    }

    speak(payload) {
      if (!this.ss || !this.Utterance) {
        const idErr = payload && payload.id;
        setTimeout(() => this._emit(idErr, 'error', 'speechSynthesis unavailable'), 0);
        return;
      }
      const id = payload.id || ('utt-' + Date.now());
      const text = String(payload.text || '').trim();
      if (!text) {
        setTimeout(() => this._emit(id, 'error', 'empty text'), 0);
        return;
      }
      const token = ++this.token;
      this._clearTimers();
      this.currentId = id;
      this.paused = false;
      this.started = false;
      // Cancel any previous utterance; its handlers are ignored via token mismatch.
      try { this.ss.cancel(); } catch (e) {}

      this._rawVoices().then((voices) => {
        if (token !== this.token) return;
        const voice = pickChineseVoice(voices, payload.voiceName);
        const u = new this.Utterance(text);
        if (voice) u.voice = voice;
        u.lang = voice ? voice.lang : 'zh-CN';
        const rate = Math.max(0.5, Math.min(2.5, Number(payload.rate) || 1));
        u.rate = rate;
        u.pitch = 1;
        u.volume = 1;
        u.onstart = () => {
          if (token !== this.token) return;
          this.started = true;
          if (this.startTimer) { clearTimeout(this.startTimer); this.startTimer = null; }
          // Watchdog against Chrome's long-utterance stall.
          const estSec = (U.estimateTtsDurationSec ? U.estimateTtsDurationSec(text, rate) : 5);
          const maxMs = Math.max(20000, estSec * 4000 + 8000);
          this.endTimer = setTimeout(() => {
            if (token !== this.token) return;
            try { this.ss.cancel(); } catch (e) {}
            this.token++;
            this.currentId = null;
            this._emit(id, 'error', 'timeout');
          }, maxMs);
          this._emit(id, 'start');
        };
        u.onend = () => {
          if (token !== this.token) return;
          this._clearTimers();
          this.currentId = null;
          this.paused = false;
          this._emit(id, 'end');
        };
        u.onerror = (ev) => {
          if (token !== this.token) return;
          const err = (ev && ev.error) || 'speech_error';
          if (err === 'interrupted' || err === 'canceled') return;
          this._clearTimers();
          this.currentId = null;
          this.paused = false;
          this._emit(id, 'error', err);
        };
        this.startTimer = setTimeout(() => {
          if (token !== this.token || this.started) return;
          try { this.ss.cancel(); } catch (e) {}
          this.token++;
          this.currentId = null;
          this._emit(id, 'error', 'start-timeout');
        }, this.startTimeoutMs);
        try {
          this.ss.speak(u);
        } catch (e) {
          this._clearTimers();
          this.currentId = null;
          this._emit(id, 'error', (e && e.message) || 'speak-failed');
        }
      });
    }

    pause() {
      if (!this.ss) return;
      try { this.ss.pause(); this.paused = true; } catch (e) {}
    }

    resume() {
      if (!this.ss) return;
      try { this.ss.resume(); this.paused = false; } catch (e) {}
    }

    cancel() {
      this.token++;
      this._clearTimers();
      this.currentId = null;
      this.paused = false;
      this.started = false;
      if (this.ss) {
        try { this.ss.cancel(); } catch (e) {}
      }
    }
  }

  function createBrowserSpeechTTS(options) {
    return new BrowserSpeechTTS(options);
  }

  /*
   * DualTTSProvider (M2): wraps an Edge TTS primary and a browser SpeechSynthesis fallback
   * behind the same TTSProvider interface, implementing PRD §8 Edge-TTS degradation:
   *  - Any Edge failure for the active sentence (connect / timeout / protocol / rate limit)
   *    immediately speaks the SAME sentence via the browser provider — playback never blocks.
   *  - Failures BEFORE audio started (service unreachable / first-audio >3s) put Edge into a
   *    sticky "down" state: subsequent sentences go straight to the browser until the user
   *    manually switches the provider back (popup), per PRD §8 "整体不可用时保持内置音源".
   *  - Failures AFTER audio started are treated as per-sentence: the sentence falls back and
   *    the next sentence tries Edge again.
   *  - preview() preempts the current utterance with a short voice sample; the displaced
   *    sentence receives its 'end' event only after the preview finishes, so the scheduler
   *    advances cleanly without overlapping audio.
   */
  class DualTTSProvider {
    constructor(options) {
      const o = options || {};
      this.id = 'dual';
      this.edge = o.edge;
      this.browser = o.browser;
      this.onEvent = o.onEvent || function () {};
      this.onState = o.onState || function () {};
      this.preferred = o.preferred || 'edge';
      this.used = null;              // provider of the active (or last started) utterance
      this.currentId = null;
      this.currentProvider = null;   // provider currently owning playback
      this.edgeStarted = false;
      this.paused = false;
      this.pendingPayload = null;
      this.edgeDown = false;
      this.lastFallbackReason = '';
      this.lastFallbackAt = 0;
      this.previewId = null;
      this.previewDisplacedId = null;
      this.previewDisplacedPayload = null;
    }

    setPreferred(provider) {
      const next = provider === 'browser' ? 'browser' : 'edge';
      const prev = this.preferred;
      const changed = next !== prev || this.edgeDown;
      this.preferred = next;
      // Manual switch back (browser -> edge) re-enables Edge; repeated same-value applies
      // must NOT clear a sticky "Edge down" state.
      if (next === 'edge' && prev === 'browser') this.edgeDown = false;
      if (changed) this._emitState();
    }

    setEdgeVoice(name) {
      if (this.edge && typeof this.edge.setDefaultVoice === 'function') this.edge.setDefaultVoice(name);
    }

    clearEdgePrefetch() {
      if (this.edge && typeof this.edge.clearPrefetch === 'function') this.edge.clearPrefetch();
    }

    getState() {
      return {
        preferred: this.preferred,
        used: this.used,
        currentProvider: this.currentProvider,
        edgeDown: this.edgeDown,
        lastFallbackReason: this.lastFallbackReason,
        lastFallbackAt: this.lastFallbackAt,
        active: this.currentId != null,
        previewing: this.previewId != null
      };
    }

    _emit(ev) {
      try { this.onEvent({ id: ev.id, event: ev.event, error: ev.error || null }); } catch (e) {}
    }

    _emitState() {
      try { this.onState(this.getState()); } catch (e) {}
    }

    _choose() {
      if (this.preferred === 'browser') return 'browser';
      if (this.edgeDown) return 'browser';
      return 'edge';
    }

    _markEdgeDown(reason) {
      this.edgeDown = true;
      this.lastFallbackReason = String(reason || 'edge-failed');
      this.lastFallbackAt = Date.now();
    }

    _recordFallback(reason) {
      this.lastFallbackReason = String(reason || 'edge-failed');
      this.lastFallbackAt = Date.now();
    }

    speak(payload) {
      this._abortActive();
      this.previewDisplacedId = null;
      this.previewDisplacedPayload = null;
      const p = {
        id: payload.id,
        text: String(payload.text || ''),
        rate: Number(payload.rate) || 1,
        voiceName: payload.voiceName || '',
        edgeVoiceName: payload.edgeVoiceName || ''
      };
      if (!p.text) {
        setTimeout(() => this._emit({ id: p.id, event: 'error', error: 'empty text' }), 0);
        return;
      }
      this.currentId = p.id;
      this.pendingPayload = p;
      this.paused = false;
      const choice = this._choose();
      this.currentProvider = choice;
      this.edgeStarted = false;
      if (choice === 'edge') {
        this.edge.speak({ id: p.id, text: p.text, rate: p.rate, voiceName: p.edgeVoiceName });
      } else {
        this.browser.speak({ id: p.id, text: p.text, rate: p.rate, voiceName: p.voiceName });
      }
      this.used = choice;
      this._emitState();
    }

    _abortActive() {
      if (this.currentProvider === 'edge') {
        try { this.edge.cancel(); } catch (e) {}
      } else if (this.currentProvider === 'browser') {
        try { this.browser.cancel(); } catch (e) {}
      }
      this.currentId = null;
      this.currentProvider = null;
      this.edgeStarted = false;
      this.pendingPayload = null;
    }

    _handleEdgeEvent(ev) {
      if (!ev || this.currentId == null || ev.id !== this.currentId) return; // stale
      if (this.currentProvider !== 'edge') return;
      if (ev.event === 'start') {
        this.edgeStarted = true;
        this.used = 'edge';
        this._emit(ev);
        this._emitState();
        return;
      }
      if (ev.event === 'end') {
        if (this.previewId != null && ev.id === this.previewId) this._finishPreview();
        else this._complete(ev);
        return;
      }
      if (ev.event === 'error') {
        if (this.previewId != null && ev.id === this.previewId) {
          try { this.edge.cancel(); } catch (e) {}
          this._finishPreview();
          return;
        }
        const preStart = !this.edgeStarted;
        try { this.edge.cancel(); } catch (e) {}
        this.currentProvider = 'browser';
        this.edgeStarted = false;
        if (preStart) this._markEdgeDown(ev.error);
        else this._recordFallback(ev.error);
        this.used = 'browser';
        const p = this.pendingPayload;
        if (p) {
          this.browser.speak({ id: ev.id, text: p.text, rate: p.rate, voiceName: p.voiceName });
          if (this.paused) this.browser.pause();
        } else {
          this._emit({ id: ev.id, event: 'error', error: ev.error });
        }
        this._emitState();
      }
    }

    _handleBrowserEvent(ev) {
      if (!ev || this.currentId == null || ev.id !== this.currentId) return; // stale
      if (this.currentProvider !== 'browser') return;
      if (ev.event === 'start') {
        this.used = 'browser';
        this._emit(ev);
        this._emitState();
        return;
      }
      if (ev.event === 'end') {
        if (this.previewId != null && ev.id === this.previewId) this._finishPreview();
        else this._complete(ev);
        return;
      }
      if (ev.event === 'error') {
        if (this.previewId != null && ev.id === this.previewId) this._finishPreview();
        else this._complete(ev);
      }
    }

    _complete(ev) {
      this.currentId = null;
      this.currentProvider = null;
      this.edgeStarted = false;
      this.pendingPayload = null;
      this.paused = false;
      this._emit(ev);
      this._emitState();
    }

    pause() {
      if (this.currentId == null) return;
      this.paused = true;
      if (this.currentProvider === 'edge') this.edge.pause();
      else if (this.currentProvider === 'browser') this.browser.pause();
    }

    resume() {
      if (this.currentId == null) return;
      this.paused = false;
      if (this.currentProvider === 'edge') this.edge.resume();
      else if (this.currentProvider === 'browser') this.browser.resume();
    }

    cancel() {
      const hadDisplaced = this.previewDisplacedId != null;
      this.previewDisplacedId = null;
      this.previewDisplacedPayload = null;
      this.previewId = null;
      const activeId = this.currentId;
      try { this.edge.cancel(); } catch (e) {}
      try { this.browser.cancel(); } catch (e) {}
      this.currentId = null;
      this.currentProvider = null;
      this.edgeStarted = false;
      this.pendingPayload = null;
      this.paused = false;
      // After a cancel the scheduler always re-picks; surface an end for the active id so
      // any provider-internal state resolves deterministically (content ignores stale ids).
      if (activeId != null && !hadDisplaced) {
        this._emit({ id: activeId, event: 'end', error: null });
      }
    }

    // Short voice sample from the popup. Preempts current playback; the displaced utterance
    // gets its 'end' when the preview finishes so the scheduler advances without overlap.
    preview(payload) {
      const o = payload || {};
      const sampleText = o.text || '你好，这是一段中文配音试听。';
      const previewId = 'preview-' + Date.now() + '-' + Math.floor(Math.random() * 1e6);
      if (this.currentId != null && this.previewId == null) {
        this.previewDisplacedId = this.currentId;
        this.previewDisplacedPayload = this.pendingPayload;
      }
      this._abortActive();
      this.currentId = previewId;
      this.previewId = previewId;
      this.paused = false;
      const choice = this._choose();
      this.currentProvider = choice;
      this.edgeStarted = false;
      if (choice === 'edge') {
        this.edge.speak({ id: previewId, text: sampleText, rate: 1, voiceName: o.voiceName || '' });
      } else {
        this.browser.speak({ id: previewId, text: sampleText, rate: 1, voiceName: o.browserVoiceName || '' });
      }
      this.used = choice;
      this._emitState();
      return previewId;
    }

    _finishPreview() {
      const displacedId = this.previewDisplacedId;
      const displacedPayload = this.previewDisplacedPayload;
      this.previewDisplacedId = null;
      this.previewDisplacedPayload = null;
      this.previewId = null;
      this.currentId = null;
      this.currentProvider = null;
      this.pendingPayload = null;
      this.paused = false;
      if (displacedId != null) {
        // The displaced sentence is simply considered finished; the scheduler re-picks from
        // the current video position on its next tick and continues from there.
        this._emit({ id: displacedId, event: 'end', error: null });
        void displacedPayload;
      }
      this._emitState();
    }
  }

  const api = {
    TTSProvider: TTSProvider,
    BrowserSpeechTTS: BrowserSpeechTTS,
    createBrowserSpeechTTS: createBrowserSpeechTTS,
    DualTTSProvider: DualTTSProvider,
    filterChineseVoices: filterChineseVoices,
    pickChineseVoice: pickChineseVoice,
    isChineseVoice: isChineseVoice
  };

  root.YTZH = Object.assign(root.YTZH || {}, api);
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
