'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
require('../src/shared/constants.js');
const U = require('../src/shared/util.js');
const S = require('../src/shared/scheduler.js');

test('30-minute simulated playback: every sentence spoken once, on time, no accumulating lag', () => {
  const UNIT_SEC = 5;
  const COUNT = 360; // 30 minutes
  const units = [];
  for (let i = 0; i < COUNT; i++) {
    units.push({
      start: i * UNIT_SEC,
      end: i * UNIT_SEC + 4.6,
      text: 'Sentence number ' + i + ' about neural networks and how they learn from data.',
      translation: '这是第' + (i + 1) + '句中文口播译文，用来模拟三十分钟连续播放。',
      status: 'ready'
    });
  }
  let now = 0;
  let ttsEndAt = Infinity;
  const speaks = [];
  const stops = [];
  const pauses = [];
  const resumes = [];
  let scheduler = null;
  scheduler = new S.DubScheduler({
    baseRate: 1,
    callbacks: {
      onSpeak: (unit, rate) => {
        speaks.push({ index: unit.index, at: now, rate: rate });
        const dur = U.estimateTtsDurationSec(unit.translation, rate);
        ttsEndAt = now + dur;
      },
      onStop: (reason) => stops.push({ index: scheduler.speakingIndex, reason: reason, at: now }),
      onPause: () => pauses.push(now),
      onResume: () => resumes.push(now)
    }
  });
  scheduler.loadUnits(units);
  scheduler.setTime(0);
  scheduler.setActive(true);

  const STEP = 0.25;
  const END = COUNT * UNIT_SEC;
  for (let t = STEP; t <= END + 1e-9; t += STEP) {
    now = Math.round(t * 100) / 100;
    scheduler.setTime(now);
    if (scheduler.speaking && now >= ttsEndAt) {
      scheduler.ttsEnded(scheduler.speakingIndex, true);
    }
  }

  assert.equal(stops.length, 0, 'should not cancel/drop any sentence in steady state');
  assert.equal(pauses.length, 0);
  assert.equal(speaks.length, COUNT, 'every unit spoken exactly once');
  for (let i = 0; i < COUNT; i++) {
    assert.equal(speaks[i].index, i);
    const unit = units[i];
    const lag = speaks[i].at - unit.start;
    assert.ok(lag <= 2.0, 'lag must stay <= 2s for unit ' + i + ', got ' + lag);
    assert.ok(lag <= STEP + 0.01, 'started promptly at boundary, lag=' + lag);
    assert.ok(speaks[i].rate >= 1 && speaks[i].rate <= 1.3, 'rate capped <= 1.3');
  }
  // The whole run is bounded: last sentence started before the video ends.
  assert.ok(speaks[COUNT - 1].at < END);
});

test('30-minute simulation with longer translations: adaptive speed caps at 1.3x and lag never accumulates', () => {
  const COUNT = 240; // 30 minutes at 7.5s slots
  const units = [];
  for (let i = 0; i < COUNT; i++) {
    units.push({
      start: i * 7.5,
      end: i * 7.5 + 7.2,
      text: 'Long sentence ' + i,
      translation: '这是一段比较长的中文译文，用来模拟译文比原时间槽稍长时语速自适应到上限一点三倍的情况，并且仍然可能略有超出。',
      status: 'ready'
    });
  }
  let now = 0;
  let ttsEndAt = Infinity;
  const speaks = [];
  let maxSpeaking = null;
  let scheduler = null;
  scheduler = new S.DubScheduler({
    baseRate: 1.0,
    callbacks: {
      onSpeak: (unit, rate) => {
        speaks.push({ index: unit.index, at: now, rate: rate });
        const dur = U.estimateTtsDurationSec(unit.translation, rate);
        ttsEndAt = now + dur;
        maxSpeaking = unit;
      }
    }
  });
  scheduler.loadUnits(units);
  scheduler.setTime(0);
  scheduler.setActive(true);
  const END = COUNT * 7.5;
  for (let t = 0.25; t <= END + 1e-9; t += 0.25) {
    now = Math.round(t * 100) / 100;
    scheduler.setTime(now);
    if (scheduler.speaking && now >= ttsEndAt) scheduler.ttsEnded(scheduler.speakingIndex, true);
    if (scheduler.speaking) {
      // Speaking lag (video time - unit.start) is bounded by ~resync threshold + slot.
      assert.ok(now - maxSpeaking.start <= 2.5 + 7.2 + 0.01);
    }
  }
  assert.ok(speaks.length >= COUNT - 2, 'almost all sentences spoken, got ' + speaks.length);
  assert.ok(speaks.every((s) => s.rate <= 1.3 + 1e-9), 'never exceeds 1.3x');
  assert.ok(speaks.some((s) => s.rate === 1.3), 'adaptive speed-up reaches cap for long text');
  // Spoken units are monotonically increasing (drop-stale/resync never goes backwards).
  for (let i = 1; i < speaks.length; i++) {
    assert.ok(speaks[i].index >= speaks[i - 1].index);
  }
});

