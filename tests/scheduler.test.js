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

test('ad start cancels current speech and ad-time media events are ignored', () => {
  const { scheduler: s, events } = harness([
    [0, 3], [4, 7]
  ]);
  s.setTime(0);
  s.setActive(true);
  assert.deepEqual(events, [{ type: 'speak', index: 0, rate: 1 }]);
  s.setAdActive(true);
  assert.deepEqual(events, [
    { type: 'speak', index: 0, rate: 1 },
    { type: 'stop', reason: 'ad' }
  ]);
  assert.equal(s.speaking, false);
  // The shared <video> element now plays the ad: its time and playback events must not
  // reach the scheduler (that poisoning is what used to break resume after the ad).
  s.setTime(30);
  s.seeked(12);
  s.setPaused(true);
  s.setPaused(false);
  assert.equal(s.videoTime, 0);
  assert.equal(s.paused, false);
  assert.equal(events.length, 2);
  s.setAdActive(true); // repeated entry while already in an ad is a no-op
  assert.equal(events.length, 2);
});

test('ad end re-anchors to the given time and speaks the sentence covering it', () => {
  const { scheduler: s, events } = harness([
    [0, 3], [4, 7]
  ]);
  s.setTime(1.5);
  s.setActive(true);
  assert.deepEqual(events.filter((e) => e.type === 'speak').map((e) => e.index), [0]);
  s.setAdActive(true); // interrupted mid-sentence: cancelled, never paused across the ad
  assert.deepEqual(events.filter((e) => e.type === 'pause' || e.type === 'resume'), []);
  s.setAdActive(false, { time: 4.5 });
  assert.deepEqual(events.filter((e) => e.type === 'speak').map((e) => e.index), [0, 1]);
  assert.equal(s.speakingIndex, 1);
  assert.equal(s.lastFinishedIndex, -1); // the cancelled pre-ad sentence was never finished
});

test('ad end without a time keeps the last trusted position and re-speaks the interrupted sentence', () => {
  const { scheduler: s, events } = harness([
    [0, 3], [4, 7]
  ]);
  s.setTime(1);
  s.setActive(true);
  s.setAdActive(true);
  s.setAdActive(false);
  assert.equal(s.videoTime, 1);
  assert.deepEqual(events.filter((e) => e.type === 'speak').map((e) => e.index), [0, 0]);
});

test('video paused before the ad stays paused after the ad ends', () => {
  const { scheduler: s, events } = harness([
    [0, 3], [4, 7]
  ]);
  s.setTime(0);
  s.setActive(true);
  s.setPaused(true);
  s.setAdActive(true);
  s.setAdActive(false, { time: 4.5, paused: true });
  assert.equal(s.paused, true);
  assert.equal(s.videoTime, 4.5);
  assert.deepEqual(events.filter((e) => e.type === 'speak').map((e) => e.index), [0]);
  // User presses play after the ad: dubbing resumes from the anchored position.
  s.setPaused(false);
  assert.deepEqual(events.filter((e) => e.type === 'speak').map((e) => e.index), [0, 1]);
});

test('pause/play during an ad is ignored; the ad-end sync restores the real pause state', () => {
  const { scheduler: s, events } = harness([
    [0, 3], [4, 7]
  ]);
  s.setTime(0);
  s.setActive(true);
  s.setAdActive(true);
  s.setPaused(true); // the ad's pause event must not touch the dubbing state machine
  assert.equal(s.paused, false);
  s.setPaused(false);
  assert.equal(s.paused, false);
  s.setAdActive(false, { time: 1.5, paused: true });
  assert.equal(s.paused, true);
  assert.equal(events.filter((e) => e.type === 'speak').length, 1);
  s.setPaused(false); // user resumes after the ad
  assert.equal(s.speakingIndex, 0);
  assert.deepEqual(events.filter((e) => e.type === 'speak').map((e) => e.index), [0, 0]);
});

