'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../src/shared/constants.js');
const A = require('../src/shared/asr.js');

function readAscii(bytes, offset, len) {
  let s = '';
  for (let i = 0; i < len; i++) s += String.fromCharCode(bytes[offset + i]);
  return s;
}

test('encodeWavPcm16 writes a valid 16kHz mono 16-bit PCM WAV header and samples', () => {
  const samples = new Float32Array([0, 0.5, -0.5, 1, -1, 2, -2, NaN]);
  const wav = A.encodeWavPcm16(samples, 16000);
  assert.equal(wav.length, 44 + samples.length * 2);
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  assert.equal(readAscii(wav, 0, 4), 'RIFF');
  assert.equal(view.getUint32(4, true), 36 + samples.length * 2);
  assert.equal(readAscii(wav, 8, 4), 'WAVE');
  assert.equal(readAscii(wav, 12, 4), 'fmt ');
  assert.equal(view.getUint32(16, true), 16);
  assert.equal(view.getUint16(20, true), 1); // PCM
  assert.equal(view.getUint16(22, true), 1); // mono
  assert.equal(view.getUint32(24, true), 16000);
  assert.equal(view.getUint32(28, true), 32000);
  assert.equal(view.getUint16(32, true), 2);
  assert.equal(view.getUint16(34, true), 16);
  assert.equal(readAscii(wav, 36, 4), 'data');
  assert.equal(view.getUint32(40, true), samples.length * 2);
  assert.equal(view.getInt16(44, true), 0);
  assert.equal(view.getInt16(46, true), Math.round(0.5 * 32767));
  assert.equal(view.getInt16(48, true), Math.round(-0.5 * 32768));
  assert.equal(view.getInt16(50, true), 32767);
  assert.equal(view.getInt16(52, true), -32768);
  assert.equal(view.getInt16(54, true), 32767); // clamped
  assert.equal(view.getInt16(56, true), -32768); // clamped
  assert.equal(view.getInt16(58, true), 0); // NaN -> 0
  assert.equal(view.getUint32(40, true) / 32000, 8 / 16000); // duration <= 30s
});

test('rmsOf computes root mean square', () => {
  const f = new Float32Array([0.5, -0.5, 0.5, -0.5]);
  assert.ok(Math.abs(A.rmsOf(f) - 0.5) < 1e-6);
  assert.equal(A.rmsOf(f, 2, 2), 0);
});

function feedSeconds(seg, seconds, amplitude, sampleRate = 16000, block = 4096) {
  const sr = sampleRate;
  const total = Math.round(seconds * sr);
  const out = [];
  let done = 0;
  while (done < total) {
    const n = Math.min(block, total - done);
    const buf = new Float32Array(n);
    for (let i = 0; i < n; i++) buf[i] = amplitude ? amplitude * Math.sin((done + i) * 0.05) : 0;
    out.push(...seg.feed(buf));
    done += n;
  }
  return out;
}

test('AudioSegmenter uses min 3s + 600ms silence boundary and flags speech vs silence', () => {
  const seg = new A.AudioSegmenter();
  // 1.5s speech then 1s silence: below min chunk length, nothing emitted even with 600ms+ silence.
  assert.equal(feedSeconds(seg, 1.5, 0.2).length, 0);
  assert.equal(feedSeconds(seg, 1.0, 0).length, 0);

  // Fresh segmenter: 3s speech then 0.7s silence -> cut at silence boundary.
  const seg2 = new A.AudioSegmenter();
  assert.equal(feedSeconds(seg2, 3.0, 0.2).length, 0);
  const chunks2 = feedSeconds(seg2, 0.7, 0);
  assert.equal(chunks2.length, 1);
  const c = chunks2[0];
  assert.equal(c.hasSpeech, true);
  assert.ok(c.durationMs >= 3000 && c.durationMs <= 4200, 'duration ' + c.durationMs);
  assert.ok(c.endMs > c.startMs);
});

test('AudioSegmenter discards pure-silence chunks (hasSpeech false) and keeps chunk duration limits', () => {
  const seg = new A.AudioSegmenter();
  const chunks = feedSeconds(seg, 5, 0);
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].hasSpeech, false);
  assert.ok(chunks[0].durationMs >= 3000);

  // Continuous speech for 25s -> forced cuts every maxChunkMs (10s), last emitted at 20s; remainder not complete.
  const seg2 = new A.AudioSegmenter();
  const forced = feedSeconds(seg2, 25, 0.2);
  assert.equal(forced.length, 2);
  assert.ok(forced.every((ch) => ch.hasSpeech && ch.durationMs <= C.ASR.MAX_CHUNK_MS + 1));
  assert.ok(forced.every((ch) => ch.durationMs <= C.ASR.MAX_WAV_SECONDS * 1000));
  const wav = A.encodeWavPcm16(forced[0].pcm, C.ASR.SAMPLE_RATE);
  assert.ok(wav.byteLength <= C.ASR.MAX_WAV_BYTES);
  assert.equal(forced[0].pcm.length, C.ASR.SAMPLE_RATE * 10);
});

test('AudioSegmenter chunk timestamps are contiguous and discard resets partial data', () => {
  const seg = new A.AudioSegmenter({ minChunkMs: 1000, maxChunkMs: 2000, silenceMs: 300 });
  const chunks = [];
  chunks.push(...feedSeconds(seg, 0.6, 0.2, 16000, 1600));
  assert.equal(chunks.length, 0);
  chunks.push(...feedSeconds(seg, 0.2, 0.0, 16000, 1600));
  assert.equal(chunks.length, 0); // total 0.8s < 1s min
  chunks.push(...feedSeconds(seg, 0.3, 0.0, 16000, 1600));
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].startMs, 0);
  assert.ok(chunks[0].endMs >= 1000);

  const prevEnd = chunks[0].endMs;
  chunks.push(...feedSeconds(seg, 0.6, 0.2, 16000, 1600));
  chunks.push(...feedSeconds(seg, 0.5, 0.0, 16000, 1600));
  assert.equal(chunks.length, 2);
  assert.equal(chunks[1].startMs, prevEnd);
  assert.ok(chunks[1].endMs > chunks[1].startMs);

  seg.discard();
  assert.equal(seg.total, 0);
  const before = seg.cursor;
  const after = feedSeconds(seg, 0.2, 0.2, 16000, 1600);
  assert.equal(after.length, 0);
  assert.ok(seg.cursor > before); // timeline continues from discard point
});
