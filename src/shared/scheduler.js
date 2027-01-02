/*
 * Deterministic dubbing scheduler. No DOM/TTS calls: it decides which unit should be spoken,
 * at what rate, and asks the host (content script) to translate/speak/pause/stop via callbacks.
 * This keeps the tricky timing rules testable with a simulated clock.
 */
(function (root) {
  'use strict';
  const C = root.YTZH && root.YTZH.MAX_RATE ? root.YTZH
    : (typeof require === 'function' ? require('./constants.js') : {});
  const U = root.YTZH && root.YTZH.estimateTtsDurationSec ? root.YTZH
    : (typeof require === 'function' ? require('./util.js') : {});

  function lastStartLE(units, t) {
    let lo = 0;
    let hi = units.length - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (units[mid].start <= t) { ans = mid; lo = mid + 1; } else { hi = mid - 1; }
    }
    return ans;
  }

  function findUnitIndexAtTime(units, t) {
    if (!Array.isArray(units) || !units.length) return -1;
    const idx = lastStartLE(units, t);
    if (idx < 0) return -1;
    if (t <= units[idx].end) return idx;
    return -1;
  }

  function findPickIndex(units, t, leadSec) {
    if (!Array.isArray(units) || !units.length) return -1;
    const idx = lastStartLE(units, t);
    if (idx >= 0 && t <= units[idx].end) return idx;
    const next = idx + 1;
    if (next < units.length && units[next].start - t <= leadSec) return next;
    return -1;
  }

  function round2(n) {
    return Math.round(n * 100) / 100;
  }

  function computeEffectiveRate(opts) {
    const maxRate = opts.maxRate != null ? opts.maxRate : C.MAX_RATE;
    const minRate = opts.minRate != null ? opts.minRate : C.MIN_RATE;
    const baseRate = Number(opts.baseRate) || 1;
    const playbackRate = Math.max(0.25, Number(opts.playbackRate) || 1);
    const base = U.clamp ? U.clamp(baseRate * playbackRate, minRate, maxRate)
      : Math.max(minRate, Math.min(maxRate, baseRate * playbackRate));
    const translation = String(opts.translation || '');
    const mediaSlot = Math.max(0.3, Number(opts.slotDurationSec) || 1);
    const wallSlot = mediaSlot / playbackRate;
    const estAtBase = U.estimateTtsDurationSec(translation, base);
    if (estAtBase <= wallSlot) return round2(base);
    const needed = base * (estAtBase / wallSlot);
    const capped = Math.max(base, Math.min(maxRate, needed));
    return round2(capped);
  }

  class DubScheduler {
    constructor(options) {
      const opts = options || {};
      this.opts = {
        baseRate: opts.baseRate != null ? opts.baseRate : 1,
        maxRate: opts.maxRate != null ? opts.maxRate : C.MAX_RATE,
        minRate: opts.minRate != null ? opts.minRate : C.MIN_RATE,
        resyncLagSec: opts.resyncLagSec != null ? opts.resyncLagSec : C.RESYNC_LAG_SEC,
        lateStartMaxSec: opts.lateStartMaxSec != null ? opts.lateStartMaxSec : C.LATE_START_MAX_SEC,
        speakLeadSec: opts.speakLeadSec != null ? opts.speakLeadSec : C.SPEAK_LEAD_SEC,
        prefetchAhead: opts.prefetchAhead != null ? opts.prefetchAhead : C.PREFETCH_AHEAD,
        // overrun 模式允许的额外滞后硬上限：博客模式松同步下克隆声比原声慢是常态，
        // 3s 会频繁中途砍句（用户实测反馈）；默认 15s 保证整句播完，错过的窗由 late-start 跳过。
        overrunMaxLagSec: opts.overrunMaxLagSec != null
          ? Number(opts.overrunMaxLagSec)
          : (C.OVERRUN_MAX_LAG_SEC != null ? C.OVERRUN_MAX_LAG_SEC : 15)
      };
      const cb = opts.callbacks || {};
      this.callbacks = {
        onSpeak: cb.onSpeak || function () {},
        onStop: cb.onStop || function () {},
        onPause: cb.onPause || function () {},
        onResume: cb.onResume || function () {},
        onTranslateNeeded: cb.onTranslateNeeded || function () {},
        onPrefetch: cb.onPrefetch || function () {}
      };
      this.units = [];
      this.mode = C.MODE ? C.MODE.CAPTIONS : 'captions';
      this.active = false;
      this.paused = false;
      this.adActive = false;
      this.manualOriginal = false;
      this.playbackRate = 1;
      this.baseRate = this.opts.baseRate;
      this.videoTime = 0;
      this.speaking = false;
      this.speakingIndex = -1;
      this.speakingRate = 1;
      this.ttsPaused = false;
      this.pausedForAd = false;
      this.lastFinishedIndex = -1;
      this.cancelledUtterances = 0;
      this.skippedCount = 0;
      this.overrunResyncCount = 0;
      this.overrunTts = opts.overrunTts === true;
    }

    setOverrunTts(v) {
      // overrun 模式：本地引擎音频比字幕窗长时不掐断（句子完整），漂移超预算才重同步。
      // 由 content 依据当前播放 Provider（TTS 事件携带）置位。
      this.overrunTts = v === true;
    }

    loadUnits(units) {
      this._cancel('load-units');
      this.units = (units || []).map(function (u, i) {
        return {
          index: i,
          start: Number(u.start) || 0,
          end: Math.max((Number(u.start) || 0) + 0.2, Number(u.end) || 0),
          text: String(u.text || ''),
          translation: u.translation || '',
          status: u.status || (u.translation ? 'ready' : 'new'),
          source: u.source || null
        };
      });
      this.lastFinishedIndex = -1;
      this.speakingIndex = -1;
      this.speaking = false;
      this.ttsPaused = false;
      this.pausedForAd = false;
      this.skippedCount = 0;
      this.overrunResyncCount = 0;
      if (this.active) this.tick();
    }

    appendUnits(units) {
      const added = [];
      const baseIndex = this.units.length;
      const list = units || [];
      for (let i = 0; i < list.length; i++) {
        const u = list[i];
        const start = Number(u.start) || 0;
        const unit = {
          index: baseIndex + i,
          start: start,
          end: Math.max(start + 0.2, Number(u.end) || start + 1),
          text: String(u.text || ''),
          translation: u.translation || '',
          status: u.status || (u.translation ? 'ready' : 'new'),
          source: u.source || null
        };
        this.units.push(unit);
        added.push(unit);
      }
      if (this.active) this.tick();
      return added;
    }

    setMode(mode) {
      this.mode = mode;
    }

    setActive(active) {
      const next = !!active;
      if (next === this.active) return;
      this.active = next;
      if (!next) {
        this._cancel('deactivate');
      } else {
        this.lastFinishedIndex = -1;
        this.ttsPaused = false;
        this.pausedForAd = false;
        this.tick();
      }
    }

    setBaseRate(rate) {
      const v = Number(rate);
      if (Number.isFinite(v)) this.baseRate = Math.max(this.opts.minRate, Math.min(this.opts.maxRate, v));
    }

    setPlaybackRate(rate) {
      const v = Number(rate);
      if (Number.isFinite(v) && v > 0) this.playbackRate = v;
    }

    setTime(t, options) {
      // During an ad the media element's currentTime is the ad clock, not the main video.
      // Ignore it so the ad timeline can never poison the scheduler; setAdActive(false, { time })
      // re-anchors to the main video after the ad.
      if (this.adActive) return;
      if (Number.isFinite(Number(t))) this.videoTime = Number(t);
      if (options && options.seeked) this.seeked(this.videoTime);
      else this.tick();
    }

    seeked(t) {
      if (this.adActive) return;
      if (Number.isFinite(Number(t))) this.videoTime = Number(t);
      this._cancel('seek');
      this.lastFinishedIndex = -1;
      if (!this._isSuspended()) this.tick();
    }

    setPaused(paused) {
      // Ad playback emits pause/play events on the shared <video>; main-video pause state is
      // synchronized explicitly when the ad ends, so ignore ad-time playback events here.
      if (this.adActive) return;
      const next = !!paused;
      if (next === this.paused) return;
      this.paused = next;
      if (next) {
        if (this.speaking && !this.ttsPaused) {
          this.ttsPaused = true;
          this.callbacks.onPause();
        }
      } else {
        if (this.speaking && this.ttsPaused) {
          this.ttsPaused = false;
          this.pausedForAd = false;
          this.callbacks.onResume();
        } else if (!this.speaking && !this.manualOriginal) {
          this.tick();
        }
      }
    }

    setAdActive(ad, options) {
      const next = !!ad;
      const opts = options || {};
      if (next) {
        // Entering an ad: cancel any active utterance immediately (never keep a paused utterance
        // across the ad) and suppress scheduling until setAdActive(false). Nothing can start
        // speaking while adActive, so repeated entries are no-ops.
        if (this.adActive) return;
        this.adActive = true;
        this._cancel('ad');
        return;
      }
      const wasAd = this.adActive;
      this.adActive = false;
      const hasSync = opts.time != null || opts.paused != null;
      if (!wasAd && !hasSync) return;
      // Leaving an ad: re-anchor to the main video timeline and reconcile paused state before
      // picking a fresh sentence. The pre-ad utterance is always restarted, never resumed.
      if (opts.time != null && Number.isFinite(Number(opts.time))) this.videoTime = Number(opts.time);
      if (opts.paused != null) this.paused = !!opts.paused;
      this.ttsPaused = false;
      this.pausedForAd = false;
      if (!this._isSuspended()) this.tick();
    }

    setManualOriginal(original) {
      const next = !!original;
      if (next === this.manualOriginal) return;
      this.manualOriginal = next;
      if (next) {
        this._cancel('manual-original');
        this.skippedCount = 0;
        this.overrunResyncCount = 0;
      } else {
        this.lastFinishedIndex = -1;
        this.ttsPaused = false;
        this.pausedForAd = false;
        if (!this._isSuspended()) this.tick();
      }
    }

    markUnit(index, status, translation) {
      const u = this.units[index];
      if (!u) return;
      if (status) u.status = status;
      if (typeof translation === 'string') u.translation = translation;
      if (this.active) this.tick();
    }

    ttsEnded(index, ok) {
      if (!this.speaking || index !== this.speakingIndex) return;
      this.speaking = false;
      this.speakingIndex = -1;
      this.ttsPaused = false;
      this.pausedForAd = false;
      if (ok !== false) this.lastFinishedIndex = index;
      if (!this._isSuspended()) this.tick();
    }

    _cancel(reason) {
      const had = this.speaking || this.ttsPaused;
      this.speaking = false;
      this.speakingIndex = -1;
      this.ttsPaused = false;
      this.pausedForAd = false;
      if (had) {
        this.cancelledUtterances += 1;
        this.callbacks.onStop(reason || 'cancel');
      }
    }

    _isSuspended() {
      return !this.active || this.paused || this.adActive || this.manualOriginal || !this.units.length;
    }

    _emitPrefetch(t) {
      if (!this.units.length) return;
      let startIdx = lastStartLE(this.units, t);
      if (startIdx < 0) startIdx = 0;
      else if (t > this.units[startIdx].end) startIdx = startIdx + 1;
      const list = [];
      const end = Math.min(this.units.length, startIdx + this.opts.prefetchAhead);
      for (let i = startIdx; i < end; i++) {
        const u = this.units[i];
        if (u.status === 'new') {
          u.status = 'queued';
          list.push(u);
        }
      }
      if (list.length) this.callbacks.onPrefetch(list);
    }

    _pickUnit(t) {
      const idx = lastStartLE(this.units, t);
      if (idx >= 0 && t <= this.units[idx].end) return idx;
      const next = idx + 1;
      if (next < this.units.length && this.units[next].start - t <= this.opts.speakLeadSec) return next;
      return -1;
    }

    tick() {
      if (!this.active || this.paused || this.adActive || this.manualOriginal) return;
      if (!this.units.length) return;
      const t = this.videoTime;
      this._emitPrefetch(t);

      if (this.speaking) {
        const cur = this.units[this.speakingIndex];
        if (!cur) { this._cancel('missing-unit'); }
        else {
          const curIdx = findUnitIndexAtTime(this.units, t);
          const inLaterWindow = curIdx !== -1 && curIdx > this.speakingIndex;
          let keep = false;
          if (inLaterWindow || (this.overrunTts && curIdx === -1)) {
            if (this.overrunTts) {
              // overrun 模式：本地音频自然播完（句子完整），结束后由 late-start 规则
              // 跳过已错过的时间窗；漂移超过 overrunMaxLagSec 才强制重同步。
              keep = t <= cur.end + this.opts.overrunMaxLagSec;
              if (!keep) {
                this.overrunResyncCount += 1;
                this._cancel('resync-lag-overrun');
              }
            } else {
              this._cancel('drop-stale');
            }
          } else if (t > cur.end + this.opts.resyncLagSec) {
            this._cancel('resync-lag');
          } else {
            keep = true;
          }
          if (keep) return;
        }
      }

      const pick = this._pickUnit(t);
      if (pick < 0) return;
      const unit = this.units[pick];
      if (!unit) return;
      if (unit.index === this.lastFinishedIndex) return;
      if (unit.status === 'failed') return;
      if (unit.status === 'new') {
        unit.status = 'queued';
        this.callbacks.onTranslateNeeded(unit);
        return;
      }
      if (unit.status === 'queued' || unit.status === 'translating') {
        this.callbacks.onTranslateNeeded(unit);
        return;
      }
      if (unit.status !== 'ready' || !unit.translation) return;

      // overrun 接续跳过的中间句（pick 越过 lastFinishedIndex 直达当前窗）计入掉句统计；
      // 提前于 late 判定：late 落点（late 分支 return）同样不漏计被越过的中间句。
      if (this.lastFinishedIndex >= 0 && unit.index > this.lastFinishedIndex + 1) {
        this.skippedCount += unit.index - this.lastFinishedIndex - 1;
      }
      const late = t - unit.start;
      if (late > this.opts.lateStartMaxSec) {
        // Too late to start without exceeding the lag budget: skip to avoid accumulating delay.
        this.skippedCount += 1;
        this.lastFinishedIndex = unit.index;
        return;
      }

      const rate = computeEffectiveRate({
        baseRate: this.baseRate,
        playbackRate: this.playbackRate,
        translation: unit.translation,
        slotDurationSec: Math.max(0.3, unit.end - unit.start),
        maxRate: this.opts.maxRate,
        minRate: this.opts.minRate
      });
      this.speaking = true;
      this.speakingIndex = unit.index;
      this.speakingRate = rate;
      this.ttsPaused = false;
      this.pausedForAd = false;
      this.callbacks.onSpeak(unit, rate);
    }
  }

  const SI_PUNCT = '，；：、！？,;:?.';

  // 同传预拆分：在 ≤maxChars 范围内找最后一个从句标点（标点归左段）作为断点；
  // 无标点 → 最后一个英文空格；无空格 → 硬切。返回切点下标，无需拆返回 -1。
  function findSimulcastSplit(text, maxChars) {
    if (text.length <= maxChars) return -1;
    for (let i = Math.min(maxChars, text.length) - 1; i >= Math.max(0, maxChars - 40); i--) {
      if (SI_PUNCT.indexOf(text[i]) >= 0) return i + 1;
    }
    const sp = text.lastIndexOf(' ', maxChars - 1);
    if (sp > 0) return sp;
    return maxChars;
  }

  function splitUnitForSimulcast(units, maxChars) {
    // 同传模式长句预拆分：>maxChars 的 unit 在从句标点/词界处递归拆分为 ≤maxChars 的
    // sub-unit（字段全保留，时长按字符占比顺序分配）。纯函数，不改输入。
    const mc = Number(maxChars) > 0 ? Number(maxChars) : 80;
    const list = Array.isArray(units) ? units : [];
    const out = [];
    for (const u of list) {
      if (!u) continue;
      const text = String(u.text || '');
      if (text.length <= mc) {
        out.push(Object.assign({}, u));
        continue;
      }
      const start0 = Number(u.start) || 0;
      const end0 = Number(u.end) || start0;
      const span = Math.max(0.2, end0 - start0);
      let rest = text;
      let segStart = start0;
      let guard = 0;
      while (rest.length > mc && guard < 50) {
        guard += 1;
        let cut = findSimulcastSplit(rest, mc);
        // 词界断点：左段不含尾空格，右段剥前导空格（拼接时以空格还原）
        const right = rest.slice(cut).replace(/^ +/, '');
        const left = rest.slice(0, cut);
        rest = right;
        const segEnd = segStart + span * (left.length / text.length);
        out.push(Object.assign({}, u, { text: left, start: segStart, end: segEnd }));
        segStart = segEnd;
      }
      if (rest.length) {
        out.push(Object.assign({}, u, { text: rest, start: segStart, end: Math.max(segStart + 0.2, end0) }));
      }
    }
    return out;
  }

  const BLOG_CHUNK_OPTS = { gapSec: 1.5, maxSec: 25, maxChars: 600, firstMaxChars: 90 };
  const SI_CHUNK_OPTS = { gapSec: 0.8, maxSec: 8, maxChars: 80, firstMaxChars: 60 };

  // 按播放模式产出配音单元：sentence 原样 / paragraph 段落合并 / simultaneous 预拆分+小塊合并。
  // 非法模式回退 sentence 原样。
  function buildUnitsForMode(units, dubMode) {
    if (dubMode === 'paragraph') return mergeUnitsForBlog(units, BLOG_CHUNK_OPTS);
    if (dubMode === 'simultaneous') return mergeUnitsForBlog(splitUnitForSimulcast(units, SI_CHUNK_OPTS.maxChars), SI_CHUNK_OPTS);
    return units;
  }

  function mergeUnitsForBlog(units, opts) {
    // 博客模式分块：相邻 unit（间隔 < gapSec）合并成块，整块翻译+合成+连续播放。
    // 首个输出块受 firstMaxChars 约束（小首块快速出声），其余块 maxChars；时长超 maxSec 断块。
    // 纯函数：不改输入；输出块 index=首unit.index，status 重置 'new'（合并文本需重新翻译）。
    const o = opts || {};
    const num = function (v, dflt) {
      if (v == null) return dflt;
      const n = Number(v);
      return Number.isFinite(n) ? n : dflt;
    };
    const gapSec = num(o.gapSec, 1.5);
    const maxSec = num(o.maxSec, 25);
    const maxChars = num(o.maxChars, 600);
    const firstMaxChars = num(o.firstMaxChars, maxChars);
    const list = Array.isArray(units) ? units : [];
    const out = [];
    let cur = null;
    const flush = function () {
      out.push({
        index: cur.firstIndex,
        start: cur.start,
        end: cur.end,
        text: cur.text,
        translation: '',
        status: 'new',
        source: null
      });
      cur = null;
    };
    for (let i = 0; i < list.length; i++) {
      const u = list[i];
      if (!u) continue;
      const start = Number(u.start) || 0;
      const end = Number(u.end) || start;
      const text = String(u.text || '');
      if (cur == null) {
        cur = { firstIndex: Number(u.index) || 0, start: start, end: end, text: text };
        continue;
      }
      const gap = start - cur.end;
      const cap = out.length === 0 ? Math.min(firstMaxChars, maxChars) : maxChars;
      const joined = cur.text.length + 1 + text.length;
      const span = end - cur.start;
      if (gap < gapSec && joined <= cap && span <= maxSec) {
        cur.end = end;
        cur.text = cur.text + ' ' + text;
      } else {
        flush();
        cur = { firstIndex: Number(u.index) || 0, start: start, end: end, text: text };
      }
    }
    if (cur != null) flush();
    return out;
  }

  const api = {
    DubScheduler: DubScheduler,
    findUnitIndexAtTime: findUnitIndexAtTime,
    findPickIndex: findPickIndex,
    computeEffectiveRate: computeEffectiveRate,
    mergeUnitsForBlog: mergeUnitsForBlog,
    splitUnitForSimulcast: splitUnitForSimulcast,
    buildUnitsForMode: buildUnitsForMode
  };

  root.YTZH = Object.assign(root.YTZH || {}, api);
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
