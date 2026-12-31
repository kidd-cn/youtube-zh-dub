/*
 * Lightweight in-memory observability metrics.
 *
 * Everything is bounded so a long-lived service worker / content script / offscreen document
 * cannot grow memory without limit:
 *  - counters: fixed-size key table (new keys beyond maxCounterKeys are ignored)
 *  - timings: aggregate per-name stats (maxTimingNames names)
 *  - samples: ring buffer of recent raw timing samples (maxSamples)
 *  - events: ring buffer of recent named events (maxEvents)
 *
 * Snapshots only contain numbers/short strings and are safe to export (no credentials, no
 * transcript text).
 */
(function (root) {
  'use strict';

  function shortText(value, maxLen) {
    const limit = maxLen || 80;
    const s = String(value == null ? '' : value);
    return s.length > limit ? s.slice(0, limit) : s;
  }

  function cleanMeta(meta) {
    if (!meta || typeof meta !== 'object') return null;
    const out = {};
    let count = 0;
    for (const key of Object.keys(meta)) {
      if (count >= 8) break;
      const k = shortText(key, 40);
      const v = meta[key];
      if (v == null || typeof v === 'number' || typeof v === 'boolean') {
        out[k] = v;
      } else {
        out[k] = shortText(v, 80);
      }
      count += 1;
    }
    return out;
  }

  function createMetricsStore(options) {
    const opts = options || {};
    const maxSamples = Number(opts.maxSamples) > 0 ? Math.floor(Number(opts.maxSamples)) : 120;
    const maxEvents = Number(opts.maxEvents) > 0 ? Math.floor(Number(opts.maxEvents)) : 60;
    const maxCounterKeys = Number(opts.maxCounterKeys) > 0 ? Math.floor(Number(opts.maxCounterKeys)) : 80;
    const maxTimingNames = Number(opts.maxTimingNames) > 0 ? Math.floor(Number(opts.maxTimingNames)) : 40;
    const sampled = opts.sampleTimings !== false;

    const counters = Object.create(null);
    let counterKeyCount = 0;
    const timings = Object.create(null);
    let timingNameCount = 0;
    const samples = [];
    const events = [];
    const startedAt = Date.now();

    function initTiming() {
      return { count: 0, totalMs: 0, minMs: null, maxMs: 0, lastMs: 0, lastAt: 0 };
    }

    function inc(name, delta) {
      const key = shortText(name || 'unknown', 80);
      if (!key) return;
      const step = Number(delta);
      const amount = Number.isFinite(step) ? step : 1;
      if (!Object.prototype.hasOwnProperty.call(counters, key)) {
        if (counterKeyCount >= maxCounterKeys) return;
        counterKeyCount += 1;
        counters[key] = 0;
      }
      counters[key] += amount;
    }

    function observe(name, ms, meta) {
      const key = shortText(name || 'unknown', 80);
      if (!key) return;
      const raw = Number(ms);
      const value = Number.isFinite(raw) ? Math.max(0, raw) : 0;
      let entry = timings[key];
      if (!entry) {
        if (timingNameCount >= maxTimingNames) return;
        entry = initTiming();
        timings[key] = entry;
        timingNameCount += 1;
      }
      entry.count += 1;
      entry.totalMs += value;
      entry.minMs = entry.minMs == null ? value : Math.min(entry.minMs, value);
      entry.maxMs = Math.max(entry.maxMs, value);
      entry.lastMs = value;
      entry.lastAt = Date.now();
      if (sampled) {
        samples.push({ name: key, ms: Math.round(value * 100) / 100, ts: Date.now(), meta: cleanMeta(meta) });
        while (samples.length > maxSamples) samples.shift();
      }
    }

    function event(name, detail) {
      const key = shortText(name || 'unknown', 80);
      if (!key) return;
      events.push({ name: key, ts: Date.now(), detail: detail == null ? null : shortText(detail, 160) });
      while (events.length > maxEvents) events.shift();
    }

    function snapshot() {
      const counterCopy = {};
      Object.keys(counters).forEach(function (k) { counterCopy[k] = counters[k]; });
      const timingCopy = {};
      Object.keys(timings).forEach(function (k) {
        const t = timings[k];
        timingCopy[k] = {
          count: t.count,
          totalMs: Math.round(t.totalMs * 100) / 100,
          avgMs: t.count ? Math.round((t.totalMs / t.count) * 100) / 100 : 0,
          minMs: t.minMs,
          maxMs: t.maxMs,
          lastMs: t.lastMs,
          lastAt: t.lastAt
        };
      });
      return {
        startedAt: startedAt,
        collectedAt: Date.now(),
        counters: counterCopy,
        timings: timingCopy,
        samples: samples.map(function (s) {
          return { name: s.name, ms: s.ms, ts: s.ts, meta: s.meta ? Object.assign({}, s.meta) : null };
        }),
        events: events.map(function (e) { return { name: e.name, ts: e.ts, detail: e.detail }; })
      };
    }

    function reset() {
      Object.keys(counters).forEach(function (k) { delete counters[k]; });
      counterKeyCount = 0;
      Object.keys(timings).forEach(function (k) { delete timings[k]; });
      timingNameCount = 0;
      samples.length = 0;
      events.length = 0;
    }

    return {
      inc: inc,
      observe: observe,
      event: event,
      snapshot: snapshot,
      reset: reset
    };
  }

  const api = {
    createMetricsStore: createMetricsStore
  };
  root.YTZH = Object.assign(root.YTZH || {}, api);
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
