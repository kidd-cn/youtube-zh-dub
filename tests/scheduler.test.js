'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
require('../src/shared/constants.js');
require('../src/shared/util.js');
const S = require('../src/shared/scheduler.js');

function makeUnits(specs) {
  return specs.map((s, i) => ({
    start: s[0], end: s[1], text: s[2] || ('unit ' + i),
    status: s[3] || 'ready', translation: s[4] != null ? s[4] : ('译文' + i)
  }));
}

function harness(specs, options) {
  const events = [];
  const opts = Object.assign({ baseRate: 1 }, options || {});
  const extra = opts.callbacks || {};
  const rec = {
    onSpeak: (u, rate) => { events.push({ type: 'speak', index: u.index, rate }); },
    onStop: (reason) => { events.push({ type: 'stop', reason }); },
    onPause: () => { events.push({ type: 'pause' }); },
    onResume: () => { events.push({ type: 'resume' }); },
    onTranslateNeeded: (u) => { events.push({ type: 'translate', index: u.index }); },
    onPrefetch: (list) => { events.push({ type: 'prefetch', indexes: list.map((u) => u.index) }); }
  };
  const wrapped = {};
  for (const k of Object.keys(rec)) {
    wrapped[k] = function () {
      rec[k].apply(null, arguments);
      if (typeof extra[k] === 'function') extra[k].apply(null, arguments);
    };
  }
  opts.callbacks = wrapped;
  const scheduler = new S.DubScheduler(opts);
  scheduler.loadUnits(makeUnits(specs));
  return { scheduler, events };
}

test('findUnitIndexAtTime / findPickIndex boundaries', () => {
  const units = [{ start: 0, end: 2 }, { start: 3, end: 5 }, { start: 5.5, end: 7 }];
  assert.equal(S.findUnitIndexAtTime(units, 0), 0);
  assert.equal(S.findUnitIndexAtTime(units, 2), 0);
  assert.equal(S.findUnitIndexAtTime(units, 2.1), -1);
  assert.equal(S.findUnitIndexAtTime(units, 3.5), 1);
  assert.equal(S.findUnitIndexAtTime(units, 5.8), 2);
  assert.equal(S.findUnitIndexAtTime(units, -1), -1);
  assert.equal(S.findUnitIndexAtTime([], 1), -1);
  assert.equal(S.findPickIndex(units, 2.9, 0.15), 1);
  assert.equal(S.findPickIndex(units, 3.1, 0.15), 1);
  assert.equal(S.findPickIndex(units, 2.8, 0.15), -1);
  assert.equal(S.findPickIndex(units, 5.3, 0.3), 2);
});

test('computeEffectiveRate adapts but never exceeds 1.3x', () => {
  const fit = S.computeEffectiveRate({ baseRate: 1, playbackRate: 1, translation: '你好', slotDurationSec: 2 });
  assert.equal(fit, 1);
  const long = '这是一段非常非常长的中文译文，用来测试语速自适应规则是否会把语速提高到上限一点三倍';
  const slowed = S.computeEffectiveRate({ baseRate: 1, playbackRate: 1, translation: long, slotDurationSec: 2 });
  assert.equal(slowed, 1.3);
  const capBase = S.computeEffectiveRate({ baseRate: 1.2, playbackRate: 1.2, translation: '你好', slotDurationSec: 2 });
  assert.equal(capBase, 1.3);
  const playback = S.computeEffectiveRate({ baseRate: 0.8, playbackRate: 1.25, translation: '你好', slotDurationSec: 2 });
  assert.equal(playback, 1);
  const playbackLong = S.computeEffectiveRate({ baseRate: 0.8, playbackRate: 1.25, translation: long, slotDurationSec: 2 });
  assert.equal(playbackLong, 1.3);
  const slow2x = S.computeEffectiveRate({ baseRate: 1, playbackRate: 2, translation: '你好', slotDurationSec: 2 });
  assert.equal(slow2x, 1.3);
  // 1.5s media slot at 2x = 0.75s wall; a medium sentence needs adaptive speed up but capped.
  const med = S.computeEffectiveRate({ baseRate: 1, playbackRate: 2, translation: '这是一段中等长度的中文口播译文', slotDurationSec: 1.5 });
  assert.equal(med, 1.3);
});

test('normal sequential playback: speaks current unit, skips finished, prefetch only prefetches', () => {
  const { scheduler: s, events } = harness([
    [0, 2.5], [3, 5.5], [6, 8]
  ]);
  s.setTime(0);
  s.setActive(true);
  assert.deepEqual(events, [{ type: 'speak', index: 0, rate: 1 }]);
  assert.equal(s.speaking, true);
  s.ttsEnded(0, true);
  // still inside unit 0's slot; must not replay
  s.setTime(1);
  assert.equal(events.filter((e) => e.type === 'speak').length, 1);
  s.setTime(3.05);
  s.ttsEnded(0, true); // stale callback ignored (not speaking)
  assert.deepEqual(events.filter((e) => e.type === 'speak').map((e) => e.index), [0, 1]);
});