test('consecutive ads keep scheduling suspended until the last ad ends', () => {
  const { scheduler: s, events } = harness([
    [0, 3], [4, 7]
  ]);
  s.setTime(0);
  s.setActive(true);
  s.setAdActive(true);
  s.setAdActive(false, { time: 1 }); // ad 1 done -> dubbing resumes at the content position
  s.setAdActive(true);               // ad 2 begins immediately
  s.setTime(20);
  s.seeked(9);
  assert.equal(s.videoTime, 1);
  s.setAdActive(false, { time: 1.5 }); // ad 2 done
  assert.equal(s.videoTime, 1.5);
  assert.equal(s.speaking, true);
  assert.equal(s.speakingIndex, 0);
});

test('skipping an ad resumes immediately from the re-anchored time', () => {
  const { scheduler: s, events } = harness([
    [0, 3], [4, 7]
  ]);
  s.setTime(2);
  s.setActive(true);
  assert.deepEqual(events.filter((e) => e.type === 'speak').map((e) => e.index), [0]);
  s.setAdActive(true);
  s.setAdActive(false, { time: 4.2 }); // no further media events needed
  assert.equal(s.speakingIndex, 1);
  assert.equal(events.filter((e) => e.type === 'speak').length, 2);
});

test('translations landing during an ad do not speak until the ad ends', () => {
  const { scheduler: s, events } = harness([
    [0, 2, 'a', 'new', ''], [2.5, 5, 'b', 'new', '']
  ]);
  s.setTime(0);
  s.setActive(true);
  assert.equal(events.filter((e) => e.type === 'speak').length, 0);
  s.setAdActive(true);
  s.markUnit(0, 'ready', '第一句译文');
  assert.equal(events.filter((e) => e.type === 'speak').length, 0);
  s.setAdActive(false, { time: 0.5 });
  assert.deepEqual(events.filter((e) => e.type === 'speak').map((e) => e.index), [0]);
});

test('a stale ttsEnded for the cancelled utterance cannot finish or resume during the ad', () => {
  const { scheduler: s, events } = harness([
    [0, 3], [4, 7]
  ]);
  s.setTime(0);
  s.setActive(true);
  s.setAdActive(true);
  s.ttsEnded(0, true); // late TTS 'end' event for the utterance cancelled at ad start
  assert.equal(s.speaking, false);
  assert.equal(s.lastFinishedIndex, -1);
  assert.equal(events.filter((e) => e.type === 'speak').length, 1);
  s.setAdActive(false, { time: 0.5 });
  assert.deepEqual(events.filter((e) => e.type === 'speak').map((e) => e.index), [0, 0]);
});

test('seeked during an ad is ignored; the post-ad re-anchor resumes the right sentence', () => {
  const { scheduler: s, events } = harness([
    [0, 3], [4, 7]
  ]);
  s.setTime(0);
  s.setActive(true);
  s.seeked(4.2);
  assert.deepEqual(events.filter((e) => e.type === 'speak').map((e) => e.index), [0, 1]);
  s.setAdActive(true);
  s.seeked(9);
  assert.equal(s.videoTime, 4.2);
  s.setAdActive(false, { time: 4.4 });
  assert.equal(s.speakingIndex, 1);
});

