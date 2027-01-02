/*
 * Content script for youtube.com/watch:
 *  - fetches video metadata + English captions (manual first, then auto) via IOS InnerTube
 *  - falls back to tab audio capture + GLM-ASR when no English captions exist
 *  - drives the deterministic DubScheduler with player events
 *  - proxies translation/TTS through the service worker and exposes state to the popup
 *  - injects the 4-state control-bar button
 */
(function () {
  'use strict';
  const Y = globalThis.YTZH;
  if (!Y || !Y.DubScheduler || !Y.MESSAGE) return;

  const M = Y.MESSAGE;
  const MODE = Y.MODE;
  const DOM = Y.DOM_SELECTORS || {
    player: '#movie_player',
    playerId: 'movie_player',
    video: '#movie_player video.html5-main-video',
    videoFallback: 'video',
    controls: '.ytp-right-controls',
    subtitlesButton: '.ytp-subtitles-button',
    controlButton: '.ytzh-control-button',
    adShowingClass: 'ad-showing',
    adInterruptingClass: 'ad-interrupting'
  };

  // ---------------------------------------------------------------------------
  // Globals / state
  // ---------------------------------------------------------------------------
  // Content scripts only hold public settings (no API keys / reference audio).
  function normalizePublicSettings(raw) {
    const s = raw || {};
    return {
      enabledPreference: !!s.enabledPreference,
      baseRate: Number(s.baseRate) || 1,
      asrFallbackEnabled: s.asrFallbackEnabled !== false,
      ttsProvider: s.ttsProvider || 'auto',
      voiceName: s.voiceName || '',
      blogMode: !!s.blogMode,
      dubMode: ['sentence', 'paragraph', 'simultaneous'].indexOf(s.dubMode) >= 0 ? s.dubMode : 'sentence',
      hasApiKey: !!s.hasApiKey,
      minimaxVoiceName: s.minimaxVoiceName || '',
      doubaoVoiceName: s.doubaoVoiceName || '',
      zhipuVoiceName: s.zhipuVoiceName || '',
      azureVoiceName: s.azureVoiceName || '',
      localVoiceName: s.localVoiceName || '',
      localEndpoint: s.localEndpoint || ''
    };
  }
  let settings = normalizePublicSettings({});
  // 博客模式：字幕模式的原始逐句 units 保留副本，开关切换时按模式重新合并
  let rawCaptionUnits = null;
  // 公开设置是否已从 SW 成功拉取过。MV3 扩展重载后 SW 冷启动有竞态：boot 的首条
  // GET_PUBLIC_SETTINGS 可能失败，若无重试，本会话将一直揣着空设置（popup 显示
  // 「当前页面尚未读取到」）。tickLoop 里的兜底重试每 3s 补拉一次，成功即停。
  let settingsLoaded = false;
  let settingsRetryAt = 0;

  function createInitialState() {
    return {
      videoId: null,
      title: '',
      description: '',
      mode: null,                 // 'captions' | 'asr' | null
      captionKind: null,          // 'manual' | 'asr' (auto captions)
      status: 'idle',             // idle | loading | active | error
      message: '',
      nonEnglish: false,          // currently auto-disabled because video is non-English
      isNonEnglish: false,
      forceThisVideo: false,
      totalEnabled: false,
      manualOriginal: false,
      fatal: null,                // {code, message}
      hasSpoken: false,
      currentSentence: '',
      currentOriginal: '',
      errors: [],
      adActive: false,
      asrNeedsGesture: false,
      userMuted: false,
      appliedMute: false
    };
  }

  let state = createInitialState();
  let session = 0;
  let intentEpoch = 0; // bumped on every explicit user intent change; async loaders compare
  let translationSeq = 0;
  let asrEpochSeq = 0;
  // 轻量观测（P2-1）：有界内存指标环。metrics.js 不在 node 测试 harness 中加载，需防御。
  const metrics = typeof Y.createMetricsStore === 'function' ? Y.createMetricsStore({ maxSamples: 120, maxEvents: 60 }) : null;
  function observeTranslateRoundtrip(startedAt, resp) {
    if (!metrics) return;
    const ms = Date.now() - startedAt;
    const ok = !!(resp && resp.ok);
    const cancelled = !!(resp && resp.error && resp.error.code === 'cancelled');
    metrics.observe('translate_roundtrip_ms', ms, { cached: ok && resp.cached ? 1 : 0, error: !ok && !cancelled ? 1 : 0 });
    metrics.inc(ok ? 'translate_ok' : (cancelled ? 'translate_cancelled' : 'translate_failed'));
  }
  let sessionVideoId = null;
  let currentData = null;
  let dataLoaded = false;
  let adActive = false;
  // Last trusted main-video duration. Ad creatives reuse the same <video> element with a
  // different source, so a duration that mismatches this value means the element is still
  // playing the ad and its currentTime must not reach the scheduler.
  let contentDuration = NaN;
  // Consecutive ticks with a mismatched duration while no ad signal is present. Ad tails
  // resolve in well under a second; a mismatch that outlives this counter means our learned
  // duration went stale (e.g. the extension loaded during an ad) and must be re-learned.
  let durMismatchTicks = 0;
  let playerAdObserver = null;
  let observedAdPlayer = null;

  let videoEl = null;
  let playerEl = null;
  let controlButton = null;
  let lastButtonSig = '';

  let scheduler = null;
  let translationState = makeTranslationState();

  let ttsCounter = 0;
  let ttsState = makeTtsState();

  let asr = makeAsrState();

  let tickTimer = null;
  let broadcastTimer = null;

  function makeTtsState() {
    return { id: null, index: -1, active: false, paused: false, started: false };
  }

  function makeAsrState() {
    return { captureId: null, started: false, lastStart: 0, lastErrSig: '', epoch: 0 };
  }

  function makeTranslationState() {
    return { queue: [], queued: new Set(), inflight: new Set(), requestIds: new Set(), activeCount: 0 };
  }

  function nextIntentEpoch() {
    intentEpoch += 1;
    return intentEpoch;
  }

  function nextAsrEpoch() {
    asrEpochSeq += 1;
    return asrEpochSeq;
  }

  function loadStillWanted(sid, epoch) {
    return sid === session &&
      epoch === intentEpoch &&
      state.totalEnabled &&
      !state.manualOriginal &&
      !state.fatal;
  }

  function cancelPendingTranslations() {
    const ts = translationState;
    if (!ts || !ts.requestIds || !ts.requestIds.size) return;
    const ids = [];
    ts.requestIds.forEach(function (id) { ids.push(id); });
    bgSend({ type: M.TRANSLATE_CANCEL, requestIds: ids }).then(function () {});
  }

  function resetTranslationQueue() {
    cancelPendingTranslations();
    translationState = makeTranslationState();
  }

  // ---------------------------------------------------------------------------
  // Messaging / state broadcast
  // ---------------------------------------------------------------------------
  function messagingError(rawMessage) {
    const raw = String(rawMessage || '扩展后台返回了空响应');
    return {
      code: 'messaging',
      message: '扩展后台服务未响应（可能扩展刚更新但后台未重载、被浏览器休眠或扩展已失效）；请到 chrome://extensions/ 重新加载本扩展并刷新页面后重试。',
      detail: raw
    };
  }

  function bgSend(msg) {
    return new Promise(function (resolve) {
      try {
        chrome.runtime.sendMessage(msg, function (resp) {
          const err = chrome.runtime.lastError;
          if (err) {
            resolve({ ok: false, error: messagingError(err.message || String(err)) });
          } else if (resp === undefined || resp === null) {
            resolve({ ok: false, error: messagingError('扩展后台返回了空响应') });
          } else {
            resolve(resp);
          }
        });
      } catch (e) {
        resolve({ ok: false, error: messagingError((e && e.message) || e) });
      }
    });
  }

  function modeLabel() {
    if (state.mode === MODE.CAPTIONS) {
      const base = state.captionKind === 'manual' ? '字幕模式（英文人工字幕）' : '字幕模式（英文自动字幕）';
      // 博客/同传模式开着但音源非本地：页面持续提示维持逐句（设计 v1 仅本地引擎）。
      const dub = settings.dubMode || 'sentence';
      if ((dub === 'paragraph' || dub === 'simultaneous') && settings.ttsProvider !== 'local') {
        return base + ' · 当前播放模式需本地引擎，已维持逐句';
      }
      return base;
    }
    if (state.mode === MODE.ASR) return 'ASR 备用模式';
    return '未开启';
  }

  function buildPublicState() {
    return {
      videoId: state.videoId,
      title: state.title,
      mode: state.mode,
      modeLabel: modeLabel(),
      captionKind: state.captionKind,
      status: state.status,
      message: state.message,
      nonEnglish: state.nonEnglish,
      isNonEnglish: state.isNonEnglish,
      totalEnabled: state.totalEnabled,
      manualOriginal: state.manualOriginal,
      hasSpoken: state.hasSpoken,
      currentSentence: state.currentSentence,
      currentOriginal: state.currentOriginal,
      errors: state.errors.slice(-Y.MAX_ERROR_LOG),
      adActive: state.adActive,
      asrNeedsGesture: state.asrNeedsGesture,
      hasApiKey: !!settings.hasApiKey,
      skippedCount: scheduler ? scheduler.skippedCount : 0,
      overrunResyncCount: scheduler ? scheduler.overrunResyncCount : 0,
      asrFallbackEnabled: !!settings.asrFallbackEnabled,
      baseRate: settings.baseRate,
      voiceName: settings.voiceName,
      paused: !!(videoEl && videoEl.paused),
      timestamp: Date.now()
    };
  }

  function broadcastState() {
    if (broadcastTimer) return;
    broadcastTimer = setTimeout(function () {
      broadcastTimer = null;
      try {
        chrome.runtime.sendMessage({ type: M.STATE_UPDATE, state: buildPublicState() }, function () {
          void chrome.runtime.lastError;
        });
      } catch (e) { /* extension context invalidated */ }
    }, 25);
  }

  function recordError(code, message, extra) {
    const entry = Object.assign({ time: Date.now(), code: code || 'error', message: String(message || '') }, extra || {});
    if (Y.pushCoalescedError) {
      Y.pushCoalescedError(state.errors, entry, Y.MAX_ERROR_LOG);
    } else {
      state.errors.push(entry);
      if (state.errors.length > Y.MAX_ERROR_LOG) state.errors.splice(0, state.errors.length - Y.MAX_ERROR_LOG);
    }
    broadcastState();
  }

  function saveEnabledPreference(enabled) {
    bgSend({ type: M.SAVE_ENABLED_PREFERENCE, enabled: !!enabled }).then(function () {});
  }

  function getTitleFallback() {
    return String(document.title || '').replace(/\s*-\s*YouTube\s*$/i, '').trim();
  }

  function getVideoIdFromUrl() {
    try {
      const u = new URL(location.href);
      if (u.hostname !== 'www.youtube.com' && u.hostname !== 'youtube.com') return null;
      if (u.pathname !== '/watch') return null;
      const v = u.searchParams.get('v');
      if (!v || !/^[A-Za-z0-9_-]{6,20}$/.test(v)) return null;
      return v;
    } catch (e) {
      return null;
    }
  }

  // ---------------------------------------------------------------------------
  // Mute management (restore original audio when not dubbing)
  // ---------------------------------------------------------------------------
  function shouldMuteOriginal() {
    return state.mode === MODE.CAPTIONS &&
      state.totalEnabled &&
      !state.manualOriginal &&
      !state.adActive &&
      !state.fatal &&
      !state.nonEnglish &&
      state.hasSpoken;
  }

  function applyMuteState() {
    if (!videoEl) return;
    const should = shouldMuteOriginal();
    const desired = !!state.userMuted || should;
    if (videoEl.muted !== desired) {
      try { videoEl.muted = desired; } catch (e) {}
    }
    state.appliedMute = should && !state.userMuted;
    if (state.adActive) {
      // state.adActive is reflected in public state; nothing else to do.
    }
  }

  // ---------------------------------------------------------------------------
  // Control-bar button (4 states: idle gray / loading spinner / active bright / error !)
  // ---------------------------------------------------------------------------
  function ensureControlButton() {
    const controls = document.querySelector(DOM.controls);
    if (!controls) return;
    let btn = controls.querySelector(DOM.controlButton);
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ytp-button ytzh-control-button ytzh-idle';
      btn.setAttribute('aria-label', 'YouTube 中文配音');
      btn.innerHTML =
        '<span class="ytzh-ic ytzh-ic-idle" aria-hidden="true">译</span>' +
        '<span class="ytzh-spinner" aria-hidden="true"></span>' +
        '<span class="ytzh-ic ytzh-ic-active" aria-hidden="true">中</span>' +
        '<span class="ytzh-ic ytzh-ic-error" aria-hidden="true">!</span>';
      btn.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        onControlButtonClick();
      });
      // Put it near the subtitle/settings controls.
      const subtitlesBtn = controls.querySelector(DOM.subtitlesButton);
      if (subtitlesBtn && subtitlesBtn.parentNode === controls) controls.insertBefore(btn, subtitlesBtn);
      else controls.insertBefore(btn, controls.firstChild);
    }
    controlButton = btn;
    updateControlButton();
  }

  function controlButtonTitle(status) {
    if (!state.videoId) return 'YouTube 中文配音';
    if (status === 'error') {
      return '中文配音出错：' + (state.message || '未知错误') + '（错误详情见扩展 popup）';
    }
    if (status === 'loading') return '中文配音：准备中（点击取消并切回原声）';
    if (status === 'active') return '中文配音：开（点击切回原声）';
    if (state.nonEnglish) return '非英文视频（点击仍要强制开启）';
    if (state.manualOriginal) return '原声（已手动切回，点击切回中文配音）';
    if (!state.totalEnabled) return '中文配音：关（点击开启）';
    return '中文配音';
  }

  function updateControlButton() {
    if (!controlButton) {
      const existing = document.querySelector(DOM.controlButton);
      if (existing) controlButton = existing;
    }
    if (!controlButton) return;
    const status = state.status === 'error' || state.status === 'loading' || state.status === 'active' ? state.status : 'idle';
    const visible = !!state.videoId;
    const title = controlButtonTitle(status);
    const sig = status + '|' + title + '|' + (visible ? '1' : '0');
    if (sig === lastButtonSig) return;
    lastButtonSig = sig;
    controlButton.classList.remove('ytzh-idle', 'ytzh-loading', 'ytzh-active', 'ytzh-error');
    controlButton.classList.add('ytzh-' + status);
    controlButton.title = title;
    controlButton.setAttribute('aria-label', 'YouTube 中文配音 - ' + title);
    controlButton.style.display = visible ? '' : 'none';
  }

  // ---------------------------------------------------------------------------
  // YouTube data: IOS InnerTube player + caption tracks
  // ---------------------------------------------------------------------------
  async function fetchWithTimeout(url, options, timeoutMs) {
    const ctrl = new AbortController();
    const timer = setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, timeoutMs);
    try {
      return await fetch(url, Object.assign({ signal: ctrl.signal }, options || {}));
    } finally {
      clearTimeout(timer);
    }
  }

  function delayMs(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  async function fetchInnerTubePlayer(videoId) {
    const adapter = Y.buildPlayerInit ? Y : null;
    let res;
    try {
      if (adapter) {
        res = await fetchWithTimeout(Y.YOUTUBE_PLAYER_ENDPOINT, adapter.buildPlayerInit(videoId), Y.CAPTION_TIMEOUT_MS || 10000);
      } else {
        const body = {
          context: { client: Object.assign({}, Y.YOUTUBE_CLIENT) },
          videoId: videoId,
          contentCheckOk: true,
          racyCheckOk: true
        };
        res = await fetchWithTimeout(Y.YOUTUBE_PLAYER_ENDPOINT, {
          method: 'POST',
          credentials: 'same-origin',
          headers: {
            'Content-Type': 'application/json',
            'X-YouTube-Client-Name': Y.YOUTUBE_CLIENT_NAME_HEADER,
            'X-YouTube-Client-Version': Y.YOUTUBE_CLIENT_VERSION_HEADER
          },
          body: JSON.stringify(body)
        }, Y.CAPTION_TIMEOUT_MS || 10000);
      }
    } catch (err) {
      const e = new Error((err && err.message) || '网络请求失败');
      e.retryable = true;
      e.code = 'youtube_network';
      throw e;
    }
    if (!res || !res.ok) {
      const e = new Error('HTTP ' + (res && res.status));
      e.status = (res && res.status) || 0;
      e.retryable = !e.status || e.status >= 500 || e.status === 429;
      e.code = 'youtube_http';
      throw e;
    }
    try {
      return await res.json();
    } catch (err) {
      const e = new Error('响应解析失败');
      e.retryable = true;
      e.code = 'youtube_network';
      throw e;
    }
  }

  async function fetchVideoData(videoId) {
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const json = await fetchInnerTubePlayer(videoId);
        const data = Y.normalizePlayerResponse
          ? Y.normalizePlayerResponse(json, videoId, getTitleFallback)
          : null;
        if (data) return data;
        const mismatch = new Error('视频数据不匹配');
        mismatch.retryable = true;
        throw mismatch;
      } catch (err) {
        lastErr = err;
        if (attempt === 0 && (!err || err.retryable !== false)) {
          await delayMs(Y.YOUTUBE_RETRY_DELAY_MS != null ? Y.YOUTUBE_RETRY_DELAY_MS : 150);
          continue;
        }
        break;
      }
    }
    // Fallback: the page itself already embeds ytInitialPlayerResponse in an inline script.
    if (Y.readPagePlayerResponse) {
      const fallback = Y.readPagePlayerResponse(document, window, videoId, getTitleFallback);
      if (fallback) return fallback;
    }
    const e = new Error((lastErr && lastErr.message) || '获取视频数据失败');
    e.code = (lastErr && lastErr.code) || 'youtube_network';
    e.retryable = true;
    throw e;
  }

  function getEnglishTrackCandidates(tracks) {
    const en = (Array.isArray(tracks) ? tracks : []).filter(function (t) {
      return t && Y.isEnglishLanguageCode(t.languageCode);
    });
    return en.map(function (t) {
      return { track: t, kind: Y.isAutoCaptionTrack(t) ? 'asr' : 'manual' };
    }).sort(function (a, b) {
      return (a.kind === 'manual' ? 0 : 1) - (b.kind === 'manual' ? 0 : 1);
    });
  }

  async function fetchText(url) {
    const res = await fetchWithTimeout(url, { credentials: 'same-origin' }, Y.CAPTION_TIMEOUT_MS || 10000);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.text();
  }

  async function fetchCuesForTrack(track) {
    const baseUrl = track && track.baseUrl;
    if (!baseUrl) return [];
    // Primary: as returned by IOS InnerTube (legacy XML or srv3 depending on YouTube).
    try {
      const raw = await fetchText(baseUrl);
      const cues = Y.parseCaptions(raw);
      if (cues && cues.length) return cues;
    } catch (e) { /* try json3 fallback */ }
    try {
      const u = new URL(baseUrl, location.href);
      u.searchParams.set('fmt', 'json3');
      const raw = await fetchText(u.toString());
      const cues = Y.parseCaptions(raw);
      if (cues && cues.length) return cues;
    } catch (e) { /* treat as no captions */ }
    return [];
  }

  function finiteVideoDuration() {
    const d = videoEl && Number(videoEl.duration);
    return Number.isFinite(d) && d > 0 ? d : undefined;
  }

  // ---------------------------------------------------------------------------
  // Pipeline entry: load data, choose captions or ASR, start dubbing
  // ---------------------------------------------------------------------------
  async function loadVideoDataAndMaybeStart(sid, epoch) {
    const myEpoch = epoch != null ? epoch : intentEpoch;
    const vid = state.videoId;
    if (!vid) return;
    if (!loadStillWanted(sid, myEpoch)) return;
    let data;
    try {
      data = await fetchVideoData(vid);
    } catch (err) {
      if (sid !== session || myEpoch !== intentEpoch) return;
      if (!loadStillWanted(sid, myEpoch)) return;
      const detail = String((err && err.message) || err);
      // 网络/接口失败不等于「没有英文字幕」：明确报错并允许重试，避免静默落到 ASR。
      const network = !err || err.code === 'youtube_network' || /network|offline|timeout|Failed to fetch/i.test(detail);
      setFatalError(
        network ? 'youtube_network' : 'youtube_data',
        (network ? '获取视频字幕信息失败（网络异常），请检查网络后重试：' : '获取视频字幕信息失败，请稍后重试：') + detail,
        { detail: detail }
      );
      return;
    }
    if (sid !== session || myEpoch !== intentEpoch) return;
    if (!loadStillWanted(sid, myEpoch)) return;
    currentData = data;
    dataLoaded = true;
    await applyDataAndRun(sid, myEpoch);
  }

  async function applyDataAndRun(sid, epoch) {
    const myEpoch = epoch != null ? epoch : intentEpoch;
    const data = currentData;
    if (!data || !state.videoId) return;
    if (sid !== session || myEpoch !== intentEpoch) return;
    state.title = data.title || getTitleFallback();
    state.description = data.description || '';
    const lang = Y.detectVideoLanguage(data.tracks, state.title + ' ' + state.description);
    state.isNonEnglish = lang === 'non-en';

    // Non-English videos don't auto-enable. A manual click sets forceThisVideo and
    // treats the video as "no usable captions" (ASR or unsupported), per PRD 5.6.
    if (state.isNonEnglish && !state.forceThisVideo) {
      state.nonEnglish = true;
      state.status = 'idle';
      state.message = '非英文视频';
      state.mode = null;
      applyMuteState();
      updateControlButton();
      broadcastState();
      return;
    }
    state.nonEnglish = false;

    if (!state.totalEnabled && !state.forceThisVideo) {
      if (state.status === 'loading') state.status = 'idle';
      updateControlButton();
      broadcastState();
      return;
    }
    // Manual switch to original is sticky even if captions/metadata finish loading later.
    if (state.manualOriginal) {
      if (state.status === 'loading') state.status = 'idle';
      state.message = '已切回原声（手动切回后保持原声，点击按钮可切回中文配音）';
      updateControlButton();
      broadcastState();
      return;
    }

    if (data.isLive) {
      setFatalError('live_unsupported', '暂不支持直播视频（M1 仅支持普通点播视频）');
      return;
    }

    // Read storage fresh before the auth preflight. This avoids a stale empty key in the
    // content script if a popup save happened while storage events/messages were missed.
    await reloadSettingsFromStorage();
    if (sid !== session || myEpoch !== intentEpoch) return;
    if (!loadStillWanted(sid, myEpoch)) return;
    if (!hasApiKey()) {
      setFatalError('auth', '未填写 GLM API Key，请在扩展 popup 中填写并保存');
      return;
    }

    // 1) Try English captions: manual first, then auto.
    const candidates = getEnglishTrackCandidates(data.tracks);
    let chosen = null;
    for (let i = 0; i < candidates.length; i++) {
      const cand = candidates[i];
      const cues = await fetchCuesForTrack(cand.track);
      if (sid !== session || myEpoch !== intentEpoch) return;
      if (!loadStillWanted(sid, myEpoch)) return;
      if (!cues || !cues.length) continue;
      const units = Y.buildUnits(cues, { videoDuration: finiteVideoDuration() });
      if (units && units.length) {
        chosen = { units: units, kind: cand.kind, track: cand.track };
        break;
      }
    }
    if (sid !== session || myEpoch !== intentEpoch) return;
    if (!loadStillWanted(sid, myEpoch)) return;

    if (chosen) {
      // Only persist "enabled" after the key preflight and caption path succeeded. A failed
      // first click (e.g. missing key) should not auto-start/toggle off after a reload.
      saveEnabledPreference(true);
      startCaptions(chosen.units, chosen.kind);
      return;
    }

    // 2) No usable English captions -> ASR fallback or unsupported.
    if (!settings.asrFallbackEnabled) {
      setUnsupported();
      return;
    }
    saveEnabledPreference(true);
    startAsr();
  }

  async function fetchPublicSettings() {
    const resp = await bgSend({ type: M.GET_PUBLIC_SETTINGS });
    if (!resp || !resp.ok || !resp.settings) return null;
    return normalizePublicSettings(resp.settings);
  }

  async function reloadSettingsFromStorage() {
    try {
      const next = await fetchPublicSettings();
      if (!next) return false;
      settings = next;
      settingsLoaded = true;
      if (scheduler) scheduler.setBaseRate(settings.baseRate);
      return true;
    } catch (e) {
      return false;
    }
  }

  function hasApiKey() {
    return !!settings.hasApiKey;
  }

  function setUnsupported() {
    state.mode = null;
    state.captionKind = null;
    state.fatal = { code: 'unsupported', message: '该视频不支持（未找到可用英文字幕，且 ASR 备用已关闭）' };
    state.status = 'error';
    state.message = state.fatal.message;
    if (scheduler) scheduler.setActive(false);
    stopAsrCapture();
    cancelTts('unsupported');
    state.currentSentence = '';
    state.currentOriginal = '';
    recordError('unsupported', state.message);
    applyMuteState();
    updateControlButton();
    broadcastState();
  }

  function setFatalError(code, message, extra) {
    const opts = extra || {};
    if (state.fatal && state.fatal.code === code && state.fatal.message === message && !opts.force) return;
    nextIntentEpoch();
    state.fatal = { code: code || 'error', message: message || '未知错误' };
    state.status = 'error';
    state.message = state.fatal.message;
    state.asrNeedsGesture = !!opts.asrGesture;
    state.currentSentence = '';
    // Abandon queued/in-flight translations for the old epoch.
    resetTranslationQueue();
    if (scheduler) scheduler.setActive(false); // cancels TTS via onStop
    cancelTts('fatal');
    stopAsrCapture();
    if (!opts.skipLog) recordError(code || 'error', message || '未知错误', opts);
    applyMuteState();
    updateControlButton();
    broadcastState();
  }

  // ---------------------------------------------------------------------------
  // TTS proxy (content -> background -> offscreen speechSynthesis)
  // ---------------------------------------------------------------------------
  function cancelTts(reason) {
    ttsState = makeTtsState();
    if (reason !== 'keep') {
      state.currentSentence = '';
      // Always notify SW/offscreen: an in-flight prefetch may still be synthesizing after the
      // current sentence ended, and it must be aborted with the playback channel.
      bgSend({ type: M.TTS_CANCEL }).then(function () {});
    }
  }

  function handleTtsEvent(msg) {
    // overrun 模式开关跟随「当前这句是谁在播」：本地引擎播时调度器不掐长句。
    if (msg && scheduler && typeof scheduler.setOverrunTts === 'function') {
      scheduler.setOverrunTts(msg.provider === 'local');
    }
    if (!msg || !ttsState.active || msg.id !== ttsState.id) return;
    const idx = ttsState.index;
    if (msg.event === 'start') {
      ttsState.started = true;
      state.hasSpoken = true;
      if (state.status !== 'active') state.status = 'active';
      if (state.mode === MODE.ASR) state.message = 'ASR 备用模式';
      else if (state.mode === MODE.CAPTIONS) state.message = modeLabel();
      applyMuteState();
      updateControlButton();
      broadcastState();
      return;
    }
    if (msg.event === 'end') {
      ttsState = makeTtsState();
      // scheduler.ttsEnded may synchronously trigger onSpeak for the next unit.
      if (scheduler && scheduler.speaking && scheduler.speakingIndex === idx) {
        scheduler.ttsEnded(idx, true);
      }
      if (!ttsState.active) {
        state.currentSentence = '';
        state.currentOriginal = '';
      }
      updateControlButton();
      broadcastState();
      return;
    }
    if (msg.event === 'error') {
      const errText = msg.error || 'unknown';
      ttsState = makeTtsState();
      setFatalError('tts', 'TTS 播放失败（' + errText + '）：请检查系统中文语音是否可用，或点击“切回原声”', { detail: errText });
    }
  }

  function handleSchedulerSpeak(unit, rate) {
    if (!unit) return;
    ttsCounter += 1;
    const id = 't' + session + '-' + ttsCounter;
    ttsState = { id: id, index: unit.index, active: true, paused: false, started: false };
    state.currentSentence = unit.translation || '';
    state.currentOriginal = unit.text || '';
    broadcastState();
    // 本地引擎播放端按 实际音频时长/可用窗口 自适应变速（preservesPitch）。
    // 可用窗口取「距下一句开始的间隔」（早于本句 end 也算，取决于字幕排布），
    // 比本句字幕时长更贴近真实的可用时间。
    let slotSec = Math.max(0.3, (unit.end || 0) - (unit.start || 0));
    if (scheduler && Array.isArray(scheduler.units)) {
      for (let i = unit.index + 1; i < scheduler.units.length; i++) {
        const u = scheduler.units[i];
        if (u && Number(u.start) > Number(unit.start)) {
          slotSec = Math.min(30, Math.max(0.3, Number(u.start) - Number(unit.start)));
          break;
        }
      }
    }
    bgSend({
      type: M.TTS_SPEAK,
      id: id,
      text: unit.translation,
      rate: rate,
      voiceName: settings.voiceName || '',
      slotSec: slotSec
    }).then(function (resp) {
      if (ttsState.id !== id) return;
      if (!resp || resp.ok === false) {
        const err = resp && resp.error;
        ttsState = makeTtsState();
        setFatalError('tts', 'TTS 启动失败：' + ((err && err.message) || '未知错误') + '，可点击“切回原声”');
      }
    });
    // M2 预合成：当前句开播后，把下一句就绪的译文按调度器将采用的语速发给 offscreen
    // 预先合成（自然语音音源生效；seek/cancel/切换音源时 offscreen 会丢弃过期预合成）。
    sendNextSentencePrefetch(unit);
  }

  function sendNextSentencePrefetch(unit) {
    if (!scheduler || !Array.isArray(scheduler.units)) return;
    let next = null;
    for (let i = unit.index + 1; i < scheduler.units.length; i++) {
      const u = scheduler.units[i];
      if (u && u.status === 'ready' && u.translation) { next = u; break; }
    }
    if (!next || !next.translation) return;
    const rate = Y.computeEffectiveRate ? Y.computeEffectiveRate({
      baseRate: scheduler.baseRate,
      playbackRate: scheduler.playbackRate,
      translation: next.translation,
      slotDurationSec: Math.max(0.3, next.end - next.start)
    }) : (settings.baseRate || 1);
    bgSend({
      type: M.TTS_PREFETCH,
      text: next.translation,
      rate: rate,
      voiceName: settings.voiceName || ''
    }).then(function () {});
  }

  function handleSchedulerStop(reason) {
    cancelTts(reason);
  }

  function handleSchedulerPause() {
    if (ttsState.active) {
      ttsState.paused = true;
      bgSend({ type: M.TTS_PAUSE }).then(function () {});
    }
  }

  function handleSchedulerResume() {
    if (ttsState.active) {
      ttsState.paused = false;
      bgSend({ type: M.TTS_RESUME }).then(function () {});
    }
  }

  function handlePrefetch(units) {
    for (let i = 0; i < units.length; i++) enqueueTranslation(units[i], false);
  }

  function handleTranslateNeeded(unit) {
    enqueueTranslation(unit, true);
  }

  // ---------------------------------------------------------------------------
  // Captions pipeline start / resume
  // ---------------------------------------------------------------------------
  function resetSchedulerPlaybackState() {
    if (!scheduler) return;
    scheduler.setBaseRate(settings.baseRate);
    scheduler.setAdActive(adActive); // arm the ad guard before any time can reach the scheduler
    const t = mainVideoAnchorTime();
    if (t != null) scheduler.setTime(t);
    scheduler.setPaused(!!(videoEl && videoEl.paused));
    scheduler.setPlaybackRate(videoEl ? videoEl.playbackRate : 1);
  }

  // 博客配音实际生效条件：开关开 + 手动选择本地引擎 + 字幕模式（云 TTS/浏览器内置/ASR 维持逐句，
  // 设计 v1 仅本地引擎受支持）。
  function blogDubActive() {
    // dubMode 段落/同传 + 本地引擎 + 字幕模式 = 松同步配音激活
    const mode = settings.dubMode || 'sentence';
    return !!((mode === 'paragraph' || mode === 'simultaneous') && settings.ttsProvider === 'local' && state.mode === MODE.CAPTIONS);
  }

  // 按播放模式分派分块（sentence 原样 / paragraph 段落合并 / simultaneous 预拆分+小塊合并）
  function buildUnitsForModePublic(units, dubKey) {
    if (dubKey === 'simultaneous' && Y.mergeUnitsForBlog && Y.splitUnitForSimulcast) {
      return Y.mergeUnitsForBlog(Y.splitUnitForSimulcast(units, 80), { gapSec: 0.8, maxSec: 8, maxChars: 80, firstMaxChars: 60 });
    }
    if (dubKey === 'paragraph' && Y.mergeUnitsForBlog) {
      return Y.mergeUnitsForBlog(units, { gapSec: 1.5, maxSec: 25, maxChars: 600, firstMaxChars: 90 });
    }
    return units.map(function (u) { return Object.assign({}, u); });
  }

  function startCaptions(units, kind) {
    state.mode = MODE.CAPTIONS;
    state.captionKind = kind;
    rawCaptionUnits = Array.isArray(units) ? units : null;
    state.fatal = null;
    state.asrNeedsGesture = false;
    state.nonEnglish = false;
    state.status = 'loading';
    state.message = modeLabel();
    state.currentSentence = '';
    state.currentOriginal = '';
    resetTranslationQueue();
    asr = makeAsrState();
    if (scheduler) {
      scheduler.setActive(false);
      scheduler.setManualOriginal(false);
      scheduler.setMode(MODE.CAPTIONS);
      scheduler.setBaseRate(settings.baseRate);
      scheduler.setPlaybackRate(videoEl ? videoEl.playbackRate : 1);
      scheduler.setAdActive(adActive); // arm the ad guard before any time can reach the scheduler
      const t = mainVideoAnchorTime();
      if (t != null) scheduler.setTime(t);
      scheduler.setPaused(!!(videoEl && videoEl.paused));
      // 博客模式 + 本地引擎：按段落合并（源 units 保留在 rawCaptionUnits，开关切换时重新合并）
      const effUnits = (blogDubActive() && Y.mergeUnitsForBlog)
        ? (settings.dubMode === 'simultaneous'
          ? Y.mergeUnitsForBlog(Y.splitUnitForSimulcast(units, 80), { gapSec: 0.8, maxSec: 8, maxChars: 80, firstMaxChars: 60 })
          : Y.mergeUnitsForBlog(units, { gapSec: 1.5, maxSec: 25, maxChars: 600, firstMaxChars: 90 }))
        : units;
      scheduler.loadUnits(effUnits);
      scheduler.setActive(true);
      // 同传模式：投机预热——首两块立即发起翻译（urgent），把 GLM RTT 移出首音关键路径
      if (settings.dubMode === 'simultaneous' && settings.ttsProvider === 'local') {
        const firstTwo = effUnits.slice(0, 2);
        for (const u of firstTwo) {
          if (u.translation) continue;
          enqueueTranslation(u, true);
        }
      }
    }
    applyMuteState();
    updateControlButton();
    broadcastState();
  }

  // Resume or (re)start the pipeline according to the current mode. Used when the user
  // switches back from original, turns the master switch on, or retries after an error.
  function activateCurrentPipeline() {
    if (!state.videoId) {
      broadcastState();
      return;
    }
    nextIntentEpoch();
    state.fatal = null;
    state.asrNeedsGesture = false;
    state.manualOriginal = false;
    if (!state.totalEnabled) {
      state.totalEnabled = true;
    }
    if (state.isNonEnglish && !state.forceThisVideo) {
      state.nonEnglish = true;
      state.status = 'idle';
      state.message = '非英文视频';
      updateControlButton();
      broadcastState();
      return;
    }
    state.nonEnglish = false;
    state.status = 'loading';
    state.message = '';
    updateControlButton();
    broadcastState();

    if (state.mode === MODE.CAPTIONS && scheduler && scheduler.units.length) {
      saveEnabledPreference(true);
      resetTranslationQueue();
      for (let i = 0; i < scheduler.units.length; i++) {
        const u = scheduler.units[i];
        if (u.translation) {
          u.status = 'ready';
        } else if (u.status !== 'new') {
          u.status = 'new';
        }
      }
      scheduler.setMode(MODE.CAPTIONS);
      resetSchedulerPlaybackState();
      scheduler.setManualOriginal(false);
      if (!scheduler.active) scheduler.setActive(true);
      else scheduler.tick();
      applyMuteState();
      updateControlButton();
      broadcastState();
      return;
    }
    if (state.mode === MODE.ASR) {
      saveEnabledPreference(true);
      startAsr();
      return;
    }
    if (currentData) {
      runDataAndStart();
      return;
    }
    // Data is still being fetched; when it arrives applyDataAndRun sees totalEnabled=true.
    broadcastState();
  }

  function retryPipeline() {
    if (!state.videoId) return;
    nextIntentEpoch();
    if (!state.totalEnabled) {
      state.totalEnabled = true;
    }
    state.fatal = null;
    state.asrNeedsGesture = false;
    state.manualOriginal = false;
    state.status = 'loading';
    state.message = '';
    updateControlButton();
    broadcastState();
    if (state.mode === MODE.CAPTIONS && scheduler && scheduler.units.length) {
      activateCurrentPipeline();
      return;
    }
    if (state.mode === MODE.ASR) {
      startAsr();
      return;
    }
    if (currentData) {
      runDataAndStart();
      return;
    }
    if (!dataLoaded || !currentData) runLoadDataAndStart();
  }

  // Handle control-bar button clicks: Chinese dubbing <-> original audio.
  function onControlButtonClick() {
    if (!state.videoId) return;
    if (state.status === 'error') {
      // Error state: first click switches back to original (audio is already restored),
      // clears the blocking error so the popup can offer Retry.
      nextIntentEpoch();
      state.fatal = null;
      state.asrNeedsGesture = false;
      state.manualOriginal = true;
      state.status = 'idle';
      state.message = '已切回原声（可在 popup 重试或再次点击切回中文配音）';
      state.currentSentence = '';
      state.currentOriginal = '';
      if (scheduler) {
        scheduler.setActive(false);
        scheduler.setManualOriginal(true);
      }
      cancelTts('error-original');
      stopAsrCapture();
      applyMuteState();
      updateControlButton();
      broadcastState();
      return;
    }
    if (!state.totalEnabled || state.nonEnglish) {
      state.totalEnabled = true;
      state.manualOriginal = false;
      state.forceThisVideo = true;
      state.nonEnglish = false;
      activateCurrentPipeline();
      return;
    }
    if (state.manualOriginal) {
      state.manualOriginal = false;
      activateCurrentPipeline();
      return;
    }
    // Active or loading -> manual switch to original. Manual switch is sticky for this video.
    handleSetManualOriginal(true);
  }

  function handleSetManualOriginal(original) {
    const next = !!original;
    if (next) {
      if (state.manualOriginal) return;
      nextIntentEpoch();
      state.manualOriginal = true;
      state.fatal = null;
      state.asrNeedsGesture = false;
      if (scheduler) scheduler.setManualOriginal(true);
      cancelTts('manual-original');
      resetTranslationQueue();
      stopAsrCapture();
      state.status = 'idle';
      state.message = state.nonEnglish ? '非英文视频' : '已切回原声（手动切回后保持原声，点击按钮可切回中文配音）';
      state.currentSentence = '';
      state.currentOriginal = '';
      applyMuteState();
      updateControlButton();
      broadcastState();
      return;
    }
    if (!state.manualOriginal && state.status !== 'idle' && state.status !== 'error') return;
    state.manualOriginal = false;
    activateCurrentPipeline();
  }

  function handleSetTotalEnabled(enabled) {
    const next = !!enabled;
    if (!next) {
      nextIntentEpoch();
      saveEnabledPreference(false);
      state.totalEnabled = false;
      state.fatal = null;
      state.asrNeedsGesture = false;
      state.manualOriginal = false;
      state.forceThisVideo = false;
      state.hasSpoken = false;
      state.status = 'idle';
      state.message = state.nonEnglish ? '非英文视频' : '';
      state.currentSentence = '';
      state.currentOriginal = '';
      resetTranslationQueue();
      if (scheduler) {
        scheduler.setActive(false);
        scheduler.setManualOriginal(false);
        scheduler.setAdActive(false);
        scheduler.setPaused(false);
      }
      cancelTts('total-off');
      stopAsrCapture();
      applyMuteState();
      updateControlButton();
      broadcastState();
      return;
    }
    state.totalEnabled = true;
    activateCurrentPipeline();
  }

  // ---------------------------------------------------------------------------
  // Translation queue (concurrency 2, urgent-current first, prefetch ahead)
  // ---------------------------------------------------------------------------
  function enqueueTranslation(unit, urgent) {
    if (!unit || !state.totalEnabled || state.manualOriginal || state.fatal || state.nonEnglish) return;
    const ts = translationState;
    const idx = unit.index;
    if (unit.translation || unit.status === 'ready' || unit.status === 'failed') return;
    if (ts.inflight.has(idx)) return;
    if (ts.queued.has(idx)) {
      if (urgent) {
        const pos = ts.queue.indexOf(idx);
        if (pos > 0) {
          ts.queue.splice(pos, 1);
          ts.queue.unshift(idx);
        }
      }
      return;
    }
    ts.queued.add(idx);
    if (urgent) ts.queue.unshift(idx);
    else ts.queue.push(idx);
    pumpTranslations(ts, session);
  }

  function pumpTranslations(ts, sid) {
    if (sid !== session || ts !== translationState) return;
    while (ts.activeCount < Y.MAX_TRANSLATION_CONCURRENCY && ts.queue.length) {
      const idx = ts.queue.shift();
      ts.queued.delete(idx);
      const unit = scheduler && scheduler.units[idx];
      if (!unit || unit.status === 'ready' || unit.status === 'failed' || unit.translation) continue;
      unit.status = 'translating';
      ts.inflight.add(idx);
      ts.activeCount += 1;
      (function (unitIndex, unitText) {
        translationSeq += 1;
        const requestId = 'tr-' + session + '-' + translationSeq;
        ts.requestIds.add(requestId);
        const startedAt = Date.now();
        bgSend({
          type: M.TRANSLATE,
          requestId: requestId,
          epoch: intentEpoch,
          videoId: state.videoId,
          text: unitText,
          blogMode: blogDubActive(),
          dubMode: settings.dubMode || 'sentence',
          windowSec: (function () {
            try {
              const arr = (scheduler && scheduler.units) || [];
              const pos = arr.indexOf(unit);
              const nxt = pos >= 0 ? arr[pos + 1] : null;
              const span = nxt ? Math.max(0.3, nxt.start - unit.start) : Math.max(0.3, (unit.end || 0) - (unit.start || 0) + 2);
              return Math.min(15, Math.ceil(span));
            } catch (e) { return 15; }
          })(),
          title: state.title || '',
          description: state.description || ''
        }).then(function (resp) {
          ts.requestIds.delete(requestId);
          observeTranslateRoundtrip(startedAt, resp);
          if (sid !== session || ts !== translationState) return;
          ts.inflight.delete(unitIndex);
          ts.activeCount = Math.max(0, ts.activeCount - 1);
          if (resp && resp.ok && resp.translation) {
            if (scheduler) scheduler.markUnit(unitIndex, 'ready', resp.translation);
            broadcastState();
          } else if (resp && resp.error && resp.error.code === 'cancelled') {
            // Cancelled by a newer user intent/seek; leave the unit re-requestable.
            if (scheduler && scheduler.units[unitIndex] && scheduler.units[unitIndex].status === 'translating') {
              scheduler.units[unitIndex].status = 'new';
            }
          } else {
            const err = (resp && resp.error) || { code: 'translate_failed', message: '翻译失败' };
            if (err.code === 'auth') {
              handleAuthFatal(err);
              return;
            }
            recordError(err.code || 'translate_error',
              '第 ' + (unitIndex + 1) + ' 句翻译失败，已跳过：' + (err.message || '未知错误'),
              { status: err.status, detail: err.detail });
            if (scheduler) scheduler.markUnit(unitIndex, 'failed');
          }
          pumpTranslations(ts, sid);
        });
      })(idx, unit.text);
    }
  }

  function handleAuthFatal(error) {
    if (state.fatal && state.fatal.code === 'auth') return;
    setFatalError('auth', (error && error.message) || 'GLM API Key 未填写或无效（401），请在扩展 popup 中填写/检查 Key', {
      status: error && error.status,
      detail: error && error.detail
    });
  }

  // ---------------------------------------------------------------------------
  // ASR fallback (tab capture in offscreen -> GLM-ASR -> same translation/TTS/scheduler)
  // ---------------------------------------------------------------------------
  function shouldAsrBeActive() {
    return !!(videoEl && !videoEl.paused && !videoEl.ended) &&
      state.mode === MODE.ASR &&
      state.totalEnabled &&
      !state.manualOriginal &&
      !state.fatal &&
      !state.nonEnglish &&
      !adActive;
  }

  function sendAsrSetActive(active) {
    if (!asr.captureId) return;
    bgSend({
      type: M.ASR_SET_ACTIVE,
      captureId: asr.captureId,
      epoch: asr.epoch,
      active: !!active,
      baseVideoTime: videoEl ? videoEl.currentTime : 0,
      rate: videoEl ? videoEl.playbackRate : 1
    }).then(function () {});
  }

  // Invalidate any queued/in-flight ASR chunks and the current capture segment, then keep
  // using the same captureId with a fresh epoch. Old results are dropped by epoch on every hop.
  function resetAsrStream(reason) {
    if (state.mode !== MODE.ASR || !asr.captureId) return;
    asr.epoch = nextAsrEpoch();
    asr.lastStart = 0;
    asr.lastErrSig = '';
    bgSend({
      type: M.ASR_RESET,
      captureId: asr.captureId,
      epoch: asr.epoch,
      baseVideoTime: videoEl ? videoEl.currentTime : 0,
      rate: videoEl ? videoEl.playbackRate : 1,
      active: false
    }).then(function () {});
  }

  function syncAsrCaptureWithPlayback() {
    if (!(state.mode === MODE.ASR && asr.started && asr.captureId)) return;
    sendAsrSetActive(shouldAsrBeActive());
  }

  function stopAsrCapture() {
    const had = !!(asr.captureId || asr.started);
    const capId = asr.captureId;
    asr = makeAsrState();
    if (had) bgSend({ type: M.STOP_ASR, captureId: capId }).then(function () {});
  }

  function setAsrListeningMessage() {
    if (state.mode !== MODE.ASR) return;
    if (state.status === 'active') {
      state.message = 'ASR 备用模式';
    } else {
      state.message = 'ASR 备用模式（正在监听音频，等待语音…）';
    }
  }

  function startAsr() {
    if (state.mode !== MODE.ASR) {
      // Fresh entry into ASR mode.
      resetTranslationQueue();
      if (scheduler) {
        scheduler.setActive(false);
        scheduler.setManualOriginal(false);
        scheduler.loadUnits([]);
      }
      state.mode = MODE.ASR;
      state.captionKind = null;
      state.status = 'loading';
      state.message = 'ASR 备用模式（正在启动音频捕获…）';
    } else {
      // Restart capture while keeping existing units/scheduler state (ad end, retry, etc.).
      if (state.status !== 'active') state.status = 'loading';
      state.message = 'ASR 备用模式（正在启动音频捕获…）';
    }
    state.fatal = null;
    state.asrNeedsGesture = false;
    state.nonEnglish = false;

    if (scheduler) {
      scheduler.setMode(MODE.ASR);
      scheduler.setBaseRate(settings.baseRate);
      scheduler.setPlaybackRate(videoEl ? videoEl.playbackRate : 1);
      scheduler.setAdActive(adActive); // arm the ad guard before any time can reach the scheduler
      const t = mainVideoAnchorTime();
      if (t != null) scheduler.setTime(t);
      scheduler.setPaused(!!(videoEl && videoEl.paused));
      scheduler.setManualOriginal(false);
      if (!scheduler.active) scheduler.setActive(true);
    }

    if (asr.captureId || asr.started) {
      const oldId = asr.captureId;
      bgSend({ type: M.STOP_ASR, captureId: oldId }).then(function () {});
    }
    const capId = Y.nextLocalId('cap');
    asr = makeAsrState();
    asr.captureId = capId;
    asr.epoch = nextAsrEpoch();
    state.asrNeedsGesture = false;
    applyMuteState();
    updateControlButton();
    broadcastState();

    const mySid = session;
    const active = shouldAsrBeActive();
    bgSend({
      type: M.START_ASR,
      captureId: capId,
      epoch: asr.epoch,
      baseVideoTime: videoEl ? videoEl.currentTime : 0,
      rate: videoEl ? videoEl.playbackRate : 1,
      active: active
    }).then(function (resp) {
      if (mySid !== session || asr.captureId !== capId) return;
      if (!resp || resp.ok === false) {
        const err = (resp && resp.error) || { code: 'asr_capture_failed', message: '启动 ASR 失败' };
        handleAsrError(err, true, capId);
      } else if (!asr.started) {
        asr.started = true;
        setAsrListeningMessage();
        syncAsrCaptureWithPlayback();
        broadcastState();
      }
    });
  }

  function grantAsrStream(streamId) {
    if (!streamId) return;
    if (!state.totalEnabled || state.manualOriginal) return;
    if (state.mode !== MODE.ASR) state.mode = MODE.ASR;
    state.fatal = null;
    state.asrNeedsGesture = false;
    if (state.status !== 'active') state.status = 'loading';
    state.message = 'ASR 备用模式（正在启动音频捕获…）';
    if (scheduler) {
      scheduler.setMode(MODE.ASR);
      resetSchedulerPlaybackState();
      scheduler.setManualOriginal(false);
      if (!scheduler.active) scheduler.setActive(true);
    }
    if (asr.captureId || asr.started) bgSend({ type: M.STOP_ASR, captureId: asr.captureId }).then(function () {});
    const capId = Y.nextLocalId('cap');
    asr = makeAsrState();
    asr.captureId = capId;
    asr.epoch = nextAsrEpoch();
    applyMuteState();
    updateControlButton();
    broadcastState();
    const mySid = session;
    const active = shouldAsrBeActive();
    bgSend({
      type: M.START_ASR_WITH_STREAM,
      streamId: streamId,
      captureId: capId,
      epoch: asr.epoch,
      baseVideoTime: videoEl ? videoEl.currentTime : 0,
      rate: videoEl ? videoEl.playbackRate : 1,
      active: active
    }).then(function (resp) {
      if (mySid !== session || asr.captureId !== capId) return;
      if (!resp || resp.ok === false) {
        const err = (resp && resp.error) || { code: 'asr_capture_failed', message: '启动 ASR 失败' };
        handleAsrError(err, true, capId);
      } else if (!asr.started) {
        asr.started = true;
        setAsrListeningMessage();
        syncAsrCaptureWithPlayback();
        broadcastState();
      }
    });
  }

  function handleAsrError(err, fatal, captureId, epoch) {
    const e = err || { code: 'asr_error', message: 'ASR 识别失败' };
    if (!asr.captureId) return;
    if (captureId && captureId !== asr.captureId) return;
    if (epoch != null && Number(epoch) !== Number(asr.epoch)) return;
    const code = e.code || 'asr_error';
    const rawMessage = e.message || '未知错误';
    const sig = code + '|' + rawMessage + '|' + asr.captureId;
    if ((fatal || code === 'auth' || code === 'asr_gesture') && asr.lastErrSig === sig) return;
    if (fatal || code === 'auth' || code === 'asr_gesture') asr.lastErrSig = sig;

    if (code === 'asr_gesture' || /activeTab|invoked|user gesture|NotAllowedError|Permission denied/i.test(rawMessage)) {
      // Chrome requires extension invocation (toolbar icon click) for tabCapture.
      setFatalError('asr_gesture',
        '需要扩展授权才能捕获标签页音频：请点击浏览器工具栏的扩展图标，在 popup 中点击“启用 ASR 备用”',
        { asrGesture: true, detail: rawMessage });
      return;
    }
    if (code === 'auth') {
      setFatalError('auth', rawMessage, { status: e.status });
      return;
    }
    if (fatal) {
      const friendly = code === 'asr_capture_failed'
        ? 'ASR 备用启动失败：' + rawMessage
        : 'ASR 备用失败：' + rawMessage;
      setFatalError(code, friendly, { detail: rawMessage });
      return;
    }
    // Non-fatal per-chunk failure: skip the chunk and keep listening.
    recordError(code, 'ASR 识别失败，已跳过该段：' + rawMessage);
  }

  function handleAsrCaptureStarted(msg) {
    if (!msg || msg.type !== M.ASR_CAPTURE_STARTED) return;
    if (state.mode !== MODE.ASR || !asr.captureId || msg.captureId !== asr.captureId) return;
    if (msg.epoch != null && Number(msg.epoch) !== Number(asr.epoch)) return;
    if (!asr.started) {
      asr.started = true;
      setAsrListeningMessage();
      updateControlButton();
      broadcastState();
    }
    // Re-sync capture active state with the real playback state / current timestamp.
    syncAsrCaptureWithPlayback();
  }

  function handleAsrResult(msg) {
    if (!msg) return;
    if (state.mode !== MODE.ASR || !asr.captureId || msg.captureId !== asr.captureId || !asr.started) return;
    if (msg.epoch != null && Number(msg.epoch) !== Number(asr.epoch)) return;
    if (!state.totalEnabled || state.manualOriginal || state.fatal || state.nonEnglish) return;
    if (adActive) return;
    if (videoEl && (videoEl.paused || videoEl.ended)) return;
    const text = Y.normalizeWhitespace(msg.text || '');
    if (!text) return;

    const now = trustedMainTime();
    if (now == null) return; // ad (or ad-tail) clock: the stale chunk must not poison the timeline
    const rate = Math.max(0.25, Number(msg.rate) || 1);
    // Offscreen timestamps are wall-clock ms; scale by playbackRate to get media duration.
    const durationSec = Math.max(0.6, Math.min(30, ((Number(msg.durationMs) || 1000) / 1000) * rate));
    // ASR has inherent latency (chunk + network + translation). Anchor the new unit at "now"
    // so the scheduler's 2s late-start budget is spent on translation, not stale chunk timing.
    let start = Math.max(0, now);
    if (start < asr.lastStart) start = asr.lastStart;
    asr.lastStart = start;
    const end = Math.max(start + 0.2, start + durationSec);

    if (scheduler) {
      scheduler.setTime(now);
      const added = scheduler.appendUnits([{ start: start, end: end, text: text }]);
      if (!added.length) return;
      if (!scheduler.active) scheduler.setActive(true);
      else scheduler.tick();
    }
    broadcastState();
  }

  // ---------------------------------------------------------------------------
  // Ads / player events / navigation
  // ---------------------------------------------------------------------------
  function isAdShowing() {
    const p = document.querySelector(DOM.player) || playerEl;
    if (!p) return false;
    return p.classList.contains(DOM.adShowingClass) || p.classList.contains(DOM.adInterruptingClass);
  }

  // The main-video currentTime, but only when the media element is provably on the content
  // source. While an ad is showing (or its source is still loaded right after the ad signal
  // clears) the element's clock belongs to the ad, and feeding it to the scheduler is what
  // permanently desynced dubbing after ads. Returns null when the time is not trustworthy.
  function trustedMainTime() {
    if (!videoEl || adActive) return null;
    const dur = Number(videoEl.duration);
    if (!Number.isFinite(dur) || dur <= 0) return null;
    if (Number.isFinite(contentDuration) && Math.abs(dur - contentDuration) > 0.5) {
      durMismatchTicks += 1;
      if (durMismatchTicks > 16) {
        // No ad signal but the element keeps reporting another duration for seconds:
        // our learned content duration is stale (e.g. loaded mid-ad), re-learn it.
        contentDuration = dur;
        durMismatchTicks = 0;
      }
      return null;
    }
    durMismatchTicks = 0;
    contentDuration = dur;
    return videoEl.currentTime;
  }

  // Best-known main-video time for (re)anchoring the scheduler. Unlike trustedMainTime this
  // falls back to the raw element time when metadata is still loading (duration NaN, so the
  // clock cannot be an ad yet), and returns null only when the element is on an ad source.
  function mainVideoAnchorTime() {
    if (!videoEl) return 0;
    const tt = trustedMainTime();
    if (tt != null) return tt;
    const dur = Number(videoEl.duration);
    if (!Number.isFinite(dur) || dur <= 0) return videoEl.currentTime;
    return null;
  }

  // Fast ad signal: the player toggles `ad-showing`/`ad-interrupting` on #movie_player the
  // moment an ad starts/ends. A class-attribute observer catches the transition immediately,
  // while the 250ms tickLoop poll below stays as the fallback if the observer misses it.
  function ensurePlayerAdObserver() {
    const p = playerEl;
    if (!p) return;
    if (observedAdPlayer === p) return;
    if (!playerAdObserver) {
      playerAdObserver = new MutationObserver(function () {
        const ad = isAdShowing();
        if (ad !== adActive) setAdActive(ad);
      });
    }
    playerAdObserver.disconnect();
    playerAdObserver.observe(p, { attributes: true, attributeFilter: ['class'] });
    observedAdPlayer = p;
  }

  function setAdActive(next) {
    const n = !!next;
    if (n === adActive) {
      state.adActive = n;
      return;
    }
    adActive = n;
    state.adActive = n;
    if (n) {
      if (scheduler) scheduler.setAdActive(true);
      if (state.mode === MODE.ASR) stopAsrCapture();
      applyMuteState(); // temp restore original audio during the ad
      updateControlButton();
      broadcastState();
      return;
    }
    // Ad finished: re-anchor the scheduler to the main-video timeline and reconcile the
    // pause state explicitly (ad playback fires pause/play events we must not trust).
    // If the element is still on the ad source (trustedMainTime null) the scheduler keeps
    // its last trusted time and stays paused; the restore's play/seeked/timeupdate events
    // then re-anchor and resume from the sentence covering the content position.
    if (scheduler) {
      const tt = trustedMainTime();
      scheduler.setAdActive(false, {
        time: tt != null ? tt : undefined,
        paused: !!(videoEl && videoEl.paused)
      });
    }
    applyMuteState();
    if (state.mode === MODE.ASR && state.totalEnabled && !state.manualOriginal && !state.fatal && !state.nonEnglish) {
      startAsr(); // restart capture (auto attempt; may need popup grant again)
    }
    updateControlButton();
    broadcastState();
  }

  function resetSession() {
    session += 1;
    nextIntentEpoch();
    sessionVideoId = null;
    if (scheduler) {
      scheduler.setActive(false); // cancels TTS via onStop
      scheduler.setManualOriginal(false);
      scheduler.setAdActive(false);
      scheduler.setPaused(false);
      scheduler.loadUnits([]);
    }
    if (ttsState.active || ttsState.id != null) {
      ttsState = makeTtsState();
      bgSend({ type: M.TTS_CANCEL }).then(function () {});
    } else {
      ttsState = makeTtsState();
    }
    if (asr.captureId || asr.started) {
      const oldId = asr.captureId;
      bgSend({ type: M.STOP_ASR, captureId: oldId }).then(function () {});
    }
    asr = makeAsrState();
    resetTranslationQueue();

    if (videoEl && state.appliedMute) {
      try { videoEl.muted = !!state.userMuted; } catch (e) {}
    }
    const userMuted = state.userMuted;
    state = createInitialState();
    state.userMuted = userMuted;
    adActive = isAdShowing();
    state.adActive = adActive;
    contentDuration = NaN;
    durMismatchTicks = 0;
    currentData = null;
    dataLoaded = false;
    lastButtonSig = '';
    updateControlButton();
  }

  function startNewVideo(vid) {
    resetSession();
    state.videoId = vid;
    sessionVideoId = vid;
    ensureVideoElement();
    state.title = getTitleFallback();
    state.totalEnabled = !!settings.enabledPreference;
    state.status = state.totalEnabled ? 'loading' : 'idle';
    state.forceThisVideo = false;
    updateControlButton();
    broadcastState();
    runLoadDataAndStart();
  }

  function runLoadDataAndStart() {
    const sid = session;
    const epoch = intentEpoch;
    loadVideoDataAndMaybeStart(sid, epoch).catch(function (err) {
      if (sid !== session || epoch !== intentEpoch) return;
      setFatalError('internal', '加载视频字幕流程出错：' + String((err && err.message) || err));
    });
  }

  function runDataAndStart() {
    const sid = session;
    const epoch = intentEpoch;
    applyDataAndRun(sid, epoch).catch(function (err) {
      if (sid !== session || epoch !== intentEpoch) return;
      setFatalError('internal', '处理视频数据出错：' + String((err && err.message) || err));
    });
  }

  function handleUrlNavigation() {
    const vid = getVideoIdFromUrl();
    if (vid === sessionVideoId) {
      ensureVideoElement();
      return;
    }
    if (!vid) {
      if (sessionVideoId || state.videoId) {
        resetSession();
        updateControlButton();
        broadcastState();
      }
      return;
    }
    startNewVideo(vid);
  }

  function attachVideoListeners(v) {
    v.addEventListener('play', function (ev) {
      if (ev.target !== videoEl) return;
      if (scheduler) scheduler.setPaused(false);
      syncAsrCaptureWithPlayback();
      broadcastState();
    });
    v.addEventListener('pause', function (ev) {
      if (ev.target !== videoEl) return;
      if (scheduler) scheduler.setPaused(true);
      if (state.mode === MODE.ASR) resetAsrStream('pause');
      syncAsrCaptureWithPlayback();
      broadcastState();
    });
    v.addEventListener('seeking', function (ev) {
      if (ev.target !== videoEl) return;
      const tt = trustedMainTime();
      if (tt == null) return; // ad-source seeking is not a content seek
      if (scheduler) scheduler.seeked(tt);
      resetTranslationQueue();
      if (state.mode === MODE.ASR) {
        // ASR units are anchored to wall-clock arrival; clear them and restart from the new position.
        if (scheduler) scheduler.loadUnits([]);
        resetAsrStream('seek');
        syncAsrCaptureWithPlayback();
      }
      broadcastState();
    });
    v.addEventListener('seeked', function (ev) {
      if (ev.target !== videoEl) return;
      const tt = trustedMainTime();
      if (tt == null) return; // ad-source seeking is not a content seek
      if (scheduler) scheduler.seeked(tt);
      syncAsrCaptureWithPlayback();
      broadcastState();
    });
    v.addEventListener('ratechange', function (ev) {
      if (ev.target !== videoEl) return;
      if (scheduler) scheduler.setPlaybackRate(v.playbackRate);
      syncAsrCaptureWithPlayback();
    });
    v.addEventListener('timeupdate', function (ev) {
      if (ev.target !== videoEl) return;
      const tt = trustedMainTime();
      if (tt != null && scheduler) scheduler.setTime(tt);
    });
    v.addEventListener('ended', function (ev) {
      if (ev.target !== videoEl) return;
      const tt = trustedMainTime();
      if (tt != null && scheduler) scheduler.seeked(v.duration || tt);
      if (state.mode === MODE.ASR && asr.started && asr.captureId) sendAsrSetActive(false);
      broadcastState();
    });
  }

  function ensureVideoElement() {
    const p = document.querySelector(DOM.player) || document.getElementById(DOM.playerId);
    if (p) {
      playerEl = p;
      ensurePlayerAdObserver();
    }
    const v = document.querySelector(DOM.video) || document.querySelector(DOM.videoFallback);
    if (v && v !== videoEl) {
      videoEl = v;
      state.userMuted = !!v.muted;
      state.appliedMute = false;
      attachVideoListeners(v);
    }
  }

  function tickLoop() {
    handleUrlNavigation();
    ensureVideoElement();
    ensureControlButton();
    // 设置拉取失败的兜底重试：SW 冷启动竞态下 boot 首拉可能落空，这里每 3s 补拉直到成功。
    if (!settingsLoaded) {
      const now = Date.now();
      if (now - settingsRetryAt > 3000) {
        settingsRetryAt = now;
        refreshSettings();
      }
    }
    const ad = isAdShowing();
    if (ad !== adActive) setAdActive(ad);
    if (videoEl && state.videoId && scheduler) {
      const pr = Number(videoEl.playbackRate) || 1;
      if (scheduler.playbackRate !== pr) scheduler.setPlaybackRate(pr);
      if (!state.fatal) {
        const tt = trustedMainTime();
        if (tt != null) scheduler.setTime(tt);
        // Safety net for play/pause events lost to a mid-ad element swap. No-op whenever the
        // scheduler already agrees with the element; the scheduler's own ad guard covers the
        // ad window, where the element's pause state does not belong to the main video.
        scheduler.setPaused(!!videoEl.paused);
      }
    }
    updateControlButton();
  }

  // ---------------------------------------------------------------------------
  // Settings sync
  // ---------------------------------------------------------------------------
  async function refreshSettings() {
    const next = await fetchPublicSettings();
    if (!next) return;
    const prev = Object.assign({}, settings);
    settings = next;
    settingsLoaded = true;
    handleSettingsApplied(prev);
    broadcastState();
  }

  function handleSettingsApplied(prev) {
    if (scheduler) {
      scheduler.setBaseRate(settings.baseRate);
      if (prev && prev.ttsProvider !== settings.ttsProvider) {
        scheduler.skippedCount = 0;
        scheduler.overrunResyncCount = 0;
      }
    }
    // 松同步配音有效性变化（dubMode 翻转，或本地 ↔ 非本地音源切换）：重新分块/合并字幕
    // 单元并重载，取消当前播放与在途翻译后块级重对齐。有效性不变（如云源之间切换）则不打扰。
    const prevDubKey = (function (p) {
      const dub = p && p.dubMode;
      const isLocal = !!(p && p.ttsProvider === 'local');
      return (dub === 'paragraph' || dub === 'simultaneous') && isLocal ? dub : 'off';
    })(prev);
    const nowDubKey = blogDubActive() ? settings.dubMode : 'off';
    if (prev && state.mode === MODE.CAPTIONS && rawCaptionUnits && scheduler &&
      prevDubKey !== nowDubKey) {
      try { bgSend({ type: M.TTS_CANCEL }).then(function () {}); } catch (e) {}
      resetTranslationQueue();
      const effUnits = nowDubKey === 'off'
        ? rawCaptionUnits.map(function (u) { return Object.assign({}, u); })
        : buildUnitsForModePublic(rawCaptionUnits, nowDubKey);
      scheduler.loadUnits(effUnits);
      state.message = modeLabel();
    }
    if (!prev) return;
    const apiChanged = prev.hasApiKey !== settings.hasApiKey;
    const asrChanged = prev.asrFallbackEnabled !== settings.asrFallbackEnabled;
    if (apiChanged && settings.hasApiKey && state.fatal && state.fatal.code === 'auth' &&
      state.totalEnabled && !state.manualOriginal) {
      activateCurrentPipeline();
      return;
    }
    if (asrChanged) {
      if (!settings.asrFallbackEnabled && state.mode === MODE.ASR) {
        stopAsrCapture();
        setUnsupported();
        return;
      }
      if (settings.asrFallbackEnabled && state.fatal && state.fatal.code === 'unsupported' &&
        state.totalEnabled && !state.manualOriginal) {
        activateCurrentPipeline();
        return;
      }
    }
    if (prev.baseRate !== settings.baseRate && scheduler && videoEl) {
      const tt = trustedMainTime();
      if (tt != null) scheduler.setTime(tt);
    }
  }

  // ---------------------------------------------------------------------------
  // Extension message listener (background events + popup commands)
  // ---------------------------------------------------------------------------
  chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    if (!msg || !msg.type) return false;
    const type = msg.type;

    if (type === M.TTS_EVENT) {
      handleTtsEvent(msg);
      return false;
    }
    if (type === M.ASR_CAPTURE_STARTED) {
      handleAsrCaptureStarted(msg);
      return false;
    }
    if (type === M.ASR_RESULT) {
      handleAsrResult(msg);
      return false;
    }
    if (type === M.ASR_ERROR) {
      handleAsrError(msg.error || { code: 'asr_error', message: 'ASR 识别失败' }, !!msg.fatal, msg.captureId, msg.epoch);
      return false;
    }
    if (type === M.GET_STATE) {
      sendResponse(buildPublicState());
      return false;
    }
    if (type === M.SET_TOTAL_ENABLED) {
      handleSetTotalEnabled(!!msg.enabled);
      sendResponse({ ok: true });
      return false;
    }
    if (type === M.SET_MANUAL_ORIGINAL) {
      handleSetManualOriginal(!!msg.original);
      sendResponse({ ok: true });
      return false;
    }
    if (type === M.RETRY) {
      bgSend({ type: M.TTS_RESET_DEGRADED }).then(function () {});
      retryPipeline();
      sendResponse({ ok: true });
      return false;
    }
    if (type === M.SETTINGS_CHANGED) {
      refreshSettings().then(function () { sendResponse({ ok: true }); });
      return true;
    }
    if (type === M.ASR_GRANT_STREAM) {
      grantAsrStream(msg.streamId);
      sendResponse({ ok: true });
      return false;
    }
    return false;
  });

  // ---------------------------------------------------------------------------
  // Boot
  // ---------------------------------------------------------------------------
  async function boot() {
    try {
      const next = await fetchPublicSettings();
      if (next) {
        settings = next;
        settingsLoaded = true;
      }
    } catch (e) { /* keep defaults; tickLoop retries until SW answers */ }
    scheduler = new Y.DubScheduler({
      baseRate: settings.baseRate,
      callbacks: {
        onSpeak: handleSchedulerSpeak,
        onStop: handleSchedulerStop,
        onPause: handleSchedulerPause,
        onResume: handleSchedulerResume,
        onTranslateNeeded: handleTranslateNeeded,
        onPrefetch: handlePrefetch
      }
    });
    scheduler.setBaseRate(settings.baseRate);

    document.addEventListener('yt-navigate-finish', function () { setTimeout(handleUrlNavigation, 0); });
    window.addEventListener('popstate', function () { setTimeout(handleUrlNavigation, 0); });
    document.addEventListener('yt-page-data-updated', function () { setTimeout(handleUrlNavigation, 0); });

    handleUrlNavigation();
    if (!tickTimer) tickTimer = setInterval(tickLoop, 250);
  }

  boot();
})();