test('20 cycles of pause/seek/original/ad keep scheduler state correct', () => {
  const COUNT = 60;
  const units = [];
  for (let i = 0; i < COUNT; i++) {
    units.push({ start: i * 3, end: i * 3 + 2.8, text: 'u' + i, translation: '中文' + i, status: 'ready' });
  }
  const counts = { speak: 0, stop: 0, pause: 0, resume: 0 };
  let scheduler = null;
  scheduler = new S.DubScheduler({
    baseRate: 1,
    callbacks: {
      onSpeak: () => { counts.speak++; },
      onStop: () => { counts.stop++; },
      onPause: () => { counts.pause++; },
      onResume: () => { counts.resume++; }
    }
  });
  scheduler.loadUnits(units);

  for (let cycle = 0; cycle < 20; cycle++) {
    const unitIdx = (cycle * 7) % COUNT;
    const target = unitIdx * 3 + 0.05;

    // Seek to a known unit boundary.
    scheduler.setActive(true);
    scheduler.seeked(target);
    assert.equal(scheduler.speaking, true, 'cycle ' + cycle + ' should speak after seek');
    assert.equal(scheduler.speakingIndex, unitIdx);

    // Pause & resume while speaking: no extra start, TTS pause/resume forwarded.
    const beforePause = counts.speak;
    scheduler.setPaused(true);
    assert.equal(scheduler.speaking, true);
    assert.equal(scheduler.ttsPaused, true);
    scheduler.setTime(target + 0.5);
    assert.equal(counts.speak, beforePause, 'no new speak while paused');
    scheduler.setPaused(false);
    assert.equal(counts.speak, beforePause, 'no new speak on resume of ongoing sentence');
    assert.equal(scheduler.speakingIndex, unitIdx);
    assert.equal(scheduler.speaking, true);

    // TTS finishes early, then manual original stops scheduling and is sticky.
    scheduler.ttsEnded(unitIdx, true);
    scheduler.setManualOriginal(true);
    assert.equal(scheduler.speaking, false);
    const beforeOriginal = counts.speak;
    scheduler.setTime(target + 1.0);
    scheduler.setPaused(true);
    scheduler.setPaused(false);
    assert.equal(counts.speak, beforeOriginal, 'manual original must stay original');
    scheduler.setManualOriginal(false);
    assert.equal(scheduler.speaking, true, 'switching back resumes current sentence');
    assert.equal(scheduler.speakingIndex, unitIdx);

    // Ad entry cancels the utterance, ad-time events are ignored, exit re-anchors.
    const beforeStop = counts.stop;
    scheduler.setAdActive(true);
    assert.equal(scheduler.speaking, false, 'ad entry cancels the current utterance');
    const duringAd = counts.speak;
    scheduler.setTime(target + 1.5);
    scheduler.seeked(target + 2.5);
    scheduler.setPaused(true);
    scheduler.setPaused(false);
    assert.equal(scheduler.videoTime, target + 1.0, 'ad-time events cannot move the timeline');
    assert.equal(scheduler.paused, false);
    assert.equal(counts.speak, duringAd, 'no new speak during ad');
    scheduler.setAdActive(false);
    assert.equal(scheduler.speaking, true, 'ad exit resumes from the kept content position');
    assert.equal(scheduler.speakingIndex, unitIdx);
    assert.equal(counts.stop, beforeStop + 1, 'ad entry cancelled the utterance exactly once');

    scheduler.ttsEnded(unitIdx, true);
    assert.equal(scheduler.speaking, false);
    scheduler.setManualOriginal(true);
    scheduler.setManualOriginal(false);
  }

  // After all stress, scheduler still works normally at a new position.
  scheduler.seeked(169.02);
  assert.equal(scheduler.speaking, true);
  assert.equal(scheduler.speakingIndex, 56);
  assert.equal(scheduler.active, true);
  assert.equal(scheduler.manualOriginal, false);
  assert.equal(scheduler.paused, false);
  assert.equal(scheduler.adActive, false);
  assert.ok(counts.pause >= 20);
  assert.ok(counts.resume >= 20);
});