test('prefetch marks window queued, translate-needed requests the current unit, markUnit ready speaks', () => {
  const { scheduler: s, events } = harness([
    [0, 2, 'a', 'new', ''], [2.5, 4, 'b', 'new', ''], [5, 6, 'c', 'new', '']
  ], { prefetchAhead: 2 });
  s.setTime(0);
  s.setActive(true);
  const prefetch = events.find((e) => e.type === 'prefetch');
  assert.deepEqual(prefetch.indexes, [0, 1]);
  assert.equal(s.units[0].status, 'queued');
  assert.equal(s.units[1].status, 'queued');
  assert.equal(s.units[2].status, 'new');
  assert.deepEqual(events.filter((e) => e.type === 'translate').map((e) => e.index), [0]);
  assert.equal(events.filter((e) => e.type === 'speak').length, 0);
  s.markUnit(0, 'ready', '第一句译文');
  assert.deepEqual(events.filter((e) => e.type === 'speak'), [{ type: 'speak', index: 0, rate: 1 }]);
  assert.equal(s.speakingIndex, 0);
});

test('translation failure skips a sentence without blocking the next one', () => {
  const { scheduler: s, events } = harness([
    [0, 2], [3, 5]
  ]);
  s.units[0].status = 'failed';
  s.setTime(0);
  s.setActive(true);
  assert.equal(events.filter((e) => e.type === 'speak').length, 0);
  s.setTime(3.1);
  assert.deepEqual(events.filter((e) => e.type === 'speak').map((e) => e.index), [1]);
});

test('next sentence starting cancels stale current sentence and jumps to the current one', () => {
  const { scheduler: s, events } = harness([
    [0, 3], [3.2, 6], [6.5, 9]
  ]);
  s.setTime(0);
  s.setActive(true);
  s.setTime(3.3);
  assert.deepEqual(events, [
    { type: 'speak', index: 0, rate: 1 },
    { type: 'stop', reason: 'drop-stale' },
    { type: 'speak', index: 1, rate: 1 }
  ]);
  assert.equal(s.cancelledUtterances, 1);
  assert.equal(s.speakingIndex, 1);
});

test('lag > resync threshold cancels current sentence', () => {
  const { scheduler: s, events } = harness([
    [0, 2], [10, 12]
  ], { resyncLagSec: 2.5 });
  s.setTime(0);
  s.setActive(true);
  s.setTime(4.6); // unit0 end 2 + 2.6s lag
  assert.deepEqual(events, [
    { type: 'speak', index: 0, rate: 1 },
    { type: 'stop', reason: 'resync-lag' }
  ]);
  assert.equal(s.speaking, false);
  // Exactly at threshold does not cancel.
  s.seeked(0);
  events.length = 0;
  s.setTime(4.5); // end 2 + 2.5
  assert.deepEqual(events, []);
  assert.equal(s.speaking, true);
  assert.equal(s.speakingIndex, 0);
});

test('late start (>2s after unit.start) skips instead of speaking stale text', () => {
  const { scheduler: s, events } = harness([
    [0, 5], [6, 9]
  ]);
  s.setTime(2.1);
  s.setActive(true);
  assert.equal(events.filter((e) => e.type === 'speak').length, 0);
  s.setTime(3);
  assert.equal(events.filter((e) => e.type === 'speak').length, 0);
  s.setTime(6.1);
  assert.deepEqual(events.filter((e) => e.type === 'speak').map((e) => e.index), [1]);
  // At exactly lateStartMaxSec it is allowed.
  const h2 = harness([[0, 5]]);
  h2.scheduler.setTime(2.0);
  h2.scheduler.setActive(true);
  assert.deepEqual(h2.events.filter((e) => e.type === 'speak').map((e) => e.index), [0]);
});

test('pause/resume forwards to TTS and never replays an already finished sentence', () => {
  const { scheduler: s, events } = harness([
    [0, 3], [6, 8]
  ]);
  s.setTime(0);
  s.setActive(true);
  s.setPaused(true);
  s.setPaused(true);
  // While paused, time changes don't trigger speak/cancel.
  s.setTime(3.5);
  s.setPaused(false);
  assert.deepEqual(events, [
    { type: 'speak', index: 0, rate: 1 },
    { type: 'pause' },
    { type: 'resume' }
  ]);

  // Regression: sentence TTS ends early inside its slot, video pauses & resumes in the gap
  // while still within unit.end -> must not speak the finished sentence again.
  const h2 = harness([[0, 3], [6, 8]]);
  h2.scheduler.setTime(0);
  h2.scheduler.setActive(true);
  h2.scheduler.ttsEnded(0, true);
  h2.scheduler.setTime(0.8);
  h2.scheduler.setPaused(true);
  h2.scheduler.setPaused(false);
  // h2.events includes prefetch? all units are ready, so only speak.
  assert.equal(h2.events.filter((e) => e.type === 'speak').length, 1);
});

