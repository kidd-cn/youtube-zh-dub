'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Metrics = require('../src/shared/metrics.js');

function mssleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

test('metrics store: counters increment and accept custom deltas', () => {
  const m = Metrics.createMetricsStore({});
  m.inc('a');
  m.inc('a');
  m.inc('a', 3);
  m.inc('b', 2.5);
  const snap = m.snapshot();
  assert.equal(snap.counters.a, 5); // 1 + 1 + 3
  assert.equal(snap.counters.b, 2.5);
  assert.ok(snap.startedAt > 0 && snap.collectedAt >= snap.startedAt);
});

test('metrics store: counter table is bounded (new keys beyond max are ignored)', () => {
  const m = Metrics.createMetricsStore({ maxCounterKeys: 3 });
  m.inc('k1');
  m.inc('k2');
  m.inc('k3');
  m.inc('k4'); // 超出上限：忽略
  m.inc('k1', 10); // 已有键仍可累加
  const snap = m.snapshot();
  assert.deepEqual(Object.keys(snap.counters).sort(), ['k1', 'k2', 'k3']);
  assert.equal(snap.counters.k1, 11);
  assert.equal(snap.counters.k4, undefined);
});

test('metrics store: timings aggregate count/total/min/max/last', async () => {
  const m = Metrics.createMetricsStore({ sampleTimings: false });
  m.observe('t', 100);
  m.observe('t', 300);
  m.observe('t', 200);
  const snap = m.snapshot();
  const t = snap.timings.t;
  assert.equal(t.count, 3);
  assert.equal(t.totalMs, 600);
  assert.equal(t.avgMs, 200);
  assert.equal(t.minMs, 100);
  assert.equal(t.maxMs, 300);
  assert.equal(t.lastMs, 200);
  assert.equal(snap.samples.length, 0); // 采样关闭
});

test('metrics store: timing names are bounded', () => {
  const m = Metrics.createMetricsStore({ maxTimingNames: 2, sampleTimings: false });
  m.observe('t1', 1);
  m.observe('t2', 2);
  m.observe('t3', 3); // 超出上限：忽略
  const snap = m.snapshot();
  assert.deepEqual(Object.keys(snap.timings).sort(), ['t1', 't2']);
});

test('metrics store: samples are a bounded ring with cleaned meta', async () => {
  const m = Metrics.createMetricsStore({ maxSamples: 3 });
  m.observe('s', 1);
  m.observe('s', 2, { videoId: 'abc' });
  m.observe('s', 3);
  m.observe('s', 4); // 环满：最早的被挤掉
  const snap = m.snapshot();
  assert.equal(snap.samples.length, 3);
  assert.equal(snap.samples[0].ms, 2);
  assert.equal(snap.samples[2].ms, 4);
  // meta 被保留为短字符串字段
  assert.equal(snap.samples[0].meta.videoId, 'abc');
});

test('metrics store: events are a bounded ring with truncated detail', () => {
  const m = Metrics.createMetricsStore({ maxEvents: 2 });
  m.event('e1', 'x'.repeat(500));
  m.event('e2', 'ok');
  m.event('e3');
  const snap = m.snapshot();
  assert.equal(snap.events.length, 2);
  assert.equal(snap.events[0].name, 'e2');
  assert.equal(snap.events[0].detail, 'ok');
  assert.equal(snap.events[1].name, 'e3');
  assert.equal(snap.events[1].detail, null);
  // 长细节被截断
  m.event('e4', 'y'.repeat(500));
  assert.ok(m.snapshot().events.at(-1).detail.length <= 160);
});

test('metrics store: snapshot is a deep copy (mutations do not leak into store)', () => {
  const m = Metrics.createMetricsStore({});
  m.inc('c');
  m.observe('t', 5);
  const snap1 = m.snapshot();
  snap1.counters.c = 999;
  snap1.timings.t.count = 999;
  snap1.samples.push({ name: 'injected', ms: 0, ts: 0, meta: null });
  const snap2 = m.snapshot();
  assert.equal(snap2.counters.c, 1);
  assert.equal(snap2.timings.t.count, 1);
  assert.equal(snap2.samples.length, 1);
});

test('metrics store: reset clears everything but keeps the store usable', () => {
  const m = Metrics.createMetricsStore({});
  m.inc('a');
  m.observe('t', 1);
  m.event('e');
  m.reset();
  const snap = m.snapshot();
  assert.deepEqual(snap.counters, {});
  assert.deepEqual(snap.timings, {});
  assert.equal(snap.samples.length, 0);
  assert.equal(snap.events.length, 0);
  m.inc('b', 2);
  assert.equal(m.snapshot().counters.b, 2);
});

test('metrics store: non-finite values are clamped, names truncated', () => {
  const m = Metrics.createMetricsStore({});
  m.observe('t', Number.NaN);
  m.observe('t', -5);
  m.inc('n'.repeat(200));
  const snap = m.snapshot();
  assert.equal(snap.timings.t.count, 2);
  assert.equal(snap.timings.t.totalMs, 0); // NaN/-5 → 0
  assert.ok(Object.keys(snap.counters)[0].length <= 80);
});

test('metrics store: every snapshot field is number/string/short meta (export-safe, no credentials)', () => {
  const m = Metrics.createMetricsStore({});
  m.inc('counter');
  m.observe('timing', 12.3456, { provider: 'minimax' });
  m.event('evt', 'some-code');
  const snap = m.snapshot();
  const scan = (v) => {
    if (v == null || typeof v === 'number' || typeof v === 'boolean') return;
    if (typeof v === 'string') { assert.ok(v.length <= 200); return; }
    if (Array.isArray(v)) return v.forEach(scan);
    if (typeof v === 'object') return Object.values(v).forEach(scan);
    assert.fail('unexpected type: ' + typeof v);
  };
  scan(snap);
});
