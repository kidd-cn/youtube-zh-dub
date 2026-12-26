/*
 * PCM -> 16-bit WAV encoding and VAD-based audio segmentation for ASR fallback.
 */
(function (root) {
  'use strict';
  const C = root.YTZH && root.YTZH.ASR ? root.YTZH
    : (typeof require === 'function' ? require('./constants.js') : {});

  function encodeWavPcm16(samples, sampleRate) {
    const sr = sampleRate || (C.ASR ? C.ASR.SAMPLE_RATE : 16000);
    const n = samples.length;
    const dataBytes = n * 2;
    const buffer = new ArrayBuffer(44 + dataBytes);
    const view = new DataView(buffer);
    function writeString(offset, str) {
      for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
    }
    writeString(0, 'RIFF');
    view.setUint32(4, 36 + dataBytes, true);
    writeString(8, 'WAVE');
    writeString(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); // PCM
    view.setUint16(22, 1, true); // mono
    view.setUint32(24, sr, true);
    view.setUint32(28, sr * 2, true); // byte rate
    view.setUint16(32, 2, true); // block align
    view.setUint16(34, 16, true); // bits per sample
    writeString(36, 'data');
    view.setUint32(40, dataBytes, true);
    let offset = 44;
    for (let i = 0; i < n; i++) {
      let s = samples[i];
      if (!Number.isFinite(s)) s = 0;
      s = Math.max(-1, Math.min(1, s));
      const v = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
      view.setInt16(offset, Math.max(-32768, Math.min(32767, v)), true);
      offset += 2;
    }
    return new Uint8Array(buffer);
  }

  function rmsOf(samples, start, end) {
    const s = start || 0;
    const e = end != null ? end : samples.length;
    if (e <= s) return 0;
    let sum = 0;
    for (let i = s; i < e; i++) {
      const v = samples[i];
      sum += v * v;
    }
    return Math.sqrt(sum / (e - s));
  }

  class AudioSegmenter {
    constructor(options) {
      const o = options || {};
      const defaults = C.ASR || {};
      this.sampleRate = o.sampleRate || defaults.SAMPLE_RATE || 16000;
      this.minChunkMs = o.minChunkMs != null ? o.minChunkMs : (defaults.MIN_CHUNK_MS || 3000);
      this.maxChunkMs = o.maxChunkMs != null ? o.maxChunkMs : (defaults.MAX_CHUNK_MS || 10000);
      this.silenceMs = o.silenceMs != null ? o.silenceMs : (defaults.SILENCE_MS || 600);
      this.silenceRms = o.silenceRms != null ? o.silenceRms : (defaults.SILENCE_RMS || 0.008);
      this.minSpeechRms = o.minSpeechRms != null ? o.minSpeechRms : (defaults.MIN_SPEECH_RMS || 0.004);
      this.reset();
    }

    reset() {
      this.parts = [];
      this.total = 0;
      this.cursor = 0;              // samples consumed since reset
      this.chunkStartCursor = 0;    // sample offset of current chunk start
      this.silenceRun = 0;          // samples of continuous low energy
      this.chunkMaxRms = 0;
      this.chunkSpeechBlocks = 0;
      this.chunkBlocks = 0;
      this.lastRms = 0;
    }

    _append(samples) {
      const copy = new Float32Array(samples.length);
      copy.set(samples);
      this.parts.push(copy);
      this.total += copy.length;
    }

    _take(n) {
      const out = new Float32Array(n);
      let written = 0;
      while (written < n && this.parts.length) {
        const part = this.parts[0];
        const need = n - written;
        if (part.length <= need) {
          out.set(part, written);
          written += part.length;
          this.parts.shift();
        } else {
          out.set(part.subarray(0, need), written);
          this.parts[0] = part.slice(need);
          written += need;
        }
      }
      this.total -= written;
      return out;
    }

    _emit(n) {
      const pcm = this._take(n);
      const startSample = this.chunkStartCursor;
      this.chunkStartCursor += pcm.length;
      const startMs = Math.round((startSample / this.sampleRate) * 1000);
      const endMs = Math.round(((startSample + pcm.length) / this.sampleRate) * 1000);
      const hasSpeech = this.chunkMaxRms >= this.minSpeechRms;
      const chunk = {
        pcm: pcm,
        startMs: startMs,
        endMs: endMs,
        durationMs: endMs - startMs,
        rms: this.chunkMaxRms,
        hasSpeech: hasSpeech
      };
      this.chunkMaxRms = 0;
      this.chunkSpeechBlocks = 0;
      this.chunkBlocks = 0;
      this.silenceRun = 0;
      return chunk;
    }

    feed(samples) {
      const out = [];
      if (!samples || !samples.length) return out;
      this._append(samples);
      this.cursor += samples.length;
      const rms = rmsOf(samples);
      this.lastRms = rms;
      this.chunkBlocks += 1;
      if (rms >= this.minSpeechRms) this.chunkSpeechBlocks += 1;
      if (rms > this.chunkMaxRms) this.chunkMaxRms = rms;
      if (rms < this.silenceRms) this.silenceRun += samples.length;
      else this.silenceRun = 0;

      const minSamples = Math.round((this.minChunkMs / 1000) * this.sampleRate);
      const maxSamples = Math.round((this.maxChunkMs / 1000) * this.sampleRate);
      const silenceSamples = Math.round((this.silenceMs / 1000) * this.sampleRate);

      // Silence-driven cut (preferred: lower latency, cleaner sentence boundaries).
      if (this.total >= minSamples && this.silenceRun >= silenceSamples) {
        out.push(this._emit(this.total));
      }
      // Hard max-length cut; also keeps every chunk <= 30s / 25MB.
      while (this.total >= maxSamples) {
        out.push(this._emit(maxSamples));
      }
      return out;
    }

    // Discard current partial audio (pause/seek/stop).
    discard() {
      this.parts = [];
      this.total = 0;
      this.silenceRun = 0;
      this.chunkMaxRms = 0;
      this.chunkSpeechBlocks = 0;
      this.chunkBlocks = 0;
    }
  }

  const api = {
    encodeWavPcm16: encodeWavPcm16,
    rmsOf: rmsOf,
    AudioSegmenter: AudioSegmenter
  };

  root.YTZH = Object.assign(root.YTZH || {}, api);
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