test('seek cancels immediately and restarts from the new position', () => {
  const { scheduler: s, events } = harness([
    [0, 3], [4, 7], [8, 11]
  ]);
  s.setTime(0);
  s.setActive(true);
  s.setTime(1);
  s.seeked(4.2);
  assert.deepEqual(events, [
    { type: 'speak', index: 0, rate: 1 },
    { type: 'stop', reason: 'seek' },
    { type: 'speak', index: 1, rate: 1 }
  ]);
  s.seeked(0.5);
  assert.equal(events[events.length - 1].type, 'speak');
  assert.equal(events[events.length - 1].index, 0);
  // Seek to a gap / before first start stops speech and waits.
  const h2 = harness([[0, 3], [4, 7]]);
  h2.scheduler.setTime(0);
  h2.scheduler.setActive(true);
  h2.scheduler.seeked(3.5);
  assert.deepEqual(h2.events.filter((e) => e.type === 'stop').map((e) => e.reason), ['seek']);
  assert.equal(h2.scheduler.speaking, false);
});

test('ads pause/resume speech and suspend scheduling until ad ends', () => {
  const { scheduler: s, events } = harness([
    [0, 3], [4, 7]
  ]);
  s.setTime(0);
  s.setActive(true);
  s.setAdActive(true);
  s.setTime(4.2);
  s.setAdActive(false);
  assert.deepEqual(events, [
    { type: 'speak', index: 0, rate: 1 },
    { type: 'pause' },
    { type: 'resume' }
  ]);
  // When ad ends and old utterance was not speaking, scheduling resumes at current time.
  const h2 = harness([[4, 7]]);
  h2.scheduler.setTime(0);
  h2.scheduler.setActive(true);
  h2.scheduler.setAdActive(true);
  h2.scheduler.setTime(4.1);
  assert.equal(h2.events.filter((e) => e.type === 'speak').length, 0);
  h2.scheduler.setAdActive(false);
  assert.deepEqual(h2.events.filter((e) => e.type === 'speak').map((e) => e.index), [0]);
});

test('ad + video pause interplay does not resume while still paused', () => {
  const { scheduler: s, events } = harness([[0, 5]]);
  s.setTime(0);
  s.setActive(true);
  s.setPaused(true); // pause first
  s.setAdActive(true);
  s.setAdActive(false);
  assert.equal(events.filter((e) => e.type === 'resume').length, 0);
  s.setPaused(false);
  assert.equal(events.filter((e) => e.type === 'resume').length, 1);
});

test('manual original is sticky, stops TTS, and switching back resumes from current position', () => {
  const { scheduler: s, events } = harness([
    [0, 3], [4, 7]
  ]);
  s.setTime(0);
  s.setActive(true);
  s.setManualOriginal(true);
  s.setManualOriginal(true);
  s.setTime(4.1);
  s.setManualOriginal(false);
  assert.deepEqual(events, [
    { type: 'speak', index: 0, rate: 1 },
    { type: 'stop', reason: 'manual-original' },
    { type: 'speak', index: 1, rate: 1 }
  ]);
  // setTime while manual original does nothing
  s.setManualOriginal(true);
  const n = events.length;
  s.seeked(0.1);
  assert.equal(events.length, n);
});

test('playback rate & base rate feed effective TTS rate, capped at 1.3x', () => {
  const long = '这是一段比较长的中文口播译文用来测试倍速下的语速上限规则';
  const { scheduler: s, events } = harness([
    [0, 3, 'a', 'ready', '你好'],
    [4, 7, 'b', 'ready', long]
  ]);
  s.setBaseRate(0.8);
  s.setPlaybackRate(1.25);
  s.setTime(0);
  s.setActive(true);
  assert.equal(events[0].rate, 1); // base 0.8*1.25=1.0, short fits
  s.seeked(4.05);
  assert.equal(events[events.length - 1].type, 'speak');
  assert.equal(events[events.length - 1].rate, 1.3); // long text capped at 1.3
  s.setBaseRate(5);
  assert.equal(s.baseRate, 1.3);
  s.setBaseRate(0.1);
  assert.equal(s.baseRate, 0.5);
  s.setPlaybackRate(0);
  assert.equal(s.playbackRate, 1.25);
});

test('loadUnits cancels old speech and resets per-video state', () => {
  const { scheduler: s, events } = harness([
    [0, 3], [4, 7]
  ]);
  s.setTime(0);
  s.setActive(true);
  s.loadUnits(makeUnits([[0, 2.5], [3, 5]]));
  assert.equal(events[0].type, 'speak');
  assert.equal(events[1].type, 'stop');
  assert.equal(events[1].reason, 'load-units');
  // tick after load starts new unit 0 at the current video time (0)
  assert.equal(events[2].type, 'speak');
  assert.equal(events[2].index, 0);
  assert.equal(s.lastFinishedIndex, -1);
});

test('ttsEnded with ok=false does not mark the sentence finished', () => {
  const { scheduler: s, events } = harness([[0, 3]]);
  s.setTime(0);
  s.setActive(true);
  const before = events.length;
  // Failed TTS (ok=false) clears speaking without advancing lastFinished -> current unit can retry.
  s.ttsEnded(0, false);
  assert.equal(s.lastFinishedIndex, -1);
  assert.ok(events.length >= before);
  // Calling with mismatched id is ignored.
  s.ttsEnded(5, true);
  assert.equal(s.lastFinishedIndex, -1);
});
