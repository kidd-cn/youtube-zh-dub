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

  const api = {
    TTSProvider: TTSProvider,
    BrowserSpeechTTS: BrowserSpeechTTS,
    createBrowserSpeechTTS: createBrowserSpeechTTS,
    filterChineseVoices: filterChineseVoices,
    pickChineseVoice: pickChineseVoice,
    isChineseVoice: isChineseVoice
  };

  root.YTZH = Object.assign(root.YTZH || {}, api);
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