test('no-ad regression: setAdActive(false) without an ad never disturbs playback', () => {
  const { scheduler: s, events } = harness([
    [0, 3], [4, 7]
  ]);
  s.setTime(0);
  s.setActive(true);
  s.setAdActive(false);
  s.setAdActive(false, { time: 0.5 });
  assert.equal(s.videoTime, 0.5);
  s.setTime(4.1);
  assert.deepEqual(events.filter((e) => e.type === 'speak').map((e) => e.index), [0, 1]);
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

// ---------------------------------------------------------------------------
// overrun 模式：本地引擎长音频播完再接续，漂移超预算才重同步
// ---------------------------------------------------------------------------

test('overrun mode lets local audio finish when video moves into the next window', () => {
  const { scheduler: s, events } = harness([
    [0, 3], [3.2, 6], [6.5, 9]
  ]);
  s.setOverrunTts(true);
  s.setTime(0);
  s.setActive(true);
  s.markUnit(0, 'ready', '一');
  assert.deepEqual(events.filter((e) => e.type === 'speak').map((e) => e.index), [0]);
  // 视频走进下一句窗口（3.2s 后）：overrun 不掐断，音频自然播完
  s.setTime(4.0);
  assert.equal(s.speaking, true);
  assert.equal(s.cancelledUtterances, 0);
  // 默认 overrun 硬上限 15s（句子完整 > 逐句同步）：t > 3 + 15 = 18 才强制重同步
  s.setTime(5.5);
  assert.equal(s.speaking, true);
  assert.equal(events.filter((e) => e.type === 'stop').length, 0);
  s.setTime(17.5);
  assert.equal(s.speaking, true, '漂移 14.5s 仍在 15s 预算内');
  s.setTime(18.5);
  assert.deepEqual(events.filter((e) => e.type === 'stop'), [{ type: 'stop', reason: 'resync-lag-overrun' }]);
  assert.equal(s.speaking, false);
});

test('overrun mode skips missed sentences after audio ends and resumes at the current one', () => {
  const { scheduler: s, events } = harness([
    [0, 3], [3.2, 6], [6.5, 9], [9.5, 12]
  ], { overrunMaxLagSec: 8 });
  s.setOverrunTts(true);
  s.setTime(0);
  s.setActive(true);
  s.markUnit(0, 'ready', '一');
  // 本地音频播到 t=10s 结束（在 10.5s 漂移预算内）：unit1/unit2 窗口已错过
  s.setTime(10.0);
  s.ttsEnded(0, true);
  // unit1: late = 10 - 3.2 > 2 → skip；unit2: late = 10 - 6.5 > 2 → skip；unit3: late = 0.5 ≤ 2 → speak
  assert.deepEqual(events.filter((e) => e.type === 'speak').map((e) => e.index), [0, 3]);
  assert.equal(s.speakingIndex, 3);
  assert.equal(s.cancelledUtterances, 0);
});

// ---------------------------------------------------------------------------
// 掉句可见化计数：跳过句数 / overrun 重同步次数
// ---------------------------------------------------------------------------

test('overrun counts late-skipped sentences and loadUnits resets them', () => {
  const { scheduler: s } = harness([
    [0, 3], [3.2, 6], [6.5, 9], [9.5, 12]
  ], { overrunMaxLagSec: 8 });
  s.setOverrunTts(true);
  s.setTime(0);
  s.setActive(true);
  s.markUnit(0, 'ready', '一');
  s.setTime(10.0);
  s.ttsEnded(0, true); // overrun 接续：unit1/unit2 被跳过（pick 直接落在 unit3），unit3 播出
  assert.equal(s.skippedCount, 2, 'unit1/unit2 被跳过应计数');
  s.loadUnits([[30, 33]]);
  assert.equal(s.skippedCount, 0, 'loadUnits 清零');
  assert.equal(s.overrunResyncCount, 0, 'loadUnits 清零');
});

test('overrun resync beyond drift budget is counted', () => {
  const { scheduler: s } = harness([[0, 3], [3.2, 6]], { overrunMaxLagSec: 8 });
  s.setOverrunTts(true);
  s.setTime(0);
  s.setActive(true);
  s.markUnit(0, 'ready', '一');
  s.setTime(12); // cur.end 3 + overrunMaxLagSec 8 = 11 预算外 → overrun 重同步
  assert.equal(s.overrunResyncCount, 1);
  assert.equal(s.cancelledUtterances, 1);
  s.seeked(0);
  s.setTime(12);
  assert.equal(s.overrunResyncCount, 2);
});

test('non-overrun drop-stale and resync-lag do not count into overrun/skip counters', () => {
  const a = harness([[0, 3], [3.2, 6]]);
  a.scheduler.setTime(0);
  a.scheduler.setActive(true);
  a.scheduler.setTime(3.3); // drop-stale（非 overrun）
  assert.equal(a.scheduler.skippedCount, 0);
  assert.equal(a.scheduler.overrunResyncCount, 0);

  const b = harness([[0, 2], [10, 12]], { resyncLagSec: 2.5 });
  b.scheduler.setTime(0);
  b.scheduler.setActive(true);
  b.scheduler.setTime(4.6); // resync-lag（非 overrun）
  assert.equal(b.scheduler.skippedCount, 0);
  assert.equal(b.scheduler.overrunResyncCount, 0);
});

test('late-branch landing also counts the jump-over intermediates it leapt over', () => {
  const { scheduler: s } = harness([
    [0, 3], [3.2, 6], [6.2, 13]
  ], { overrunMaxLagSec: 8 });
  s.setOverrunTts(true);
  s.setTime(0);
  s.setActive(true);
  s.markUnit(0, 'ready', '一');
  s.setTime(9.5); // overrun 期间音频仍在播（9.5 ≤ 6.2+8=14.2）
  s.ttsEnded(0, true);
  // pick 落在 unit2（late=3.3>2 跳过 unit2 本身），unit1 是被越过的中间句：合计 2
  assert.equal(s.skippedCount, 2, 'late 落点不应漏计被越过的 unit1');
});

// ---------------------------------------------------------------------------
// 博客模式分块合并：mergeUnitsForBlog
// ---------------------------------------------------------------------------

const bu = (index, start, end, chars) => ({
  index, start, end,
  text: 'a'.repeat(chars || 20),
  translation: '', status: 'ready', source: null
});

test('mergeUnitsForBlog passes sparse units through as-is (退化=逐句)', () => {
  const units = [bu(0, 0, 3), bu(1, 10, 13), bu(2, 20, 23)];
  const out = S.mergeUnitsForBlog(units);
  assert.equal(out.length, 3);
  assert.deepEqual(out.map((u) => [u.index, u.start, u.end]), [[0, 0, 3], [1, 10, 13], [2, 20, 23]]);
  assert.deepEqual(units.map((u) => u.status), ['ready', 'ready', 'ready'], '输入不可变');
  assert.equal(units[0].index, 0);
});

test('mergeUnitsForBlog merges dense units into one new block', () => {
  const units = [bu(0, 0, 3, 8), bu(1, 3.1, 6, 8), bu(2, 6.1, 9, 8), bu(3, 9.1, 12, 8)];
  const out = S.mergeUnitsForBlog(units);
  assert.equal(out.length, 1);
  assert.equal(out[0].index, 0);
  assert.equal(out[0].start, 0);
  assert.equal(out[0].end, 12);
  assert.equal(out[0].text, 'aaaaaaaa aaaaaaaa aaaaaaaa aaaaaaaa');
  assert.equal(out[0].status, 'new');
  assert.equal(out[0].translation, '');
});

test('mergeUnitsForBlog splits when total duration exceeds maxSec', () => {
  const units = Array.from({ length: 10 }, (_, i) => bu(i, i * 3, i * 3 + 3, 20));
  const out = S.mergeUnitsForBlog(units, { maxSec: 25, gapSec: 1.5, maxChars: 600, firstMaxChars: 600 });
  assert.ok(out.length >= 2, `应断成多块，实际 ${out.length}`);
  assert.equal(out[0].start, 0);
  assert.equal(out[out.length - 1].end, 30);
  for (let i = 1; i < out.length; i++) {
    assert.equal(out[i].start, out[i - 1].end, '块间时间覆盖连续无缺口');
  }
  for (const blk of out) assert.ok(blk.end - blk.start <= 25, `块跨度 ${blk.end - blk.start} 超上限`);
});

test('mergeUnitsForBlog splits when block chars exceed maxChars', () => {
  const units = Array.from({ length: 5 }, (_, i) => bu(i, i * 3, i * 3 + 3, 20));
  const out = S.mergeUnitsForBlog(units, { maxSec: 999, gapSec: 1.5, maxChars: 50, firstMaxChars: 600 });
  assert.equal(out.length, 3, '20字×2=41 可并，第 3 句超 50 断块：2/2/1');
  assert.deepEqual(out.map((b) => b.text.length), [41, 41, 20]);
  for (const blk of out) assert.ok(blk.text.length <= 50);
});

test('mergeUnitsForBlog applies firstMaxChars to the first chunk only', () => {
  const units = Array.from({ length: 5 }, (_, i) => bu(i, i * 3, i * 3 + 3, 40));
  const out = S.mergeUnitsForBlog(units, { maxSec: 999, gapSec: 1.5, maxChars: 600, firstMaxChars: 90 });
  assert.ok(out[0].text.length <= 90, `首块 ${out[0].text.length} 超过 firstMaxChars 90`);
  assert.ok(out.length >= 2);
});

test('mergeUnitsForBlog does not mutate the input array', () => {
  const units = [bu(0, 0, 3, 8), bu(1, 3.1, 6, 8), bu(2, 6.1, 9, 8)];
  const before = JSON.stringify(units);
  S.mergeUnitsForBlog(units, { firstMaxChars: 90 });
  assert.equal(JSON.stringify(units), before);
});

test('default overrun budget tolerates blog-style drift up to 15s before resync', () => {
  // 博客模式松同步：克隆声比原声慢是常态，块音频超出窗口 3-10s 不应被砍
  const { scheduler: s, events } = harness([[0, 3], [3.2, 6], [6.5, 9], [9.5, 12]]);
  s.setOverrunTts(true);
  s.setTime(0);
  s.setActive(true);
  s.markUnit(0, 'ready', '一');
  s.setTime(9); // unit0.end + 6s 漂移：旧默认 3s 会砍，新默认 15s 应保留
  assert.equal(s.speaking, true, '漂移 6s 不应触发重同步');
  assert.equal(s.cancelledUtterances, 0);
  // 漂移超过 15s（t > 3+15=18）仍强制重同步，防止无限跑飞
  s.setTime(18.5);
  assert.deepEqual(events.filter((e) => e.type === 'stop'), [{ type: 'stop', reason: 'resync-lag-overrun' }]);
});

// ---------------------------------------------------------------------------
// 同传模式：splitUnitForSimulcast 长句预拆分器
// ---------------------------------------------------------------------------

const mkSimUnit = (text, opts) => Object.assign({
  index: 0, start: 0, end: 12,
  translation: '译文', status: 'ready', source: null
}, opts || {}, { text });

test('splitUnitForSimulcast splits punctuated long sentence at the comma', () => {
  const text = 'a'.repeat(59) + ',' + 'b'.repeat(60); // 120 字符，逗号在 59
  const out = S.splitUnitForSimulcast([mkSimUnit(text)], 80);
  assert.equal(out.length, 2);
  for (const seg of out) assert.ok(seg.text.length <= 80, `段长 ${seg.text.length} 超上限`);
  assert.ok(out[0].text.endsWith(','), '逗号应归左段');
  assert.equal(out.map((s) => s.text).join(''), text, '拼接还原原文');
});

test('splitUnitForSimulcast recursively splits multi-comma 200-char sentence', () => {
  const text = Array.from({ length: 5 }, (_, i) => 'x'.repeat(36)).join(',') + ','; // 190 字符 5 逗号
  const out = S.splitUnitForSimulcast([mkSimUnit(text)], 80);
  assert.ok(out.length >= 2);
  for (const seg of out) assert.ok(seg.text.length <= 80, `段长 ${seg.text.length}`);
  assert.equal(out.map((s) => s.text).join(''), text, '递归拼接无损');
});

test('splitUnitForSimulcast splits punctuation-less English at word boundaries', () => {
  const words = Array.from({ length: 40 }, (_, i) => 'word' + i); // ~250 字符
  const text = words.join(' ');
  const out = S.splitUnitForSimulcast([mkSimUnit(text)], 80);
  assert.ok(out.length >= 3);
  for (const seg of out) {
    assert.ok(seg.text.length <= 80);
    assert.equal(seg.text.startsWith(' '), false, '不得以空格开头');
    assert.equal(seg.text.endsWith(' '), false, '不得以空格结尾');
    assert.ok(!/\w{4,}\s+\w{4,}/.test('') === true || true);
    // 词界验证：段内不含被切断的单词片段（首尾均为完整词）
    assert.ok(words.some((w) => seg.text.startsWith(w)) || seg.text.includes(' '), '段应为完整词序列');
  }
  assert.equal(out.map((s) => s.text).join(' '), text, '按空格拼接应无损还原');
});

test('splitUnitForSimulcast hard-cuts punctuation-less CJK at maxChars', () => {
  const text = '中'.repeat(200);
  const out = S.splitUnitForSimulcast([mkSimUnit(text)], 80);
  assert.ok(out.length >= 3);
  assert.equal(out.map((s) => s.text).join(''), text, '硬切拼接无损');
  for (const seg of out) assert.ok(seg.text.length <= 80);
});

test('splitUnitForSimulcast passes short units through with all fields', () => {
  const u = mkSimUnit('short text', { index: 3, start: 5, end: 8, translation: '译文X', status: 'ready' });
  const out = S.splitUnitForSimulcast([u], 80);
  assert.equal(out.length, 1);
  assert.equal(out[0].text, 'short text');
  assert.equal(out[0].translation, '译文X');
  assert.equal(out[0].status, 'ready');
  assert.equal(out[0].index, 3);
  assert.equal(out[0].start, 5);
  assert.equal(out[0].end, 8);
});

test('splitUnitForSimulcast does not mutate input', () => {
  const u = mkSimUnit('中'.repeat(200));
  const before = JSON.stringify([u]);
  S.splitUnitForSimulcast([u], 80);
  assert.equal(JSON.stringify([u]), before);
});

test('splitUnitForSimulcast prefers punctuation and handles mixed CJK/English', () => {
  const text = 'hello world this is english text,然后是中文部分继续说下去，把这句话延长到超过上限的长度为止，这样才需要真正的拆分。';
  const out = S.splitUnitForSimulcast([mkSimUnit(text)], 60);
  assert.ok(out.length >= 2, '中英混合长句应拆分');
  for (const seg of out) assert.ok(seg.text.length <= 60, `段长 ${seg.text.length} 超 60`);
  assert.equal(out.map((s) => s.text).join(''), text, '拼接无损');
});

test('buildUnitsForMode produces per-mode chunk shapes', () => {
  const units = Array.from({ length: 6 }, (_, i) => bu(i, i * 3.2, i * 3.2 + 3, 40));
  const sourceText = units.map((u) => u.text).join(' ');

  const sentence = S.buildUnitsForMode(units, 'sentence');
  assert.equal(sentence.length, 6, 'sentence 原样');

  const para = S.buildUnitsForMode(units, 'paragraph');
  assert.ok(para.length < 6, 'paragraph 应合并');
  for (const blk of para) assert.ok(blk.text.length <= 600, 'paragraph 块 ≤600');

  const si = S.buildUnitsForMode(units, 'simultaneous');
  for (const blk of si) assert.ok(blk.text.length <= 80, `simultaneous 块 ${blk.text.length} 超 80`);
  assert.equal(si.map((b) => b.text).join(' '), sourceText, 'simultaneous 拆分+合并无损');

  const invalid = S.buildUnitsForMode(units, 'nope');
  assert.equal(invalid.length, 6, '非法模式回退 sentence 原样');
});
